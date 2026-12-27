"""Автоматическая установка внешних инструментов: ffmpeg и Deno.

Самый неприятный шаг установки для обычного пользователя — раздобыть ffmpeg:
официальный сайт предлагает архивы .7z, которые Windows не открывает без
стороннего архиватора. Поэтому берём готовую сборку BtbN в обычном .zip —
её распаковывает стандартная библиотека Python, и от пользователя не требуется
вообще ничего.

Deno нужен ради YouTube. Сайт защищается задачками на JavaScript, и без
движка, который их решает, yt-dlp отвечает «The page needs to be reloaded» или
«Sign in to confirm you're not a bot» даже с правильными куками. Сам решатель
приезжает Python-пакетом ``yt-dlp-ejs``, а движок для него — это Deno.

Обновлять эти два инструмента, в отличие от yt-dlp, регулярно не нужно: они не
зависят от вёрстки сайтов и не «протухают».
"""

from __future__ import annotations

import asyncio
import contextlib
import json
import re
import shutil
import sys
import tempfile
import time
import zipfile
from pathlib import Path
from typing import Awaitable, Callable, Iterable

from .. import config
from ..paths import _project_root
from . import binaries

#: Релиз BtbN со сборками под Windows x64 (внутри libsvtav1, libaom, libopus,
#: libwebp, libx264/x265). Ветка стабильного FFmpeg со временем сдвигается
#: (n8.1 -> n9.0 -> n9.1 ...), и прежний архив пропадает с 404 — поэтому
#: актуальное имя файла узнаём перед скачиванием.
FFMPEG_RELEASE_API = "https://api.github.com/repos/FFmpeg-Builds/FFmpeg-Builds/releases/tags/latest"
FFMPEG_ASSETS_PAGE = "https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/expanded_assets/latest"
FFMPEG_RELEASE_BASE = "https://github.com/FFmpeg-Builds/FFmpeg-Builds/releases/download/latest/"
#: Запасная ссылка на случай, если список файлов релиза временно недоступен.
FFMPEG_URL = FFMPEG_RELEASE_BASE + "ffmpeg-n9.1-latest-win64-gpl-9.1.zip"
FFMPEG_WANTED = ("ffmpeg.exe", "ffprobe.exe")

#: Статичная стабильная GPL-сборка под Windows x64: ``ffmpeg-n9.1-latest-win64-gpl-9.1.zip``.
#: Не берёт ``master``, ``shared``, ``lgpl``, ``winarm64`` и ``.tar.xz``.
_STABLE_FFMPEG_RE = re.compile(
    r"^ffmpeg-n(\d+(?:\.\d+)*)-latest-win64-gpl(?:-\d+(?:\.\d+)*)?\.zip$"
)
_STABLE_FFMPEG_IN_HTML_RE = re.compile(
    r"ffmpeg-n\d+(?:\.\d+)*-latest-win64-gpl(?:-\d+(?:\.\d+)*)?\.zip"
)

#: Deno — движок JavaScript, на котором yt-dlp решает защиту YouTube.
DENO_URL = (
    "https://github.com/denoland/deno/releases/latest/download/"
    "deno-x86_64-pc-windows-msvc.zip"
)
DENO_WANTED = ("deno.exe",)

#: Старая экспериментальная ветка с плавающим зависанием кодирования:
#: версии вида ``N-128212-g17a4a474f4-20261030``. Стабильные ветки начинаются
#: со строчной ``n`` (``n9.0...``), а сторонние сборки имеют другой формат.
_MASTER_VERSION_RE = re.compile(r"^N-\d+-g[0-9a-f]+(?:-\d{8})?$")


def ffmpeg_needs_upgrade(info: binaries.BinaryInfo | None) -> bool:
    """True, если в нашей папке bin лежит старая экспериментальная сборка (N-...).

    Собственные сборки пользователя (явный путь в настройках, системный PATH,
    релизные или иные сборки с другим форматом версии) не трогаем.
    """
    if sys.platform != "win32":
        return False
    if not info or not info.available or not info.path or not info.version:
        return False
    overrides = config.load().binaries
    if overrides.ffmpeg or overrides.ffprobe:
        return False
    try:
        in_own_bin = Path(info.path).resolve().parent == target_dir().resolve()
    except OSError:
        return False
    if not in_own_bin:
        return False
    return bool(_MASTER_VERSION_RE.fullmatch(info.version.strip()))

