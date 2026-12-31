"""Запуск ANVIL.

Два режима:
  python run.py            — сервер + вкладка в браузере (максимальная совместимость)
  python run.py --window   — отдельное окно приложения (PyWebView / WebView2)
  python run.py --headless — только сервер, ничего не открывать

Кодирование всегда идёт в отдельных процессах ffmpeg, поэтому интерфейс
остаётся отзывчивым независимо от режима запуска.
"""

from __future__ import annotations

import argparse
import contextlib
import ctypes
import json
import logging
import os
import socket
import sys
import tempfile
import threading
import time
import traceback
import webbrowser
from pathlib import Path

# Позволяет запускать файл напрямую: python backend/run.py
sys.path.insert(0, str(Path(__file__).resolve().parent))

DEFAULT_PORT = 8756
HOST = "127.0.0.1"

#: True, когда приложение запущено без консоли (pythonw.exe или собранный .exe).
_headless_console = False


def log_file() -> Path:
    """Файл журнала. Если пакет приложения ещё не импортирован — временная папка."""
    try:
        from app.paths import ensure_dirs, logs_dir

        ensure_dirs()
        return logs_dir() / "app.log"
    except Exception:
        return Path(tempfile.gettempdir()) / "anvil.log"


def attach_streams() -> None:
    """Даёт приложению рабочие stdout/stderr.

    Под ``pythonw.exe`` и в собранном .exe без консоли оба потока равны None.
    Логгер uvicorn пишет в stderr и падает на этом при первом же сообщении,
    из-за чего окно приложения так и не открывается. Перенаправляем вывод
    в файл — заодно получаем журнал на случай разбора проблем.
    """
    global _headless_console
    if sys.stdout is not None and sys.stderr is not None:
        return

    _headless_console = True
    handle = open(log_file(), "a", encoding="utf-8", buffering=1)
    if sys.stdout is None:
        sys.stdout = handle
    if sys.stderr is None:
        sys.stderr = handle


def report_fatal(text: str) -> None:
    """Сообщает о неустранимой ошибке так, чтобы её точно увидели.

    В консольном режиме достаточно печати, а вот запуск двойным кликом консоли
    не имеет: там показываем системное окно с ошибкой, иначе пользователь видит
    ровно ничего.
    """
    with contextlib.suppress(Exception):
        print(text, file=sys.stderr)

    if _headless_console and sys.platform == "win32":
        with contextlib.suppress(Exception):
            import ctypes

            ctypes.windll.user32.MessageBoxW(
                None, text, "ANVIL — не удалось запустить", 0x10
            )


def find_free_port(preferred: int, host: str = HOST, attempts: int = 20) -> int:
    """Ищет свободный порт, начиная с предпочтительного."""
    for offset in range(attempts):
        candidate = preferred + offset
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            try:
                probe.bind((host, candidate))
                return candidate
            except OSError:
                continue
    raise RuntimeError(f"Не нашлось свободного порта в диапазоне {preferred}-{preferred + attempts}")


def running_instance(host: str, port: int) -> bool:
    """Занят ли порт уже запущенной копией ANVIL.

    Чужую программу на том же порту не трогаем: она не ответит нашей меткой,
    и мы просто уйдём искать свободный порт, как и раньше.
    """
    import urllib.error
    import urllib.request

    # Порт свободен — значит, никого там нет. Это мгновенно, а подключение к
    # пустому порту Windows отвергает только через ~2 с: запуск ждал лишние
    # полторы секунды. Без SO_REUSEADDR: с ним Windows дала бы занять и
    # чужой порт.
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        try:
            probe.bind((host, port))
            return False
        except OSError:
            pass

    try:
        with urllib.request.urlopen(f"http://{host}:{port}/api/status", timeout=1.5) as answer:
            data = json.loads(answer.read().decode("utf-8", "replace"))
    except (OSError, urllib.error.URLError, ValueError):
        return False
    # Старая метка — копия, запущенная до переименования: её тоже узнаём,
    # иначе две копии разошлись бы по разным портам.
    return isinstance(data, dict) and data.get("app") in {"anvil", "sigame-helper"}


def show_running_instance(host: str, port: int) -> tuple[bool, bool]:
    """Просит уже запущенную копию показать своё окно.

    Возвращает ``(shown, headless)``: показала ли прежняя копия окно и
    работает ли она в фоновом режиме без собственного окна.
    """
    import urllib.error
    import urllib.request

    # Windows не даёт чужому процессу выйти на передний план, пока владелец
    # текущего переднего плана не разрешит. Владелец сейчас мы — только что
    # запустились, — поэтому разрешаем это кому угодно (ASFW_ANY).
    if sys.platform == "win32":
        with contextlib.suppress(Exception):
            ctypes.windll.user32.AllowSetForegroundWindow(-1)

    request = urllib.request.Request(f"http://{host}:{port}/api/window/show", method="POST")
    try:
        with urllib.request.urlopen(request, timeout=3) as answer:
            data = json.loads(answer.read().decode("utf-8", "replace"))
            return bool(data.get("shown")), bool(data.get("headless"))
    except (OSError, urllib.error.URLError, ValueError):
        return False, False


def _notify_attached_window(host: str, port: int, action: str, hwnd: int) -> None:
    """Сообщает фоновому серверу дескриптор подключённого к нему окна."""
    import urllib.error
    import urllib.request

    body = json.dumps({"hwnd": hwnd}).encode("utf-8")
    request = urllib.request.Request(
        f"http://{host}:{port}/api/window/{action}",
        data=body,
        headers={"Content-Type": "application/json"},
        method="POST",
    )
    with contextlib.suppress(OSError, urllib.error.URLError, ValueError):
        with urllib.request.urlopen(request, timeout=1.5):
            pass


class _WindowJsApi:
    """Прямой мост для верхней панели окна и экрана запуска (pywebview -> Python).

    Работает локально в процессе самого окна: благодаря этому своя строка
    заголовка и кнопки «свернуть / развернуть / закрыть» работают и когда
    окно подключено к отдельному фоновому серверу, и даже если тот сервер
    уже остановился.
    """

    def __init__(self, on_ready=None) -> None:
        self._on_ready = on_ready

    def windowState(self) -> dict[str, bool]:
        from app.core import titlebar

        return titlebar.state()

    def windowAction(self, action: str) -> dict[str, bool]:
        if action not in {"drag", "resize-top", "minimize", "maximize", "close"}:
            return {"done": False}
        from app.core import titlebar

        return {"done": titlebar.act(action)}

    def appReady(self) -> dict[str, bool]:
        if self._on_ready:
            self._on_ready()
        return {"ok": True}


