"""Кэш звуковых дорожек и учёт потоков для быстрого плеера.

Когда встроенный плеер окна не может сам переключить дорожку (редкий кодек
вроде AC-3 / DTS или запуск в обычном браузере), выбранная озвучка один раз
достаётся в перематываемый файл в папке ``data/audio-preview`` — для обычных
кодеков без пересжатия (``-c:a copy``), для остальных в быстрый AAC (.m4a).
Пока дорожка готовится на больших файлах, звук сразу идёт через живой поток
с мгновенной отменой прежнего процесса ``ffmpeg`` при каждом новом прыжке.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import os
import re
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from .. import paths
from . import binaries
from .probe import probe

#: Сколько готовых дорожек держим в кэше и потолок их общего веса.
MAX_FILES = 6
MAX_BYTES = 250 * 1024 * 1024

#: Кодеки, которые браузер перематывает напрямую — достаём без пересжатия.
_COPY_FORMATS: dict[str, tuple[str, list[str]]] = {
    "aac": (".m4a", ["-movflags", "+faststart"]),
    "opus": (".weba", ["-f", "webm"]),
    "vorbis": (".weba", ["-f", "webm"]),
    "flac": (".flac", []),
    "mp3": (".mp3", []),
}

_CACHE_NAME_RE = re.compile(r"^aud_[0-9a-f]{20}\.(m4a|weba|flac|mp3)$")
_KNOWN_EXTS = (".m4a", ".weba", ".flac", ".mp3")


@dataclass
class _BuildJob:
    key: str
    task: asyncio.Task[Path]
    proc: asyncio.subprocess.Process | None = None
    error: str | None = None
    waiters: set[str] = field(default_factory=set)


#: Активные фоновые извлечения по ключу файла+дорожки.
_jobs: dict[str, _BuildJob] = {}
#: Последний ключ, запрошенный конкретным окном/плеером (sid), чтобы при
#: переключении на другую дорожку отменять ненужное чтение старой.
_sid_job: dict[str, str] = {}
#: Единственный живой поток ffmpeg для каждого плеера (sid).
_active_streams: dict[str, asyncio.subprocess.Process] = {}


def cache_dir() -> Path:
    folder = paths.data_dir() / "audio-preview"
    folder.mkdir(parents=True, exist_ok=True)
    return folder


def _cache_key(source: Path, track: int) -> str:
    stat = source.stat()
    raw = f"aud|{source.resolve()}|{stat.st_mtime_ns}|{stat.st_size}|{track}"
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()[:20]


def _find_cached(key: str) -> Path | None:
    folder = cache_dir()
    for ext in _KNOWN_EXTS:
        cand = folder / f"aud_{key}{ext}"
        if cand.is_file():
            with contextlib.suppress(OSError):
                os.utime(cand, None)
            return cand
    return None


def resolve_file(name: str) -> Path | None:
    """Возвращает путь к кэшированной дорожке, проверяя имя строгим шаблоном."""
    if not _CACHE_NAME_RE.fullmatch(name):
        return None
    target = cache_dir() / name
    if not target.is_file():
        return None
    with contextlib.suppress(OSError):
        os.utime(target, None)
    return target


def _prune(keep_name: str | None = None) -> None:
    """Удаляет самые старые дорожки сверх лимита числа и веса."""
    folder = cache_dir()
    items: list[tuple[float, int, Path]] = []
    for item in folder.iterdir():
        if not item.is_file() or not _CACHE_NAME_RE.fullmatch(item.name):
            continue
        try:
            st = item.stat()
        except OSError:
            continue
        items.append((st.st_mtime, st.st_size, item))
    items.sort(key=lambda entry: entry[0], reverse=True)

    kept_count = 0
    kept_bytes = 0
    for _, size, path in items:
        is_pinned = keep_name is not None and path.name == keep_name
        if is_pinned or (kept_count < MAX_FILES and kept_bytes + size <= MAX_BYTES):
            kept_count += 1
            kept_bytes += size
        else:
            with contextlib.suppress(OSError):
                path.unlink()


async def _run_ffmpeg(args: list[str], job: _BuildJob) -> tuple[int, bytes]:
    proc = await asyncio.create_subprocess_exec(
        binaries.ffmpeg(),
        "-hide_banner",
        "-nostdin",
        "-loglevel",
        "error",
        "-y",
        *args,
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.PIPE,
        creationflags=binaries.CREATE_NO_WINDOW,
        env=binaries.subprocess_env(),
    )
    job.proc = proc
    try:
        _, err = await proc.communicate()
        return proc.returncode or 0, err
    except asyncio.CancelledError:
        if proc.returncode is None:
            with contextlib.suppress(ProcessLookupError, OSError):
                proc.kill()
            with contextlib.suppress(OSError):
                await proc.wait()
        raise
    finally:
        if job.proc is proc:
            job.proc = None


async def _extract(source: Path, track: int, key: str, job: _BuildJob) -> Path:
    """Достаёт выбранную дорожку в перематываемый файл (сначала copy, иначе AAC)."""
    codec: str | None = None
    with contextlib.suppress(Exception):
        info = await probe(source)
        tracks = info.audio_tracks
        if 0 <= track < len(tracks):
            codec = (tracks[track].codec or "").lower()

    folder = cache_dir()
    attempts: list[tuple[str, list[str]]] = []
    if codec in _COPY_FORMATS:
        ext, extra = _COPY_FORMATS[codec]
        attempts.append(
            (
                ext,
                ["-i", str(source), "-vn", "-sn", "-dn", "-map", f"0:a:{track}", "-c:a", "copy", *extra],
            )
        )
    attempts.append(
        (
            ".m4a",
            [
                "-i", str(source),
                "-vn", "-sn", "-dn",
                "-map", f"0:a:{track}",
                "-c:a", "aac", "-b:a", "192k", "-ac", "2",
                "-movflags", "+faststart",
            ],
        )
    )

    last_err = ""
    for index, (ext, base_args) in enumerate(attempts):
        dest = folder / f"aud_{key}{ext}"
        tmp = folder / f".aud_{key}.{os.getpid()}.{index}.tmp{ext}"
        try:
            code, err = await _run_ffmpeg([*base_args, str(tmp)], job)
            if code == 0 and tmp.is_file() and tmp.stat().st_size > 0:
                os.replace(tmp, dest)
                await asyncio.to_thread(_prune, dest.name)
                return dest
            last_err = err.decode("utf-8", "replace").strip().splitlines()[-1] if err else ""
        finally:
            tmp.unlink(missing_ok=True)

    raise RuntimeError(last_err or "Не удалось извлечь звуковую дорожку")


def _detach_sid(sid: str, keep_key: str | None = None) -> None:
    if not sid:
        return
    prev_key = _sid_job.get(sid)
    if not prev_key or prev_key == keep_key:
        return
    _sid_job.pop(sid, None)
    prev = _jobs.get(prev_key)
    if prev:
        prev.waiters.discard(sid)
        if not prev.waiters and not prev.task.done():
            prev.task.cancel()


async def prepare(
    source: Path,
    track: int,
    sid: str = "",
    wait_s: float = 0.35,
) -> dict[str, Any]:
    """Готовит перематываемую копию дорожки в кэше.

    Если файл уже готов (или успел собраться за ``wait_s``), сразу возвращает
    ``state="ready"`` и адрес файла; иначе — ``state="working"``, а сборка
    продолжается в фоне.
    """
    key = await asyncio.to_thread(_cache_key, source, track)
    cached = await asyncio.to_thread(_find_cached, key)
    if cached:
        _detach_sid(sid, keep_key=key)
        return {"state": "ready", "url": f"/api/media/audio-track/{cached.name}", "key": key}

    _detach_sid(sid, keep_key=key)

    job = _jobs.get(key)
    if job is None or job.task.done():
        holder: dict[str, _BuildJob] = {}

        async def runner() -> Path:
            try:
                return await _extract(source, track, key, holder["job"])
            finally:
                if _jobs.get(key) is holder["job"]:
                    _jobs.pop(key, None)

        task = asyncio.create_task(runner())
        job = _BuildJob(key=key, task=task)
        holder["job"] = job
        _jobs[key] = job

    if sid:
        job.waiters.add(sid)
        _sid_job[sid] = key

    try:
        ready_path = await asyncio.wait_for(asyncio.shield(job.task), timeout=wait_s)
        return {"state": "ready", "url": f"/api/media/audio-track/{ready_path.name}", "key": key}
    except asyncio.TimeoutError:
        return {"state": "working", "key": key}
    except asyncio.CancelledError:
        return {"state": "working", "key": key}
    except Exception as exc:
        return {"state": "error", "detail": str(exc), "key": key}


def register_stream(sid: str, proc: asyncio.subprocess.Process) -> None:
    """Регистрирует активный живой поток плеера, мгновенно убивая предыдущий."""
    if not sid:
        return
    prev = _active_streams.get(sid)
    _active_streams[sid] = proc
    if prev is not None and prev is not proc and prev.returncode is None:
        with contextlib.suppress(ProcessLookupError, OSError):
            prev.kill()


def release_stream(sid: str, proc: asyncio.subprocess.Process) -> None:
    if sid and _active_streams.get(sid) is proc:
        _active_streams.pop(sid, None)


def stop_stream(sid: str) -> bool:
    """Останавливает активный живой поток плеера и отменяет его фоновую сборку."""
    stopped = False
    if sid:
        proc = _active_streams.pop(sid, None)
        if proc is not None and proc.returncode is None:
            with contextlib.suppress(ProcessLookupError, OSError):
                proc.kill()
            stopped = True
        _detach_sid(sid, keep_key=None)
    return stopped