ProgressCb = Callable[[float, str], Awaitable[None] | None]


def _version_key(version: str) -> tuple[int, ...]:
    return tuple(int(part) for part in version.split("."))


def _pick_stable_ffmpeg(candidates: Iterable[tuple[str, str]]) -> str | None:
    """Выбирает из списка ``(имя_файла, ссылка)`` самую свежую стабильную сборку."""
    best: tuple[tuple[int, ...], str] | None = None
    for name, url in candidates:
        match = _STABLE_FFMPEG_RE.fullmatch(name.strip())
        if not match or not url:
            continue
        key = _version_key(match.group(1))
        if best is None or key > best[0]:
            best = (key, url)
    return best[1] if best else None


def resolve_ffmpeg_url() -> str:
    """Находит прямую ссылку на самую свежую стабильную сборку ffmpeg в BtbN.

    Сначала спрашивает GitHub API. Если API ответил отказом (например, лимит
    запросов с общего IP), читает страницу списка файлов релиза — у неё этого
    лимита нет. Если недоступны оба, возвращает запасную ``FFMPEG_URL``.
    """
    import urllib.request

    from .certs import ssl_context

    ctx = ssl_context()

    with contextlib.suppress(Exception):
        request = urllib.request.Request(
            FFMPEG_RELEASE_API,
            headers={"User-Agent": "ANVIL", "Accept": "application/vnd.github+json"},
        )
        with urllib.request.urlopen(request, timeout=15, context=ctx) as response:
            data = json.loads(response.read().decode("utf-8", "replace") or "{}")
        assets = [
            (str(item.get("name") or ""), str(item.get("browser_download_url") or ""))
            for item in data.get("assets") or []
            if isinstance(item, dict)
        ]
        found = _pick_stable_ffmpeg(assets)
        if found:
            return found

    with contextlib.suppress(Exception):
        request = urllib.request.Request(FFMPEG_ASSETS_PAGE, headers={"User-Agent": "ANVIL"})
        with urllib.request.urlopen(request, timeout=15, context=ctx) as response:
            html = response.read().decode("utf-8", "replace")
        names = set(_STABLE_FFMPEG_IN_HTML_RE.findall(html))
        found = _pick_stable_ffmpeg((name, FFMPEG_RELEASE_BASE + name) for name in names)
        if found:
            return found

    return FFMPEG_URL


def target_dir() -> Path:
    return _project_root() / "bin"


def _download(url: str, destination: Path, report) -> None:
    """Скачивание блокирующим кодом — вызывается в отдельном потоке."""
    import urllib.request

    from .certs import ssl_context

    request = urllib.request.Request(url, headers={"User-Agent": "ANVIL"})
    with urllib.request.urlopen(request, timeout=60, context=ssl_context()) as response:
        total = int(response.headers.get("Content-Length") or 0)
        done = 0
        with destination.open("wb") as handle:
            while True:
                chunk = response.read(1024 * 256)
                if not chunk:
                    break
                handle.write(chunk)
                done += len(chunk)
                if total:
                    report(done / total, done, total)


def _replace_file(staging: Path, target: Path) -> None:
    """Заменяет .exe, даже если старый файл ещё держит завершающийся процесс."""
    backup = target.with_name(f"{target.name}.old")
    with contextlib.suppress(OSError):
        backup.unlink(missing_ok=True)
    for delay in (0.0, 0.3, 0.8):
        if delay:
            time.sleep(delay)
        try:
            staging.replace(target)
            return
        except OSError:
            if not target.exists():
                continue
            try:
                target.replace(backup)
                staging.replace(target)
                with contextlib.suppress(OSError):
                    backup.unlink(missing_ok=True)
                return
            except OSError:
                continue
    raise RuntimeError(
        f"Не удалось заменить {target.name}: файл занят. "
        "Дождитесь окончания текущей обработки и попробуйте снова."
    )


