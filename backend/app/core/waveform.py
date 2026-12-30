"""Построение осциллограммы (звуковой волны) для таймлайна.

ffmpeg декодирует звук в сырой PCM с низкой частотой дискретизации, а мы
потоково сворачиваем его в пики прямо по мере прихода данных — не дожидаясь
конца файла и не держа десятки мегабайт в памяти.

Ключевые свойства:
- Единый мастер-кэш на файл + дорожку (сырые пики int16, для стерео оба канала):
  «Обработка» и «Монтаж», а также любые зумы и переключение моно/стерео
  переиспользуют один кэш без повторного декодирования.
- Прогрессивная отдача (`start_or_status`): на длинных файлах волна начинает
  рисоваться слева направо через ~200–300 мс.
- Приоритет перед тяжёлым разбором видео (`yield_to_active` в `scenes.py` и
  `filmstrip.py` + обычный приоритет процесса), чтобы на HDD три процесса не
  дрались за головку диска, и волна появлялась раньше видеопревью.
- На подтверждённых SSD (без штрафа за позиционирование) длинные MP4/MOV/WAV/FLAC
  декодируются в 4 параллельных потока — в 2.5–3 раза быстрее.
- При смене файла в «Обработке» (общий `sid`) незавершённый старый процесс
  сразу останавливается, не забивая диск.
"""

from __future__ import annotations

import array
import asyncio
from collections import OrderedDict
import contextlib
import ctypes
import hashlib
import json
import os
import sys
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from ..paths import data_dir
from . import binaries
from .probe import probe

#: Частота дискретизации для анализа. Для огибающей этого с запасом хватает,
#: а объём данных выходит в десятки раз меньше исходного.
SAMPLE_RATE = 4000

#: Сколько столбиков рисуем на дорожке по умолчанию.
DEFAULT_BUCKETS = 900

#: Файлы длиннее этого разбираем на пониженной частоте, чтобы не тратить время.
LONG_FILE_SECONDS = 1800

#: Версия формата мастер-кэша (единый на все размеры и режимы).
CACHE_VERSION = "v3"

#: Не больше двух одновременных декодеров волны, чтобы сброс пачки клипов в
#: «Монтаже» не клал диск.
_gate = asyncio.Semaphore(2)

#: Контейнеры с быстрым точным прыжком `-ss` для параллельного разбора на SSD.
_FAST_SEEK_EXTS = {".mp4", ".m4v", ".mov", ".m4a", ".wav", ".flac"}

#: Кэш проверки SSD/HDD по букве диска (True = точно SSD без штрафа за seek).
_ssd_cache: dict[str, bool] = {}


@dataclass
class _MasterData:
    """Единое сырое представление волны для одного файла и одной дорожки.

    Пики хранятся в целых ``0..32768`` (исходная шкала int16) — компактный
    JSON без потери точности, нормируется и сжимается под нужное число
    столбиков за доли миллисекунды.
    """

    duration: float
    has_audio: bool
    channels: int
    peaks: list[int]
    left: list[int] | None = None
    right: list[int] | None = None


@dataclass
class _Inflight:
    """Живой прогресс декодирования волны, отдаёт уже готовые столбики."""

    key: str
    file_key: str
    duration: float
    channels: int
    total_buckets: int
    peaks: list[int] = field(default_factory=list)
    left: list[int] | None = None
    right: list[int] | None = None
    version: int = 0
    done: bool = False
    error: str | None = None
    updated: asyncio.Event = field(default_factory=asyncio.Event)
    procs: set[asyncio.subprocess.Process] = field(default_factory=set)
    owners: set[str] = field(default_factory=set)


_inflight: dict[str, _Inflight] = {}
_tasks: dict[str, asyncio.Task[_MasterData | None]] = {}
_locks: dict[str, asyncio.Lock] = {}
#: Активные события по пути исходного файла — `scenes` и `filmstrip` могут
#: недолго уступить диск волне, пока она читает этот же файл.
_active_by_file: dict[str, list[asyncio.Event]] = {}
#: Последняя задача, запущенная конкретной вкладкой/плеером (`sid`), чтобы при
#: быстром переключении файлов сразу гасить прошлый незавершённый процесс.
_sid_key: dict[str, str] = {}


def cache_dir() -> Path:
    return data_dir() / "waveforms"


def _file_key(source: Path) -> str:
    try:
        return str(source.resolve()).lower()
    except OSError:
        return str(source).lower()


def _master_path(source: Path, track: int = 0) -> Path:
    tag = f"|{CACHE_VERSION}" + (f"|t{track}" if track > 0 else "")
    try:
        stat = source.stat()
        signature = f"{source}|{stat.st_mtime_ns}|{stat.st_size}{tag}"
    except OSError:
        signature = f"{source}{tag}"
    return cache_dir() / f"{hashlib.sha1(signature.encode('utf-8')).hexdigest()}.json"


def _master_buckets_for(duration: float) -> int:
    # 60 точек/с, минимум 2000, максимум 48000 — чёткая базовая волна сразу при открытии
    # даже на часовых файлах, а при приближении подключаются PCM-плитки 2 / 8 / 44.1 кГц.
    return min(48000, max(2000, int(round((duration or 30.0) * 60))))


