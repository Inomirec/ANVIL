"""Лента кадров для таймлайна — «Редко» и быстрая черновая подложка перед склейками.

Вместо 20 фиксированных кадров на любой ролик (что на часовом фильме давало
всего 1 кадр на 3 минуты) плотность подбирается по длительности — около
1 кадра каждые 30 секунд (от 8 на коротких роликах до 240 на двухчасовых).

Кадры извлекаются быстрыми прыжками по опорным кадрам (``-noaccurate_seek``)
пачками по 8 штук слева направо и складываются в 2D-сетку (до 48 столбцов,
чтобы не упираться в предел текстур GPU 16384 px). После каждой пачки
обновляется промежуточный спрайт, поэтому лента плавно заполняется слева
направо уже с первой секунды — как в «Обработке», так и в «Монтаже».
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import os
import shutil
from dataclasses import dataclass, field
from pathlib import Path

from ..paths import data_dir
from . import binaries, waveform
from .probe import probe

#: Высота одного кадра в спрайте. Ширина считается по пропорциям исходника.
TILE_HEIGHT = 72
SMALL_HEIGHT = 36

#: Сколько кадров по умолчанию (при явном `frames > 0`); `0` = авто по длине.
DEFAULT_FRAMES = 0
MAX_FRAMES = 240

#: Кадров в ряду 2D-сетки: 48 × 128 = 6144 px — безопасно для любых GPU.
COLUMNS = 48

#: Сколько кадров извлекаем за один короткий запуск ffmpeg (~0.7–0.85 с на пачку).
BATCH_SIZE = 8

#: Версия формата кэша (2D-сетка + авто-плотность раз в ~30 с).
VERSION = "v3"

_locks: dict[str, asyncio.Lock] = {}
_inflight: dict[str, "_Inflight"] = {}
_tasks: dict[str, "asyncio.Task[Filmstrip | None]"] = {}
_empty: set[str] = set()
#: Активные сборки черновой ленты по файлу — `scenes` уступает им диск, чтобы
#: сначала заполнялась черновая дорожка целиком, а поверх неё шли склейки.
_active_by_file: dict[str, list[asyncio.Event]] = {}


def target_frames(duration: float) -> int:
    """Разумное число кадров по длительности ролика:
    - <= 30 с: каждые ~2 с (8..16 кадров);
    - 30 с .. 5 мин: каждые ~10 с (16..30 кадров);
    - 5+ мин: 1 кадр каждые ~30 секунд (30..240 кадров).
    """
    if duration <= 30:
        return max(8, min(16, int(round(duration / 2.0))))
    if duration <= 300:
        return max(16, min(30, int(round(duration / 10.0))))
    return max(30, min(MAX_FRAMES, int(round(duration / 30.0))))


@dataclass(slots=True)
class Filmstrip:
    path: Path
    frames: int
    tile_width: int
    tile_height: int
    columns: int
    duration: float = 0.0
    times: list[float] = field(default_factory=list)

    def as_json(self) -> dict:
        return {
            "frames": self.frames,
            "tileWidth": self.tile_width,
            "tileHeight": self.tile_height,
            "columns": self.columns,
            "fps": 0,
            "duration": self.duration,
            "times": self.times,
            "cuts": [],
        }


@dataclass
class _Inflight:
    """Промежуточное состояние поэтапной сборки редкой/черновой ленты."""

    tile_width: int
    tile_height: int
    columns: int
    duration: float
    step: float
    partial_sprite: Path
    times: list[float] = field(default_factory=list)
    version: int = 0
    error: str | None = None


def cache_dir() -> Path:
    return data_dir() / "filmstrips"


def _file_key(source: Path) -> str:
    try:
        return str(source.resolve()).lower()
    except OSError:
        return str(source).lower()


def _register_active(fkey: str) -> asyncio.Event:
    ev = asyncio.Event()
    _active_by_file.setdefault(fkey, []).append(ev)
    return ev


def _release_active(fkey: str, ev: asyncio.Event) -> None:
    ev.set()
    lst = _active_by_file.get(fkey)
    if not lst:
        return
    with contextlib.suppress(ValueError):
        lst.remove(ev)
    if not lst:
        _active_by_file.pop(fkey, None)


def is_active(source: Path) -> bool:
    events = _active_by_file.get(_file_key(source))
    return bool(events and any(not ev.is_set() for ev in events))


async def yield_to_active(source: Path, timeout: float = 10.0) -> None:
    """Уступает диск и процессор активной черновой/редкой ленте этого файла."""
    events = list(_active_by_file.get(_file_key(source)) or ())
    pending = [ev for ev in events if not ev.is_set()]
    if not pending:
        return
    with contextlib.suppress(asyncio.TimeoutError):
        await asyncio.wait_for(
            asyncio.gather(*(ev.wait() for ev in pending)),
            timeout=timeout,
        )


def _norm_height(height: int) -> int:
    return SMALL_HEIGHT if height < 54 else TILE_HEIGHT


def _norm_frames(frames: int) -> int:
    if frames <= 0:
        return 0
    return max(4, min(frames, MAX_FRAMES))


def _cache_path(source: Path, frames: int = DEFAULT_FRAMES, height: int = TILE_HEIGHT) -> Path:
    nf = _norm_frames(frames)
    nh = _norm_height(height)
    try:
        stat = source.stat()
        signature = f"{source}|{stat.st_mtime_ns}|{stat.st_size}|{nf}|{nh}|{VERSION}"
    except OSError:
        signature = f"{source}|{nf}|{nh}|{VERSION}"
    return cache_dir() / f"{hashlib.sha1(signature.encode('utf-8')).hexdigest()}.jpg"


def _meta_path(sprite: Path) -> Path:
    return sprite.with_suffix(".json")


def _load(sprite: Path) -> Filmstrip | None:
    meta = _meta_path(sprite)
    if not sprite.exists() or not meta.exists():
        return None
    try:
        data = json.loads(meta.read_text("utf-8"))
        times = [float(v) for v in (data.get("times") or [])]
        frames = int(data.get("frames") or len(times))
        if frames <= 0:
            return None
        return Filmstrip(
            path=sprite,
            frames=frames,
            tile_width=int(data["tileWidth"]),
            tile_height=int(data["tileHeight"]),
            columns=int(data.get("columns") or min(COLUMNS, frames)),
            duration=float(data.get("duration") or 0.0),
            times=times,
        )
    except (OSError, ValueError, KeyError, TypeError):
        return None


def cached(source: Path, frames: int = DEFAULT_FRAMES, height: int = TILE_HEIGHT) -> Filmstrip | None:
    return _load(_cache_path(source, frames, height))


def partial_sprite(source: Path, frames: int = DEFAULT_FRAMES, height: int = TILE_HEIGHT) -> Path | None:
    sprite = _cache_path(source, frames, height)
    if sprite.exists():
        return sprite
    inf = _inflight.get(str(sprite))
    if inf and inf.partial_sprite.exists():
        return inf.partial_sprite
    return None


def start_or_status(
    source: Path, frames: int = DEFAULT_FRAMES, height: int = TILE_HEIGHT
) -> tuple[Filmstrip | None, _Inflight | None, bool]:
    """Возвращает `(готовая, прогресс, пусто)`: запускает поэтапную сборку в фоне."""
    nf = _norm_frames(frames)
    nh = _norm_height(height)
    sprite = _cache_path(source, nf, nh)
    ready = _load(sprite)
    if ready:
        return ready, None, False

    key = str(sprite)
    if key in _empty:
        return None, None, True

    task = _tasks.get(key)
    if task is None or task.done():
        if task is not None and task.done() and not task.cancelled():
            exc = task.exception()
            _tasks.pop(key, None)
            if exc is not None:
                inf = _inflight.pop(key, None)
                if inf is not None:
                    inf.error = str(exc)
                    return None, inf, False
                raise RuntimeError(str(exc)) from exc
            ready = _load(sprite)
            if ready:
                return ready, None, False
            return None, None, True
        task = asyncio.create_task(build(source, nf, nh))
        _tasks[key] = task
        task.add_done_callback(lambda _t, k=key: _tasks.pop(k, None) if _tasks.get(k) is _t else None)

    return None, _inflight.get(key), False


async def _tile_frames(work: Path, count: int, dest: Path, quality: int = 4) -> int:
    """Склеивает первые `count` кадров `f%05d.jpg` в 2D-сетку (до `COLUMNS` в ряд)."""
    if count <= 0:
        return 0
    cols = min(COLUMNS, count)
    rows = (count + COLUMNS - 1) // COLUMNS
    tmp = dest.with_name(f".{dest.stem}.{os.getpid()}.tmp.jpg")
    proc = await asyncio.create_subprocess_exec(
        binaries.ffmpeg(),
        "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
        "-framerate", "1",
        "-i", str(work / "f%05d.jpg"),
        "-vf", f"trim=end_frame={count},tile={cols}x{rows}:padding=0:margin=0",
        "-frames:v", "1",
        "-q:v", str(quality),
        str(tmp),
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.PIPE,
        creationflags=binaries.CREATE_NO_WINDOW,
        env=binaries.subprocess_env(),
    )
    await proc.communicate()
    if proc.returncode != 0 or not tmp.exists():
        with contextlib.suppress(OSError):
            tmp.unlink(missing_ok=True)
        return 0
    os.replace(tmp, dest)
    return cols


async def _extract_batch(
    source: Path,
    timestamps: list[float],
    start_number: int,
    tile_width: int,
    tile_height: int,
    work: Path,
    is_mp4: bool,
) -> int:
    """Извлекает одну пачку из `len(timestamps)` опорных кадров в `work/f%05d.jpg`."""
    n = len(timestamps)
    if n <= 0:
        return 0
    probe_args = ["-analyzeduration", "0", "-probesize", "32768"] if is_mp4 else []
    args = [binaries.ffmpeg(), "-hide_banner", "-nostdin", "-loglevel", "error", "-y"]
    branches: list[str] = []
    inputs: list[str] = []
    for idx, at in enumerate(timestamps):
        args += ["-noaccurate_seek", *probe_args, "-ss", f"{at:.3f}", "-i", str(source)]
        branches.append(
            f"[{idx}:v]trim=end_frame=1,setpts=PTS-STARTPTS,"
            f"scale={tile_width}:{tile_height}:flags=fast_bilinear,setsar=1,format=yuv420p[f{idx}]"
        )
        inputs.append(f"[f{idx}]")
    if n == 1:
        filter_complex = branches[0].replace("[f0]", "[out]")
    else:
        filter_complex = ";".join(branches) + ";" + "".join(inputs) + f"concat=n={n}:v=1:a=0[out]"
    args += [
        "-an", "-sn", "-dn",
        "-filter_complex", filter_complex,
        "-map", "[out]",
        "-fps_mode", "passthrough",
        "-start_number", str(start_number),
        "-q:v", "4",
        str(work / "f%05d.jpg"),
    ]
    proc = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.PIPE,
        creationflags=binaries.CREATE_NO_WINDOW,
        env=binaries.subprocess_env(),
    )
    await proc.communicate()
    if proc.returncode != 0:
        return 0
    written = 0
    for i in range(n):
        if (work / f"f{start_number + i:05d}.jpg").exists():
            written += 1
        else:
            break
    return written


async def build(
    source: Path, frames: int = DEFAULT_FRAMES, height: int = TILE_HEIGHT
) -> Filmstrip | None:
    """Готовит (или достаёт из кэша) 2D-ленту кадров для видеофайла."""
    nf = _norm_frames(frames)
    nh = _norm_height(height)
    sprite = _cache_path(source, nf, nh)
    ready = _load(sprite)
    if ready:
        return ready

    key = str(sprite)
    lock = _locks.setdefault(key, asyncio.Lock())
    fkey = _file_key(source)
    active_ev = _register_active(fkey)
    try:
        return await _build_locked(source, nf, nh, sprite, key, lock)
    finally:
        _release_active(fkey, active_ev)


async def _build_locked(
    source: Path,
    frames: int,
    height: int,
    sprite: Path,
    key: str,
    lock: asyncio.Lock,
) -> Filmstrip | None:
    async with lock:
        ready = _load(sprite)
        if ready:
            return ready

        info = await probe(source)
        video = info.video
        if not video or not video.width or not video.height or not info.duration:
            _empty.add(key)
            return None

        duration = info.duration
        count = frames if frames > 0 else target_frames(duration)
        aspect = video.width / video.height
        tile_width = max(2, int(round(height * aspect / 2)) * 2)
        step = duration / max(1, count)
        max_seek = max(0.0, duration - 0.5)
        timestamps = [min(max_seek, i * step) for i in range(count)]

        sprite.parent.mkdir(parents=True, exist_ok=True)
        work = cache_dir() / f"{sprite.stem}-frames"
        partial = cache_dir() / f"{sprite.stem}.partial.jpg"
        shutil.rmtree(work, ignore_errors=True)
        work.mkdir(parents=True, exist_ok=True)

        inflight = _Inflight(
            tile_width=tile_width,
            tile_height=height,
            columns=min(COLUMNS, count),
            duration=duration,
            step=step,
            partial_sprite=partial,
        )
        _inflight[key] = inflight

        try:
            # Коротко уступаем диск активному расчёту звуковой волны этого файла.
            await waveform.yield_to_active(source, timeout=3.5)

            built_count = 0
            built_times: list[float] = []
            is_mp4 = source.suffix.lower() in {".mp4", ".m4v", ".mov"}

            # Для роликов длиннее 30 с выдёргиваем опорные кадры пачками по 8 шт:
            # первая пачка появляется через ~0.7–0.85 с, остальные плавно бегут
            # слева направо без нагрузки на CPU и память.
            if duration > 30:
                for offset in range(0, count, BATCH_SIZE):
                    batch_ts = timestamps[offset : offset + BATCH_SIZE]
                    got = await _extract_batch(
                        source, batch_ts, built_count + 1, tile_width, height, work, is_mp4
                    )
                    if got <= 0:
                        if built_count == 0:
                            break
                        continue
                    built_times.extend(batch_ts[:got])
                    built_count += got
                    # Не дёргаем промежуточный спрайт на самом последнем шаге — сразу соберём финал.
                    if offset + BATCH_SIZE < count:
                        cols = await _tile_frames(work, built_count, partial, quality=5)
                        if cols > 0:
                            inflight.columns = cols
                            inflight.times = list(built_times)
                            inflight.version += 1

            # Короткие ролики (<= 30 с) или контейнеры, где прыжки не сработали:
            # быстрый единый проход по fps.
            if built_count == 0:
                rate = count / duration
                quick = ["-skip_frame", "nokey"] if duration > 120 else []
                proc = await asyncio.create_subprocess_exec(
                    binaries.ffmpeg(),
                    "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
                    *quick,
                    "-i", str(source),
                    "-an", "-sn", "-dn",
                    "-vf", f"fps={rate:.6f},scale={tile_width}:{height}:flags=fast_bilinear,setsar=1",
                    "-frames:v", str(count),
                    "-q:v", "4",
                    str(work / "f%05d.jpg"),
                    stdout=asyncio.subprocess.DEVNULL,
                    stderr=asyncio.subprocess.PIPE,
                    creationflags=binaries.CREATE_NO_WINDOW,
                    env=binaries.subprocess_env(),
                )
                await proc.communicate()
                written = len(list(work.glob("f*.jpg")))
                if written > 0:
                    built_count = written
                    built_times = [min(duration, (i * duration) / written) for i in range(written)]

            if built_count <= 0:
                _empty.add(key)
                return None

            cols = await _tile_frames(work, built_count, sprite, quality=4)
            if not sprite.exists() or cols <= 0:
                return None

            result = Filmstrip(
                path=sprite,
                frames=built_count,
                tile_width=tile_width,
                tile_height=height,
                columns=cols,
                duration=duration,
                times=built_times,
            )
            _meta_path(sprite).write_text(json.dumps(result.as_json()), encoding="utf-8")
            return result
        finally:
            _inflight.pop(key, None)
            with contextlib.suppress(OSError):
                partial.unlink(missing_ok=True)
            shutil.rmtree(work, ignore_errors=True)