def bring_to_front(window) -> bool:
    """Разворачивает окно и кладёт его поверх остальных.

    Окно уже закрыто или не отвечает/исчезло, а процесс почему-то жив — значит,
    эта копия застряла и только держит порт: новый запуск видит «уже запущено»
    и ничего не открывает. Такая копия завершается сама, а вторая получает
    «нет» и открывает программу как обычно.
    """
    log = logging.getLogger("anvil")

    def kill_stuck(reason: str) -> bool:
        log.warning("%s — завершаю зависшую копию", reason)
        threading.Timer(0.2, lambda: os._exit(0)).start()
        return False

    form = getattr(window, "native", None)
    if sys.platform == "win32":
        if form is None or bool(getattr(form, "IsDisposed", False)):
            return kill_stuck("окно уже закрыто, а программа не завершилась")
        try:
            # .NET отдаёт дескриптор как IntPtr — числом он становится только
            # через ToInt64(), обычный int() на нём спотыкается.
            handle = int(form.Handle.ToInt64())
        except Exception:
            handle = 0
        user32 = ctypes.windll.user32
        if not handle or not user32.IsWindow(handle):
            return kill_stuck("окна больше нет, хотя процесс ещё жив")
        with contextlib.suppress(Exception):
            window.restore()
        with contextlib.suppress(Exception):
            window.show()
        try:
            user32.ShowWindow(handle, 9)  # SW_RESTORE
            user32.SetForegroundWindow(handle)
        except Exception:
            log.warning("не удалось поднять окно", exc_info=True)
            return kill_stuck("не удалось поднять окно")
        if not user32.IsWindow(handle) or not user32.IsWindowVisible(handle):
            return kill_stuck("окно не отображается, хотя процесс ещё жив")
        log.info("окно поднято по просьбе второй копии")
        return True

    with contextlib.suppress(Exception):
        window.restore()
    with contextlib.suppress(Exception):
        window.show()
    return True


def wait_until_up(host: str, port: int, timeout: float = 20.0, thread=None) -> bool:
    """Ждёт, пока сервер начнёт принимать соединения.

    Упавший при старте сервер (его поток завершился) ждать незачем.
    """
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        if thread is not None and not thread.is_alive():
            return False
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
            probe.settimeout(0.4)
            if probe.connect_ex((host, port)) == 0:
                return True
        time.sleep(0.15)
    return False


class ServerHandle:
    """Сервер, который поднимается в фоновом потоке.

    Загрузка самого сервера (FastAPI и вся программа) занимает около
    секунды. Делаем её в том же потоке, что и работу сервера: окно тем
    временем уже создаётся, и движок окна разогревается параллельно.
    """

    def __init__(self, host: str, port: int, log_level: str) -> None:
        self.server = None
        self.thread = threading.Thread(
            target=self._run, args=(host, port, log_level), name="uvicorn", daemon=True
        )
        self.thread.start()

    def _run(self, host: str, port: int, log_level: str) -> None:
        import uvicorn

        # Сервер пускает только запросы на свой адрес (см. app.main.foreign_request).
        os.environ["SGH_HOST"] = host
        from app.main import app

        config = uvicorn.Config(
            app,
            host=host,
            port=port,
            log_level=log_level,
            access_log=False,
            # SSE-поток живёт долго: не даём воркеру рвать соединение по таймауту.
            timeout_keep_alive=75,
        )
        self.server = uvicorn.Server(config)
        self.server.run()

    def stop(self) -> None:
        if self.server is not None:
            self.server.should_exit = True


def run_server(host: str, port: int, *, log_level: str = "info") -> ServerHandle:
    """Поднимает сервер в фоновом потоке и сразу возвращается."""
    return ServerHandle(host, port, log_level)


def _set_window_icon(window, icon: Path) -> None:
    """Ставит окну собственную иконку.

    PyWebView на Windows свой параметр ``icon`` не использует: он жёстко
    берёт значок у ``sys.executable``, то есть у pythonw.exe. Поэтому
    программа и показывалась среди открытых приложений как файл Python.

    Меняем значок у самой формы окна. Послать окну ``WM_SETICON`` тоже
    можно, но WinForms при следующей перерисовке возвращает свой обратно,
    а свойство формы держится.
    """
    log = logging.getLogger("anvil")
    form = getattr(window, "native", None)
    if form is None:
        log.warning("окно ещё не создано — иконку поставить не на что")
        return
    try:
        import clr  # noqa: F401 - подключает мост к .NET

        clr.AddReference("System.Drawing")
        from System import Action  # type: ignore[import-not-found]
        from System.Drawing import Icon  # type: ignore[import-not-found]

        # Свойства формы меняются только из её собственного потока.
        form.Invoke(Action(lambda: setattr(form, "Icon", Icon(str(icon)))))
        log.info("иконка окна установлена")
    except Exception:
        log.warning("не удалось поставить иконку окна", exc_info=True)


def _custom_titlebar(window) -> None:
    """Меняет белую системную строку заголовка на нашу верхнюю панель.

    Как именно — в ``app/core/titlebar.py``. Не вышло — остаётся обычная
    строка, а страница своих кнопок окна не рисует.
    """
    log = logging.getLogger("anvil")
    form = getattr(window, "native", None)
    if form is None:
        return
    try:
        import clr  # noqa: F401 - подключает мост к .NET
        from System import Action  # type: ignore[import-not-found]

        from app.core import titlebar

        handle = int(form.Handle.ToInt64())
        if titlebar.install(handle, lambda job: form.Invoke(Action(job)), _minimum_size()):
            # Страница уже нарисована со строкой заголовка — пусть узнает,
            # что теперь кнопки окна её.
            window.evaluate_js("window.dispatchEvent(new Event('sgh:titlebar'))")
    except Exception:
        log.warning("своя строка заголовка не поставлена", exc_info=True)


#: Подписка на перетаскивание живёт ровно один раз: страница у нас одна,
#: а событие «страница загрузилась» приходит и при обновлении окна.
_drop_ready = False

#: Обработчик разрешений встроенного браузера. Держим ссылку, чтобы .NET не
#: остался с обработчиком, который сборщик мусора Python уже убрал.
_permission_handler = None

#: Обработчик переходов встроенного браузера — не даёт уйти назад на заставку.
_navigation_handler = None

#: Обработчик полноэкранного режима WebView2 — разворачивает само окно поверх панели задач.
_fullscreen_handler = None


def _enable_fullscreen(window) -> None:
    """Связывает ``requestFullscreen()`` на странице с полноэкранным режимом окна Windows.

    По правилам WebView2 сама страница разворачивается только до границ окна,
    а перевести окно на весь монитор (поверх панели задач) должно приложение
    по событию ``ContainsFullScreenElementChanged``.
    """
    global _fullscreen_handler

    log = logging.getLogger("anvil")
    if _fullscreen_handler is not None:
        return
    form = getattr(window, "native", None)
    browser = getattr(getattr(form, "browser", None), "webview", None)
    if form is None or browser is None:
        return
    try:
        from System import Action  # type: ignore[import-not-found]

        from app.core import titlebar

        def handler(sender, _args) -> None:
            try:
                want = bool(sender.ContainsFullScreenElement)
                handle = int(form.Handle.ToInt64())
                if titlebar.set_fullscreen(want, hwnd=handle, on_ui_thread=True):
                    log.info("полноэкранный режим окна: %s", "вкл" if want else "выкл")
            except Exception:
                log.warning("не удалось переключить полноэкранный режим окна", exc_info=True)

        def attach() -> None:
            browser.CoreWebView2.ContainsFullScreenElementChanged += handler
            log.info("полноэкранный режим окна подключён к WebView2")

        _fullscreen_handler = handler
        form.Invoke(Action(attach))
    except Exception:
        _fullscreen_handler = None
        log.warning("полноэкранный режим окна не подключён", exc_info=True)