def _is_verified_ssd(path: Path) -> bool:
    """Возвращает True только если Windows подтвердила отсутствие seek penalty (SSD)."""
    if sys.platform != "win32":
        return False
    try:
        drive = path.resolve().drive.upper()
    except OSError:
        return False
    if not drive:
        return False
    if drive in _ssd_cache:
        return _ssd_cache[drive]
    result = False
    try:
        kernel32 = ctypes.windll.kernel32
        handle = kernel32.CreateFileW(f"\\\\.\\{drive}", 0, 3, None, 3, 0, None)
        if handle not in (-1, 0, 0xFFFFFFFF, 0xFFFFFFFFFFFFFFFF):
            try:
                query = (ctypes.c_uint32 * 3)(7, 0, 0)  # StorageDeviceSeekPenaltyProperty

                class _SeekPenalty(ctypes.Structure):
                    _fields_ = [
                        ("Version", ctypes.c_uint32),
                        ("Size", ctypes.c_uint32),
                        ("IncursSeekPenalty", ctypes.c_ubyte),
                    ]

                out = _SeekPenalty()
                returned = ctypes.c_uint32(0)
                ok = kernel32.DeviceIoControl(
                    handle,
                    0x2D1400,
                    ctypes.byref(query),
                    ctypes.sizeof(query),
                    ctypes.byref(out),
                    ctypes.sizeof(out),
                    ctypes.byref(returned),
                    None,
                )
                if ok and returned.value >= ctypes.sizeof(_SeekPenalty):
                    result = not bool(out.IncursSeekPenalty)
            finally:
                kernel32.CloseHandle(handle)
    except OSError:
        result = False
    _ssd_cache[drive] = result
    return result


def _load_master(cache: Path) -> _MasterData | None:
    if not cache.exists():
        return None
    try:
        raw = json.loads(cache.read_text("utf-8"))
        if raw.get("v") != 2:
            return None
        return _MasterData(
            duration=float(raw.get("duration") or 0.0),
            has_audio=bool(raw.get("hasAudio", True)),
            channels=int(raw.get("channels") or 0),
            peaks=[int(v) for v in (raw.get("peaks") or [])],
            left=[int(v) for v in raw["left"]] if raw.get("left") is not None else None,
            right=[int(v) for v in raw["right"]] if raw.get("right") is not None else None,
        )
    except (OSError, ValueError, TypeError, KeyError):
        with contextlib.suppress(OSError):
            cache.unlink(missing_ok=True)
        return None


def _store_master(cache: Path, data: _MasterData) -> None:
    cache.parent.mkdir(parents=True, exist_ok=True)
    payload: dict[str, Any] = {
        "v": 2,
        "duration": data.duration,
        "hasAudio": data.has_audio,
        "channels": data.channels,
        "peaks": data.peaks,
    }
    if data.left is not None and data.right is not None:
        payload["left"] = data.left
        payload["right"] = data.right
    tmp = cache.with_name(f".{cache.stem}.{os.getpid()}.tmp.json")
    try:
        tmp.write_text(json.dumps(payload, separators=(",", ":")), encoding="utf-8")
        os.replace(tmp, cache)
    except OSError:
        with contextlib.suppress(OSError):
            tmp.unlink(missing_ok=True)


def _resample_ints(values: list[int], target: int) -> list[int]:
    """Пересчитывает пики в нужное число столбиков, сохраняя максимумы (без потери всплесков)."""
    n = len(values)
    if n == 0 or target <= 0 or n == target:
        return values
    if n > target:
        out: list[int] = []
        ratio = n / target
        for i in range(target):
            start = int(i * ratio)
            end = max(start + 1, int((i + 1) * ratio))
            out.append(max(values[start:end]))
        return out
    # Апсемплинг (редкий случай, когда попросили больше мастер-разрешения).
    return [values[min(n - 1, int(i * n / target))] for i in range(target)]


def _to_floats(values: list[int], normalize: bool, scale_max: int | None = None) -> list[float]:
    if not values:
        return []
    if not normalize:
        return [round(v / 32768.0, 5) for v in values]
    loudest = scale_max if scale_max is not None else max(values, default=0)
    if loudest <= 0:
        return [0.0] * len(values)
    inv = 1.0 / loudest
    return [round(min(v * inv, 1.0), 4) for v in values]


def _format_response(
    data: _MasterData,
    buckets: int,
    raw: bool,
    stereo: bool,
) -> dict[str, Any]:
    if not data.has_audio:
        return {
            "peaks": [],
            "duration": data.duration,
            "hasAudio": False,
            "channels": 0,
            "buckets": 0,
        }
    want_stereo = stereo and data.left is not None and data.right is not None and data.channels >= 2
    if want_stereo and data.left is not None and data.right is not None:
        left_i = _resample_ints(data.left, buckets)
        right_i = _resample_ints(data.right, buckets)
        comb_i = [a if a >= b else b for a, b in zip(left_i, right_i)]
        loud = max(comb_i, default=0)
        left_f = _to_floats(left_i, normalize=not raw, scale_max=loud)
        right_f = _to_floats(right_i, normalize=not raw, scale_max=loud)
        comb_f = _to_floats(comb_i, normalize=not raw, scale_max=loud)
        return {
            "peaks": comb_f,
            "left": left_f,
            "right": right_f,
            "channels": 2,
            "duration": data.duration,
            "buckets": len(comb_f),
            "hasAudio": True,
        }
    peaks_i = _resample_ints(data.peaks, buckets)
    peaks_f = _to_floats(peaks_i, normalize=not raw)
    return {
        "peaks": peaks_f,
        "channels": 1,
        "duration": data.duration,
        "buckets": len(peaks_f),
        "hasAudio": True,
    }


