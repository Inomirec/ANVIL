"""Отдача медиафайлов браузеру с поддержкой перемотки (HTTP Range).

Без корректных ответов 206 Partial Content HTML5-плеер не умеет
перематывать длинные файлы — он просто блокирует ползунок. Поэтому
диапазоны обрабатываются вручную, а не через FileResponse.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import os
import re
import shutil
from pathlib import Path
from typing import AsyncIterator
from urllib.parse import quote

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import Response, StreamingResponse
from pydantic import BaseModel

from .. import paths
from ..core import binaries, fsutil, images, pipeline
from ..core.probe import probe
from ..models import ImagePreviewRequest

router = APIRouter(prefix="/api/media", tags=["media"])

#: Размер блока при потоковой отдаче.
CHUNK = 512 * 1024
_RANGE_RE = re.compile(r"bytes=(\d*)-(\d*)")


def _disposition(name: str) -> str:
    """Заголовок Content-Disposition, безопасный для нелатинских имён.

    HTTP-заголовки кодируются в latin-1, поэтому «сжатый.avif» в обычном
    ``filename=`` роняет ответ целиком. Правильный способ — ASCII-заглушка
    плюс ``filename*`` в кодировке UTF-8 по RFC 5987.
    """
    ascii_name = name.encode("ascii", "replace").decode("ascii").replace('"', "'")
    return f"inline; filename=\"{ascii_name}\"; filename*=UTF-8''{quote(name)}"


async def _iter_file(path: Path, start: int, end: int) -> AsyncIterator[bytes]:
    """Читает файл кусками от start до end включительно.

    Чтение уходит в отдельный поток. Пока плеер тянет большой файл, каждый
    кусок занимал приложение целиком: на локальном диске это заметно, а на
    внешнем или сетевом окно ощутимо подтормаживает.
    """
    remaining = end - start + 1
    handle = await asyncio.to_thread(path.open, "rb")
    try:
        await asyncio.to_thread(handle.seek, start)
        while remaining > 0:
            chunk = await asyncio.to_thread(handle.read, min(CHUNK, remaining))
            if not chunk:
                break
            remaining -= len(chunk)
            yield chunk
    finally:
        await asyncio.to_thread(handle.close)


def _parse_range(header: str, size: int) -> tuple[int, int] | None:
    match = _RANGE_RE.fullmatch(header.strip())
    if not match:
        return None
    raw_start, raw_end = match.groups()

    if raw_start:
        start = int(raw_start)
        end = int(raw_end) if raw_end else size - 1
    elif raw_end:
        # Форма «bytes=-500»: последние 500 байт.
        length = int(raw_end)
        if length <= 0:
            return None
        start = max(size - length, 0)
        end = size - 1
    else:
        return None

    if start >= size or start > end:
        return None
    return start, min(end, size - 1)


def ranged_file(target: Path, request: Request) -> Response:
    """Отдаёт файл целиком или запрошенным куском.

    Вынесено отдельно, потому что этим пользуется не только медиатека: тем же
    способом отдаются черновики просмотра в монтаже. Без ответов на запрос
    диапазона плеер не умеет перематывать — он просто блокирует ползунок.
    """
    size = target.stat().st_size
    media_type = fsutil.mime_for(target)
    common = {
        "Accept-Ranges": "bytes",
        "Cache-Control": "no-store",
        "Content-Disposition": _disposition(target.name),
    }

    range_header = request.headers.get("range")
    if range_header:
        parsed = _parse_range(range_header, size)
        if parsed is None:
            return Response(
                status_code=416,
                headers={"Content-Range": f"bytes */{size}", **common},
            )
        start, end = parsed
        return StreamingResponse(
            _iter_file(target, start, end),
            status_code=206,
            media_type=media_type,
            headers={
                "Content-Range": f"bytes {start}-{end}/{size}",
                "Content-Length": str(end - start + 1),
                **common,
            },
        )

    return StreamingResponse(
        _iter_file(target, 0, size - 1) if size else iter(()),
        media_type=media_type,
        headers={"Content-Length": str(size), **common},
    )


@router.get("/raw")
async def raw(path: str, request: Request) -> Response:
    """Стримит файл медиатеки целиком или запрошенным диапазоном."""
    try:
        target = fsutil.safe_path(path)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc
    if not target.is_file():
        raise HTTPException(404, "Это не файл")
    return ranged_file(target, request)


@router.head("/raw")
async def raw_head(path: str) -> Response:
    """Плееры часто сначала спрашивают размер файла отдельным HEAD-запросом."""
    try:
        target = fsutil.safe_path(path)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc
    size = target.stat().st_size
    return Response(
        status_code=200,
        media_type=fsutil.mime_for(target),
        headers={"Accept-Ranges": "bytes", "Content-Length": str(size)},
    )


#: Пока идёт один просчёт превью, следующий ждёт. Человек может дёргать
#: ползунок быстрее, чем кодировщик успевает, и без очереди мы просто
#: положим машину десятком параллельных ffmpeg.
_preview_lock = asyncio.Lock()

#: Сколько готовых превью держим на диске.
_PREVIEW_KEEP = 60


def _preview_dir() -> Path:
    directory = paths.data_dir() / "preview"
    directory.mkdir(parents=True, exist_ok=True)
    return directory


def _prune_previews(directory: Path) -> None:
    files = sorted(directory.iterdir(), key=lambda item: item.stat().st_mtime, reverse=True)
    for stale in files[_PREVIEW_KEEP:]:
        with contextlib.suppress(OSError):
            if stale.is_dir():
                shutil.rmtree(stale, ignore_errors=True)
            else:
                stale.unlink()


class SubtitlesRequest(BaseModel):
    """Субтитры .srt по речи ролика или звука."""

    sources: list[str]
    language: str = ""
    #: По слову на субтитр, а не по фразам.
    words: bool = False
    #: Предел фразы: ``limit`` слов или знаков (``unit``); 0 — сам.
    unit: str = "words"
    limit: int = 0
    #: Длинная фраза — в две строки.
    two_lines: bool = False
    #: Рядом с исходником, а не в подпапке обработанного — как у обработки.
    beside: bool = False
    #: Номер звуковой дорожки (0 — первая), с которой снимать речь.
    audio_track: int = 0


@router.post("/subtitles")
async def subtitles(request: SubtitlesRequest) -> dict[str, object]:
    """Ставит в очередь субтитры файлом для каждого файла пачки."""
    jobs = []
    for raw in request.sources:
        try:
            source = fsutil.safe_path(raw)
        except (PermissionError, FileNotFoundError, ValueError) as exc:
            raise HTTPException(404, str(exc)) from exc
        output = source.parent if request.beside else None
        jobs.append(
            pipeline.submit_subtitles(
                source, request.language or "auto", request.words, output,
                shape={"unit": request.unit, "limit": request.limit, "two_lines": request.two_lines},
                audio_track=max(0, request.audio_track),
            ).to_dict()
        )
    return {"jobs": jobs}


_audio_track_tasks: dict[str, asyncio.Task[Path]] = {}


async def _ensure_audio_track(target: Path, track: int) -> Path:
    """Готовит и кэширует перематываемый файл звуковой дорожки (AAC copy или быстрый MP3)."""
    stat = target.stat()
    # Если дорожка уже AAC (<= 2 кан.) — копируем без перекодирования за ~0.15 с в .m4a.
    # Иначе (E-AC-3, AC-3, 5.1 и т.д.) кодируем в MP3 (~3–4 с вместо 18 с у AAC).
    can_copy = False
    try:
        info = await probe(target)
        if track < len(info.audio_tracks):
            stream = info.audio_tracks[track]
            can_copy = (stream.codec or "").lower() == "aac" and (stream.channels or 2) <= 2
    except Exception:
        can_copy = False

    ext = ".m4a" if can_copy else ".mp3"
    key = hashlib.sha1(
        f"trk3|{target}|{stat.st_mtime_ns}|{stat.st_size}|{track}|{ext}".encode("utf-8")
    ).hexdigest()[:20]
    cached = _preview_dir() / f"trk_{key}{ext}"
    if cached.exists():
        return cached

    existing = _audio_track_tasks.get(key)
    if existing is not None:
        return await asyncio.shield(existing)

    async def _build() -> Path:
        if cached.exists():
            return cached
        audio_args = (
            ["-c:a", "copy", "-movflags", "+faststart"]
            if can_copy
            else ["-c:a", "libmp3lame", "-q:a", "5", "-ac", "2"]
        )
        tmp = cached.with_name(f".{cached.stem}.{os.getpid()}.tmp{ext}")
        proc = await asyncio.create_subprocess_exec(
            binaries.ffmpeg(), "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
            "-i", str(target), "-vn", "-sn", "-map", f"0:a:{track}",
            *audio_args,
            str(tmp),
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.PIPE,
            creationflags=binaries.CREATE_NO_WINDOW,
            env=binaries.subprocess_env(),
        )
        _, err = await proc.communicate()
        if proc.returncode != 0 or not tmp.exists():
            tmp.unlink(missing_ok=True)
            detail = err.decode("utf-8", "replace").strip().splitlines()
            raise HTTPException(422, detail[-1] if detail else "Не удалось достать звуковую дорожку")
        os.replace(tmp, cached)
        _prune_previews(cached.parent)
        return cached

    task = asyncio.create_task(_build())
    _audio_track_tasks[key] = task
    try:
        return await asyncio.shield(task)
    finally:
        if _audio_track_tasks.get(key) is task and task.done():
            _audio_track_tasks.pop(key, None)


@router.get("/audio-track/prepare")
async def audio_track_prepare(path: str, track: int) -> dict[str, object]:
    """Готовит перематываемый файл дорожки в фоне, чтобы перемотка по таймлайну была мгновенной."""
    try:
        target = fsutil.safe_path(path)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc
    if not target.is_file():
        raise HTTPException(404, "Это не файл")
    if track < 0 or track > 31:
        raise HTTPException(400, "Неверный номер дорожки")
    await _ensure_audio_track(target, track)
    return {"ready": True}


@router.get("/audio-track")
async def audio_track(path: str, track: int, request: Request) -> Response:
    """Отдаёт перематываемый файл выбранной звуковой дорожки для плеера."""
    try:
        target = fsutil.safe_path(path)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc
    if not target.is_file():
        raise HTTPException(404, "Это не файл")
    if track < 0 or track > 31:
        raise HTTPException(400, "Неверный номер дорожки")
    cached = await _ensure_audio_track(target, track)
    return ranged_file(cached, request)


@router.get("/audio-stream")
async def audio_stream(path: str, track: int, start: float = 0.0) -> StreamingResponse:
    """Мгновенный поток выбранной звуковой дорожки с нужной секунды (MP3).

    Вместо того чтобы ждать 15–20 секунд перекодирования всей 24-минутной серии
    в AAC целиком, ffmpeg перематывает контейнер на ``start`` и отдаёт первый
    звук за ~30–50 мс. При обрыве соединения процесс гарантированно завершается.
    """
    try:
        target = fsutil.safe_path(path)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc
    if not target.is_file():
        raise HTTPException(404, "Это не файл")
    if track < 0 or track > 31:
        raise HTTPException(400, "Неверный номер дорожки")

    offset = max(0.0, float(start))
    # Гибридный seek: быстрый прыжок за 0.5 с до цели + точный срез до миллисекунды,
    # чтобы даже в MKV с редкими кластерами звук начинался ровно с нужной секунды.
    if offset > 1.0:
        pre_seek = ["-ss", f"{offset - 0.5:.3f}"]
        post_seek = ["-ss", "0.500"]
    elif offset > 0.01:
        pre_seek = []
        post_seek = ["-ss", f"{offset:.3f}"]
    else:
        pre_seek = []
        post_seek = []

    args = [
        binaries.ffmpeg(), "-hide_banner", "-nostdin", "-loglevel", "error",
        *pre_seek,
        "-i", str(target),
        *post_seek,
        "-vn", "-sn", "-map", f"0:a:{track}",
        "-c:a", "libmp3lame", "-b:a", "192k", "-ac", "2",
        "-write_xing", "0", "-flush_packets", "1",
        "-f", "mp3", "pipe:1",
    ]
    proc = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.DEVNULL,
        creationflags=binaries.CREATE_NO_WINDOW,
        env=binaries.subprocess_env(),
    )

    async def stream() -> AsyncIterator[bytes]:
        assert proc.stdout is not None
        try:
            while True:
                chunk = await proc.stdout.read(8192)
                if not chunk:
                    break
                yield chunk
        finally:
            if proc.returncode is None:
                with contextlib.suppress(ProcessLookupError, OSError):
                    proc.kill()
            with contextlib.suppress(OSError):
                await proc.wait()

    return StreamingResponse(
        stream(),
        media_type="audio/mpeg",
        headers={"Cache-Control": "no-store"},
    )


_FONT_EXTS = {".ttf", ".otf", ".ttc", ".woff", ".woff2"}
_FONT_KEY_RE = re.compile(r"^[0-9a-f]{20}$")


@router.get("/subtitle-ass")
async def subtitle_ass(
    path: str | None = None,
    track: int | None = None,
    file: str | None = None,
) -> Response:
    """Отдаёт оригинальный ASS (со всеми авторскими стилями, шрифтами и координатами) для libass."""
    if file:
        try:
            target = fsutil.safe_path(file)
        except (PermissionError, FileNotFoundError, ValueError) as exc:
            raise HTTPException(404, str(exc)) from exc
        if not target.is_file():
            raise HTTPException(404, "Файл субтитров не найден")
        if target.suffix.lower() in {".ass", ".ssa"}:
            return Response(
                content=target.read_bytes(),
                media_type="text/plain; charset=utf-8",
                headers={"Cache-Control": "no-store"},
            )
        stat = target.stat()
        key = hashlib.sha1(f"assf|{target}|{stat.st_mtime_ns}|{stat.st_size}".encode("utf-8")).hexdigest()[:20]
        ffmpeg_in = ["-i", str(target), "-map", "0:s:0"]
    else:
        if not path or track is None:
            raise HTTPException(400, "Укажите файл видео и номер дорожки субтитров")
        try:
            target = fsutil.safe_path(path)
        except (PermissionError, FileNotFoundError, ValueError) as exc:
            raise HTTPException(404, str(exc)) from exc
        if not target.is_file():
            raise HTTPException(404, "Это не файл")
        if track < 0 or track > 31:
            raise HTTPException(400, "Неверный номер дорожки субтитров")
        stat = target.stat()
        key = hashlib.sha1(f"asst|{target}|{stat.st_mtime_ns}|{stat.st_size}|{track}".encode("utf-8")).hexdigest()[:20]
        ffmpeg_in = ["-i", str(target), "-map", f"0:s:{track}"]

    cached = _preview_dir() / f"ass_{key}.ass"
    if not cached.exists():
        async with _preview_lock:
            if not cached.exists():
                tmp = cached.with_name(f".{cached.stem}.{os.getpid()}.tmp.ass")
                proc = await asyncio.create_subprocess_exec(
                    binaries.ffmpeg(), "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
                    *ffmpeg_in, "-c:s", "ass", "-f", "ass", str(tmp),
                    stdout=asyncio.subprocess.DEVNULL,
                    stderr=asyncio.subprocess.PIPE,
                    creationflags=binaries.CREATE_NO_WINDOW,
                    env=binaries.subprocess_env(),
                )
                _, err = await proc.communicate()
                if proc.returncode != 0 or not tmp.exists():
                    tmp.unlink(missing_ok=True)
                    detail = err.decode("utf-8", "replace").strip().splitlines()
                    raise HTTPException(422, detail[-1] if detail else "Не удалось прочитать субтитры")
                os.replace(tmp, cached)
                _prune_previews(cached.parent)
    return Response(
        content=cached.read_bytes(),
        media_type="text/plain; charset=utf-8",
        headers={"Cache-Control": "no-store"},
    )


_FONT_FOLDER_NAMES = ("Fonts", "fonts", "Шрифты", "шрифты")


def _folder_fonts(video: Path, sub_file: Path | None = None, limit: int = 80) -> list[Path]:
    """Ищет внешние файлы шрифтов рядом с видео/субтитрами и в папках Fonts / Шрифты."""
    dirs: list[Path] = []
    seen_dirs: set[Path] = set()
    roots = [sub_file.parent] if sub_file else []
    roots.append(video.parent)
    for root in roots:
        for candidate in [*(root / name for name in _FONT_FOLDER_NAMES), root]:
            try:
                resolved = candidate.resolve()
            except OSError:
                continue
            if resolved not in seen_dirs and resolved.is_dir():
                seen_dirs.add(resolved)
                dirs.append(resolved)
    found: list[Path] = []
    seen_files: set[Path] = set()
    for directory in dirs:
        try:
            entries = sorted(directory.iterdir(), key=lambda p: p.name.lower())
        except OSError:
            continue
        for item in entries:
            if item.is_file() and item.suffix.lower() in _FONT_EXTS and item not in seen_files:
                seen_files.add(item)
                found.append(item)
                if len(found) >= limit:
                    return found
    return found


@router.get("/subtitle-fonts")
async def subtitle_fonts(path: str, file: str | None = None) -> dict[str, list[str]]:
    """Достаёт встроенные шрифты из MKV и находит внешние шрифты рядом (Fonts / Шрифты)."""
    try:
        target = fsutil.safe_path(path)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc
    if not target.is_file():
        return {"fonts": []}

    sub_target: Path | None = None
    if file:
        with contextlib.suppress(PermissionError, FileNotFoundError, ValueError):
            cand = fsutil.safe_path(file)
            if cand.is_file():
                sub_target = cand

    urls: list[str] = []
    if target.suffix.lower() in {".mkv", ".mka", ".webm"}:
        stat = target.stat()
        key = hashlib.sha1(f"fnt|{target}|{stat.st_mtime_ns}|{stat.st_size}".encode("utf-8")).hexdigest()[:20]
        folder = _preview_dir() / f"fnt_{key}"
        done = folder / ".done"
        if not done.exists():
            async with _preview_lock:
                if not done.exists():
                    tmp = _preview_dir() / f".fnt_{key}.{os.getpid()}.tmp"
                    shutil.rmtree(tmp, ignore_errors=True)
                    tmp.mkdir(parents=True, exist_ok=True)
                    try:
                        # -dump_attachment:t "" выгружает все вложения контейнера в рабочую папку;
                        # ffmpeg завершается с кодом 1 (нет выходного файла) — это штатно.
                        proc = await asyncio.create_subprocess_exec(
                            binaries.ffmpeg(), "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
                            "-dump_attachment:t", "", "-i", str(target),
                            cwd=str(tmp),
                            stdout=asyncio.subprocess.DEVNULL,
                            stderr=asyncio.subprocess.DEVNULL,
                            creationflags=binaries.CREATE_NO_WINDOW,
                            env=binaries.subprocess_env(),
                        )
                        await proc.wait()
                        folder.mkdir(parents=True, exist_ok=True)
                        for item in tmp.iterdir():
                            if item.is_file() and item.suffix.lower() in _FONT_EXTS:
                                safe_name = fsutil.sanitize_name(item.name, fallback="font" + item.suffix.lower())
                                dest = folder / safe_name
                                with contextlib.suppress(OSError):
                                    os.replace(item, dest)
                        done.write_text("ok", encoding="utf-8")
                        _prune_previews(folder.parent)
                    finally:
                        shutil.rmtree(tmp, ignore_errors=True)

        urls.extend(
            f"/api/media/subtitle-font/{key}/{quote(item.name)}"
            for item in sorted(folder.iterdir())
            if item.is_file() and item.suffix.lower() in _FONT_EXTS
        )

    for ext_font in await asyncio.to_thread(_folder_fonts, target, sub_target):
        urls.append(f"/api/media/subtitle-font-path?path={quote(str(ext_font))}")
    return {"fonts": urls}


@router.get("/subtitle-font-path")
async def subtitle_font_path(path: str) -> Response:
    """Отдаёт внешний файл шрифта из папки с видео/субтитрами для libass в плеере."""
    try:
        target = fsutil.safe_path(path)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc
    if not target.is_file() or target.suffix.lower() not in _FONT_EXTS:
        raise HTTPException(404, "Шрифт не найден")
    return Response(
        content=target.read_bytes(),
        media_type="application/octet-stream",
        headers={"Cache-Control": "public, max-age=86400"},
    )


@router.get("/subtitle-font/{key}/{name}")
async def subtitle_font_file(key: str, name: str) -> Response:
    """Отдаёт кэшированный встроенный шрифт MKV для libass в плеере."""
    if not _FONT_KEY_RE.fullmatch(key) or "/" in name or "\\" in name or ".." in name:
        raise HTTPException(404, "Нет такого шрифта")
    target = _preview_dir() / f"fnt_{key}" / name
    if not target.is_file() or target.suffix.lower() not in _FONT_EXTS:
        raise HTTPException(404, "Шрифт не найден")
    return Response(
        content=target.read_bytes(),
        media_type="application/octet-stream",
        headers={"Cache-Control": "public, max-age=86400"},
    )


@router.get("/subtitle-track")
async def subtitle_track(
    path: str | None = None,
    track: int | None = None,
    file: str | None = None,
) -> Response:
    """Отдаёт встроенную дорожку субтитров или внешний файл субтитров в WebVTT для плеера."""
    if file:
        try:
            target = fsutil.safe_path(file)
        except (PermissionError, FileNotFoundError, ValueError) as exc:
            raise HTTPException(404, str(exc)) from exc
        if not target.is_file():
            raise HTTPException(404, "Файл субтитров не найден")
        if target.suffix.lower() == ".vtt":
            return Response(
                content=target.read_bytes(),
                media_type="text/vtt; charset=utf-8",
                headers={"Cache-Control": "no-store"},
            )
        stat = target.stat()
        key = hashlib.sha1(f"subf|{target}|{stat.st_mtime_ns}|{stat.st_size}".encode("utf-8")).hexdigest()[:20]
        ffmpeg_in = ["-i", str(target), "-map", "0:s:0"]
    else:
        if not path or track is None:
            raise HTTPException(400, "Укажите файл видео и номер дорожки субтитров")
        try:
            target = fsutil.safe_path(path)
        except (PermissionError, FileNotFoundError, ValueError) as exc:
            raise HTTPException(404, str(exc)) from exc
        if not target.is_file():
            raise HTTPException(404, "Это не файл")
        if track < 0 or track > 31:
            raise HTTPException(400, "Неверный номер дорожки субтитров")
        stat = target.stat()
        key = hashlib.sha1(f"subt|{target}|{stat.st_mtime_ns}|{stat.st_size}|{track}".encode("utf-8")).hexdigest()[:20]
        ffmpeg_in = ["-i", str(target), "-map", f"0:s:{track}"]

    cached = _preview_dir() / f"sub_{key}.vtt"
    if not cached.exists():
        async with _preview_lock:
            if not cached.exists():
                tmp = cached.with_name(f".{cached.stem}.{os.getpid()}.tmp.vtt")
                proc = await asyncio.create_subprocess_exec(
                    binaries.ffmpeg(), "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
                    *ffmpeg_in, "-f", "webvtt", str(tmp),
                    stdout=asyncio.subprocess.DEVNULL,
                    stderr=asyncio.subprocess.PIPE,
                    creationflags=binaries.CREATE_NO_WINDOW,
                    env=binaries.subprocess_env(),
                )
                _, err = await proc.communicate()
                if proc.returncode != 0 or not tmp.exists():
                    tmp.unlink(missing_ok=True)
                    detail = err.decode("utf-8", "replace").strip().splitlines()
                    raise HTTPException(422, detail[-1] if detail else "Не удалось прочитать субтитры")
                os.replace(tmp, cached)
                _prune_previews(cached.parent)
    return Response(
        content=cached.read_bytes(),
        media_type="text/vtt; charset=utf-8",
        headers={"Cache-Control": "no-store"},
    )


async def _build_preview(source: Path, output: Path, options, tag: int) -> None:
    tmp = output.with_name(f".{output.stem}.{os.getpid()}.{tag}.tmp{output.suffix}")
    try:
        await images.compress(source, tmp, options)
        os.replace(tmp, output)
    except BaseException:
        tmp.unlink(missing_ok=True)
        raise


@router.post("/image-preview")
async def image_preview(request: ImagePreviewRequest) -> dict[str, object]:
    """Сжимает картинку теми же настройками, что и экспорт, и отдаёт результат.

    Это не оценка, а настоящий файл: и вид, и вес человек видит честными.
    Одинаковые настройки считаются один раз — возят ползунок туда-сюда часто.
    """
    try:
        source = fsutil.safe_path(request.source)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc
    if not source.is_file():
        raise HTTPException(404, "Это не файл")

    options = request.image
    stamp = f"{source}|{source.stat().st_mtime_ns}|{options.model_dump_json()}"
    key = hashlib.sha1(stamp.encode("utf-8")).hexdigest()[:20]
    output = _preview_dir() / f"{key}{images.EXTENSIONS[options.format]}"

    if not output.exists():
        async with _preview_lock:
            # Пока ждали очереди, соседний запрос мог всё посчитать за нас.
            if not output.exists():
                try:
                    await _build_preview(source, output, options, 0)
                except Exception as exc:  # кодировщик падает на битых файлах
                    raise HTTPException(500, f"Не удалось собрать превью: {exc}") from exc
                _prune_previews(output.parent)

    try:
        info = await probe(output)
    except Exception:
        # Файл превью мог оказаться битым от прежнего обрыва — пересобираем один раз.
        async with _preview_lock:
            output.unlink(missing_ok=True)
            try:
                await _build_preview(source, output, options, 1)
                info = await probe(output)
            except Exception as exc:
                output.unlink(missing_ok=True)
                raise HTTPException(500, f"Не удалось собрать превью: {exc}") from exc

    stream = info.video if info else None
    return {
        # Превью лежит в служебной папке, а отдача файлов пускает только
        # рабочие — поэтому у него своя ссылка, а не общий /raw.
        "url": f"/api/media/preview/{output.name}",
        "size": output.stat().st_size,
        "width": stream.width if stream else 0,
        "height": stream.height if stream else 0,
    }


#: Имя превью мы задаём сами — на вход принимаем только такое, иначе через
#: «..» можно было бы вычитать что угодно с диска.
_PREVIEW_NAME = re.compile(r"[0-9a-f]{20}\.(avif|webp|jpg|png|ico)")


@router.get("/preview/{name}")
async def preview_file(name: str) -> Response:
    """Отдаёт просчитанное превью. Только из своей папки и только по имени."""
    if not _PREVIEW_NAME.fullmatch(name):
        raise HTTPException(404, "Нет такого превью")
    target = _preview_dir() / name
    if not target.is_file():
        raise HTTPException(404, "Превью уже удалено")
    return Response(
        content=target.read_bytes(),
        media_type=fsutil.mime_for(target),
        headers={"Cache-Control": "no-cache"},
    )
