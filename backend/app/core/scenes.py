"""Смены сцен в ролике и кадры для ленты на таймлайне.

Равномерная лента кадров (``filmstrip``) не знает, где в ролике склейки:
плитка показывает случайный кадр своего отрезка, и по ленте не понять, где
кончается одна сцена и начинается другая. Здесь ролик читается один раз в
малом размере, и ffmpeg сам отмечает кадры, сильно непохожие на предыдущий
(``scene``), — это и есть склейки. Заодно берётся кадр каждые несколько
секунд, чтобы длинной сцене было что показать внутри.

Кадры складываются в одну картинку-сетку (как у ленты кадров), рядом лежит
список: время каждого кадра и склейка ли это.
"""

from __future__ import annotations

import asyncio
import hashlib
import json
import os
import re
import shutil
import time
from dataclasses import dataclass, field
from pathlib import Path

from ..paths import data_dir
from . import binaries, filmstrip, waveform
from .probe import probe

#: Высота кадра в сетке; ширина — по форме ролика.
TILE_HEIGHT = 72
#: Крупные кадры — для растянутой дорожки в монтаже (вдвое выше обычных).
LARGE_HEIGHT = 144

#: Кадров в ряду сетки: 48 × 128 = 6144 px для обычных (40 × 256 = 10240 px
#: для крупных) — уверенно укладывается в предел текстур WebView2/GPU (16384 px).
COLUMNS = 48
LARGE_COLUMNS = 40

#: Единый предел кадров для всех режимов качества и размеров дорожки:
#: «Низкое качество» экономит память и диск за счёт меньшего разрешения плиток
#: (36 px вместо 72 px — в 4 раза меньше пикселей), а не за счёт потери склеек.
MAX_FRAMES = 4000

#: Мелкие кадры — «Низкое качество» в настройках: вдвое ниже дорожки,
#: заметно мягче и в 4 раза легче по памяти, но с теми же склейками.
SMALL_HEIGHT = 36

#: Размеры кадров по имени: высота плитки и единый предел кадров.
SIZES = {
    "small": (SMALL_HEIGHT, MAX_FRAMES),
    "normal": (TILE_HEIGHT, MAX_FRAMES),
    "large": (LARGE_HEIGHT, MAX_FRAMES),
}

#: Насколько кадр должен отличаться от предыдущего, чтобы считаться склейкой.
THRESHOLD = 0.3

#: Склейки ближе этого друг к другу — вспышки, а не сцены.
MIN_SCENE = 0.2

#: Метка версии в имени кэша: единый лимит кадров 4000 — старые ответы не берём.
VERSION = "v4"

#: Поиск читает ролик целиком — несколько сразу загрузили бы машину.
_gate = asyncio.Semaphore(2)
_locks: dict[str, asyncio.Lock] = {}

_SHOWINFO = re.compile(r"pts_time:\s*([0-9.eE+-]+)")
_SCORE = re.compile(r"lavfi\.scene_score=([0-9.eE+-]+)")


@dataclass(slots=True)
class Scenes:
    sprite: Path
    tile_width: int
    tile_height: int
    columns: int
    fps: float
    #: Время каждого кадра сетки, по порядку.
    times: list[float] = field(default_factory=list)
    #: Номера кадров сетки, с которых начинается новая сцена.
    cuts: list[int] = field(default_factory=list)

    def as_json(self) -> dict:
        return {
            "tileWidth": self.tile_width,
            "tileHeight": self.tile_height,
            "columns": self.columns,
            "fps": self.fps,
            "times": self.times,
            "cuts": self.cuts,
        }


@dataclass
class _Inflight:
    """Промежуточное состояние сборки ленты кадров: отдаёт уже готовые
    кадры слева направо, пока ffmpeg продолжает читать ролик."""

    tile_width: int
    tile_height: int
    columns: int
    fps: float
    duration: float
    partial_sprite: Path
    times: list[float] = field(default_factory=list)
    cuts: list[int] = field(default_factory=list)
    version: int = 0
    error: str | None = None


_inflight: dict[str, _Inflight] = {}
_tasks: dict[str, asyncio.Task[Scenes | None]] = {}
_empty: set[str] = set()


def cache_dir() -> Path:
    return data_dir() / "scenes"


def _key(source: Path, height: int = TILE_HEIGHT) -> str:
    try:
        stat = source.stat()
        signature = f"{source}|{stat.st_mtime_ns}|{stat.st_size}|{VERSION}|{height}"
    except OSError:
        signature = f"{source}|{VERSION}|{height}"
    return hashlib.sha1(signature.encode("utf-8")).hexdigest()


