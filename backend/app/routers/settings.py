"""Настройки приложения и выбор папок."""

from __future__ import annotations

import asyncio
import contextlib
import os
import string
import subprocess
import sys
import webbrowser
from pathlib import Path
from typing import Any

from fastapi import APIRouter, File, HTTPException, UploadFile
from pydantic import BaseModel, Field

from .. import config
from ..core import appwindow, binaries, download, fsutil
from ..core.events import bus
from ..models import PathRequest, PickFileRequest, SettingsPatch
from ..paths import data_dir, default_workspace

router = APIRouter(prefix="/api/settings", tags=["settings"])


@router.get("")
async def get_settings() -> dict[str, Any]:
    settings = config.load()
    data = settings.model_dump(mode="json")
    data["resolvedWorkspace"] = settings.resolved_workspace()
    data["defaultWorkspace"] = str(default_workspace())
    # Куда программа складывает готовое, пока человек не выбрал папку сам.
    data["downloadsDir"] = str(fsutil.downloads_dir())
    # Годится ли подключённый файл кук для YouTube. Сказать об этом надо
    # заранее: иначе человек узнаёт о беде, только когда ролик не скачался.
    data["cookiesYoutube"] = _cached_youtube_state(settings.download.cookies_file)
    # Вход окном программы — тот же файл кук, только собранный ею самой.
    data["cookiesLogin"] = settings.download.cookies_file == str(_login_file())
    data["canLogin"] = appwindow.can_login()
    return data


def _login_file() -> Path:
    """Куда кладутся куки, взятые у окна входа в YouTube."""
    return data_dir() / "youtube-login.txt"


@router.patch("")
async def patch_settings(patch: SettingsPatch) -> dict[str, Any]:
    try:
        settings = config.update(patch.as_dict())
    except ValueError as exc:
        raise HTTPException(422, f"Некорректные настройки: {exc}") from exc
    # Пути к бинарникам могли поменяться — сбрасываем кэш определения.
    binaries.invalidate()
    data = settings.model_dump(mode="json")
    data["resolvedWorkspace"] = settings.resolved_workspace()
    return data


@router.post("/workspaces/add")
async def add_workspace(payload: PathRequest) -> dict[str, Any]:
    """Добавляет рабочую папку (создаёт её, если не существует)."""
    path = Path(payload.path).expanduser()
    try:
        path.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        raise HTTPException(400, f"Не удалось открыть папку: {exc}") from exc

    settings = config.load()
    resolved = str(path.resolve())
    # Список нужен не пользователю, а проверке путей: файлы, обработанные в
    # прежней папке, должны оставаться доступными. Поэтому держим его коротким
    # и не показываем в интерфейсе.
    workspaces = [w for w in settings.workspaces if w != resolved]
    workspaces.insert(0, resolved)
    workspaces = workspaces[:8]
    return (
        await patch_settings(
            SettingsPatch.model_validate(
                {"workspaces": workspaces, "active_workspace": resolved}
            )
        )
    )


@router.post("/workspaces/remove")
async def remove_workspace(payload: PathRequest) -> dict[str, Any]:
    settings = config.load()
    workspaces = [w for w in settings.workspaces if w != payload.path]
    active = settings.active_workspace
    if active == payload.path:
        active = workspaces[0] if workspaces else None
    return await patch_settings(
        SettingsPatch.model_validate({"workspaces": workspaces, "active_workspace": active})
    )


@router.get("/browse")
async def browse(path: str | None = None) -> dict[str, Any]:
    """Простой обозреватель папок — работает и в браузере, и в окне приложения."""
    if not path:
        return {
            "path": None,
            "parent": None,
            "drives": _drives(),
            "entries": [
                {"name": name, "path": str(folder)}
                for name, folder in _shortcuts()
                if folder.exists()
            ],
        }

    current = Path(path).expanduser()

    def read() -> list[dict[str, str]] | None:
        # Уснувший или сетевой диск отвечает секундами — в отдельном потоке,
        # чтобы на это время не вставала вся программа.
        if not current.exists() or not current.is_dir():
            return None
        found: list[dict[str, str]] = []
        with os.scandir(current) as it:
            for entry in it:
                if entry.is_dir(follow_symlinks=False) and not entry.name.startswith("."):
                    found.append({"name": entry.name, "path": entry.path})
        return found

    try:
        entries = await asyncio.to_thread(read)
    except PermissionError as exc:
        raise HTTPException(403, "Нет доступа к этой папке") from exc
    if entries is None:
        raise HTTPException(404, "Папка не найдена")

    entries.sort(key=lambda item: item["name"].lower())
    parent = str(current.parent) if current.parent != current else None
    return {"path": str(current), "parent": parent, "drives": _drives(), "entries": entries}


