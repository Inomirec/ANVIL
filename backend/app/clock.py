"""Сколько прошло с запуска — для записей о скорости открытия в журнале.

Отдельный маленький файл: им пользуется и окно (``run.py``), и сервер, а
окну незачем ради этого загружать весь сервер.
"""

from __future__ import annotations

import logging
import os
import time


def process_age() -> float | None:
    """Сколько секунд назад Windows запустила этот процесс."""
    if os.name != "nt":
        return None
    import ctypes
    from ctypes import wintypes

    kernel32 = ctypes.windll.kernel32
    # Описатель — 64-битный: без явных типов ctypes обрежет его до 32 бит.
    kernel32.GetCurrentProcess.restype = wintypes.HANDLE
    kernel32.GetProcessTimes.argtypes = [wintypes.HANDLE] + [ctypes.POINTER(wintypes.FILETIME)] * 4
    times = [wintypes.FILETIME() for _ in range(4)]
    if not kernel32.GetProcessTimes(kernel32.GetCurrentProcess(), *(ctypes.byref(item) for item in times)):
        return None
    # FILETIME — сотни наносекунд с 1601 года.
    ticks = (times[0].dwHighDateTime << 32) | times[0].dwLowDateTime
    return time.time() - (ticks / 10_000_000 - 11_644_473_600)


def since_click() -> float | None:
    """Сколько секунд назад человек запустил ANVIL.exe (его передаёт запускалка)."""
    try:
        return time.time() - float(os.environ["SGH_CLICKED_AT"])
    except (KeyError, ValueError):
        return None


def note(what: str) -> None:
    """Пишет в журнал, через сколько после запуска случилось ``what``."""
    try:
        age = process_age()
        click = since_click()
    except Exception:  # noqa: BLE001 — запись о скорости не должна ронять запуск
        return
    if age is None:
        return
    text = f"{what} через {age:.2f} с после запуска программы"
    if click is not None:
        text += f" ({click:.2f} с после запуска ANVIL.exe)"
    logging.getLogger("anvil").info(text)
