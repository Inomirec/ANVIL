"""Точка сборки FastAPI-приложения."""

from __future__ import annotations

import asyncio
import contextlib
import logging
import mimetypes
import os
import sys

# На Windows в реестре часто нет .wasm (или .js бывает text/plain) — явно
# прописываем типы, чтобы libass (WebAssembly) и воркеры работали на любом ПК.
mimetypes.add_type("application/wasm", ".wasm")
mimetypes.add_type("application/javascript", ".js")
from contextlib import asynccontextmanager
from pathlib import Path
from typing import AsyncIterator
from urllib.parse import urlsplit

from fastapi import FastAPI, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse
from fastapi.staticfiles import StaticFiles

from . import __version__, clock, config
from .core import binaries
from .core.events import bus
from .core.jobs import manager
from .paths import ensure_dirs, static_dir
from .routers import compose, downloads, jobs, library, media, settings, stream, system

logger = logging.getLogger("anvil")

# Режим разработки: страница живёт на Vite, а запросы к /api он пересылает сюда.
DEV_ORIGINS = {
    "http://localhost:5173", "http://127.0.0.1:5173",
    "http://localhost:4173", "http://127.0.0.1:4173",
}
LOCAL_NAMES = {"127.0.0.1", "localhost", "::1"}
SAFE_METHODS = {"GET", "HEAD", "OPTIONS"}


def _host_name(value: str) -> str:
    """Имя из заголовка Host без порта: «127.0.0.1:8756» -> «127.0.0.1»."""
    return (urlsplit("//" + value.strip()).hostname or "").lower()


def _allowed_names() -> set[str]:
    # Сервер могли поднять и не на 127.0.0.1 (`run.py --host`) — тогда его
    # собственный адрес тоже свой.
    extra = os.environ.get("SGH_HOST", "").strip().lower()
    return LOCAL_NAMES | ({extra} if extra and extra != "0.0.0.0" else set())


_page_ready_noted = False


def _note_page_ready() -> None:
    """Первый запрос страницы окна: интерфейс загрузился и начал работать.

    Пишем в журнал, через сколько секунд после запуска это случилось, —
    по журналу видно, быстро ли открывается программа у человека, без
    замеров со стороны.
    """
    global _page_ready_noted
    if _page_ready_noted:
        return
    _page_ready_noted = True
    clock.note("интерфейс открылся")


def foreign_request(method: str, path: str, headers) -> str | None:
    """Почему запрос пришёл не от самой программы, или None, если от неё.

    Сервер слушает только этот компьютер, но браузер человека тоже на нём.
    Любая открытая в браузере страница может слать запросы на 127.0.0.1, а
    подменив адрес своего сайта на 127.0.0.1 (DNS rebinding), ещё и читать
    ответы — и тогда ей доступно всё: файлы рабочих папок и ручная команда
    ffmpeg, которая пишет куда угодно. Поэтому:

    - имя в Host обязано быть адресом этого компьютера: при подмене адреса
      там остаётся имя чужого сайта;
    - запросы, которые что-то меняют, принимаются только со своей страницы
      (Origin совпадает с Host) или без Origin вовсе — так ходят сама
      программа, установщик и вторая копия;
    - к /api не пускаем ничего, что браузер пометил как пришедшее с другого
      сайта (Sec-Fetch-Site), даже чтение: картинка или видео на чужой
      странице могли бы подтянуть файл человека.
    """
    host = headers.get("host", "")
    if _host_name(host) not in _allowed_names():
        return f"чужой адрес {host!r}"

    origin = headers.get("origin")
    if method not in SAFE_METHODS and origin is not None:
        own = origin.lower() in {f"http://{host}".lower(), f"https://{host}".lower()}
        if not own and origin not in DEV_ORIGINS:
            return f"запрос со страницы {origin!r}"

    if path.startswith("/api") and headers.get("sec-fetch-site") in {"cross-site", "same-site"}:
        if origin not in DEV_ORIGINS:
            return "запрос с другого сайта"
    return None


#: Почему сервер не поднялся — запускалка (`run.py`) покажет это в окошке:
#: сервер работает в своём потоке, и его падение иначе видно только в журнале.
startup_error: str | None = None


@asynccontextmanager
async def lifespan(app: FastAPI) -> AsyncIterator[None]:
    global startup_error
    try:
        _startup()
        await _started()
    except Exception as exc:
        startup_error = f"{type(exc).__name__}: {exc}"
        logger.exception("сервер не смог запуститься")
        raise
    try:
        yield
    finally:
        await manager.stop()