def _lock_navigation(window, url: str) -> None:
    """Запрещает окну уходить со страницы программы на пустую заставку.

    При запуске окно сначала открывает заставку цвета фона (`_SPLASH`), затем
    переходит на адрес сервера — и заставка остаётся в истории «Назад». Нажатие
    боковой кнопки мыши (Mouse 4), Alt+← или свайп возвращали WebView2 на
    заставку, и интерфейс полностью пропадал за пустым серым экраном.
    """
    global _navigation_handler

    log = logging.getLogger("anvil")
    if _navigation_handler is not None:
        return
    form = getattr(window, "native", None)
    browser = getattr(getattr(form, "browser", None), "webview", None)
    if form is None or browser is None:
        return
    try:
        from System import Action  # type: ignore[import-not-found]

        origin = url.rstrip("/")

        def allowed(uri: str) -> bool:
            return uri == origin or uri.startswith(origin + "/") or uri.startswith(origin + "?") or uri.startswith(origin + "#")

        def handler(_sender, args) -> None:
            try:
                target = str(args.Uri or "")
                if not allowed(target):
                    args.Cancel = True
                    log.info("отменён переход окна со страницы программы на %s", target)
            except Exception:
                log.warning("не удалось проверить переход окна", exc_info=True)

        def attach() -> None:
            core = browser.CoreWebView2
            core.NavigationStarting += handler
            with contextlib.suppress(Exception):
                core.Settings.IsSwipeNavigationEnabled = False
            log.info("переход со страницы программы заблокирован")

        _navigation_handler = handler
        form.Invoke(Action(attach))
    except Exception:
        _navigation_handler = None
        log.warning("защита от ухода со страницы не настроена", exc_info=True)


def _allow_microphone(window) -> None:
    """Микрофон своей странице — без вопроса.

    Без этого WebView2 спрашивает сам, своим окошком, и ответ «Запретить»
    он запоминает: нажал мимо один раз — запись голоса больше не работает,
    и вернуть её из программы нечем. Спрашивать незачем: страница своя,
    микрофон включается только кнопкой записи. Чужим адресам ничего не
    даём. Запрет в самой Windows («Конфиденциальность → Микрофон») остаётся в
    силе — о нём окно скажет при записи.
    """
    global _permission_handler

    log = logging.getLogger("anvil")
    if _permission_handler is not None:
        return
    form = getattr(window, "native", None)
    browser = getattr(getattr(form, "browser", None), "webview", None)
    if form is None or browser is None:
        return
    try:
        from urllib.parse import urlparse

        from System import Action  # type: ignore[import-not-found]
        from Microsoft.Web.WebView2.Core import (  # type: ignore[import-not-found]
            CoreWebView2PermissionKind,
            CoreWebView2PermissionState,
        )

        def handler(_sender, args) -> None:
            try:
                own = urlparse(str(args.Uri)).hostname in {"127.0.0.1", "localhost"}
                if own and args.PermissionKind == CoreWebView2PermissionKind.Microphone:
                    args.State = CoreWebView2PermissionState.Allow
                    log.info("микрофон разрешён странице программы")
            except Exception:
                log.warning("не удалось ответить на запрос разрешения", exc_info=True)

        def attach() -> None:
            browser.CoreWebView2.PermissionRequested += handler
            log.info("микрофон для страницы программы — без вопроса")

        _permission_handler = handler
        form.Invoke(Action(attach))
    except Exception:
        _permission_handler = None
        log.warning("разрешение микрофона не настроено", exc_info=True)


#: Страница входа Google, после которой возвращают на YouTube. Уже вошедшего
#: Google сразу отправляет дальше — так «Войти заново» берёт вход мгновенно.
_LOGIN_URL = (
    "https://accounts.google.com/ServiceLogin?service=youtube"
    "&continue=https%3A%2F%2Fwww.youtube.com%2F"
)


def _netscape_cookies(jars) -> str:
    """Куки окна (``SimpleCookie``) в формате Netscape — как у расширений."""
    from email.utils import parsedate_to_datetime

    lines = ["# Netscape HTTP Cookie File"]
    for jar in jars:
        for name, morsel in jar.items():
            domain = morsel["domain"] or ".youtube.com"
            expires = 0
            with contextlib.suppress(Exception):
                if morsel["expires"]:
                    expires = max(0, int(parsedate_to_datetime(morsel["expires"]).timestamp()))
            lines.append("\t".join([
                domain, "TRUE" if domain.startswith(".") else "FALSE", morsel["path"] or "/",
                "TRUE" if morsel["secure"] else "FALSE", str(expires), name, morsel.value,
            ]))
    return "\n".join(lines) + "\n"


def _youtube_login(icon: Path) -> str | None:
    """Открывает окно входа и ждёт, пока YouTube откроется вошедшим.

    Окно — того же движка и с той же папкой профиля, что и окно программы:
    Google пускает в него так же, как в браузер (проверено), а вход живёт
    между запусками. Куки берём у окна, как только на youtube.com появилась
    метка входа ``LOGIN_INFO``, и закрываем его сами. Из своего профиля их
    больше никто не трогает, поэтому они не стареют от обычного пользования
    браузером, как выгруженные из него.
    """
    import webview
    from urllib.parse import urlparse

    log = logging.getLogger("anvil")
    done = threading.Event()
    found: dict[str, str] = {}
    window = webview.create_window("Вход в YouTube", _LOGIN_URL, width=520, height=760)

    def loaded() -> None:
        host = urlparse(window.get_current_url() or "").hostname or ""
        if not host.endswith("youtube.com") or host.startswith("consent."):
            return
        try:
            jars = window.get_cookies()
        except Exception:
            log.warning("не удалось взять куки у окна входа", exc_info=True)
            return
        if any("LOGIN_INFO" in jar for jar in jars):
            found["text"] = _netscape_cookies(jars)
            done.set()
            with contextlib.suppress(Exception):
                window.destroy()

    # Куки берутся с ожиданием ответа окна — не в его же потоке.
    window.events.loaded += lambda: threading.Thread(target=loaded, daemon=True).start()
    window.events.closed += done.set
    if icon.exists() and sys.platform == "win32":
        window.events.shown += lambda: _set_window_icon(window, icon)
    done.wait(timeout=1800)
    log.info("вход в YouTube окном: %s", "выполнен" if found else "окно закрыто без входа")
    return found.get("text")


