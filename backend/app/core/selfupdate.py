"""Новая версия самой программы: узнать на GitHub и обновиться одной кнопкой.

Прежде о новой версии можно было узнать, только заглянув на страницу проекта.
Теперь программа раз в несколько часов спрашивает у GitHub последний выпуск
и, если он новее, показывает отметку рядом с номером версии в шапке.

Обновляет сам `ANVIL.exe` нового выпуска: он находит установленную копию по
записи `install.txt` и предлагает «Обновить» — меняются только файлы
программы, Python, ffmpeg и загрузчики остаются. Поэтому кнопке достаточно
скачать этот файл, записать, куда программа установлена, запустить его и
закрыть программу (свои файлы на ходу менять нельзя).

У выпуска на GitHub файл может быть не приложен — тогда берём `ANVIL.exe`
из самого репозитория по тегу выпуска: он лежит там нарочно.

Папку с исходниками (рядом `.git`) не обновляем: обновление «поверх» затёрло
бы рабочие файлы проекта. Там отметка ведёт на страницу выпуска.
"""

from __future__ import annotations

import asyncio
import json
import os
import re
import subprocess
import time
import urllib.request
from pathlib import Path
from typing import Any

from .. import __version__, paths

REPOSITORY = "Inomirec/ANVIL"
#: Как часто спрашивать GitHub. Чаще незачем: выпуски — раз в недели.
CHECK_EVERY = 6 * 3600
_cache: tuple[float, dict[str, Any] | None] | None = None


def _key(raw: str) -> tuple[int, ...]:
    return tuple(int(part) for part in re.findall(r"\d+", raw)[:4])


def _fetch() -> dict[str, Any] | None:
    request = urllib.request.Request(
        f"https://api.github.com/repos/{REPOSITORY}/releases/latest",
        headers={"User-Agent": "ANVIL", "Accept": "application/vnd.github+json"},
    )
    try:
        with urllib.request.urlopen(request, timeout=12) as answer:
            data = json.loads(answer.read().decode("utf-8", "replace"))
    except Exception:  # noqa: BLE001 — нет сети, GitHub не ответил: просто молчим
        return None
    tag = str(data.get("tag_name") or "")
    if not tag:
        return None
    asset = next(
        (item for item in data.get("assets") or [] if str(item.get("name", "")).lower() == "anvil.exe"),
        None,
    )
    return {
        "tag": tag,
        "version": tag.lstrip("vV"),
        "page": data.get("html_url") or f"https://github.com/{REPOSITORY}/releases",
        "notes": str(data.get("body") or "")[:6000],
        "exe": (asset or {}).get("browser_download_url")
        or f"https://github.com/{REPOSITORY}/raw/{tag}/ANVIL.exe",
    }


def release_page() -> str:
    """Страница последнего выпуска (или списка выпусков, если GitHub не ответил)."""
    latest = _cache[1] if _cache else None
    return latest["page"] if latest else f"https://github.com/{REPOSITORY}/releases"


def app_root() -> Path:
    """Папка программы — там, где лежат `backend` и `ANVIL.exe`."""
    return Path(__file__).resolve().parents[3]


def can_install() -> bool:
    """Можно ли обновиться кнопкой: Windows и не папка с исходниками."""
    return os.name == "nt" and not (app_root() / ".git").exists()


def _ready_file() -> Path:
    return paths.data_dir() / "update" / "ready.json"


def downloaded_version() -> str | None:
    """Версия уже скачанного `ANVIL.exe`, готового к установке."""
    marker = _ready_file()
    exe = marker.with_name("ANVIL.exe")
    if not marker.is_file() or not exe.is_file():
        return None
    try:
        data = json.loads(marker.read_text("utf-8"))
        ver = str(data.get("version") or "").strip()
        if ver and _key(ver) > _key(__version__):
            return ver
    except (OSError, ValueError):
        pass
    return None