def _format_partial(
    inf: _Inflight,
    buckets: int,
    raw: bool,
    stereo: bool,
) -> dict[str, Any]:
    """Снимок уже посчитанной части волны для прогрессивной отрисовки слева направо."""
    total_master = max(1, inf.total_buckets)
    done_master = len(inf.peaks)
    loaded_ratio = min(1.0, done_master / total_master)
    target_done = max(0, int(round(buckets * loaded_ratio)))
    if done_master > 0 and target_done == 0:
        target_done = 1

    want_stereo = stereo and inf.left is not None and inf.right is not None and inf.channels >= 2
    if want_stereo and inf.left is not None and inf.right is not None and target_done > 0:
        snap_l = inf.left[:done_master]
        snap_r = inf.right[:done_master]
        left_i = _resample_ints(snap_l, target_done)
        right_i = _resample_ints(snap_r, target_done)
        comb_i = [a if a >= b else b for a, b in zip(left_i, right_i)]
        # Для неполной волны держим мягкий пол нормировки (~8% шкалы), чтобы
        # тихое вступление не раздувало шум до потолка до первого громкого звука.
        loud = max(max(comb_i, default=0), 2600)
        return {
            "ready": False,
            "partial": True,
            "peaks": _to_floats(comb_i, normalize=not raw, scale_max=loud),
            "left": _to_floats(left_i, normalize=not raw, scale_max=loud),
            "right": _to_floats(right_i, normalize=not raw, scale_max=loud),
            "channels": 2,
            "duration": inf.duration,
            "buckets": target_done,
            "totalBuckets": buckets,
            "loadedRatio": round(loaded_ratio, 4),
            "hasAudio": True,
        }

    if target_done > 0:
        snap = inf.peaks[:done_master]
        peaks_i = _resample_ints(snap, target_done)
        loud = max(max(peaks_i, default=0), 2600)
        peaks_f = _to_floats(peaks_i, normalize=not raw, scale_max=loud)
    else:
        peaks_f = []
    return {
        "ready": False,
        "partial": True,
        "peaks": peaks_f,
        "channels": 1,
        "duration": inf.duration,
        "buckets": len(peaks_f),
        "totalBuckets": buckets,
        "loadedRatio": round(loaded_ratio, 4),
        "hasAudio": True,
    }


def _register_file_active(fkey: str) -> asyncio.Event:
    ev = asyncio.Event()
    _active_by_file.setdefault(fkey, []).append(ev)
    return ev


def _release_file_active(fkey: str, ev: asyncio.Event) -> None:
    ev.set()
    lst = _active_by_file.get(fkey)
    if not lst:
        return
    with contextlib.suppress(ValueError):
        lst.remove(ev)
    if not lst:
        _active_by_file.pop(fkey, None)


async def yield_to_active(source: Path, timeout: float = 3.5) -> None:
    """Уступает диск активному расчёту звуковой волны для этого же файла.

    Вызывается перед стартом тяжёлого `scenes` и `filmstrip`: на коротких
    файлах волна успевает закончиться за ~0.1 с, на больших на HDD не дерётся
    за головку диска с видео-декодером, но больше ``timeout`` секунд видеопревью
    не задерживается.
    """
    fkey = _file_key(source)
    events = list(_active_by_file.get(fkey) or ())
    if not events:
        return
    pending = [ev for ev in events if not ev.is_set()]
    if not pending:
        return
    with contextlib.suppress(asyncio.TimeoutError):
        await asyncio.wait_for(
            asyncio.gather(*(ev.wait() for ev in pending)),
            timeout=timeout,
        )


def _kill_inflight_procs(inf: _Inflight) -> None:
    for proc in list(inf.procs):
        if proc.returncode is None:
            with contextlib.suppress(ProcessLookupError, OSError):
                proc.kill()


def stop_session(sid: str, source: Path | None = None, track: int = 0) -> bool:
    """Останавливает незавершённую волну, запущенную указанной сессией (`sid`),
    если ею больше никто не пользуется.

    Если передан ``source``, отменяет только совпадающий файл+дорожку: так
    запоздалая очистка старого файла не сможет случайно убить уже открытый новый.
    """
    if not sid:
        return False
    prev_key = _sid_key.get(sid)
    if not prev_key:
        return False
    if source is not None:
        expected_key = str(_master_path(source, max(0, track)))
        if prev_key != expected_key:
            return False
    _sid_key.pop(sid, None)
    inf = _inflight.get(prev_key)
    if inf is None:
        return False
    inf.owners.discard(sid)
    # Если кроме этой сессии никого нет — гасим ffmpeg и отменяем задачу.
    if not inf.owners:
        _kill_inflight_procs(inf)
        task = _tasks.get(prev_key)
        if task and not task.done():
            task.cancel()
        return True
    return False


def _peak_of_slice(samples: array.array, start: int, end: int) -> int:
    seg = samples[start:end]
    if not seg:
        return 0
    hi = max(seg)
    lo = -min(seg)
    return hi if hi >= lo else lo