def _enable_file_drop(window) -> None:
    """Учит окно принимать файлы, перетащенные из проводника.

    Сама страница видит у брошенного файла только имя: путей браузеры не
    отдают из соображений безопасности. Зато WebView2 умеет передать окну
    вместе с броском и сами файлы — на этом построен штатный обработчик
    ``drop`` в pywebview, где у каждого файла есть настоящий путь
    (``pywebviewFullPath``).

    Трогать ``AllowExternalDrop`` у браузера нельзя: стоит забрать
    перетаскивание у страницы, и Windows рисует перечёркнутый курсор — бросок
    не доходит уже ни до кого. Ровно так мы и сломали это в прошлый раз.
    """
    global _drop_ready

    log = logging.getLogger("anvil")
    if _drop_ready:
        return

    # pywebview сверяет имя брошенного файла с путём из окна через
    # `unquote`: «картинка%3F.webp» превращается в «картинка?.webp», имя не
    # совпадает, и файл молча теряется (а у пути с «%20» в папке портится и
    # сам путь). Окно кладёт пути в общий список — пусть знак «%» ложится
    # туда уже как «%25»: `unquote` вернёт ровно исходное имя и путь.
    with contextlib.suppress(Exception):
        from webview.dom import _dnd_state

        class _PercentSafe(list):
            def __iadd__(self, items):
                return super().__iadd__(
                    [tuple(str(part).replace("%", "%25") for part in item) for item in items]
                )

        if not isinstance(_dnd_state.get("paths"), _PercentSafe):
            _dnd_state["paths"] = _PercentSafe(_dnd_state.get("paths") or [])

    def on_drop(event) -> None:
        """Достаёт пути и отдаёт их странице обычным событием."""
        try:
            files = (event or {}).get("dataTransfer", {}).get("files") or []
            names = [str(file.get("name")) for file in files if isinstance(file, dict)]
            paths = [
                file["pywebviewFullPath"]
                for file in files
                if isinstance(file, dict) and file.get("pywebviewFullPath")
            ]
            log.info(
                "перетащено файлов: %s из %s (%s)",
                len(paths), len(files), ", ".join(names) or "без имён",
            )
            if not paths:
                # Путь теряется между окном и страницей: WebView2 отдаёт файлы
                # окну отдельно от события, а pywebview сопоставляет их по имени.
                # Без этой записи причина невидима — в окне просто ничего не
                # происходит.
                with contextlib.suppress(Exception):
                    from webview.dom import _dnd_state

                    log.warning(
                        "путь не пришёл: окно получило путей %s, ждали для %s",
                        len(_dnd_state.get("paths", [])), names,
                    )
                # Иначе в окне просто ничего не происходит, и непонятно почему.
                if names:
                    window.evaluate_js(
                        "window.dispatchEvent(new CustomEvent('sgh:drop-lost',"
                        f" {{ detail: {json.dumps(names, ensure_ascii=False)} }}))"
                    )
                return
            payload = json.dumps(paths, ensure_ascii=False)
            # Засекаем передачу пути странице: если открытие ощущается
            # медленным, по журналу сразу видно, здесь задержка или дальше.
            started = time.monotonic()
            window.evaluate_js(
                "window.dispatchEvent(new CustomEvent('sgh:drop',"
                f" {{ detail: {payload} }}))"
            )
            log.info("путь передан странице за %.0f мс", (time.monotonic() - started) * 1000)
        except Exception:
            log.warning("не удалось принять перетащенные файлы", exc_info=True)

    try:
        from webview.dom import DOMEventHandler

        window.dom.document.events.drop += DOMEventHandler(on_drop, prevent_default=True)
        _drop_ready = True
        log.info("перетаскивание файлов включено")
    except Exception:
        log.warning("перетаскивание файлов включить не удалось", exc_info=True)


#: Меньше этого (в точках интерфейса) окно не сжимается: на 1150 × 720
#: все панели ещё помещаются в одну строку, дальше начинают обрезаться.
#: Уже всех — панель инструментов картинки с инструментом «Текст».
MIN_WIDTH, MIN_HEIGHT = 1150, 720
#: С каким размером окно открывается в первый раз.
START_WIDTH, START_HEIGHT = 1280, 800


def _minimum_size() -> tuple[int, int]:
    """Наименьший размер окна — с невидимой рамкой, за которую окно тянут.

    Размеры задаются точками интерфейса: окно, знающее масштаб каждого
    монитора, само умножает их на масштаб того монитора, где стоит. Своё
    умножение сверху дало бы окно в 1.25 раза больше при 125%.
    """
    return MIN_WIDTH + 20, MIN_HEIGHT + 18


#: Пустая тёмная страница для скрытого главного окна до готовности сервера.
_BLANK = (
    "<!doctype html><html><body style='margin:0;background:#1b1b1b'></body></html>"
)

#: Размер компактного экрана запуска (точки интерфейса).
SPLASH_WIDTH, SPLASH_HEIGHT = 280, 320


