"""Медиатека: обход рабочей папки, сведения о файлах, миниатюры."""

from __future__ import annotations

import asyncio
import os
import re
from pathlib import Path
from urllib.parse import quote
from typing import Any

from fastapi import APIRouter, HTTPException, Query
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel

from .. import config
from ..core import filmstrip, fsutil, scenes, thumbs, trash, waveform
from ..core.events import bus
from ..core.probe import moves, probe
from ..models import PathRequest, PathsRequest, RenameRequest

router = APIRouter(prefix="/api/library", tags=["library"])


@router.get("")
async def list_library(
    root: str | None = None,
    kind: str = Query(default="all", pattern="^(all|video|audio|image)$"),
    recursive: bool = True,
    search: str | None = None,
) -> dict[str, Any]:
    """Список медиафайлов рабочей папки."""
    settings = config.load()
    target = Path(root or settings.resolved_workspace()).expanduser()

    if not target.exists():
        return {
            "root": str(target),
            "workspace": settings.resolved_workspace(),
            "relative": "",
            "parent": None,
            "folders": [],
            "exists": False,
            "files": [],
            "counts": {"all": 0, "video": 0, "audio": 0, "image": 0},
            "totalSize": 0,
        }

    def collect() -> tuple[list[dict], list[dict], dict[str, int]]:
        """Обход папки. Выполняется в отдельном потоке — см. ниже."""
        # Обходим один раз и фильтруем в памяти: раньше при выбранном типе
        # или поиске папка обходилась дважды.
        everything = fsutil.scan_directory(target, recursive=True)
        counts = {"all": len(everything), "video": 0, "audio": 0, "image": 0}
        for item in everything:
            counts[item["kind"]] = counts.get(item["kind"], 0) + 1

        found = everything
        if not recursive:
            # В режиме навигации показываем только файлы самой папки.
            here = str(target)
            found = [item for item in found if item["folder"] == here]
        if kind != "all":
            found = [item for item in found if item["kind"] == kind]
        if search:
            needle = search.casefold()
            found = [item for item in found if needle in item["name"].casefold()]
        found.sort(key=lambda item: item["modified"], reverse=True)

        # Подпапки нужны только в режиме навигации: в «плоском» виде файлы
        # из них и так все показаны.
        subfolders = [] if recursive else fsutil.list_folders(target)
        return found, subfolders, counts

    # Обход диска — работа не быстрая: на папке в несколько тысяч файлов он
    # занимает секунды. Прямо в обработчике он остановил бы весь сервер, и
    # соседние запросы (удаление, обновление списка) просто ждали бы его
    # молча. Поэтому уводим в отдельный поток.
    files, folders, counts = await asyncio.to_thread(collect)

    workspace = Path(settings.resolved_workspace()).expanduser()
    try:
        relative = str(target.relative_to(workspace))
    except ValueError:
        relative = ""

    return {
        "root": str(target),
        "workspace": str(workspace),
        "relative": "" if relative == "." else relative,
        "parent": str(target.parent) if target != workspace and target.parent != target else None,
        "folders": folders,
        "exists": True,
        "files": files,
        "counts": counts,
        "totalSize": sum(item["size"] for item in files),
    }


@router.get("/kind")
async def path_kind(path: str) -> dict[str, str]:
    """Папка это или файл.

    Нужно там, где путь приходит извне — например файл перетащили в окно.
    Папку надо открывать списком, а не пытаться показать её плеером.
    """
    # Рабочей папкой путь ещё не стал — его только что перетащили в окно,
    # поэтому обычную проверку не зовём: ответ говорит лишь о том, что это,
    # и ничего не открывает.
    try:
        target = Path(path).expanduser().resolve()
    except OSError as exc:
        raise HTTPException(404, f"Некорректный путь: {path}") from exc
    if target.is_dir():
        return {"kind": "folder", "path": str(target)}
    if target.exists():
        return {"kind": "file", "path": str(target)}
    return {"kind": "missing", "path": str(target)}


