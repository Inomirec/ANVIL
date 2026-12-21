"""Доступ к окну приложения из обработчиков запросов.

Окно создаёт ``run.py``, а поднять его на передний план нужно из обычного
эндпоинта: когда программу запускают второй раз, вторая копия просит первую
показаться и закрывается. Держим здесь одну ссылку на обработчик, чтобы
роутеру не приходилось ничего знать про pywebview.
"""

from __future__ import annotations

import contextlib
import ctypes
import sys
from typing import Callable

_bring_to_front: Callable[[], bool] | None = None
#: Дескриптор отдельного окна, подключившегося к фоновому серверу (`--headless`).
_attached_hwnd: int = 0


def register(callback: Callable[[], bool]) -> None:
    """Запоминает, как показать окно. Зовётся при его создании."""
    global _bring_to_front, _attached_hwnd
    _bring_to_front = callback
    _attached_hwnd = 0


def has_window() -> bool:
    """Есть ли у этой копии своё окно. В режиме без окна — нет."""
    return _bring_to_front is not None


def is_headless() -> bool:
    """Запущен ли этот сервер без собственного окна."""
    return _bring_to_front is None


def attach(hwnd: int) -> bool:
    """Запоминает отдельное окно, которое подключилось к фоновому серверу.

    Нужно, чтобы повторный запуск программы поднимал уже открытое окно,
    а не открывал ещё одно поверх него.
    """
    global _attached_hwnd
    if _bring_to_front is not None or not isinstance(hwnd, int) or hwnd <= 0:
        return False
    if sys.platform == "win32":
        with contextlib.suppress(Exception):
            if not ctypes.windll.user32.IsWindow(hwnd):
                return False
    _attached_hwnd = hwnd
    return True


def detach(hwnd: int = 0) -> None:
    """Снимает отметку о подключённом окне, когда оно закрылось."""
    global _attached_hwnd
    if not hwnd or _attached_hwnd == hwnd:
        _attached_hwnd = 0


def _show_attached() -> bool:
    """Поднимает подключённое к фоновому серверу окно по его дескриптору."""
    global _attached_hwnd
    hwnd = _attached_hwnd
    if not hwnd or sys.platform != "win32":
        _attached_hwnd = 0
        return False
    user32 = ctypes.windll.user32
    if not user32.IsWindow(hwnd) or not user32.IsWindowVisible(hwnd):
        _attached_hwnd = 0
        return False
    SW_SHOW = 5
    SW_RESTORE = 9
    user32.ShowWindow(hwnd, SW_RESTORE if user32.IsIconic(hwnd) else SW_SHOW)
    user32.SetForegroundWindow(hwnd)
    return True


def show() -> bool:
    """Поднимает окно на передний план. False — показывать нечего."""
    if _bring_to_front is not None:
        # False — окна уже нет (копия застряла на выходе и сейчас завершится).
        return _bring_to_front() is not False
    if _attached_hwnd:
        return _show_attached()
    return False


# Вход в YouTube окном программы. Окно — того же движка и с тем же профилем,
# что и окно программы, поэтому вход сохраняется между запусками, а куки
# забираются у самого окна: человеку не нужно ни расширение, ни второй браузер.
_login: Callable[[], str | None] | None = None
_forget: Callable[[], None] | None = None


def register_login(login: Callable[[], str | None], forget: Callable[[], None]) -> None:
    """Запоминает, как открыть окно входа и как из него выйти."""
    global _login, _forget
    _login, _forget = login, forget


def can_login() -> bool:
    """Можно ли войти окном. В режиме без окна — нет."""
    return _login is not None


def login() -> str | None:
    """Открывает окно входа и ждёт. Куки в формате Netscape или ``None`` —
    окно закрыли, не войдя. Блокирует — звать из отдельного потока."""
    return _login() if _login is not None else None


def forget_login() -> None:
    """Выходит из аккаунта в профиле окна. Блокирует, как и ``login``."""
    if _forget is not None:
        _forget()
