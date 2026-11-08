"""Доступ к окну приложения из обработчиков запросов.

Окно создаёт ``run.py``, а поднять его на передний план нужно из обычного
эндпоинта: когда программу запускают второй раз, вторая копия просит первую
показаться и закрывается. Держим здесь одну ссылку на обработчик, чтобы
роутеру не приходилось ничего знать про pywebview.
"""

from __future__ import annotations

from typing import Callable

_bring_to_front: Callable[[], bool] | None = None


def register(callback: Callable[[], bool]) -> None:
    """Запоминает, как показать окно. Зовётся при его создании."""
    global _bring_to_front
    _bring_to_front = callback


def has_window() -> bool:
    """Есть ли у этой копии своё окно. В режиме без окна — нет."""
    return _bring_to_front is not None


def show() -> bool:
    """Поднимает окно на передний план. False — показывать нечего."""
    if _bring_to_front is None:
        return False
    # False — окна уже нет (копия застряла на выходе и сейчас завершится).
    return _bring_to_front() is not False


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