def _splash_html(version: str, initial_status: str) -> str:
    """Компактный экран запуска с анимированным логотипом ANVIL и живым статусом."""
    safe_ver = version.replace("<", "").replace(">", "")
    safe_status = initial_status.replace("<", "").replace(">", "")
    return f"""<!doctype html>
<html lang="ru">
<head>
<meta charset="utf-8" />
<style>
  * {{ box-sizing: border-box; user-select: none; -webkit-user-select: none; }}
  html, body {{
    margin: 0; padding: 0; width: 100%; height: 100%;
    overflow: hidden; background: #1b1b1b; color: #e8e8e8;
    font-family: 'Segoe UI', system-ui, -apple-system, sans-serif;
  }}
  .card {{
    position: relative; width: 100%; height: 100%;
    display: flex; flex-direction: column; align-items: center; justify-content: center;
    padding: 28px 24px 26px;
    background:
      radial-gradient(180px 160px at 50% 38%, rgba(22, 156, 145, 0.14), transparent 72%),
      linear-gradient(180deg, #212121 0%, #191919 100%);
    border: 1px solid rgba(255, 255, 255, 0.08);
    border-radius: 14px;
  }}
  .emblem {{
    position: relative; width: 92px; height: 92px;
    display: flex; align-items: center; justify-content: center;
    margin-bottom: 18px;
  }}
  .ring {{
    position: absolute; inset: 0;
    animation: spin 3.2s linear infinite;
  }}
  .logo {{
    width: 58px; height: 58px;
    filter: drop-shadow(0 6px 18px rgba(0, 0, 0, 0.55));
  }}
  .corners {{
    transform-origin: 32px 32px;
    animation: breathe 2.2s ease-in-out infinite;
  }}
  .tri {{
    transform-origin: 32px 32px;
    animation: pulse 2.2s ease-in-out infinite;
  }}
  .title {{
    font-size: 20px; font-weight: 700; letter-spacing: 0.14em;
    color: #f3f3f3; margin: 0;
  }}
  .ver {{
    margin-top: 4px; font-size: 11px; letter-spacing: 0.06em;
    color: rgba(255, 255, 255, 0.38); font-variant-numeric: tabular-nums;
  }}
  .footer {{
    position: absolute; left: 24px; right: 24px; bottom: 22px;
    display: flex; flex-direction: column; align-items: center; gap: 10px;
  }}
  .status {{
    font-size: 12px; color: rgba(255, 255, 255, 0.62);
    white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 100%;
    transition: opacity 160ms ease;
  }}
  .bar {{
    position: relative; width: 100%; height: 2px; border-radius: 2px;
    background: rgba(255, 255, 255, 0.08); overflow: hidden;
  }}
  .bar::after {{
    content: ''; position: absolute; top: 0; left: -40%; width: 42%; height: 100%;
    border-radius: 2px;
    background: linear-gradient(90deg, transparent, #169c91, #28bfb2, transparent);
    animation: slide 1.35s cubic-bezier(0.4, 0, 0.2, 1) infinite;
  }}
  @keyframes spin {{
    to {{ transform: rotate(360deg); }}
  }}
  @keyframes breathe {{
    0%, 100% {{ transform: scale(1); opacity: 0.92; }}
    50% {{ transform: scale(1.07); opacity: 1; }}
  }}
  @keyframes pulse {{
    0%, 100% {{ transform: scale(1); opacity: 0.9; }}
    50% {{ transform: scale(0.94); opacity: 1; }}
  }}
  @keyframes slide {{
    0% {{ left: -42%; }}
    100% {{ left: 100%; }}
  }}
</style>
</head>
<body>
  <div class="card">
    <div class="emblem">
      <svg class="ring" viewBox="0 0 92 92" fill="none">
        <circle cx="46" cy="46" r="43" stroke="rgba(255,255,255,0.06)" stroke-width="1.5" />
        <path d="M46 3 A43 43 0 0 1 89 46" stroke="url(#g)" stroke-width="2" stroke-linecap="round" />
        <defs>
          <linearGradient id="g" x1="46" y1="3" x2="89" y2="46" gradientUnits="userSpaceOnUse">
            <stop offset="0%" stop-color="#169c91" stop-opacity="0" />
            <stop offset="100%" stop-color="#28bfb2" stop-opacity="0.95" />
          </linearGradient>
        </defs>
      </svg>
      <svg class="logo" viewBox="0 0 64 64" fill="none">
        <rect x="4" y="4" width="56" height="56" rx="14" fill="#161616" stroke="rgba(255,255,255,0.08)" stroke-width="1.5" />
        <g class="corners" stroke="#169c91" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round">
          <path d="M16 24 V16 H24" />
          <path d="M40 16 H48 V24" />
          <path d="M48 40 V48 H40" />
          <path d="M24 48 H16 V40" />
        </g>
        <polygon class="tri" points="27,22 44,32 27,42" fill="#f3f3f3" />
      </svg>
    </div>
    <h1 class="title">ANVIL</h1>
    <div class="ver">{safe_ver}</div>
    <div class="footer">
      <div id="status" class="status">{safe_status}</div>
      <div class="bar"></div>
    </div>
  </div>
  <script>
    window.__setStatus = function(text) {{
      var el = document.getElementById('status');
      if (el) el.textContent = text;
    }};
  </script>
</body>
</html>"""


_splash_deactivate_handler = None


def _style_splash_window(splash, revealed: threading.Event | None = None, icon: Path | None = None) -> None:
    """Скругляет углы окна заставки, ставит иконку и сворачивает его при клике мимо."""
    global _splash_deactivate_handler
    if sys.platform != "win32":
        return
    if icon is not None and icon.exists():
        _set_window_icon(splash, icon)
    form = getattr(splash, "native", None)
    if form is None:
        return
    try:
        hwnd = int(form.Handle.ToInt64())
    except Exception:
        return
    if not hwnd:
        return
    # Windows 11: родные сглаженные скруглённые углы с тенью (DWMWA_WINDOW_CORNER_PREFERENCE = 33, DWMWCP_ROUND = 2).
    pref = ctypes.c_int(2)
    hr = -1
    with contextlib.suppress(Exception):
        hr = int(
            ctypes.windll.dwmapi.DwmSetWindowAttribute(
                ctypes.c_void_p(hwnd), 33, ctypes.byref(pref), ctypes.sizeof(pref)
            )
        )
    if hr != 0:
        # Запасной путь для Windows 10 — скруглённый регион окна.
        with contextlib.suppress(Exception):
            w = int(form.Width)
            h = int(form.Height)
            rgn = ctypes.windll.gdi32.CreateRoundRectRgn(0, 0, w + 1, h + 1, 24, 24)
            if rgn:
                ctypes.windll.user32.SetWindowRgn(ctypes.c_void_p(hwnd), ctypes.c_void_p(rgn), True)

    # Даём окну без рамки стиль WS_MINIMIZEBOX, чтобы клик по значку в панели
    # задач Windows корректно разворачивал и сворачивал заставку.
    with contextlib.suppress(Exception):
        GWL_STYLE = -16
        WS_MINIMIZEBOX = 0x00020000
        style = ctypes.windll.user32.GetWindowLongW(ctypes.c_void_p(hwnd), GWL_STYLE)
        if not (style & WS_MINIMIZEBOX):
            ctypes.windll.user32.SetWindowLongW(
                ctypes.c_void_p(hwnd), GWL_STYLE, style | WS_MINIMIZEBOX
            )

    # При клике мимо окна (потере фокуса) автоматически сворачиваем заставку
    # в панель задач, чтобы не мешала по центру экрана, пока грузится программа.
    with contextlib.suppress(Exception):
        from System import Action  # type: ignore[import-not-found]
        from System.Windows.Forms import FormWindowState  # type: ignore[import-not-found]

        def on_deactivate(_sender, _args) -> None:
            if revealed is not None and revealed.is_set():
                return
            with contextlib.suppress(Exception):
                if not form.IsDisposed and form.WindowState != FormWindowState.Minimized:
                    form.WindowState = FormWindowState.Minimized

        def attach() -> None:
            form.ShowInTaskbar = True
            form.MinimizeBox = True
            form.TopMost = False
            form.Deactivate += on_deactivate

        _splash_deactivate_handler = on_deactivate
        form.Invoke(Action(attach))


def _set_splash_status(splash, text: str) -> None:
    with contextlib.suppress(Exception):
        splash.evaluate_js(f"window.__setStatus && window.__setStatus({json.dumps(text, ensure_ascii=False)})")


def _open_when_ready(window, splash, url: str, server_up, server_failed, outcome: dict, reveal) -> None:
    """Открывает интерфейс в скрытом окне, когда сервер ответит, и обновляет статус заставки."""
    splash.events.loaded.wait(10)
    if not server_up():
        outcome["value"] = "failed"
        with contextlib.suppress(Exception):
            splash.destroy()
        server_failed()
        with contextlib.suppress(Exception):
            window.destroy()
        return
    _set_splash_status(splash, "Прогружается интерфейс…")
    # Сначала пустая заготовка: если открыть адрес раньше, чем движок окна готов,
    # он, проснувшись, сам перейдёт на неё — и интерфейс не появится.
    window.events.loaded.wait(20)
    window.load_url(url)
    # Страховка: если страница по какой-то причине не позвала `appReady`,
    # всё равно открываем окно через несколько секунд.
    threading.Timer(5.0, reveal).start()