@router.post("/moving")
async def moving(request: PathsRequest) -> dict[str, list[str]]:
    """Какие из картинок движутся — по заголовкам файлов.

    Спрашивают перед пачкой, чтобы не пугать вопросом о движении, когда
    движущихся среди отмеченных нет. Чтение — несколько байт на файл, но на
    сотне файлов с медленного диска это заметно, поэтому вне обработчика.
    """

    def check() -> list[str]:
        found: list[str] = []
        for path in request.paths:
            try:
                target = fsutil.safe_path(path)
            except (PermissionError, FileNotFoundError, ValueError):
                continue
            if target.is_file() and moves(target):
                found.append(path)
        return found

    return {"moving": await asyncio.to_thread(check)}


#: Расширения внешних файлов субтитров и звука, которые подхватываются рядом с видео.
_SUBTITLE_EXTS = {".srt", ".ass", ".ssa", ".vtt"}
_AUDIO_EXTS = {
    ".mp3", ".wav", ".aac", ".m4a", ".opus", ".ogg", ".flac",
    ".eac3", ".ac3", ".dts", ".mka", ".wma",
}

_COPY_SUFFIX_RE = re.compile(r"(?:_anvil[^\\/]*|_без сжатия|\s*\(\d+\))+$", re.IGNORECASE)


def _base_stem(stem: str) -> str:
    """Снимает приписки ANVIL вроде ``_anvil_качество (3)``, чтобы находить файлы исходника."""
    cleaned = _COPY_SUFFIX_RE.sub("", stem).strip()
    return cleaned.lower() if cleaned else stem.lower()


def _iter_nearby_dirs(root: Path, max_depth: int = 2, max_dirs: int = 60) -> list[tuple[int, Path]]:
    """Собирает саму папку и любые её подпапки до глубины ``max_depth`` в ширину.

    Игнорирует служебные и скрытые папки, а лимит ``max_dirs`` не даёт
    тормозить в огромных корневых папках вроде «Загрузки».
    """
    result: list[tuple[int, Path]] = [(0, root)]
    queue: list[tuple[int, Path]] = [(0, root)]
    visited = 0
    while queue:
        depth, current = queue.pop(0)
        if depth >= max_depth:
            continue
        try:
            children = sorted(
                (p for p in current.iterdir() if p.is_dir()),
                key=lambda p: p.name.lower(),
            )
        except OSError:
            continue
        for child in children:
            if child.name in fsutil.SKIP_DIRS or child.name.startswith("."):
                continue
            visited += 1
            if visited > max_dirs:
                return result
            result.append((depth + 1, child))
            if depth + 1 < max_depth:
                queue.append((depth + 1, child))
    return result


def _nearby_files(
    video: Path,
    exts: set[str],
    limit: int = 100,
    max_depth: int = 2,
) -> list[dict[str, Any]]:
    """Ищет файлы субтитров или звука рядом с видео и в любых подпапках (до 2 уровней).

    Сначала идут файлы с тем же началом имени (в том числе если у видео
    приписано ``_anvil_качество (3)``), ниже — остальные подходящие файлы.
    Для файлов из подпапок в ``name`` показывается короткий путь с подпапкой
    (например, ``Subs / 01.ass``), чтобы сразу было видно источник и работал поиск.
    """
    stem = video.stem.lower()
    base = _base_stem(video.stem)
    root = video.parent
    found: list[tuple[int, int, str, str, Path]] = []
    for depth, directory in _iter_nearby_dirs(root, max_depth=max_depth):
        try:
            entries = list(directory.iterdir())
        except OSError:
            continue
        for entry in entries:
            if entry == video or not entry.is_file():
                continue
            suffix = entry.suffix.lower()
            if suffix not in exts:
                continue
            other = entry.stem.lower()
            rank = 2
            for prefix in (stem, base):
                if not prefix:
                    continue
                if other == prefix:
                    rank = 0
                    break
                if (
                    other.startswith(prefix)
                    and len(other) > len(prefix)
                    and other[len(prefix)] in {".", "_", "-", " ", "(", "["}
                ):
                    rank = min(rank, 1)
            if depth == 0:
                display = entry.name
            else:
                try:
                    display = " / ".join(entry.relative_to(root).parts)
                except ValueError:
                    display = entry.name
            found.append((rank, depth, display.lower(), display, entry))
    found.sort(key=lambda item: (item[0], item[1], item[2]))
    return [
        {
            "path": str(item),
            "name": display,
            "ext": item.suffix.lstrip(".").lower(),
            "matched": rank < 2,
        }
        for rank, _, _, display, item in found[:limit]
    ]