def _load(sprite: Path) -> Scenes | None:
    meta = sprite.with_suffix(".json")
    if not sprite.exists() or not meta.exists():
        return None
    try:
        data = json.loads(meta.read_text("utf-8"))
        return Scenes(
            sprite,
            int(data["tileWidth"]),
            int(data["tileHeight"]),
            int(data["columns"]),
            float(data["fps"]),
            [float(value) for value in data["times"]],
            [int(value) for value in data["cuts"]],
        )
    except (OSError, ValueError, KeyError, TypeError):
        return None


def cached(source: Path, height: int = TILE_HEIGHT) -> Scenes | None:
    """Готовый ответ, если он уже есть, — без чтения ролика."""
    return _load(cache_dir() / f"{_key(source, height)}.jpg")


def partial_sprite(source: Path, size: str = "normal") -> Path | None:
    """Путь к промежуточному (или уже готовому) спрайту кадров."""
    tile_height, _ = SIZES.get(size, SIZES["normal"])
    sprite = cache_dir() / f"{_key(source, tile_height)}.jpg"
    if sprite.exists():
        return sprite
    inf = _inflight.get(str(sprite))
    if inf and inf.partial_sprite.exists():
        return inf.partial_sprite
    return None


def start_or_status(source: Path, size: str = "normal") -> tuple[Scenes | None, _Inflight | None, bool]:
    """Возвращает `(готовые, прогресс, пусто)`: запускает сборку в фоне, если ещё не идёт."""
    tile_height, _ = SIZES.get(size, SIZES["normal"])
    sprite = cache_dir() / f"{_key(source, tile_height)}.jpg"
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
        task = asyncio.create_task(build(source, size))
        _tasks[key] = task
        task.add_done_callback(lambda _t, k=key: _tasks.pop(k, None) if _tasks.get(k) is _t else None)

    return None, _inflight.get(key), False


async def _tile_frames(work: Path, count: int, wide: int, dest: Path, quality: int = 4) -> int:
    """Склеивает первые `count` кадров `f%05d.jpg` в одну сетку JPEG через ffmpeg.
    Пишет во временный файл и атомарно заменяет `dest`. Возвращает число столбцов."""
    if count <= 0:
        return 0
    cols = min(wide, count)
    rows = (count + wide - 1) // wide
    tmp = dest.with_name(dest.stem + ".tmp.jpg")
    process = await asyncio.create_subprocess_exec(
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
        creationflags=binaries.BACKGROUND,
        env=binaries.subprocess_env(),
    )
    _, err = await process.communicate()
    if process.returncode != 0 or not tmp.exists():
        try:
            tmp.unlink(missing_ok=True)
        except OSError:
            pass
        return 0
    os.replace(tmp, dest)
    return cols


