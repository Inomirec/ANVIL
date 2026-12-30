"""Лента кадров для таймлайна — как дорожка видео в монтажных программах.

Кадры собираются в одну «простыню» (спрайт): ffmpeg вытаскивает нужное
количество кадров и клеит их в ряд одной картинкой. Так браузер грузит один
файл вместо сорока запросов, а фронтенд показывает нужный кадр, сдвигая фон.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
from dataclasses import dataclass
from pathlib import Path

from ..paths import data_dir
from . import binaries, waveform
from .probe import probe

#: Высота одного кадра в спрайте. Ширина считается по пропорциям исходника.
TILE_HEIGHT = 72

#: Сколько кадров вытаскивать. Больше — подробнее лента, но дольше и тяжелее.
DEFAULT_FRAMES = 32
MAX_FRAMES = 80

_locks: dict[str, asyncio.Lock] = {}
#: Активные сборки черновой ленты по файлу — `scenes` уступает им диск, чтобы
#: сначала заполнялась черновая дорожка целиком, а поверх неё шли склейки.
_active_by_file: dict[str, list[asyncio.Event]] = {}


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


async def yield_to_active(source: Path, timeout: float = 5.0) -> None:
    """Уступает диск и процессор активной черновой ленте этого файла."""
    events = list(_active_by_file.get(_file_key(source)) or ())
    pending = [ev for ev in events if not ev.is_set()]
    if not pending:
        return
    with contextlib.suppress(asyncio.TimeoutError):
        await asyncio.wait_for(
            asyncio.gather(*(ev.wait() for ev in pending)),
            timeout=timeout,
        )


@dataclass(slots=True)
class Filmstrip:
    path: Path
    frames: int
    tile_width: int
    tile_height: int
    duration: float = 0.0


def cache_dir() -> Path:
    return data_dir() / "filmstrips"


def _cache_path(source: Path, frames: int, height: int = TILE_HEIGHT) -> Path:
    try:
        stat = source.stat()
        signature = f"{source}|{stat.st_mtime_ns}|{stat.st_size}|{frames}|{height}|v2"
    except OSError:
        signature = f"{source}|{frames}|{height}|v2"
    return cache_dir() / f"{hashlib.sha1(signature.encode('utf-8')).hexdigest()}.jpg"


def _meta_path(sprite: Path) -> Path:
    return sprite.with_suffix(".txt")


async def build(source: Path, frames: int = DEFAULT_FRAMES, height: int = TILE_HEIGHT) -> Filmstrip | None:
    """Готовит (или достаёт из кэша) ленту кадров для видеофайла.

    ``height`` — высота кадра: 36 для «Низкого качества», 72 — обычная.
    """
    frames = max(4, min(frames, MAX_FRAMES))
    height = 36 if height < 54 else TILE_HEIGHT
    sprite = _cache_path(source, frames, height)
    meta = _meta_path(sprite)

    if sprite.exists() and meta.exists():
        stored = _read_meta(meta)
        if stored:
            return Filmstrip(sprite, *stored)

    lock = _locks.setdefault(str(sprite), asyncio.Lock())
    fkey = _file_key(source)
    active_ev = _register_active(fkey)
    try:
        return await _build_locked(source, frames, height, sprite, meta, lock)
    finally:
        _release_active(fkey, active_ev)


async def _build_locked(
    source: Path,
    frames: int,
    height: int,
    sprite: Path,
    meta: Path,
    lock: asyncio.Lock,
) -> Filmstrip | None:
    async with lock:
        if sprite.exists() and meta.exists():
            stored = _read_meta(meta)
            if stored:
                return Filmstrip(sprite, *stored)

        info = await probe(source)
        video = info.video
        if not video or not video.width or not video.height or not info.duration:
            return None

        aspect = video.width / video.height
        tile_width = max(2, int(round(height * aspect / 2)) * 2)

        sprite.parent.mkdir(parents=True, exist_ok=True)

        # Коротко уступаем диск активному расчёту звуковой волны этого же файла,
        # чтобы 20 прыжков черновой ленты не сбивали чтение звука на HDD.
        await waveform.yield_to_active(source, timeout=3.5)

        # Для роликов длиннее 30 с прыгаем прямо к ближайшим опорным кадрам
        # через -noaccurate_seek -ss перед -i: для черновой ленты из 20 кадров
        # это вдвое быстрее (на 3.2 ГБ HEVC ~1.9 с вместо ~3.6 с), и сразу
        # заполняет всю дорожку перед стартом подробного поиска склеек.
        built = False
        if info.duration > 30 and frames <= 32:
            is_mp4 = source.suffix.lower() in {".mp4", ".m4v", ".mov"}
            probe_args = ["-analyzeduration", "0", "-probesize", "32768"] if is_mp4 else []
            max_seek = max(0.0, info.duration - 0.5)
            fast_args = [binaries.ffmpeg(), "-hide_banner", "-nostdin", "-loglevel", "error", "-y"]
            branches: list[str] = []
            inputs: list[str] = []
            for idx in range(frames):
                at = min(max_seek, (idx * info.duration) / frames)
                fast_args += ["-noaccurate_seek", *probe_args, "-ss", f"{at:.3f}", "-i", str(source)]
                branches.append(
                    f"[{idx}:v]trim=end_frame=1,setpts=PTS-STARTPTS,"
                    f"scale={tile_width}:{height}:flags=fast_bilinear,setsar=1,format=yuv420p[f{idx}]"
                )
                inputs.append(f"[f{idx}]")
            filter_complex = (
                ";".join(branches)
                + ";"
                + "".join(inputs)
                + f"concat=n={frames}:v=1:a=0,tile={frames}x1:padding=0:margin=0[out]"
            )
            fast_args += [
                "-an", "-sn", "-dn",
                "-filter_complex", filter_complex,
                "-map", "[out]",
                "-frames:v", "1",
                "-q:v", "4",
                str(sprite),
            ]
            fast_proc = await asyncio.create_subprocess_exec(
                *fast_args,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.PIPE,
                creationflags=binaries.CREATE_NO_WINDOW,
                env=binaries.subprocess_env(),
            )
            await fast_proc.communicate()
            built = fast_proc.returncode == 0 and sprite.exists() and sprite.stat().st_size > 0

        if not built:
            # Раскладываем кадры равномерно по всей длительности.
            rate = frames / info.duration
            quick = ["-skip_frame", "nokey"] if info.duration > 120 else []
            args = [
                binaries.ffmpeg(),
                "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
                *quick,
                "-i", str(source),
                "-an", "-sn",
                "-vf",
                f"fps={rate:.6f},scale={tile_width}:{height}:flags=fast_bilinear,"
                f"tile={frames}x1:padding=0:margin=0",
                "-frames:v", "1",
                "-q:v", "4",
                str(sprite),
            ]

            process = await asyncio.create_subprocess_exec(
                *args,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.PIPE,
                creationflags=binaries.BACKGROUND,
                env=binaries.subprocess_env(),
            )
            _, err = await process.communicate()

            if process.returncode != 0 or not sprite.exists():
                # Очень короткие ролики не набирают нужное число кадров для tile —
                # пробуем ещё раз с тем количеством, которое реально помещается.
                message = err.decode("utf-8", "replace")[:200]
                if frames > 8:
                    return await build(source, frames // 2, height)
                raise RuntimeError(message or "ffmpeg не смог собрать ленту кадров")

        meta.write_text(f"{frames} {tile_width} {height} {info.duration}", encoding="utf-8")
        return Filmstrip(sprite, frames, tile_width, height, info.duration)


def _read_meta(meta: Path) -> tuple[int, int, int, float] | None:
    # Прежние записи без длины ролика — как будто их нет: лента соберётся
    # заново, уже с длиной.
    try:
        parts = meta.read_text("utf-8").split()
        return int(parts[0]), int(parts[1]), int(parts[2]), float(parts[3])
    except (OSError, ValueError, IndexError):
        return None