def _on_app_page(window, url: str, action):
    """Обработчик, который срабатывает только на странице программы.

    Окно загружает две страницы: заставку, потом сам интерфейс. Разовые
    настройки страницы (перетаскивание файлов) на заставке потерялись бы
    вместе с ней.
    """

    def handler() -> None:
        current = ""
        with contextlib.suppress(Exception):
            current = str(window.get_current_url() or "")
        if current.startswith(url):
            action()

    return handler


def launch_window(
    url: str,
    port: int,
    server_up,
    server_failed,
    *,
    attach_to: tuple[str, int] | None = None,
    log_level: str = "info",
) -> str:
    """Открывает окно программы и держит его до закрытия.

    ``shown`` — окно было и закрыто; ``failed`` — сервер не поднялся (об этом
    уже сказано человеку); ``unavailable`` — окна нет, нужен браузер.
    Если задан ``attach_to``, окно подключается к уже работающему фоновому
    серверу, не поднимая свой.
    """
    try:
        import webview  # type: ignore[import-not-found]
    except ImportError:
        return "unavailable"

    from app import __version__

    # Панель задач опознаёт приложение не по окну и не по .exe, а по
    # AppUserModelID. Своего у нас не было, поэтому Windows брала личность
    # у pythonw.exe — и его значок, сколько бы мы ни меняли иконку окна.
    # Назначить надо до создания окна.
    if sys.platform == "win32":
        with contextlib.suppress(Exception):
            ctypes.windll.shell32.SetCurrentProcessExplicitAppUserModelID(
                "Inomirec.ANVIL"
            )
            current = ctypes.c_wchar_p()
            ctypes.windll.shell32.GetCurrentProcessExplicitAppUserModelID(
                ctypes.byref(current)
            )
            logging.getLogger("anvil").info(
                "личность приложения: %s", current.value
            )

    # Масштаб — у каждого монитора свой. pywebview объявляет окно знающим
    # только масштаб главного монитора, и на мониторе с другим масштабом
    # Windows растягивала готовую картинку окна: всё мылилось, а по краям
    # развёрнутого окна просачивалась белая полоса в точку. Объявленное
    # раньше остаётся в силе — его вызов после нашего уже ничего не меняет.
    if sys.platform == "win32":
        with contextlib.suppress(Exception):
            ctypes.windll.user32.SetProcessDpiAwarenessContext(ctypes.c_void_p(-4))

        # Флаги движка WebView2:
        # - AudioVideoTracks: родное переключение звуковых дорожек внутри <video>
        #   (AAC/Opus/FLAC/MP3 переключаются мгновенно без запуска ffmpeg).
        # - disable-direct-composition-video-overlays: отключает отдельный MPO/YUV-оверлей
        #   Windows для <video> (GPU-декодирование остаётся включённым, но видео всегда
        #   рисуется в основном GPU-слое браузера — без 1-пиксельных скачков вверх-вниз
        #   при дробном масштабе монитора 125%/150% и при приближении/отдалении кадра).
        flags = (
            "--enable-blink-features=AudioVideoTracks",
            "--disable-direct-composition-video-overlays",
        )
        current_args = os.environ.get("WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS", "").split()
        for flag in flags:
            if flag not in current_args:
                current_args.append(flag)
        os.environ["WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS"] = " ".join(current_args)

    title = f"ANVIL {__version__}"
    revealed = threading.Event()
    splash_holder: list = [None]

    def _reveal_main() -> None:
        if revealed.is_set():
            return
        revealed.set()
        with contextlib.suppress(Exception):
            window.show()
        if sys.platform == "win32":
            with contextlib.suppress(Exception):
                form = getattr(window, "native", None)
                if form is not None:
                    hwnd = int(form.Handle.ToInt64())
                    if hwnd:
                        ctypes.windll.user32.SetForegroundWindow(hwnd)
        sp = splash_holder[0]
        if sp is not None:
            with contextlib.suppress(Exception):
                sp.destroy()

    # Главное окно создаётся ПЕРВЫМ, чтобы именно оно владело циклом WinForms:
    # тогда закрытие заставки не завершает приложение, а закрытие главного — завершает.
    window = webview.create_window(
        title,
        html=_BLANK,
        js_api=_WindowJsApi(on_ready=_reveal_main),
        # Точки интерфейса, как и наименьший размер: на масштаб умножает окно.
        width=START_WIDTH + 16,
        height=START_HEIGHT + 16,
        # Наименьший размер держит своя строка заголовка (``titlebar``) — по
        # масштабу монитора, где окно стоит. Форма считала его один раз и на
        # другом мониторе путалась; ей оставляем только страховку.
        min_size=(400, 300),
        hidden=True,
        background_color="#1b1b1b",
        text_select=True,
    )

    icon = Path(__file__).resolve().parent.parent / "assets" / "icon.ico"

    initial_status = (
        "Подключаюсь к серверу…" if attach_to is not None else "Разворачивается сервер…"
    )
    splash = webview.create_window(
        "ANVIL",
        html=_splash_html(__version__, initial_status),
        width=SPLASH_WIDTH,
        height=SPLASH_HEIGHT,
        frameless=True,
        resizable=False,
        on_top=False,
        background_color="#1b1b1b",
        text_select=False,
    )
    splash_holder[0] = splash

    if sys.platform == "win32":
        splash.events.shown += lambda: _style_splash_window(splash, revealed, icon)

    def _on_splash_closed() -> None:
        # Если человек закрыл саму заставку до открытия программы — выходим,
        # чтобы скрытое главное окно не осталось висеть в фоне.
        if not revealed.is_set():
            with contextlib.suppress(Exception):
                window.destroy()

    splash.events.closed += _on_splash_closed

    # Своя папка профиля вместо временной. По умолчанию pywebview открывает
    # окно «начисто»: каждый запуск заново спрашивает разрешение на доступ
    # к буферу обмена и забывает мелочи вроде громкости плеера. Настройки
    # программы тут ни при чём — они и так лежат отдельным файлом.
    from app.paths import data_dir, ensure_dirs

    ensure_dirs()
    storage = data_dir() / "window"
    storage.mkdir(parents=True, exist_ok=True)

    # Без своей иконки окно показывается в панели задач как файл Python.
    if icon.exists() and sys.platform == "win32":
        # Ждём штатного события: раньше показа окна ставить значок не на что.
        window.events.shown += lambda: _set_window_icon(window, icon)

    # Своя строка заголовка — когда у окна уже есть дескриптор.
    if sys.platform == "win32":
        window.events.shown += lambda: _custom_titlebar(window)

    # Когда окно стало видно — для записи о скорости открытия в журнале.
    from app import clock

    window.events.shown += lambda: clock.note("окно показалось")

    # Перетаскивание файлов из проводника. Ждём именно загрузки страницы:
    # обработчик вешается на её document, а до этого вешать не на что.
    window.events.loaded += _on_app_page(
        window, url, lambda: _set_splash_status(splash, "Загружается медиатека…")
    )
    window.events.loaded += _on_app_page(window, url, lambda: _enable_file_drop(window))
    # Микрофон для записи голоса в монтаже — без окошка с вопросом.
    if sys.platform == "win32":
        window.events.loaded += _on_app_page(window, url, lambda: _allow_microphone(window))
        # Боковая кнопка мыши (Mouse 4) и Alt+← не должны уводить на заставку.
        window.events.loaded += _on_app_page(window, url, lambda: _lock_navigation(window, url))
        # Настоящий полный экран (поверх панели задач Windows) при requestFullscreen().
        window.events.loaded += _on_app_page(window, url, lambda: _enable_fullscreen(window))

    attached_hwnd: list[int] = [0]
    owned_server: list[ServerHandle | None] = [None]
    stop_watch = threading.Event()
    if attach_to is not None:
        attach_host, attach_port = attach_to

        def _watch_headless() -> None:
            log_w = logging.getLogger("anvil")
            misses = 0
            while not stop_watch.wait(2.0):
                if running_instance(attach_host, attach_port):
                    misses = 0
                    continue
                misses += 1
                if misses < 2:
                    continue
                log_w.info("фоновый сервер остановился — запускаю встроенный сервер в окне")
                try:
                    taken = run_server(attach_host, attach_port, log_level=log_level)
                    owned_server[0] = taken
                    from app.core import appwindow

                    appwindow.register(lambda: bring_to_front(window))
                    appwindow.register_login(lambda: _youtube_login(icon), window.clear_cookies)
                    if wait_until_up(attach_host, attach_port, timeout=15.0, thread=taken.thread):
                        log_w.info("встроенный сервер подхватил работу на %s:%s", attach_host, attach_port)
                    else:
                        log_w.warning("встроенный сервер не ответил при перехвате")
                except Exception:
                    log_w.exception("не удалось автоматически поднять сервер")
                return

        def _register_attached() -> None:
            if sys.platform == "win32":
                form = getattr(window, "native", None)
                if form is not None:
                    try:
                        handle = int(form.Handle.ToInt64())
                    except Exception:
                        handle = 0
                    if handle:
                        attached_hwnd[0] = handle
                        threading.Thread(
                            target=_notify_attached_window,
                            args=(attach_host, attach_port, "attach", handle),
                            daemon=True,
                        ).start()
            threading.Thread(target=_watch_headless, daemon=True, name="headless-watch").start()

        window.events.shown += _register_attached

    if attach_to is None:
        # Чтобы вторая копия могла попросить это окно показаться.
        from app.core import appwindow

        appwindow.register(lambda: bring_to_front(window))
        # Выход — очистка кук всего профиля: окна входа и окна программы у него
        # общие, а своих кук страница программы не держит.
        appwindow.register_login(lambda: _youtube_login(icon), window.clear_cookies)

    # Кэш браузера окна (уже показанные куски просмотра, кадры) растёт сам
    # по себе до сотен мегабайт. Подрезаем, пока окно не открыто и его файлы
    # никем не заняты.
    with contextlib.suppress(Exception):
        # Не `storage`: так в этой функции зовётся папка окна, и импорт
        # затирал её — окно не открывалось, программа уходила в браузер.
        from app.core import storage as stores

        freed = stores.trim_window_cache()
        if freed:
            logging.getLogger("anvil").info("кэш окна стёрт: %d МБ", freed // 2**20)

    outcome = {"value": "shown"}
    try:
        webview.start(
            _open_when_ready,
            (window, splash, url, server_up, server_failed, outcome, _reveal_main),
            debug=False,
            private_mode=False,
            storage_path=str(storage),
            icon=str(icon) if icon.exists() else None,
        )
    except Exception:  # WebView2 может отсутствовать на голой системе
        logging.getLogger("anvil").exception("Не удалось открыть окно приложения")
        return "unavailable"
    finally:
        stop_watch.set()
        if owned_server[0] is not None:
            owned_server[0].stop()
            owned_server[0].thread.join(timeout=5)
        elif attach_to is not None and attached_hwnd[0]:
            _notify_attached_window(attach_to[0], attach_to[1], "detach", attached_hwnd[0])
    return outcome["value"]


def bootstrap_tools() -> int:
    """Доустанавливает недостающие инструменты и выходит.

    Вызывается установочным bat-файлом, чтобы пользователю не приходилось
    ничего искать в настройках: после установки всё уже на месте.
    """
    import asyncio

    from app.core import binaries, toolchain

    detected = binaries.detect_all(refresh=True)
    for name in ("yt-dlp", "gallery-dl"):
        info = detected.get(name)
        state = info.version if info and info.available else "НЕ НАЙДЕН"
        print(f"  {name:<12} {state}")

    last = [-1]

    async def report(value: float, message: str) -> None:
        percent = int(value * 100)
        # Печатаем не чаще, чем раз на процент, иначе консоль захлёбывается.
        if percent != last[0]:
            last[0] = percent
            print(f"\r  {percent:3d}%  {message:<48}", end="", flush=True)

    failures = 0

    ffmpeg = detected.get("ffmpeg")
    ffprobe = detected.get("ffprobe")
    needs_upgrade = toolchain.ffmpeg_needs_upgrade(ffmpeg)
    if ffmpeg and ffmpeg.available and ffprobe and ffprobe.available and not needs_upgrade:
        print(f"  {'ffmpeg':<12} {ffmpeg.version}")
        print(f"  {'ffprobe':<12} {ffprobe.version}")
    elif sys.platform != "win32":
        print("  ffmpeg не найден. Установите его через пакетный менеджер системы.")
        failures += 1
    else:
        if needs_upgrade:
            print(
                f"  ffmpeg ({ffmpeg.version}) — экспериментальная сборка, "
                "обновляю на стабильную (около 160 МБ)..."
            )
        else:
            print("  ffmpeg не найден — скачиваю готовую сборку (около 160 МБ)...")
        last[0] = -1
        try:
            result = asyncio.run(toolchain.install_ffmpeg(report))
            print(f"\n  ffmpeg {result.get('version')} установлен в {toolchain.target_dir()}")
        except Exception as exc:  # сеть, права на запись, изменившийся архив
            print(f"\n  Не удалось скачать ffmpeg: {exc}")
            if needs_upgrade:
                print("  Оставлена прежняя сборка; программа повторит обновление при запуске.")
            else:
                print("  Положите ffmpeg.exe и ffprobe.exe в папку bin вручную.")
                failures += 1

    # Deno нужен yt-dlp, чтобы решать защиту YouTube. Без него сайт отвечает
    # «Sign in to confirm you're not a bot» даже с правильными куками.
    deno = detected.get("deno")
    if deno and deno.available:
        print(f"  {'deno':<12} {deno.version}")
    elif sys.platform != "win32":
        print("  Deno не найден — YouTube может не скачиваться. Поставьте deno вручную.")
    else:
        print("  Deno не найден — скачиваю (около 40 МБ), без него не работает YouTube...")
        last[0] = -1
        try:
            result = asyncio.run(toolchain.install_deno(report))
            print(f"\n  Deno {result.get('version')} установлен в {toolchain.target_dir()}")
        except Exception as exc:
            print(f"\n  Не удалось скачать Deno: {exc}")
            print("  Скачивание с YouTube может не работать, остальное — будет.")

    mismatch = binaries.ejs_mismatch()
    if mismatch:
        installed, required, _ = mismatch
        print(
            f"  yt-dlp-ejs ({installed or 'нет'}) не подходит к yt-dlp "
            f"(нужен {required}) — обновляю..."
        )
        ok, output = asyncio.run(binaries.repair_ytdlp_ejs())
        if ok:
            print(f"  yt-dlp-ejs обновлён до {required}")
        else:
            tail = output.strip().splitlines()[-1] if output.strip() else "неизвестная ошибка"
            print(f"  Не удалось обновить yt-dlp-ejs: {tail}")
            print("  Скачивание с YouTube может не работать; попробуйте обновить yt-dlp в настройках.")

    return 1 if failures else 0


def main() -> int:
    parser = argparse.ArgumentParser(description="ANVIL")
    parser.add_argument("--port", type=int, default=DEFAULT_PORT)
    parser.add_argument("--host", default=HOST)
    parser.add_argument("--window", action="store_true", help="открыть в отдельном окне")
    parser.add_argument("--browser", action="store_true", help="открыть во вкладке браузера")
    parser.add_argument("--headless", action="store_true", help="не открывать интерфейс")
    parser.add_argument(
        "--setup", action="store_true", help="доустановить недостающие инструменты и выйти"
    )
    parser.add_argument("--log-level", default="info")
    args = parser.parse_args()

    if args.setup:
        return bootstrap_tools()

    from app.paths import is_frozen

    # Собранный .exe запускают двойным кликом без аргументов — там уместнее окно.
    if is_frozen() and not (args.window or args.browser or args.headless):
        args.window = True

    logging.basicConfig(
        level=args.log_level.upper(),
        format="%(asctime)s  %(levelname)-7s %(name)s: %(message)s",
        datefmt="%Y-%m-%d %H:%M:%S",
    )

    # Второй копии быть не должно: настройки каждая держит в памяти и
    # записывает файл целиком, поэтому та, что сохранит последней, молча
    # затрёт чужие изменения. Показываем уже открытое окно и выходим.
    # А если на порту работает фоновый сервер без окна (`--headless`) —
    # открываем окно прямо к нему, не запуская второй сервер и не мешая ему.
    if not args.headless and running_instance(args.host, args.port):
        print("ANVIL уже запущен — показываю его окно.")
        shown, headless = show_running_instance(args.host, args.port)
        if shown:
            return 0
        if headless:
            url = f"http://{args.host}:{args.port}"
            if args.window:
                print("ANVIL работает в фоне без окна — открываю окно для него.")
                outcome = launch_window(
                    url,
                    args.port,
                    lambda: True,
                    lambda: None,
                    attach_to=(args.host, args.port),
                    log_level=args.log_level,
                )
                if outcome == "unavailable":
                    print("PyWebView недоступен — открываю в браузере.")
                    webbrowser.open(url)
                    return 0
                logging.shutdown()
                os._exit(0)
            print("ANVIL работает в фоне без окна — открываю в браузере.")
            webbrowser.open(url)
            return 0
        # Окна у прежней копии нет: она застряла на выходе и сейчас
        # завершается сама. Ждём, пока освободит порт, и открываемся.
        deadline = time.monotonic() + 8
        while time.monotonic() < deadline and running_instance(args.host, args.port):
            time.sleep(0.3)
        if running_instance(args.host, args.port):
            print("Окно не отвечает. Возможно, программа запущена без окна.")
            return 0
        print("Прежняя копия завершилась — открываю программу заново.")

    # Данные живут в папке программы. Прежние версии держали их в профиле
    # пользователя — переносим один раз, когда старая копия уже закрыта.
    from app.paths import migrate_legacy

    # Проверочный сервер (--headless) ничего не переносит: он поднимается и
    # при открытой программе, а переносить её файлы на ходу нельзя.
    moved = [] if args.headless else migrate_legacy()
    if moved:
        logging.getLogger("sgh").info("Данные перенесены в папку программы: %s", ", ".join(moved))

    port = find_free_port(args.port, args.host)
    url = f"http://{args.host}:{port}"

    server = run_server(args.host, port, log_level=args.log_level)

    def server_up() -> bool:
        return wait_until_up(args.host, port, thread=server.thread)

    def server_failed() -> None:
        # Оконная программа консоли не имеет: без окошка человек дважды
        # нажал на значок — и ничего.
        from app import main as app_main

        reason = app_main.startup_error or "сервер не ответил за 20 секунд"
        report_fatal(
            "ANVIL не смог запуститься."
            + chr(10) * 2
            + reason
            + chr(10) * 2
            + "Подробности — в файле:"
            + chr(10)
            + str(log_file())
        )

    from app import __version__

    print(f"\n  ANVIL {__version__}")
    print(f"  Интерфейс: {url}")
    print("  Остановить: Ctrl+C\n")

    try:
        # Окно не ждёт сервера: пока тот поднимается, движок окна уже
        # разогревается, а интерфейс окно откроет само, когда сервер ответит.
        outcome = launch_window(url, port, server_up, server_failed) if args.window else "none"
        if outcome == "failed":
            return 1
        if outcome != "shown":
            if not server_up():
                server_failed()
                return 1
            if args.window:
                print("PyWebView недоступен — открываю в браузере.")
            if not args.headless:
                webbrowser.open(url)
            while True:
                time.sleep(0.5)
    except KeyboardInterrupt:
        print("\nЗавершение…")
    finally:
        server.stop()
        with contextlib.suppress(Exception):
            time.sleep(0.5)
    if args.window:
        # Окно закрыто — процесс обязан уйти. Обычный выход ждёт все фоновые
        # потоки, и один зависший (запрос к сайту, чтение потока) держал
        # процесс живым с занятым портом: следующий запуск видел «уже
        # запущено» и не открывал ничего. Даём серверу пару секунд закончить
        # работу — остановить кодировщики и дописать журнал, — и выходим.
        server.thread.join(timeout=5)
        logging.shutdown()
        os._exit(0)
    return 0


def guarded_main() -> int:
    """Обёртка вокруг main(): ни одна ошибка не должна пропасть беззвучно."""
    attach_streams()
    try:
        return main()
    except SystemExit:
        raise
    except BaseException:
        details = traceback.format_exc()
        stamp = time.strftime("%Y-%m-%d %H:%M:%S")
        with contextlib.suppress(Exception):
            with open(log_file(), "a", encoding="utf-8") as handle:
                handle.write(f"{chr(10)}=== {stamp} ==={chr(10)}{details}")
        last_line = details.strip().splitlines()[-1]
        report_fatal(
            "Приложение не смогло запуститься."
            + chr(10) * 2
            + last_line
            + chr(10) * 2
            + "Подробности записаны в файл:"
            + chr(10)
            + str(log_file())
        )
        return 1


if __name__ == "__main__":
    raise SystemExit(guarded_main())