async def build(source: Path, size: str = "normal") -> Scenes | None:
    """Находит склейки и собирает сетку кадров (или берёт из кэша).

    ``size`` — ``small``, ``normal`` или ``large`` (`SIZES`): мелкие для
    «Низкого качества», крупные — для растянутой дорожки.
    """
    tile_height, limit = SIZES.get(size, SIZES["normal"])
    large = size == "large"
    sprite = cache_dir() / f"{_key(source, tile_height)}.jpg"
    ready = _load(sprite)
    if ready:
        return ready

    key = str(sprite)
    lock = _locks.setdefault(key, asyncio.Lock())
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
        fps = video.fps or 25.0

        tile_width = max(2, int(round(tile_height * video.width / video.height / 2)) * 2)
        # Кадр внутри сцены — каждые несколько секунд, одинаково для всех размеров.
        step = min(10.0, max(0.5, duration / 200))
        # Склейки — не чаще, чем позволяет предел кадров на весь ролик. Без
        # этого у длинного ролика с частыми склейками кадры кончались раньше
        # конца файла, и дальше дорожка тянула последний кадр.
        gap = max(MIN_SCENE, duration / (limit * 0.85))
        wide = LARGE_COLUMNS if large else COLUMNS

        work = cache_dir() / f"{sprite.stem}-frames"
        partial = cache_dir() / f"{sprite.stem}.partial.jpg"
        shutil.rmtree(work, ignore_errors=True)
        work.mkdir(parents=True, exist_ok=True)
        inflight = _Inflight(
            tile_width=tile_width,
            tile_height=tile_height,
            columns=wide,
            fps=fps,
            duration=duration,
            partial_sprite=partial,
        )
        _inflight[key] = inflight

        try:
            chain = (
                f"scale={tile_width}:{tile_height}:flags=fast_bilinear,"
                f"select='eq(n\\,0)+gt(scene\\,{THRESHOLD})*gte(t-prev_selected_t\\,{gap:.3f})"
                f"+gte(t-prev_selected_t\\,{step:.3f})',"
                "metadata=print:key=lavfi.scene_score,showinfo"
            )
            times: list[float] = []
            scores: list[float] = []
            cuts: list[int] = []
            last_cut = 0.0
            pending = 0.0
            tail_lines: list[str] = []
            last_flush = time.monotonic()
            last_flushed_count = 0

            async def flush_partial() -> None:
                nonlocal last_flush, last_flushed_count
                if len(times) <= last_flushed_count:
                    return
                # Берём на 1 кадр меньше самого свежего, пока ffmpeg пишет в него,
                # и проверяем, что файл уже лежит на диске.
                safe_count = max(1, len(times) - 1) if len(times) > 1 else 1
                while safe_count > last_flushed_count and not (work / f"f{safe_count:05d}.jpg").exists():
                    safe_count -= 1
                if safe_count <= last_flushed_count:
                    return
                cols = await _tile_frames(work, safe_count, wide, partial, quality=6)
                if cols > 0:
                    inflight.columns = cols
                    inflight.times = times[:safe_count]
                    inflight.cuts = [c for c in cuts if c < safe_count]
                    inflight.version += 1
                    last_flushed_count = safe_count
                    last_flush = time.monotonic()

            # Чёткий порядок загрузки на одном файле:
            # 1) звуковая волна → 2) черновая лента кадров → 3) подробные склейки.
            # Так процессы не дерутся за диск, а склейки всегда ложатся поверх
            # уже готовой черновой ленты.
            await waveform.yield_to_active(source, timeout=3.5)
            if duration > 30 and not filmstrip.is_active(source):
                # На фронтенде черновая лента стартует с паузой 150 мс (чтобы не
                # дёргаться на уже кэшированных склейках) — даём ей дойти.
                await asyncio.sleep(0.22)
            await filmstrip.yield_to_active(source, timeout=10.0)

            # У длинных роликов (10+ минут) пропускаем промежуточные B-кадры:
            # это чисто процессорная оптимизация (видеокарта не нужна), ускоряет
            # разбор 60 FPS HEVC более чем вдвое при почти тех же склейках.
            skip_args = ["-skip_frame", "bidir"] if duration > 600 else []

            async with _gate:
                process = await asyncio.create_subprocess_exec(
                    binaries.ffmpeg(),
                    "-hide_banner", "-nostdin", "-loglevel", "info", "-y",
                    *skip_args,
                    "-i", str(source),
                    "-an", "-sn", "-dn",
                    "-vf", chain,
                    "-fps_mode", "passthrough",
                    "-frames:v", str(limit),
                    "-q:v", "4",
                    str(work / "f%05d.jpg"),
                    stdout=asyncio.subprocess.DEVNULL,
                    stderr=asyncio.subprocess.PIPE,
                    creationflags=binaries.BACKGROUND,
                    env=binaries.subprocess_env(),
                )
                assert process.stderr is not None
                while True:
                    raw = await process.stderr.readline()
                    if not raw:
                        break
                    line = raw.decode("utf-8", "replace").strip()
                    if not line:
                        continue
                    tail_lines.append(line)
                    if len(tail_lines) > 12:
                        tail_lines.pop(0)

                    score = _SCORE.search(line)
                    if score:
                        pending = float(score.group(1))
                        continue
                    if "Parsed_showinfo" in line and " n:" in line:
                        moment = _SHOWINFO.search(line)
                        if moment:
                            t = float(moment.group(1))
                            idx = len(times)
                            times.append(t)
                            scores.append(pending)
                            if idx == 0:
                                last_cut = t
                            elif pending > THRESHOLD and t - last_cut >= MIN_SCENE:
                                cuts.append(idx)
                                last_cut = t
                            pending = 0.0

                            now = time.monotonic()
                            # Первую пачку отдаём сразу, дальше спокойно раз в ~2 с,
                            # чтобы лента по склейкам плавно наползала поверх черновой.
                            if (
                                (last_flushed_count == 0 and len(times) >= 4)
                                or (now - last_flush >= 2.0 and len(times) - last_flushed_count >= 4)
                            ):
                                await flush_partial()

                code = await process.wait()

            if code != 0:
                msg = tail_lines[-1] if tail_lines else "ffmpeg не смог прочитать ролик"
                raise RuntimeError(msg)

            count = len(list(work.glob("f*.jpg")))
            times = times[:count]
            cuts = [c for c in cuts if c < len(times)]
            if not times:
                _empty.add(key)
                return None

            columns = await _tile_frames(work, len(times), wide, sprite, quality=4)
            if not sprite.exists() or columns <= 0:
                raise RuntimeError("ffmpeg не смог собрать кадры")

            result = Scenes(sprite, tile_width, tile_height, columns, fps, times, cuts)
            sprite.with_suffix(".json").write_text(json.dumps(result.as_json()), encoding="utf-8")
            return result
        finally:
            _inflight.pop(key, None)
            try:
                partial.unlink(missing_ok=True)
            except OSError:
                pass
            shutil.rmtree(work, ignore_errors=True)