def _startup() -> None:
    """Подготовка, которая может упасть до начала работы."""
    ensure_dirs()
    current = config.load()
    # Рабочая папка должна существовать, иначе медиатека покажет пустоту без
    # объяснений. Но если она на диске, которого сейчас нет (вынутая флешка,
    # внешний диск), создать её нельзя — и это не повод не запускаться:
    # медиатека сама скажет, что папка недоступна.
    try:
        Path(current.resolved_workspace()).mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        logger.warning("рабочая папка недоступна: %s", exc)


async def _started() -> None:
    """Очередь, проверка инструментов и видеокарты."""
    # Версии ffmpeg, загрузчиков и Deno — около секунды запусков. Окну они
    # не нужны: интерфейс открывается, пока идёт проверка, а первая
    # обработка, если опередит её, подождёт (`binaries.detect_all`).
    async def check_tools() -> None:
        detected = await asyncio.to_thread(binaries.detect_all)
        for name, info in detected.items():
            state = f"OK ({info.version})" if info.available else f"НЕ НАЙДЕН — {info.error}"
            logger.info("%s: %s", name, state)
        bus.publish("tools.changed", {})

        # Заставлять человека искать кнопку в настройках — плохая встреча.
        # Чего не хватает, доустанавливаем сами и сразу.
        if sys.platform == "win32":
            from .core import pipeline, toolchain

            ffmpeg = detected.get("ffmpeg")
            ffprobe = detected.get("ffprobe")
            if not (ffmpeg and ffmpeg.available and ffprobe and ffprobe.available):
                logger.info("ffmpeg не найден — запускаю автоматическую установку")
                pipeline.submit_ffmpeg_install()
            elif toolchain.ffmpeg_needs_upgrade(ffmpeg):
                logger.info(
                    "обнаружена экспериментальная сборка ffmpeg (%s) — "
                    "запускаю обновление на стабильную",
                    ffmpeg.version,
                )
                pipeline.submit_ffmpeg_install(upgrade=True)

            deno = detected.get("deno")
            if not (deno and deno.available):
                logger.info("Deno не найден — запускаю автоматическую установку")
                pipeline.submit_deno_install()

        mismatch = await asyncio.to_thread(binaries.ejs_mismatch)
        if mismatch:
            from .core import pipeline

            installed, required, _ = mismatch
            logger.info(
                "yt-dlp-ejs (%s) не совместим с yt-dlp (нужен %s) — запускаю обновление",
                installed or "нет",
                required,
            )
            pipeline.submit_ejs_repair()

    # После очереди: доустановка ставит задачу в неё.
    await manager.start()
    asyncio.create_task(check_tools())

    # Проверка видеокарты занимает пару секунд — делаем её в фоне, чтобы
    # окно открывалось сразу, а галочка «на видеокарте» появилась чуть позже.
    async def probe_gpu() -> None:
        loop = asyncio.get_running_loop()
        found = await loop.run_in_executor(None, binaries.probe_hardware)
        working = [name for name, ok in found.items() if ok]
        logger.info("аппаратные кодировщики: %s", ", ".join(working) or "нет")
        bus.publish("tools.changed", {"hardware": found})

    asyncio.create_task(probe_gpu())

    # Запасы в папке данных: давно не нужные миниатюры, кадры и волны, копии
    # стабилизатора, которые заменила более новая. Через минуту после
    # запуска (не мешать открытию окна) и дальше раз в шесть часов.
    async def tidy() -> None:
        from .core import stabilize, storage

        await asyncio.sleep(60)
        while True:
            with contextlib.suppress(Exception):
                freed = await asyncio.to_thread(storage.sweep)
                pruned = await asyncio.to_thread(stabilize.prune)
                if freed or pruned:
                    logger.info("уборка запасов: %d МБ, копий стабилизатора %d", freed // 2**20, pruned)
            await asyncio.sleep(6 * 3600)

    asyncio.create_task(tidy())

    clock.note("сервер готов")



def create_app() -> FastAPI:
    app = FastAPI(
        title="ANVIL",
        version=__version__,
        description="Простой инструмент для работы с видео, звуком и картинками",
        lifespan=lifespan,
    )

    # Нужно только для режима разработки, когда фронтенд крутится на Vite (5173).
    app.add_middleware(
        CORSMiddleware,
        allow_origins=sorted(DEV_ORIGINS),
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
        expose_headers=["Content-Range", "Accept-Ranges", "Content-Length", "X-Has-Audio"],
    )

    @app.middleware("http")
    async def no_api_cache(request, call_next):
        """Запрещает кэшировать ответы API.

        У JSON-ответов не было заголовков кэширования, и встроенный браузер
        имел полное право оставить их у себя. Из-за этого медиатека могла
        показывать вес файла, каким он был на момент первого запроса, —
        например, недокачанным. Помогал только перезапуск программы.

        Картинки (миниатюры, ленты кадров) свой заголовок ставят сами: их
        имена содержат размер и время файла, поэтому они кэшируются надолго
        и остаются верными.
        """
        path = request.url.path
        if path.startswith("/api") and request.headers.get("referer"):
            _note_page_ready()
        response = await call_next(request)
        if path.startswith("/api") and "cache-control" not in response.headers:
            response.headers["Cache-Control"] = "no-store"
        return response

    # Добавлен последним — значит, срабатывает первым, раньше CORS и всего
    # остального: чужой запрос не должен дойти ни до одного обработчика.
    @app.middleware("http")
    async def only_own_pages(request, call_next):
        reason = foreign_request(request.method, request.url.path, request.headers)
        if reason:
            logger.warning("отклонён %s %s: %s", request.method, request.url.path, reason)
            return JSONResponse(
                status_code=403,
                content={"detail": "Запрос пришёл не из окна программы и отклонён."},
            )
        return await call_next(request)

    app.include_router(system.router)
    app.include_router(settings.router)
    app.include_router(library.router)
    app.include_router(media.router)
    app.include_router(jobs.router)
    app.include_router(compose.router)
    app.include_router(downloads.router)
    app.include_router(stream.router)

    @app.exception_handler(PermissionError)
    async def permission_handler(_: Request, exc: PermissionError) -> JSONResponse:
        return JSONResponse(status_code=403, content={"detail": str(exc)})

    @app.exception_handler(FileNotFoundError)
    async def missing_handler(_: Request, exc: FileNotFoundError) -> JSONResponse:
        return JSONResponse(status_code=404, content={"detail": str(exc)})

    _mount_frontend(app)
    return app


def _mount_frontend(app: FastAPI) -> None:
    """Отдаёт собранный React-фронтенд, если он есть."""
    static = static_dir()
    index = static / "index.html"

    if not index.exists():
        @app.get("/")
        async def missing_build() -> JSONResponse:
            return JSONResponse(
                status_code=503,
                content={
                    "detail": "Фронтенд не собран.",
                    "hint": "Выполните: cd frontend && npm install && npm run build",
                },
            )
        return

    assets = static / "assets"
    if assets.exists():
        app.mount("/assets", StaticFiles(directory=assets), name="assets")

    # Файлы в /assets получают уникальные имена при каждой сборке, поэтому их
    # можно кэшировать вечно. А вот index.html ссылается на них по имени: если
    # браузер оставит его в кэше, после обновления программы человек увидит
    # старый интерфейс, который просит несуществующие файлы.
    no_cache = {"Cache-Control": "no-store, must-revalidate"}

    root = static.resolve()

    @app.get("/{full_path:path}", include_in_schema=False, response_model=None)
    async def spa(full_path: str) -> FileResponse | JSONResponse:
        """Любой неизвестный путь отдаём в React — маршрутизация на стороне клиента.

        Отдаём строго из папки с интерфейсом. Раньше проверялось только то,
        что файл существует, и адрес вида ``/../../файл`` уводил за её
        пределы: так читался любой файл на диске мимо проверки рабочих папок,
        которая стоит на всех остальных путях.

        Неизвестный адрес под ``/api`` — ошибка, а не страница: окно ждёт
        JSON и на HTML показывало бы «Unexpected token <».
        """
        if full_path == "api" or full_path.startswith("api/"):
            return JSONResponse(status_code=404, content={"detail": "Нет такого адреса"})
        try:
            candidate = (static / full_path).resolve()
        except OSError:
            return FileResponse(index, headers=no_cache)
        if full_path and candidate.is_relative_to(root) and candidate.is_file():
            return FileResponse(candidate)
        return FileResponse(index, headers=no_cache)


app = create_app()
