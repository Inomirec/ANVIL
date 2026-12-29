"""Запасы в папке данных: сколько занимают, чистка по возрасту и по кнопке.

Всё перечисленное здесь программа умеет сделать заново: миниатюры, ленты
кадров, волны звука, картинки надписей, куски просмотра, копии
стабилизатора. Проекты, настройки, журнал, модели распознавания и готовые
субтитры сюда не входят — их не трогаем никогда.

Чистить смело можно всё, что пересоздаётся за секунды. Копии стабилизатора
считаются минутами: их убираем только по кнопке или когда копию для того же
ролика заменила более новая (`stabilize.prune`).
"""

from __future__ import annotations

import contextlib
import shutil
import time
from pathlib import Path

from ..paths import data_dir

#: Группы запасов: (имя, подпись, папки внутри data).
GROUPS: list[tuple[str, str, tuple[str, ...]]] = [
    ("library", "Миниатюры, кадры и волны файлов", ("thumbnails", "scenes", "filmstrips", "waveforms", "stream-strips", "preview", "audio-preview")),
    ("texts", "Надписи, заливки и маски монтажа", ("texts", "text", "fills", "masks", "luts", "commands")),
    ("drafts", "Собранный просмотр монтажа", ("compose",)),
    ("stabilized", "Копии стабилизатора", ("stabilized",)),
]

#: Сколько держим то, к чему давно не обращались: миниатюры, кадры, волны.
LIBRARY_AGE = 30 * 24 * 3600

#: Кэш браузера окна (уже показанное видео и картинки). Больше — стираем
#: при запуске, пока окно ещё не открыто и файлы никем не заняты.
WINDOW_CACHE_LIMIT = 150 * 1024 * 1024

#: Только что записанное не трогаем: его может прямо сейчас читать сборка.
_FRESH = 60


def _size(folder: Path) -> int:
    total = 0
    if not folder.exists():
        return 0
    for item in folder.rglob("*"):
        with contextlib.suppress(OSError):
            if item.is_file():
                total += item.stat().st_size
    return total


def summary() -> dict:
    """Сколько занимает каждая группа запасов. Читает диск — звать в потоке."""
    root = data_dir()
    groups = []
    for name, label, folders in GROUPS:
        groups.append({"id": name, "label": label, "size": sum(_size(root / folder) for folder in folders)})
    window = _size(_window_cache())
    groups.append({"id": "window", "label": "Кэш окна программы", "size": window})
    return {"groups": groups, "total": sum(group["size"] for group in groups)}


def _clear_folder(folder: Path, older_than: float | None = None) -> int:
    """Стирает файлы папки (и вложенные), не трогая только что записанные."""
    if not folder.exists():
        return 0
    now = time.time()
    removed = 0
    for item in sorted(folder.rglob("*"), key=lambda path: len(path.parts), reverse=True):
        with contextlib.suppress(OSError):
            if item.is_dir():
                item.rmdir()  # пустые папки — следом за файлами
                continue
            stamp = item.stat().st_mtime
            if now - stamp < _FRESH:
                continue
            if older_than is not None and now - stamp < older_than:
                continue
            size = item.stat().st_size
            item.unlink()
            removed += size
    return removed


def clear() -> int:
    """Кнопка «Очистить»: все запасы, которые программа сделает заново.

    Кэш окна здесь не трогаем — пока окно открыто, его файлы заняты; он
    подрезается при запуске (`trim_window_cache`).
    """
    root = data_dir()
    freed = 0
    for _, _, folders in GROUPS:
        for folder in folders:
            freed += _clear_folder(root / folder)
    return freed


def sweep() -> int:
    """Чистка по возрасту: миниатюры, кадры и волны, к которым не обращались
    `LIBRARY_AGE`. Остальные папки чистят себя сами (надписи — неделя, куски
    просмотра — по числу, стабилизатор — `stabilize.prune`)."""
    root = data_dir()
    freed = 0
    for folder in GROUPS[0][2]:
        freed += _clear_folder(root / folder, older_than=LIBRARY_AGE)
    return freed


def _window_cache() -> Path:
    return data_dir() / "window" / "EBWebView" / "Default" / "Cache"


def trim_window_cache() -> int:
    """Кэш браузера окна больше `WINDOW_CACHE_LIMIT` — стираем целиком.

    Звать до открытия окна: потом его файлы заняты. Там только уже
    показанное — куски просмотра, кадры, миниатюры; вход в YouTube и
    хранилище страницы лежат в других папках профиля.
    """
    folder = _window_cache()
    size = _size(folder)
    if size <= WINDOW_CACHE_LIMIT:
        return 0
    shutil.rmtree(folder, ignore_errors=True)
    return size