@router.get("/info")
async def file_info(path: str) -> dict[str, Any]:
    """Технические характеристики одного файла."""
    try:
        target = fsutil.safe_path(path)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc

    # Папка сюда попадать не должна: у неё нет ни расширения, ни дорожек, и
    # редактор показывал по ней плашку «формат „.“ не показывается».
    if target.is_dir():
        raise HTTPException(400, "Это папка, а не файл — откройте её в медиатеке")

    kind = fsutil.media_kind(target)
    payload: dict[str, Any] = {
        "path": str(target),
        "name": target.name,
        "kind": kind,
        "size": target.stat().st_size,
        "modified": target.stat().st_mtime,
        "ext": target.suffix.lstrip(".").lower(),
        "playable": fsutil.browser_playable(target),
        "folder": str(target.parent),
    }
    try:
        info = await probe(target)
        payload["media"] = info.to_dict()
    except (RuntimeError, OSError) as exc:
        payload["media"] = None
        payload["probeError"] = str(exc)
    if kind == "video":
        payload["nearbySubtitles"] = await asyncio.to_thread(_nearby_files, target, _SUBTITLE_EXTS)
        payload["nearbyAudio"] = await asyncio.to_thread(_nearby_files, target, _AUDIO_EXTS)
    return payload


@router.get("/thumbnail")
async def thumbnail(path: str, v: str = "") -> FileResponse:
    """Миниатюра файла (генерируется и кэшируется на диске)."""
    try:
        target = fsutil.safe_path(path)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc

    generated = await thumbs.get_or_create(target)
    if not generated:
        raise HTTPException(404, "Миниатюра недоступна для этого файла")
    return FileResponse(
        generated,
        media_type="image/jpeg",
        headers={"Cache-Control": "public, max-age=86400" if v else "no-cache"},
    )


@router.get("/filmstrip")
async def video_filmstrip(
    path: str, frames: int = filmstrip.DEFAULT_FRAMES, height: int = filmstrip.TILE_HEIGHT
) -> dict[str, Any]:
    """Лента кадров для видеодорожки таймлайна."""
    try:
        target = fsutil.safe_path(path)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc

    if fsutil.media_kind(target) != "video":
        raise HTTPException(400, "Лента кадров есть только у видео")

    try:
        strip = await filmstrip.build(target, frames, height)
    except (RuntimeError, OSError) as exc:
        raise HTTPException(500, f"Не удалось собрать ленту кадров: {exc}") from exc
    if not strip:
        raise HTTPException(404, "У файла нет видеодорожки")

    return {
        "url": f"/api/library/filmstrip/image?path={quote(str(target))}&frames={frames}&height={strip.tile_height}&v={strip.path.stem[:12]}",
        **strip.as_json(),
    }


@router.get("/filmstrip/progress")
async def video_filmstrip_progress(
    path: str, frames: int = filmstrip.DEFAULT_FRAMES, height: int = filmstrip.TILE_HEIGHT
) -> dict[str, Any]:
    """Постепенная подгрузка редкой/черновой ленты кадров слева направо (раз в ~30 с)."""
    try:
        target = fsutil.safe_path(path)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc
    if fsutil.media_kind(target) != "video":
        raise HTTPException(400, "Лента кадров есть только у видео")

    try:
        ready, inflight, empty = filmstrip.start_or_status(target, frames, height)
    except (RuntimeError, OSError) as exc:
        raise HTTPException(500, f"Не удалось собрать ленту кадров: {exc}") from exc
    if empty:
        return {"ready": True, "empty": True}
    if ready:
        return {
            "ready": True,
            **ready.as_json(),
            "url": f"/api/library/filmstrip/image?path={quote(str(target))}&frames={frames}&height={ready.tile_height}&v={ready.path.stem[:12]}",
        }
    if inflight and inflight.error:
        raise HTTPException(500, f"Не удалось собрать ленту кадров: {inflight.error}")
    if inflight and inflight.version > 0 and inflight.times:
        loaded_until = min(inflight.duration, inflight.times[-1] + inflight.step)
        return {
            "ready": False,
            "partial": True,
            "loadedUntil": loaded_until,
            "tileWidth": inflight.tile_width,
            "tileHeight": inflight.tile_height,
            "columns": inflight.columns,
            "fps": 0,
            "times": inflight.times,
            "cuts": [],
            "url": f"/api/library/filmstrip/partial?path={quote(str(target))}&frames={frames}&height={inflight.tile_height}&v={inflight.version}",
        }
    return {"ready": False, "pending": True}


