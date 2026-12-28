"""Незаконченные задачи прошлого запуска: продолжить или забыть.

Очередь пишет в `data\\queue.json` всё, что ждёт или идёт (`JobManager.
save_soon`), — каждая задача с запросом, из которого её можно поставить
заново. Программа вылетела или её закрыли посреди пачки из сотни файлов — при
следующем запуске окно предлагает продолжить, а не выбирать и настраивать
файлы заново.

Задачу, оборванную посередине, ставим заново целиком. Её огрызок (недописанный
результат под обычным именем) убираем: иначе рядом с ним лёг бы «(2)», а
огрызок выглядел бы готовым файлом. Исключение — загрузки: недокачанное
yt-dlp продолжает сам, а заново качать гигабайты незачем.
"""

from __future__ import annotations

import contextlib
from pathlib import Path
from typing import Any

from ..models import (
    AnimationRequest,
    ComposeBuildRequest,
    DownloadItem,
    DownloadRequest,
    ExportRequest,
    FrameGrabRequest,
    RawCommandRequest,
)
from .jobs import manager


def summary() -> dict[str, Any]:
    """Сколько осталось с прошлого раза и как называются первые задачи."""
    titles = [str(item.get("title") or "") for item in manager.leftover]
    return {"count": len(titles), "titles": titles[:5]}


def _remove_partials(item: dict[str, Any]) -> None:
    for raw in item.get("partials") or ():
        base = Path(raw)
        with contextlib.suppress(OSError):
            if base.is_file():
                base.unlink()
        # Загрузчик пишет рядом куски с тем же началом имени (`.part`, `.ytdl`).
        with contextlib.suppress(OSError):
            for extra in base.parent.iterdir():
                if extra.is_file() and extra.name.startswith(base.name + "."):
                    extra.unlink()


async def resume() -> dict[str, Any]:
    """Ставит незаконченное заново. Что поставить не вышло — в ответе."""
    from . import compose, pipeline

    items, manager.leftover = manager.leftover, []
    started, failed = 0, []
    for item in items:
        kind = item.get("type")
        try:
            if kind != "download":
                _remove_partials(item)
            if kind == "export":
                pipeline.submit_export(ExportRequest.model_validate(item["request"]))
            elif kind == "animation":
                pipeline.submit_animation(AnimationRequest.model_validate(item["request"]))
            elif kind == "frame":
                pipeline.submit_frame_grab(FrameGrabRequest.model_validate(item["request"]))
            elif kind == "raw":
                pipeline.submit_raw_command(RawCommandRequest.model_validate(item["request"]))
            elif kind == "compose":
                request = ComposeBuildRequest.model_validate(item["request"])
                project = await compose.prepare(request.project)
                pipeline.submit_compose(request, project)
            elif kind == "download":
                pipeline.submit_download(
                    DownloadRequest.model_validate(item["request"]), DownloadItem.model_validate(item["item"])
                )
            elif kind == "subtitles":
                pipeline.submit_subtitles(
                    Path(item["source"]), item.get("language") or "auto", bool(item.get("by_words")),
                    Path(item["output"]) if item.get("output") else None, item.get("shape"),
                    audio_track=int(item.get("audio_track") or 0),
                )
            else:
                continue
            started += 1
        except Exception as exc:  # noqa: BLE001 — файл могли удалить, папку — отключить
            failed.append({"title": item.get("title") or "", "error": str(exc)})
    manager.save_soon()
    return {"started": started, "failed": failed}


def forget() -> None:
    """Забыть незаконченное — и убрать огрызки оборванных задач."""
    items, manager.leftover = manager.leftover, []
    for item in items:
        _remove_partials(item)
    manager.save_soon()