def _extract(archive: Path, destination: Path, wanted: tuple[str, ...]) -> list[Path]:
    """Достаёт из архива только нужные .exe, игнорируя структуру папок."""
    destination.mkdir(parents=True, exist_ok=True)
    for name in wanted:
        for suffix in (".old", ".new"):
            with contextlib.suppress(OSError):
                (destination / f"{name}{suffix}").unlink(missing_ok=True)

    extracted: list[Path] = []
    with zipfile.ZipFile(archive) as bundle:
        for entry in bundle.infolist():
            name = Path(entry.filename).name.lower()
            if name not in wanted:
                continue
            target = destination / name
            # Распаковываем во временное имя, затем атомарно подменяем целевой файл.
            staging = destination / f"{name}.new"
            with bundle.open(entry) as source, staging.open("wb") as handle:
                shutil.copyfileobj(source, handle)
            _replace_file(staging, target)
            extracted.append(target)

    return extracted


async def _install(
    *,
    url: str,
    wanted: tuple[str, ...],
    label: str,
    prefix: str,
    progress: ProgressCb | None,
) -> list[Path]:
    """Общий сценарий: скачать zip, достать нужные файлы, положить в bin."""

    async def report(value: float, message: str) -> None:
        if progress:
            result = progress(value, message)
            if asyncio.iscoroutine(result):
                await result

    loop = asyncio.get_running_loop()
    workdir = Path(tempfile.mkdtemp(prefix=prefix))
    archive = workdir / "bundle.zip"

    def on_chunk(ratio: float, done: int, total: int) -> None:
        # Колбэк приходит из рабочего потока, поэтому в цикл событий
        # возвращаемся через call_soon_threadsafe.
        megabytes = f"{done / 1048576:.0f} из {total / 1048576:.0f} МБ"
        loop.call_soon_threadsafe(
            lambda: asyncio.ensure_future(
                report(ratio * 0.9, f"Скачивание {label} · {megabytes}")
            )
        )

    try:
        await report(0.0, "Подключение к серверу загрузок")
        await loop.run_in_executor(None, _download, url, archive, on_chunk)

        await report(0.92, "Распаковка")
        extracted = await loop.run_in_executor(
            None, _extract, archive, target_dir(), wanted
        )
    finally:
        shutil.rmtree(workdir, ignore_errors=True)

    if len(extracted) < len(wanted):
        raise RuntimeError(
            f"В архиве не нашлось {', '.join(wanted)} — возможно, сборка изменилась. "
            f"Установите {label} вручную."
        )
    return extracted


async def install_ffmpeg(progress: ProgressCb | None = None) -> dict[str, object]:
    """Скачивает и распаковывает самую свежую стабильную сборку ffmpeg."""
    if progress:
        result = progress(0.0, "Поиск актуальной сборки ffmpeg")
        if asyncio.iscoroutine(result):
            await result

    url = await asyncio.to_thread(resolve_ffmpeg_url)
    extracted = await _install(
        url=url,
        wanted=FFMPEG_WANTED,
        label="ffmpeg",
        prefix="sgh-ffmpeg-",
        progress=progress,
    )

    if progress:
        result = progress(0.97, "Проверка")
        if asyncio.iscoroutine(result):
            await result

    binaries.invalidate()
    info = binaries.detect_all(refresh=True).get("ffmpeg")
    if not info or not info.available:
        raise RuntimeError(
            f"ffmpeg установлен, но не запускается: {info.error if info else 'неизвестно'}"
        )

    if progress:
        result = progress(1.0, f"Готово · ffmpeg {info.version}")
        if asyncio.iscoroutine(result):
            await result

    return {
        "path": info.path,
        "version": info.version,
        "features": info.features,
        "files": [str(item) for item in extracted],
    }


async def install_deno(progress: ProgressCb | None = None) -> dict[str, object]:
    """Скачивает Deno — без него YouTube отказывается отдавать ссылки."""
    extracted = await _install(
        url=DENO_URL,
        wanted=DENO_WANTED,
        label="Deno",
        prefix="sgh-deno-",
        progress=progress,
    )

    if progress:
        result = progress(0.97, "Проверка")
        if asyncio.iscoroutine(result):
            await result

    binaries.invalidate()
    info = binaries.detect_all(refresh=True).get("deno")
    if not info or not info.available:
        raise RuntimeError(
            f"Deno установлен, но не запускается: {info.error if info else 'неизвестно'}"
        )

    if progress:
        result = progress(1.0, f"Готово · Deno {info.version}")
        if asyncio.iscoroutine(result):
            await result

    return {
        "path": info.path,
        "version": info.version,
        "files": [str(item) for item in extracted],
    }