@router.post("/pick-folder")
async def pick_folder() -> dict[str, Any]:
    """Нативный диалог выбора папки. Доступен только в оконном режиме."""
    try:
        import webview  # type: ignore[import-not-found]
    except ImportError:
        return {"supported": False, "path": None}

    windows = getattr(webview, "windows", [])
    if not windows:
        return {"supported": False, "path": None}

    # Окно выбора держит вызов, пока человек не нажмёт «ОК». Прямо в
    # обработчике это остановило бы весь сервер на всё это время.
    result = await asyncio.to_thread(windows[0].create_file_dialog, webview.FOLDER_DIALOG)
    if not result:
        return {"supported": True, "path": None}
    return {"supported": True, "path": str(result[0])}


@router.post("/pick-file")
async def pick_file(payload: PickFileRequest) -> dict[str, Any]:
    """Нативный диалог выбора файла — например, чтобы найти пропавший файл
    проекта. Открывается в папке, где файл лежал раньше, если она есть."""
    try:
        import webview  # type: ignore[import-not-found]
    except ImportError:
        return {"supported": False, "path": None}

    windows = getattr(webview, "windows", [])
    if not windows:
        return {"supported": False, "path": None}

    start = payload.directory if payload.directory and Path(payload.directory).is_dir() else ""
    extra: dict[str, Any] = {}
    if payload.file_types:
        extra["file_types"] = tuple(payload.file_types) + ("Все файлы (*.*)",)
    if payload.allow_multiple:
        extra["allow_multiple"] = True
    result = await asyncio.to_thread(
        windows[0].create_file_dialog, webview.OPEN_DIALOG, directory=start, **extra
    )
    if not result:
        return {"supported": True, "path": None, "paths": []}
    paths = [str(item) for item in result]
    fsutil.allow_picked(paths)
    return {"supported": True, "path": paths[0], "paths": paths}


class WebSearchRequest(BaseModel):
    """Что искать в интернете — текст ошибки."""

    query: str = Field(min_length=1, max_length=500)


@router.post("/search-web")
async def search_web(payload: WebSearchRequest) -> dict[str, bool]:
    """Открывает поиск по тексту ошибки в браузере человека.

    Адрес собираем здесь, а не берём со страницы: так сервер открывает
    только поиск и ничего больше.
    """
    from urllib.parse import quote_plus

    url = "https://www.google.com/search?q=" + quote_plus(payload.query)
    await asyncio.to_thread(webbrowser.open, url)
    return {"ok": True}


@router.post("/reveal")
async def reveal(payload: PathRequest) -> dict[str, bool]:
    """Открывает файл или папку в системном файловом менеджере."""
    target = Path(payload.path).expanduser()
    if not target.exists():
        raise HTTPException(404, "Путь не найден")
    try:
        if sys.platform == "win32":
            # Через вспомогательный скрипт, а не напрямую: "explorer /select"
            # всегда открывает НОВОЕ окно, и после проверки десятка скачанных
            # файлов человек закрывает десяток проводников.
            helper = Path(__file__).resolve().parents[3] / "scripts" / "reveal.ps1"
            if helper.exists():
                subprocess.Popen(
                    [
                        "powershell", "-NoProfile", "-ExecutionPolicy", "Bypass",
                        "-WindowStyle", "Hidden", "-File", str(helper),
                        "-Path", str(target),
                    ],
                    creationflags=binaries.CREATE_NO_WINDOW,
                )
            elif target.is_dir():
                os.startfile(str(target))  # noqa: S606 - открытие проводника
            else:
                subprocess.Popen(["explorer", "/select,", str(target)])
        elif sys.platform == "darwin":
            args = ["open"] + (["-R"] if target.is_file() else []) + [str(target)]
            subprocess.Popen(args)
        else:
            subprocess.Popen(["xdg-open", str(target if target.is_dir() else target.parent)])
    except OSError as exc:
        raise HTTPException(500, f"Не удалось открыть проводник: {exc}") from exc
    return {"ok": True}