@router.get("/filmstrip/partial")
async def video_filmstrip_partial(
    path: str, frames: int = filmstrip.DEFAULT_FRAMES, height: int = filmstrip.TILE_HEIGHT, v: str = ""
) -> FileResponse:
    """Промежуточная сетка редкой/черновой ленты кадров."""
    try:
        target = fsutil.safe_path(path)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc
    file_path = filmstrip.partial_sprite(target, frames, height)
    if not file_path:
        raise HTTPException(404, "Кадры ещё не готовы")
    return FileResponse(
        file_path,
        media_type="image/jpeg",
        headers={"Cache-Control": "no-store"},
    )


@router.get("/filmstrip/image")
async def video_filmstrip_image(
    path: str, frames: int = filmstrip.DEFAULT_FRAMES, height: int = filmstrip.TILE_HEIGHT, v: str = ""
) -> FileResponse:
    """Сам спрайт с кадрами (2D-сетка на всю дорожку)."""
    try:
        target = fsutil.safe_path(path)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc

    strip = filmstrip.cached(target, frames, height) or await filmstrip.build(target, frames, height)
    if not strip:
        raise HTTPException(404, "Лента кадров недоступна")
    return FileResponse(
        strip.path,
        media_type="image/jpeg",
        headers={"Cache-Control": "public, max-age=86400" if v else "no-cache"},
    )


@router.get("/scenes")
async def video_scenes(path: str, large: bool = False, size: str = "") -> dict[str, Any]:
    """Склейки ролика и кадры по сценам — для ленты на клипе и шага по сценам."""
    try:
        target = fsutil.safe_path(path)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc
    if fsutil.media_kind(target) != "video":
        raise HTTPException(400, "Сцены есть только у видео")
    size = size if size in scenes.SIZES else ("large" if large else "normal")
    try:
        found = await scenes.build(target, size)
    except (RuntimeError, OSError) as exc:
        raise HTTPException(500, f"Не удалось найти сцены: {exc}") from exc
    if not found:
        raise HTTPException(404, "У файла нет видеодорожки")
    return {
        **found.as_json(),
        # Имя картинки меняется вместе с файлом — старую браузер не возьмёт.
        "url": f"/api/library/scenes/image?path={quote(str(target))}&size={size}&v={found.sprite.stem[:12]}",
    }


@router.get("/scenes/progress")
async def video_scenes_progress(path: str, large: bool = False, size: str = "") -> dict[str, Any]:
    """Постепенная подгрузка ленты кадров слева направо, пока ролик ещё читается."""
    try:
        target = fsutil.safe_path(path)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc
    if fsutil.media_kind(target) != "video":
        raise HTTPException(400, "Сцены есть только у видео")
    size = size if size in scenes.SIZES else ("large" if large else "normal")
    try:
        ready, inflight, empty = scenes.start_or_status(target, size)
    except (RuntimeError, OSError) as exc:
        raise HTTPException(500, f"Не удалось найти сцены: {exc}") from exc
    if empty:
        return {"ready": True, "empty": True}
    if ready:
        return {
            "ready": True,
            **ready.as_json(),
            "url": f"/api/library/scenes/image?path={quote(str(target))}&size={size}&v={ready.sprite.stem[:12]}",
        }
    if inflight and inflight.error:
        raise HTTPException(500, f"Не удалось найти сцены: {inflight.error}")
    if inflight and inflight.version > 0 and inflight.times:
        return {
            "ready": False,
            "partial": True,
            "loadedUntil": inflight.times[-1],
            "tileWidth": inflight.tile_width,
            "tileHeight": inflight.tile_height,
            "columns": inflight.columns,
            "fps": inflight.fps,
            "times": inflight.times,
            "cuts": inflight.cuts,
            "url": f"/api/library/scenes/partial?path={quote(str(target))}&size={size}&v={inflight.version}",
        }
    return {"ready": False, "pending": True}