async def _stream_single(
    source: Path,
    rate: int,
    channels: int,
    track: int,
    inf: _Inflight,
) -> _MasterData:
    """Один потоковый проход ffmpeg: считает пики на лету с O(1) по памяти."""
    expected_samples = max(1, int(round((inf.duration or 1.0) * rate)))
    samples_per_bucket = max(1.0, expected_samples / max(1, inf.total_buckets))
    frame_bytes = 2 * channels

    args = [
        binaries.ffmpeg(),
        "-hide_banner", "-nostdin", "-loglevel", "error",
        "-i", str(source),
        "-vn", "-sn", "-dn",
        "-map", f"0:a:{track}",
        "-ac", str(channels),
        "-ar", str(rate),
        "-f", "s16le",
        "-",
    ]
    proc = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
        limit=1024 * 1024,
        creationflags=binaries.CREATE_NO_WINDOW,
        env=binaries.subprocess_env(),
    )
    inf.procs.add(proc)
    assert proc.stdout is not None

    leftover = b""
    cur_l = 0
    cur_r = 0
    cur_m = 0
    in_bucket = 0
    bucket_idx = 0
    next_boundary = samples_per_bucket
    total_frames = 0
    last_notify = time.monotonic()

    peaks_out: list[int] = inf.peaks
    left_out: list[int] | None = inf.left
    right_out: list[int] | None = inf.right

    try:
        while True:
            chunk = await proc.stdout.read(65536)
            if not chunk:
                break
            data = leftover + chunk
            rem = len(data) % frame_bytes
            if rem:
                leftover = data[-rem:]
                data = data[:-rem]
            else:
                leftover = b""
            if not data:
                continue

            samples = array.array("h")
            samples.frombytes(data)
            if sys.byteorder == "big":
                samples.byteswap()

            if channels == 2 and left_out is not None and right_out is not None:
                n_frames = len(samples) // 2
                left_s = samples[0::2]
                right_s = samples[1::2]
                pos = 0
                while pos < n_frames:
                    need = max(1, int(round(next_boundary - total_frames)))
                    take = min(need, n_frames - pos)
                    pl = _peak_of_slice(left_s, pos, pos + take)
                    pr = _peak_of_slice(right_s, pos, pos + take)
                    if pl > cur_l:
                        cur_l = pl
                    if pr > cur_r:
                        cur_r = pr
                    pos += take
                    total_frames += take
                    in_bucket += take
                    if total_frames >= next_boundary - 0.5:
                        left_out.append(cur_l)
                        right_out.append(cur_r)
                        peaks_out.append(cur_l if cur_l >= cur_r else cur_r)
                        cur_l = 0
                        cur_r = 0
                        in_bucket = 0
                        bucket_idx += 1
                        next_boundary = (bucket_idx + 1) * samples_per_bucket
            else:
                n_frames = len(samples)
                pos = 0
                while pos < n_frames:
                    need = max(1, int(round(next_boundary - total_frames)))
                    take = min(need, n_frames - pos)
                    pm = _peak_of_slice(samples, pos, pos + take)
                    if pm > cur_m:
                        cur_m = pm
                    pos += take
                    total_frames += take
                    in_bucket += take
                    if total_frames >= next_boundary - 0.5:
                        peaks_out.append(cur_m)
                        cur_m = 0
                        in_bucket = 0
                        bucket_idx += 1
                        next_boundary = (bucket_idx + 1) * samples_per_bucket

            now = time.monotonic()
            if peaks_out and (inf.version == 0 or now - last_notify >= 0.14):
                inf.version += 1
                inf.updated.set()
                last_notify = now

        await proc.wait()
    finally:
        inf.procs.discard(proc)
        if proc.returncode is None:
            with contextlib.suppress(ProcessLookupError, OSError):
                proc.kill()
            with contextlib.suppress(OSError):
                await proc.wait()

    if in_bucket > 0:
        if channels == 2 and left_out is not None and right_out is not None:
            left_out.append(cur_l)
            right_out.append(cur_r)
            peaks_out.append(cur_l if cur_l >= cur_r else cur_r)
        else:
            peaks_out.append(cur_m)

    target = inf.total_buckets
    if channels == 2 and left_out is not None and right_out is not None:
        fin_l = _resample_ints(left_out, target) if left_out else []
        fin_r = _resample_ints(right_out, target) if right_out else []
        fin_p = [a if a >= b else b for a, b in zip(fin_l, fin_r)]
        return _MasterData(inf.duration, True, 2, fin_p, fin_l, fin_r)
    fin_p = _resample_ints(peaks_out, target) if peaks_out else []
    return _MasterData(inf.duration, True, 1, fin_p)