def _drives() -> list[str]:
    if sys.platform != "win32":
        return ["/"]
    return [
        f"{letter}:\\"
        for letter in string.ascii_uppercase
        if Path(f"{letter}:\\").exists()
    ]


def _shortcuts() -> list[tuple[str, Path]]:
    home = Path.home()
    candidates = [
        ("Рабочий стол", home / "Desktop"),
        ("Рабочий стол", home / "Рабочий стол"),
        ("Загрузки", home / "Downloads"),
        ("Загрузки", home / "Загрузки"),
        ("Видео", home / "Videos"),
        ("Видео", home / "Видео"),
        ("Музыка", home / "Music"),
        ("Изображения", home / "Pictures"),
        ("Документы", home / "Documents"),
        ("Домашняя папка", home),
    ]
    seen: set[str] = set()
    result: list[tuple[str, Path]] = []
    for name, folder in candidates:
        key = str(folder)
        if key in seen:
            continue
        seen.add(key)
        result.append((name, folder))
    return result


#: Больше настоящий файл с куками не бывает — защита от случайного видео.
_COOKIES_LIMIT = 5 * 1024 * 1024


def _looks_like_cookies(text: str) -> bool:
    """Похоже ли содержимое на файл кук в формате Netscape.

    Проверяем не ради строгости, а чтобы человек сразу понял, что выбрал не
    тот файл: иначе ошибка вылезет позже и будет выглядеть как «скачивание
    сломалось».
    """
    for line in text.splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        # Строка куки — семь полей, разделённых табуляцией.
        if len(line.split("\t")) >= 6:
            return True
    return False


#: Разбор файла кук по его времени изменения: сам файл бывает в сотни
#: килобайт, а настройки читают часто.
_youtube_cache: tuple[str, float, str] | None = None


def _cached_youtube_state(path: str | None) -> str | None:
    global _youtube_cache
    if not path:
        return None
    target = Path(path)
    try:
        stamp = target.stat().st_mtime
    except OSError:
        # Путь в настройках есть, а файла нет: он мог уехать вместе с папкой
        # или быть удалён снаружи. Молчать об этом нельзя — куки при этом не
        # работают вовсе, а настройки выглядят так, будто всё на месте.
        return "missing"
    if _youtube_cache and _youtube_cache[0] == path and _youtube_cache[1] == stamp:
        return _youtube_cache[2]
    try:
        state = _youtube_state(target.read_text("utf-8", "replace"))
    except OSError:
        return None
    _youtube_cache = (path, stamp, state)
    return state


def _youtube_state(text: str) -> str:
    """Годится ли файл кук для YouTube.

    YouTube опознаёт вошедшего не по общим кукам Google, а по своей куке
    ``LOGIN_INFO`` на домене youtube.com. Без неё плеер отвечает
    «LOGIN_REQUIRED», и человек видит просьбу подтвердить, что он не робот, —
    хотя файл кук вроде бы подключён. Проверяем сразу при загрузке: иначе
    причина всплывает через несколько минут и выглядит как поломка программы.
    """
    свои = False
    for line in text.splitlines():
        parts = line.strip().split("\t")
        if len(parts) < 7 or line.startswith("#"):
            continue
        domain = parts[0].lstrip(".").lower()
        if not domain.endswith("youtube.com"):
            continue
        свои = True
        if parts[5] == "LOGIN_INFO":
            return "ok"
    return "no-login" if свои else "absent"


@router.post("/cookies")
async def upload_cookies(file: UploadFile = File(...)) -> dict[str, Any]:
    """Принимает файл с куками, выгруженный расширением браузера."""
    raw = await file.read(_COOKIES_LIMIT + 1)
    if len(raw) > _COOKIES_LIMIT:
        raise HTTPException(400, "Файл слишком большой — это точно файл с куками?")
    if not raw.strip():
        raise HTTPException(400, "Файл пустой")

    text = raw.decode("utf-8", "replace")
    if not _looks_like_cookies(text):
        raise HTTPException(
            400,
            "Не похоже на файл с куками. Нужен файл в формате Netscape — "
            "его сохраняет расширение «Get cookies.txt LOCALLY».",
        )

    target = data_dir() / "cookies.txt"
    target.write_text(text, encoding="utf-8")

    settings = config.load()
    settings.download.cookies_file = str(target)
    # Файл надёжнее чтения браузера, поэтому второй способ выключаем,
    # чтобы не гадать, какой из них сработал.
    settings.download.cookies_from_browser = None
    config.save(settings)
    return {
        "ok": True,
        "path": str(target),
        "size": len(raw),
        "youtube": _youtube_state(text),
    }