@router.get("/scenes/partial")
async def video_scenes_partial(path: str, size: str = "normal", v: str = "") -> FileResponse:
    """Промежуточная сетка кадров (пока ролик ещё сканируется)."""
    try:
        target = fsutil.safe_path(path)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc
    size = size if size in scenes.SIZES else "normal"
    file_path = scenes.partial_sprite(target, size)
    if not file_path:
        raise HTTPException(404, "Кадры ещё не готовы")
    return FileResponse(
        file_path,
        media_type="image/jpeg",
        headers={"Cache-Control": "no-store"},
    )


@router.get("/scenes/image")
async def video_scenes_image(path: str, large: int = 0, size: str = "") -> FileResponse:
    """Сетка кадров по сценам одной картинкой."""
    try:
        target = fsutil.safe_path(path)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc
    size = size if size in scenes.SIZES else ("large" if large else "normal")
    found = scenes.cached(target, scenes.SIZES[size][0])
    if not found:
        raise HTTPException(404, "Кадры ещё не готовы")
    return FileResponse(
        found.sprite,
        media_type="image/jpeg",
        headers={"Cache-Control": "public, max-age=86400"},
    )


@router.get("/waveform")
async def audio_waveform(
    path: str,
    buckets: int = waveform.DEFAULT_BUCKETS,
    raw: bool = False,
    stereo: bool = False,
    track: int = 0,
) -> dict[str, Any]:
    """Огибающая звука для таймлайна: список пиков от 0 до 1 (моно или стерео)."""
    try:
        target = fsutil.safe_path(path)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc

    if fsutil.media_kind(target) not in {"audio", "video"}:
        raise HTTPException(400, "У этого файла нет звуковой дорожки")

    try:
        return await waveform.peaks(target, max(120, min(buckets, 24000)), raw, stereo, max(0, min(track, 31)))
    except (RuntimeError, OSError) as exc:
        raise HTTPException(500, f"Не удалось построить звуковую волну: {exc}") from exc


@router.get("/waveform/detail")
async def audio_waveform_detail(
    path: str,
    start: float = 0.0,
    end: float = 1.0,
    columns: int = 1200,
    stereo: bool = False,
    track: int = 0,
    normalize: bool = False,
) -> dict[str, Any]:
    """Детальная знаковая звуковая волна для короткого видимого отрезка при приближении."""
    try:
        target = fsutil.safe_path(path)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc

    if fsutil.media_kind(target) not in {"audio", "video"}:
        raise HTTPException(400, "У этого файла нет звуковой дорожки")

    try:
        return await waveform.detail(
            target,
            start=start,
            end=end,
            columns=columns,
            stereo=stereo,
            track=track,
            normalize=normalize,
        )
    except (RuntimeError, OSError) as exc:
        raise HTTPException(500, f"Не удалось построить детальную волну: {exc}") from exc


@router.get("/waveform/pcm")
async def audio_waveform_pcm(
    path: str,
    start: float = 0.0,
    duration: float = 8.0,
    rate: int = 44100,
    stereo: bool = False,
    track: int = 0,
    normalize: bool = False,
) -> Response:
    """Бинарная PCM-плитка (int16le) для плавной детальной волны без рывков и перезапросов."""
    try:
        target = fsutil.safe_path(path)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc

    if fsutil.media_kind(target) not in {"audio", "video"}:
        raise HTTPException(400, "У этого файла нет звуковой дорожки")

    try:
        raw_bytes, out_rate, channels, scale, actual_start, actual_end = await waveform.pcm_chunk(
            target,
            start=start,
            duration=duration,
            rate=rate,
            stereo=stereo,
            track=track,
            normalize=normalize,
        )
    except (RuntimeError, OSError) as exc:
        raise HTTPException(500, f"Не удалось прочитать звуковую плитку: {exc}") from exc

    return Response(
        content=raw_bytes,
        media_type="application/octet-stream",
        headers={
            "X-Wave-Rate": str(out_rate),
            "X-Wave-Channels": str(channels),
            "X-Wave-Scale": f"{scale:.6f}",
            "X-Wave-Start": f"{actual_start:.6f}",
            "X-Wave-End": f"{actual_end:.6f}",
            "Cache-Control": "no-store",
        },
    )