async def _decode_parallel_ssd(
    source: Path,
    rate: int,
    channels: int,
    track: int,
    inf: _Inflight,
    workers: int = 4,
) -> _MasterData:
    """Параллельное декодирование длинных файлов на подтверждённых SSD (в ~3× быстрее)."""
    dur = inf.duration
    seg_dur = dur / workers
    seg_buckets = max(1, inf.total_buckets // workers)
    frame_bytes = 2 * channels

    async def run_segment(idx: int) -> tuple[list[int], list[int] | None, list[int] | None]:
        start_s = seg_dur * idx
        t_args = ["-t", f"{seg_dur:.3f}"] if idx < workers - 1 else []
        args = [
            binaries.ffmpeg(),
            "-hide_banner", "-nostdin", "-loglevel", "error",
            "-ss", f"{start_s:.3f}",
            *t_args,
            "-i", str(source),
            "-vn", "-sn", "-dn",
            "-map", f"0:a:{track}",
            "-ac", str(channels),
            "-ar", str(rate),
            "-f", "s16le",
            "-",
        ]
        proc = await asyncio.create_subprocess_exec(
            *args,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            limit=1024 * 1024,
            creationflags=binaries.CREATE_NO_WINDOW,
            env=binaries.subprocess_env(),
        )
        inf.procs.add(proc)
        assert proc.stdout is not None
        raw = bytearray()
        try:
            while True:
                chunk = await proc.stdout.read(1 << 18)
                if not chunk:
                    break
                raw += chunk
            await proc.wait()
        finally:
            inf.procs.discard(proc)
            if proc.returncode is None:
                with contextlib.suppress(ProcessLookupError, OSError):
                    proc.kill()
                with contextlib.suppress(OSError):
                    await proc.wait()

        rem = len(raw) % frame_bytes
        if rem:
            del raw[-rem:]
        if not raw:
            empty = [0] * seg_buckets
            return (empty, empty[:], empty[:]) if channels == 2 else (empty, None, None)

        samples = array.array("h")
        samples.frombytes(bytes(raw))
        if sys.byteorder == "big":
            samples.byteswap()

        def fold(arr: array.array) -> list[int]:
            n = len(arr)
            if not n:
                return [0] * seg_buckets
            step = max(1, n // seg_buckets)
            vals = [_peak_of_slice(arr, i, min(n, i + step)) for i in range(0, n, step)]
            return _resample_ints(vals, seg_buckets)

        if channels == 2:
            l_vals = fold(samples[0::2])
            r_vals = fold(samples[1::2])
            p_vals = [a if a >= b else b for a, b in zip(l_vals, r_vals)]
            return p_vals, l_vals, r_vals
        return fold(samples), None, None

    parts = await asyncio.gather(*(run_segment(i) for i in range(workers)))
    all_p: list[int] = []
    all_l: list[int] | None = [] if channels == 2 else None
    all_r: list[int] | None = [] if channels == 2 else None
    for p_seg, l_seg, r_seg in parts:
        all_p.extend(p_seg)
        if all_l is not None and all_r is not None and l_seg is not None and r_seg is not None:
            all_l.extend(l_seg)
            all_r.extend(r_seg)
    target = inf.total_buckets
    if channels == 2 and all_l is not None and all_r is not None:
        fin_l = _resample_ints(all_l, target)
        fin_r = _resample_ints(all_r, target)
        fin_p = [a if a >= b else b for a, b in zip(fin_l, fin_r)]
        return _MasterData(dur, True, 2, fin_p, fin_l, fin_r)
    return _MasterData(dur, True, 1, _resample_ints(all_p, target))


async def _build_master(source: Path, track: int, key: str, cache: Path, owner_sid: str) -> _MasterData | None:
    lock = _locks.setdefault(key, asyncio.Lock())
    async with lock:
        cached = _load_master(cache)
        if cached is not None:
            return cached

        fkey = _file_key(source)
        active_ev = _register_file_active(fkey)
        inf: _Inflight | None = None
        try:
            info = await probe(source)
            if not info.has_audio:
                res = _MasterData(info.duration or 0.0, False, 0, [])
                _store_master(cache, res)
                return res

            duration = info.duration or 0.0
            rate = SAMPLE_RATE if duration <= LONG_FILE_SECONDS else SAMPLE_RATE // 2
            audio_streams = info.audio_tracks
            picked_track = track if track < len(audio_streams) else 0
            picked_stream = audio_streams[picked_track] if audio_streams else info.audio
            channels = 2 if (picked_stream and (picked_stream.channels or 1) >= 2) else 1
            total_buckets = _master_buckets_for(duration)

            inf = _Inflight(
                key=key,
                file_key=fkey,
                duration=duration,
                channels=channels,
                total_buckets=total_buckets,
                left=[] if channels == 2 else None,
                right=[] if channels == 2 else None,
            )
            if owner_sid:
                inf.owners.add(owner_sid)
            else:
                inf.owners.add("__shared__")
            _inflight[key] = inf

            use_parallel = (
                duration >= 180.0
                and source.suffix.lower() in _FAST_SEEK_EXTS
                and _is_verified_ssd(source)
            )
            async with _gate:
                if use_parallel:
                    res = await _decode_parallel_ssd(source, rate, channels, picked_track, inf)
                else:
                    res = await _stream_single(source, rate, channels, picked_track, inf)

            _store_master(cache, res)
            inf.done = True
            inf.updated.set()
            return res
        except asyncio.CancelledError:
            if inf is not None:
                _kill_inflight_procs(inf)
                inf.updated.set()
            raise
        except Exception as exc:
            if inf is not None:
                inf.error = str(exc)
                inf.done = True
                inf.updated.set()
            raise
        finally:
            _release_file_active(fkey, active_ev)
            _inflight.pop(key, None)


def _ensure_task(source: Path, track: int, sid: str = "") -> tuple[_MasterData | None, _Inflight | None, asyncio.Task[_MasterData | None] | None]:
    track = max(0, track)
    cache = _master_path(source, track)
    key = str(cache)

    if sid:
        prev = _sid_key.get(sid)
        if prev and prev != key:
            stop_session(sid)

    cached = _load_master(cache)
    if cached is not None:
        return cached, None, None

    task = _tasks.get(key)
    if task is None or task.done():
        if task is not None and task.done() and not task.cancelled():
            exc = task.exception()
            _tasks.pop(key, None)
            if exc is not None:
                raise RuntimeError(str(exc)) from exc
            cached = _load_master(cache)
            if cached is not None:
                return cached, None, None
        task = asyncio.create_task(_build_master(source, track, key, cache, sid))
        _tasks[key] = task
        task.add_done_callback(lambda _t, k=key: _tasks.pop(k, None) if _tasks.get(k) is _t else None)

    if sid:
        _sid_key[sid] = key
        inf = _inflight.get(key)
        if inf is not None:
            inf.owners.add(sid)
    else:
        # Анонимный клиент (например, «Монтаж») помечает задачу несбрасываемой чужим `sid`.
        inf = _inflight.get(key)
        if inf is not None:
            inf.owners.add("__shared__")

    return None, _inflight.get(key), task


async def progress(
    source: Path,
    buckets: int = DEFAULT_BUCKETS,
    raw: bool = False,
    stereo: bool = False,
    track: int = 0,
    sid: str = "",
    wait_ms: int = 260,
) -> dict[str, Any]:
    """Возвращает готовую волну (`ready: True`) или промежуточный срез (`partial: True`).

    На первом запросе ждёт до ``wait_ms`` мс: короткие и средние ролики успевают
    закончиться за один-единственный запрос, а длинные сразу отдают уже
    набежавший левый край волны для живой отрисовки.
    """
    cached, inf, task = _ensure_task(source, track, sid=sid)
    if cached is not None:
        return {"ready": True, **_format_response(cached, buckets, raw, stereo)}

    if task is not None and wait_ms > 0:
        deadline = time.monotonic() + (wait_ms / 1000.0)
        while not task.done():
            rem = deadline - time.monotonic()
            if rem <= 0:
                break
            cur_inf = _inflight.get(str(_master_path(source, max(0, track))))
            if cur_inf is not None and cur_inf.peaks:
                # Если уже есть первые столбики, даём ещё короткий шанс
                # закончиться целиком (для роликов ~200 мс), иначе отдаём partial.
                with contextlib.suppress(asyncio.TimeoutError):
                    await asyncio.wait_for(asyncio.shield(task), timeout=min(rem, 0.12))
                break
            with contextlib.suppress(asyncio.TimeoutError):
                await asyncio.wait_for(asyncio.shield(task), timeout=min(rem, 0.05))

    if task is not None and task.done():
        if task.cancelled():
            return {"ready": False, "partial": False, "canceled": True, "peaks": []}
        res = task.result()
        if res is not None:
            return {"ready": True, **_format_response(res, buckets, raw, stereo)}

    cur_inf = _inflight.get(str(_master_path(source, max(0, track))))
    if cur_inf is not None:
        return _format_partial(cur_inf, buckets, raw, stereo)

    cached = _load_master(_master_path(source, max(0, track)))
    if cached is not None:
        return {"ready": True, **_format_response(cached, buckets, raw, stereo)}
    return {
        "ready": False,
        "partial": True,
        "peaks": [],
        "channels": 1,
        "duration": 0.0,
        "buckets": 0,
        "totalBuckets": buckets,
        "loadedRatio": 0.0,
        "hasAudio": True,
    }


async def peaks(
    source: Path,
    buckets: int = DEFAULT_BUCKETS,
    raw: bool = False,
    stereo: bool = False,
    track: int = 0,
) -> dict[str, object]:
    """Возвращает ``{peaks: [0..1], duration, buckets}`` для файла (полный ответ).

    Совместимый блокирующий интерфейс поверх того же единого мастер-кэша.
    """
    cached, _, task = _ensure_task(source, track, sid="")
    if cached is not None:
        return _format_response(cached, buckets, raw, stereo)
    if task is None:
        return {"peaks": [], "duration": 0.0, "hasAudio": False, "channels": 0, "buckets": 0}
    res = await asyncio.shield(task)
    if res is None:
        return {"peaks": [], "duration": 0.0, "hasAudio": False, "channels": 0, "buckets": 0}
    return _format_response(res, buckets, raw, stereo)


async def _decode(
    source: Path, rate: int, buckets: int, *, normalize: bool = True, track: int = 0
) -> list[float]:
    """Гоняет звук через ffmpeg и сворачивает его в список пиков 0..1.

    Используется также внешними потоками (``streamproxy.py``), где ``source`` —
    HTTP-адрес без локального файла на диске.
    """
    args = [
        binaries.ffmpeg(),
        "-hide_banner", "-nostdin", "-loglevel", "error",
        "-i", str(source),
        "-vn", "-sn", "-dn",
        "-map", f"0:a:{track}",
        "-ac", "1",
        "-ar", str(rate),
        "-f", "s16le",
        "-",
    ]

    process = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
        limit=1024 * 1024,
        creationflags=binaries.CREATE_NO_WINDOW,
        env=binaries.subprocess_env(),
    )
    assert process.stdout is not None

    raw = bytearray()
    while True:
        chunk = await process.stdout.read(1 << 18)
        if not chunk:
            break
        raw += chunk
    await process.wait()

    if len(raw) % 2:
        del raw[-1]

    samples = array.array("h")
    samples.frombytes(bytes(raw))
    if sys.byteorder == "big":
        samples.byteswap()

    total = len(samples)
    if not total:
        return []

    per_bucket = max(total // max(buckets, 1), 1)
    result: list[float] = []
    for start in range(0, total, per_bucket):
        segment = samples[start : start + per_bucket]
        if not segment:
            continue
        peak = max(max(segment), -min(segment))
        result.append(round(peak / 32768, 5))

    if not normalize:
        return result

    loudest = max(result, default=0.0)
    if loudest > 0:
        result = [round(min(value / loudest, 1.0), 4) for value in result]
    return result


#: Ограничиваем параллельные детальные запросы, чтобы быстрый зум не плодил десятки ffmpeg.
_detail_gate = asyncio.Semaphore(4)
#: Компактный кэш недавних детальных участков в памяти (убирает повторные чтения при зуме/прокрутке).
_detail_cache: OrderedDict[tuple[Any, ...], dict[str, Any]] = OrderedDict()
_DETAIL_CACHE_MAX = 96
#: Кэш бинарных PCM-плиток (int16le) в памяти — короткий файл целиком или 8/30-секундные плитки.
_pcm_cache: OrderedDict[tuple[Any, ...], tuple[bytes, int, int, float, float, float]] = OrderedDict()
_PCM_CACHE_MAX = 24


def _pack_signed_channel(
    samples: array.array, columns: int, scale: float = 1.0
) -> tuple[str, list[float]]:
    """Сворачивает знаковые сэмплы int16 в режим ``line`` (живые отсчёты) или ``minmax``."""
    n = len(samples)
    if n == 0:
        return "line", []
    inv = scale / 32768.0
    if n <= int(columns * 2.2):
        return "line", [round(max(-1.0, min(1.0, v * inv)), 4) for v in samples]
    out: list[float] = []
    ratio = n / columns
    for i in range(columns):
        a = int(i * ratio)
        b = max(a + 1, int((i + 1) * ratio))
        seg = samples[a:b]
        if not seg:
            out.append(0.0)
            out.append(0.0)
        else:
            out.append(round(max(-1.0, min(1.0, min(seg) * inv)), 4))
            out.append(round(max(-1.0, min(1.0, max(seg) * inv)), 4))
    return "minmax", out


async def detail(
    source: Path,
    start: float,
    end: float,
    columns: int = 1200,
    stereo: bool = False,
    track: int = 0,
    normalize: bool = False,
) -> dict[str, Any]:
    """Точная знаковая волна для видимого короткого отрезка ``[start, end]``.

    На крупном зуме отдаёт пары ``[min, max]`` по каждому столбцу пикселей, а
    при приближении до отдельных колебаний — настоящие знаковые отсчёты звука
    (``mode: "line"``), с точным позиционированием до миллисекунды.
    """
    t0 = max(0.0, float(start))
    span = max(0.002, min(float(end) - t0, 15.0))
    t1 = t0 + span
    cols = max(64, min(int(columns), 4000))
    trk = max(0, min(int(track), 31))

    if span <= 0.6:
        rate = 44100
    elif span <= 2.5:
        rate = 22050
    elif span <= 8.0:
        rate = 11025
    else:
        rate = 6000

    try:
        st = source.stat()
        sig = f"{source}|{st.st_mtime_ns}|{st.st_size}"
    except OSError:
        sig = str(source)

    cached_master = _load_master(_master_path(source, trk))
    want_stereo = bool(stereo)
    if want_stereo and cached_master is not None and cached_master.channels < 2:
        want_stereo = False

    norm_scale = 1.0
    if normalize and cached_master is not None and cached_master.peaks:
        loudest = max(cached_master.peaks, default=0)
        if loudest > 0:
            norm_scale = min(16.0, 32768.0 / loudest)

    cache_key = (sig, trk, want_stereo, normalize, round(norm_scale, 3), round(t0, 4), round(t1, 4), cols, rate)
    hit = _detail_cache.get(cache_key)
    if hit is not None:
        _detail_cache.move_to_end(cache_key)
        return hit

    # Небольшой предпроход перед `-i` + точный `-ss` после `-i` дают и быстрый
    # прыжок в длинном файле, и точную синхронизацию сэмплов без сдвига кодека.
    pre = min(t0, 0.25)
    fast_seek = max(0.0, t0 - pre)
    ch = 2 if want_stereo else 1

    args = [binaries.ffmpeg(), "-hide_banner", "-nostdin", "-loglevel", "error"]
    if fast_seek > 1e-4:
        args += ["-ss", f"{fast_seek:.6f}"]
    args += ["-i", str(source)]
    if pre > 1e-4:
        args += ["-ss", f"{pre:.6f}"]
    args += [
        "-t", f"{span + 0.015:.6f}",
        "-vn", "-sn", "-dn",
        "-map", f"0:a:{trk}",
        "-ac", str(ch),
        "-ar", str(rate),
        "-f", "s16le",
        "-",
    ]

    async with _detail_gate:
        process = await asyncio.create_subprocess_exec(
            *args,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            limit=4 * 1024 * 1024,
            creationflags=binaries.CREATE_NO_WINDOW,
            env=binaries.subprocess_env(),
        )
        assert process.stdout is not None
        raw = await process.stdout.read()
        await process.wait()

    frame_bytes = 2 * ch
    usable = (len(raw) // frame_bytes) * frame_bytes
    if usable <= 0:
        return {
            "mode": "line",
            "start": t0,
            "end": t1,
            "rate": rate,
            "channels": ch,
            "samples": [],
        }

    pcm = array.array("h")
    pcm.frombytes(raw[:usable])
    if sys.byteorder == "big":
        pcm.byteswap()

    expected = max(1, int(round(span * rate)))
    if ch == 2:
        left_s = pcm[0::2][:expected]
        right_s = pcm[1::2][:expected]
        mode, left_out = _pack_signed_channel(left_s, cols, norm_scale)
        _, right_out = _pack_signed_channel(right_s, cols, norm_scale)
        result: dict[str, Any] = {
            "mode": mode,
            "start": t0,
            "end": t1,
            "rate": rate,
            "channels": 2,
            "left": left_out,
            "right": right_out,
        }
    else:
        mono_s = pcm[:expected]
        mode, mono_out = _pack_signed_channel(mono_s, cols, norm_scale)
        result = {
            "mode": mode,
            "start": t0,
            "end": t1,
            "rate": rate,
            "channels": 1,
            ("samples" if mode == "line" else "minmax"): mono_out,
        }

    _detail_cache[cache_key] = result
    if len(_detail_cache) > _DETAIL_CACHE_MAX:
        _detail_cache.popitem(last=False)
    return result


async def pcm_chunk(
    source: Path,
    start: float,
    duration: float,
    rate: int = 44100,
    stereo: bool = False,
    track: int = 0,
    normalize: bool = False,
) -> tuple[bytes, int, int, float, float, float]:
    """Возвращает бинарный отрезок ``[start, start + duration]`` в формате ``s16le``.

    Используется плиточным движком волны на клиенте: короткие файлы (до 25 с)
    приходят одной плиткой целиком в 44.1 кГц, а длинные — выровненными
    плитками по 8 с (44.1 кГц) или 30 с (8 кГц) с предзагрузкой соседей.
    """
    t0 = max(0.0, float(start))
    req_rate = int(rate)
    if req_rate >= 20000:
        out_rate = 44100
        max_dur = 25.0
    elif req_rate >= 5000:
        out_rate = 8000
        max_dur = 30.0
    else:
        out_rate = 2000
        max_dur = 120.0
    dur = max(0.05, min(float(duration), max_dur))
    trk = max(0, min(int(track), 31))

    try:
        st = source.stat()
        sig = f"{source}|{st.st_mtime_ns}|{st.st_size}"
    except OSError:
        sig = str(source)

    cached_master = _load_master(_master_path(source, trk))
    want_stereo = bool(stereo)
    if want_stereo and cached_master is not None and cached_master.channels < 2:
        want_stereo = False

    ch = 2 if want_stereo else 1
    if cached_master is not None and cached_master.duration > 0 and t0 >= cached_master.duration:
        return b"", out_rate, ch, 1.0, t0, t0

    norm_scale = 1.0
    if normalize and cached_master is not None and cached_master.peaks:
        loudest = max(cached_master.peaks, default=0)
        if loudest > 0:
            norm_scale = min(16.0, 32768.0 / loudest)

    cache_key = (sig, trk, want_stereo, normalize, round(norm_scale, 3), round(t0, 4), round(dur, 4), out_rate)
    hit = _pcm_cache.get(cache_key)
    if hit is not None:
        _pcm_cache.move_to_end(cache_key)
        return hit

    pre = min(t0, 0.25)
    fast_seek = max(0.0, t0 - pre)

    args = [binaries.ffmpeg(), "-hide_banner", "-nostdin", "-loglevel", "error"]
    if fast_seek > 1e-4:
        args += ["-ss", f"{fast_seek:.6f}"]
    args += ["-i", str(source)]
    if pre > 1e-4:
        args += ["-ss", f"{pre:.6f}"]
    args += [
        "-t", f"{dur + 0.02:.6f}",
        "-vn", "-sn", "-dn",
        "-map", f"0:a:{trk}",
        "-ac", str(ch),
        "-ar", str(out_rate),
        "-f", "s16le",
        "-",
    ]

    async with _detail_gate:
        process = await asyncio.create_subprocess_exec(
            *args,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.DEVNULL,
            limit=8 * 1024 * 1024,
            creationflags=binaries.CREATE_NO_WINDOW,
            env=binaries.subprocess_env(),
        )
        assert process.stdout is not None
        raw = await process.stdout.read()
        await process.wait()

    frame_bytes = 2 * ch
    expected_frames = max(1, int(round(dur * out_rate)))
    usable = min(len(raw), expected_frames * frame_bytes)
    usable = (usable // frame_bytes) * frame_bytes
    payload = raw[:usable]
    n_frames = usable // frame_bytes
    actual_end = t0 + (n_frames / out_rate)

    result = (payload, out_rate, ch, norm_scale, t0, actual_end)
    _pcm_cache[cache_key] = result
    if len(_pcm_cache) > _PCM_CACHE_MAX:
        _pcm_cache.popitem(last=False)
    return result