@router.post("/cookies/check")
async def check_cookies() -> dict[str, str]:
    """Спрашивает у YouTube, принимает ли он подключённые куки.

    Разбор файла говорит только о том, что в нём лежит; действителен ли вход,
    знает один YouTube. Поэтому проверка настоящая — коротким запросом.
    """
    return await download.check_cookies()


@router.post("/cookies/login")
async def login_youtube() -> dict[str, Any]:
    """Вход в YouTube окном программы: открывает окно и ждёт, пока человек
    войдёт или закроет его. Куки, взятые у окна, подключаются как файл."""
    if not appwindow.can_login():
        raise HTTPException(409, "Войти можно только в окне программы, а не в браузере")
    text = await asyncio.to_thread(appwindow.login)
    if not text:
        return {"ok": False}
    target = _login_file()
    target.write_text(text, encoding="utf-8")
    settings = config.load()
    settings.download.cookies_file = str(target)
    settings.download.cookies_from_browser = None
    config.save(settings)
    return {"ok": True}


@router.post("/cookies/clear")
async def clear_cookies() -> dict[str, Any]:
    """Забывает подключённый файл с куками и удаляет его с диска.

    Был вход окном — заодно выходим из аккаунта в профиле окна: иначе
    человек выбрал «Без них», а вход в программе так и остался бы.
    """
    settings = config.load()
    login = settings.download.cookies_file == str(_login_file())
    settings.download.cookies_file = None
    config.save(settings)
    for target in (data_dir() / "cookies.txt", _login_file()):
        with contextlib.suppress(OSError):
            target.unlink()
    if login:
        await asyncio.to_thread(appwindow.forget_login)
    return {"ok": True}


#: Куда разрешено уводить человека из программы. Список закрытый: страница
#: не должна уметь открыть в браузере что угодно.
_ALLOWED_LINKS = {
    "cookies-extension-chrome": (
        "https://chromewebstore.google.com/detail/get-cookiestxt-locally/"
        "cclelndahbckbenkjhflpdbgdldlbecc"
    ),
    "cookies-extension-firefox": (
        "https://addons.mozilla.org/ru/firefox/addon/get-cookies-txt-locally/"
    ),
}


@router.post("/open-link")
async def open_link(payload: PathRequest) -> dict[str, Any]:
    """Открывает заранее известную страницу в браузере пользователя.

    Принимаем не адрес, а его имя: так со страницы нельзя открыть
    произвольный сайт, даже если она этого захочет.
    """
    url = _ALLOWED_LINKS.get(payload.path)
    if payload.path == "release-page":
        # Страница нового выпуска — её адрес сервер знает сам, от GitHub.
        from ..core import selfupdate

        url = selfupdate.release_page()
    if not url:
        raise HTTPException(404, "Неизвестная ссылка")
    webbrowser.open(url)
    return {"ok": True, "url": url}


class LocalModel(BaseModel):
    id: str
    path: str


@router.post("/local-model")
def bind_local_model(request: LocalModel) -> dict[str, bool]:
    from ..core import ocr, speech

    path = request.path
    if path and not Path(path).is_absolute():
        raise HTTPException(422, "Выберите полный путь к модели")
    try:
        if request.id == "ocr":
            ocr.local_files(path)
            config.update({"ocr_models": path})
        else:
            item = next((m for m in speech.MODELS if m.id == request.id), None)
            if item is None:
                raise HTTPException(422, "Неизвестная модель")
            if path:
                speech.check_local(item, path)
                if item.backend == "tinyasr" and not path.lower().endswith((".tzf", ".tzf.gz")):
                    raise HTTPException(422, "Выберите модель en-ru-uk.tzf или en-ru-uk.tzf.gz")
                if item.backend == "whisper" and Path(path).suffix.lower() != ".bin":
                    raise HTTPException(422, "Выберите файл Whisper.cpp (.bin)")
            config.update({"speech": {"model": item.id, "local_paths": {item.id: path}}})
    except (RuntimeError, OSError, ValueError) as exc:
        raise HTTPException(422, str(exc)) from exc
    return {"ok": True}