@router.get("/waveform/progress")
async def audio_waveform_progress(
    path: str,
    buckets: int = waveform.DEFAULT_BUCKETS,
    raw: bool = False,
    stereo: bool = False,
    track: int = 0,
    sid: str = "",
    wait: int = 260,
) -> dict[str, Any]:
    """Прогрессивная огибающая звука: отдаёт уже готовый левый край волны,
    пока ffmpeg продолжает читать длинный файл, и сразу ``ready: true`` на
    коротких файлах или из кэша."""
    try:
        target = fsutil.safe_path(path)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc

    if fsutil.media_kind(target) not in {"audio", "video"}:
        raise HTTPException(400, "У этого файла нет звуковой дорожки")

    try:
        return await waveform.progress(
            target,
            max(120, min(buckets, 24000)),
            raw,
            stereo,
            max(0, min(track, 31)),
            sid=sid[:48],
            wait_ms=max(0, min(wait, 1000)),
        )
    except (RuntimeError, OSError) as exc:
        raise HTTPException(500, f"Не удалось построить звуковую волну: {exc}") from exc


class WaveformStopRequest(BaseModel):
    sid: str = ""
    path: str = ""
    track: int = 0


@router.post("/waveform/stop")
async def audio_waveform_stop(payload: WaveformStopRequest) -> dict[str, bool]:
    """Останавливает незавершённый расчёт звуковой волны текущей вкладки."""
    target: Path | None = None
    if payload.path:
        try:
            target = fsutil.safe_path(payload.path)
        except (PermissionError, FileNotFoundError, ValueError):
            return {"stopped": False}
    return {"stopped": waveform.stop_session(payload.sid[:48], target, max(0, min(payload.track, 31)))}


@router.post("/delete")
async def delete_file(payload: PathRequest) -> dict[str, Any]:
    """Убирает файл в корзину — как это делает проводник.

    Безвозвратно не удаляем: промахнуться по кнопке легко, а вернуть файл
    из корзины человек умеет и без нас. Если корзины нет (не Windows),
    честно говорим об этом, а не удаляем молча навсегда.
    """
    try:
        target = fsutil.safe_path(payload.path)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc
    if target.is_dir():
        raise HTTPException(400, "Удаление папок через интерфейс не поддерживается")
    # Файл может быть ещё занят: плеер только что отпустил поток, а Windows
    # освобождает его не мгновенно. Пробуем несколько раз, прежде чем ругаться.
    last: OSError | None = None
    for attempt in range(6):
        try:
            # Обращение к оболочке Windows блокирующее — в поток его.
            await asyncio.to_thread(trash.to_trash, target)
            last = None
            break
        except FileNotFoundError:
            last = None
            break
        except OSError as exc:
            last = exc
            await asyncio.sleep(0.15 * (attempt + 1))
    if last is not None:
        raise HTTPException(
            500,
            "Файл занят другой программой — закройте его и попробуйте снова "
            f"({last})",
        )
    bus.publish("library.changed", {"path": str(target.parent)})
    return {"ok": True}


@router.post("/rename")
async def rename_file(payload: RenameRequest) -> dict[str, Any]:
    try:
        target = fsutil.safe_path(payload.path)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc

    name = fsutil.sanitize_name(payload.new_name, fallback=target.stem)
    if not name:
        raise HTTPException(400, "Пустое имя файла")
    if not Path(name).suffix:
        name = f"{name}{target.suffix}"

    destination = fsutil.unique_path(target.parent / name)
    try:
        target.rename(destination)
    except OSError as exc:
        raise HTTPException(500, f"Не удалось переименовать: {exc}") from exc
    bus.publish("library.changed", {"path": str(destination.parent)})
    return {"ok": True, "path": str(destination)}


@router.get("/keyframes")
async def video_keyframes(path: str) -> dict[str, Any]:
    """Времена опорных кадров видео — для показа границ обрезки в «Без сжатия»."""
    try:
        target = fsutil.safe_path(path)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc
    if fsutil.media_kind(target) != "video":
        return {"keyframes": []}
    from ..core import probe as media_probe

    return {"keyframes": await media_probe.keyframes(target)}