async def check(refresh: bool = False) -> dict[str, Any]:
    """Последний выпуск и новее ли он нынешней версии."""
    global _cache
    if refresh or _cache is None or time.time() - _cache[0] > CHECK_EVERY:
        _cache = (time.time(), await asyncio.to_thread(_fetch))
    latest = _cache[1]
    newer = bool(latest and _key(latest["version"]) > _key(__version__))
    dl = downloaded_version()
    return {
        "current": __version__,
        "latest": latest["version"] if latest else None,
        "newer": newer,
        "page": latest["page"] if latest else None,
        "notes": latest["notes"] if latest and newer else "",
        "canInstall": newer and can_install(),
        "downloadedVersion": dl if (dl and can_install()) else None,
    }


def _download(url: str, target: Path, report) -> None:
    request = urllib.request.Request(url, headers={"User-Agent": "ANVIL"})
    partial = target.with_suffix(".part")
    with urllib.request.urlopen(request, timeout=30) as answer, partial.open("wb") as out:
        total = int(answer.headers.get("Content-Length") or 0)
        done = 0
        while True:
            block = answer.read(1 << 16)
            if not block:
                break
            out.write(block)
            done += len(block)
            if total:
                report(done / total)
    # Обрыв связи `read` не отличает от конца файла — сверяемся с длиной.
    if total and partial.stat().st_size != total:
        partial.unlink(missing_ok=True)
        raise RuntimeError("Загрузка оборвалась — попробуйте ещё раз")
    partial.replace(target)


def _remember_install(folder: Path) -> None:
    """Та же запись, по которой `ANVIL.exe` находит установленную копию
    (`installer.memory_file`): пусть обновит именно эту папку."""
    base = os.environ.get("APPDATA") or str(Path.home())
    record = Path(base) / "SiGameHelper" / "install.txt"
    record.parent.mkdir(parents=True, exist_ok=True)
    record.write_text(str(folder), encoding="utf-8")


async def install(ctx) -> None:
    """Скачать `ANVIL.exe` нового выпуска в фоне (программу НЕ закрывает).

    Применяется отдельно по явному подтверждению пользователя (`apply`),
    чтобы не прерывать текущую работу во время скачивания.
    """
    if not can_install():
        raise RuntimeError("Эта копия запущена из папки с исходниками — обновите её через git")
    info = await check(refresh=True)
    if not info["newer"] or not _cache or not _cache[1]:
        raise RuntimeError("Новой версии нет")
    folder = paths.data_dir() / "update"
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / "ANVIL.exe"
    ctx.progress(0.02, f"Скачиваю ANVIL {info['latest']}")
    await asyncio.to_thread(_download, _cache[1]["exe"], target, lambda share: ctx.progress(share * 0.96))
    await asyncio.to_thread(
        _ready_file().write_text,
        json.dumps({"version": info["latest"]}),
        "utf-8",
    )
    ctx.job.output = str(target)
    ctx.progress(1.0, f"ANVIL {info['latest']} скачан — можно применить обновление")


async def apply() -> None:
    """Запускает уже скачанный `ANVIL.exe` и закрывает текущее окно программы."""
    if not can_install():
        raise RuntimeError("Эта копия запущена из папки с исходниками — обновите её через git")
    target = paths.data_dir() / "update" / "ANVIL.exe"
    if not target.is_file() or not downloaded_version():
        raise RuntimeError("Сначала скачайте обновление")
    await asyncio.to_thread(_remember_install, app_root())
    # Отдельно от программы: она сейчас закроется, а мастер обновления должен жить.
    subprocess.Popen(
        [str(target)],
        cwd=str(target.parent),
        creationflags=subprocess.DETACHED_PROCESS | subprocess.CREATE_NEW_PROCESS_GROUP,
        close_fds=True,
    )

    async def _close_soon() -> None:
        await asyncio.sleep(0.8)
        from . import titlebar

        await asyncio.to_thread(titlebar.act, "close")

    asyncio.create_task(_close_soon())
