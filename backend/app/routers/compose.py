"""Монтаж: кадр под иглой и сборка готового файла."""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import os
import json
import re
import tempfile
import time
import urllib.parse
import uuid
from pathlib import Path

from fastapi import APIRouter, HTTPException, Request
from fastapi.responses import FileResponse, Response
from pydantic import BaseModel

from .. import config, paths
from ..core import binaries, compose, fonts, fsutil, ocr, pipeline, speech, trash
from ..models import (
    ComposeBuildRequest,
    ComposeCheckRequest,
    ComposeFindRequest,
    ComposeDraftRequest,
    ComposeFrameRequest,
    ComposeModel,
    ComposeProjectFile,
    ComposeSnapshotRequest,
    StabilizeRequest,
)
from . import media

router = APIRouter(prefix="/api/compose", tags=["compose"])


@router.post("/frame")
async def frame(request: ComposeFrameRequest) -> Response:
    """Отдаёт кадр композиции в запрошенный момент.

    Картинка возвращается прямо в ответе, а не ссылкой: игла ходит часто, и
    складывать под каждый её сдвиг файл в кэш — значит копить мусор ради
    картинки, которая нужна полсекунды. Просчёт занимает около десятой доли
    секунды, потому что в команду попадают только клипы под иглой.
    """
    # Длину считаем до проверки файлов: пропавший клип из кадра выпадает, но
    # место на таймлайне он занимает по-прежнему.
    total = request.project.duration
    lost: list[str] = []
    try:
        project = await compose.prepare(request.project, skip_missing=True, lost=lost)
    except FileNotFoundError as exc:
        raise HTTPException(404, str(exc)) from exc

    # Выравнивание громкости всего монтажа — только в готовом файле: в кусках
    # оно подстраивалось бы заново на каждом стыке, и громкость прыгала.
    project.loudnorm = False

    if not total:
        raise HTTPException(400, "На таймлайне пусто")

    # Свой файл на каждый запрос: два кадра могут считаться одновременно, и
    # общее имя означало бы, что один затирает другой на полуслове.
    # Отдаём быстрый PNG без потерь — без BT.601/BT.709 сдвига JPEG, чтобы
    # стоп-кадр по цветам один в один совпадал с воспроизводимым видео.
    handle, name = tempfile.mkstemp(suffix=".png", prefix="sgh-frame-")
    import os

    os.close(handle)
    target = Path(name)
    try:
        # Заливки со скруглением, рамкой и тенью рисуются заранее и отдельно:
        # внутри сборки команды ждать ffmpeg было бы нельзя.
        preview_width = max(2, round(request.preview_width / 2) * 2)
        preview_height = max(2, round(preview_width * project.height / project.width / 2) * 2)
        await compose.prepare_fills(
            project, preview_width, preview_height, at=request.at, span=0.05
        )
        args = compose.build_frame(project, target, request.at, preview_width)
        process = await asyncio.create_subprocess_exec(
            *args,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.PIPE,
            creationflags=binaries.CREATE_NO_WINDOW,
            env=binaries.subprocess_env(),
        )
        _, err = await process.communicate()
        if process.returncode != 0 or not target.exists() or not target.stat().st_size:
            detail = err.decode("utf-8", "replace").strip().splitlines()
            raise HTTPException(
                500, "Не удалось собрать кадр: " + (detail[0] if detail else "неизвестно")
            )
        data = await asyncio.to_thread(target.read_bytes)
    finally:
        target.unlink(missing_ok=True)

    return Response(
        content=data,
        media_type="image/png",
        headers={
            "Cache-Control": "no-store",
            # Какие файлы пропали — окно откроет по ним список пропавших.
            "X-Sgh-Missing": urllib.parse.quote(json.dumps(lost, ensure_ascii=False)),
        },
    )


#: Где лежат черновики просмотра и сколько их держим.
#: Триста кусков по 12 секунд (по два файла — видео и звук) — до часа монтажа:
#: предпросчёт до конца длинного ролика не вытесняет куски, которые ещё играют.
_DRAFT_KEEP = 600
#: Версия сборки черновиков. Меняется, когда меняется то, как собирается
#: кусок, — иначе просмотр брал бы из запаса куски, собранные по-старому.
_DRAFT_VERSION = "29"
#: Пока собирается один кусок, следующий ждёт: иначе десяток ffmpeg разом
#: положит машину, ради которой всё это и затевалось.
_draft_lock = asyncio.Lock()
#: Имя черновика задаём сами — на вход принимаем только такое.
_DRAFT_NAME = re.compile(r"[0-9a-f]{20}\.(?:mp4|wav)")


def _draft_dir() -> Path:
    directory = paths.data_dir() / "compose"
    directory.mkdir(parents=True, exist_ok=True)
    return directory


def _prune_drafts(directory: Path) -> None:
    files = sorted(
        (item for item in directory.iterdir() if ".part." not in item.name),
        key=lambda item: item.stat().st_mtime,
        reverse=True,
    )
    for stale in files[_DRAFT_KEEP:]:
        with contextlib.suppress(OSError):
            stale.unlink()


async def _draft_sound(video: Path, span: float) -> Path | None:
    """Звук куска отдельным файлом, ровно ``span`` секунд.

    Окно склеивает звук соседних кусков само, с точностью до отсчёта: у
    звука внутри MP4 в начале лежит запас кодировщика, и при смене видео на
    стыке выходил провал. Несжатый звук нужной длины ложится встык без щели.
    Звука в куске нет — ``None``.
    """
    target = video.with_suffix(".wav")
    if target.exists():
        with contextlib.suppress(OSError):
            os.utime(target)
        return target
    part = target.with_name(f"{target.stem}.{uuid.uuid4().hex[:6]}.part.wav")
    process = await asyncio.create_subprocess_exec(
        binaries.ffmpeg(), "-hide_banner", "-loglevel", "error", "-y",
        "-i", str(video), "-map", "0:a:0", "-vn",
        "-af", "apad", "-t", f"{span:.3f}",
        "-c:a", "pcm_s16le", "-ar", "48000", "-ac", "2", str(part),
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.DEVNULL,
        creationflags=binaries.CREATE_NO_WINDOW,
        env=binaries.subprocess_env(),
    )
    await process.wait()
    if process.returncode != 0 or not part.exists() or not part.stat().st_size:
        part.unlink(missing_ok=True)
        return None
    try:
        os.replace(part, target)
    except OSError:
        part.unlink(missing_ok=True)
        if not target.exists():
            return None
    return target


def _draft_contents(project, at: float, span: float) -> str:
    """Что лежит в куске просмотра — для его ключа в запасе.

    Прежде ключом был весь монтаж: правка надписи на 20-й минуте выбрасывала
    из запаса уже собранные куски с самого начала, и просмотр собирал их
    заново. Теперь в ключ идёт только то, что попадает в кусок (с запасом в
    секунду на переходы), и настройки дорожек и монтажа.
    """
    head = project.model_dump(mode="json", exclude={"tracks"})
    tracks = []
    source_stamps: dict[str, tuple[int, int] | None] = {}
    for track in project.tracks:
        track_clips = []
        for clip in track.clips:
            if clip.start < at + span + 1.0 and clip.end > at - 1.0:
                track_clips.append(clip.model_dump(mode="json"))
                if clip.source and clip.source not in source_stamps:
                    try:
                        st = os.stat(clip.source)
                        source_stamps[clip.source] = (st.st_mtime_ns, st.st_size)
                    except OSError:
                        source_stamps[clip.source] = None
        tracks.append([
            track.model_dump(mode="json", exclude={"clips"}),
            track_clips,
        ])
    return json.dumps([head, tracks, source_stamps], sort_keys=True, default=str)


@router.post("/warm")
async def warm(request: ComposeDraftRequest) -> dict:
    """Заранее рисует надписи, заливки и маски отрезка — без сборки куска.

    Сама сборка куска стоит доли секунды, а надпись с подсветкой «слово за
    словом» при первом обращении рисуется целиком, со всеми состояниями, —
    около двух-трёх секунд. Пока собирается один кусок просмотра (сборки идут
    по одной), окно просит прогреть следующий: картинки рисуются вне очереди
    сборок, и следующий кусок собирается без этой задержки. Картинки лежат в
    общем запасе, поэтому нарисованное здесь потом просто берётся.
    """
    try:
        project = await compose.prepare(request.project, skip_missing=True, lost=[])
    except FileNotFoundError:
        return {"ok": False}
    height = max(2, round(request.height / 2) * 2)
    width = max(2, round(height * project.width / project.height / 2) * 2)
    await compose.prepare_fills(project, width, height, at=request.at, span=request.span)
    return {"ok": True}


@router.post("/draft")
async def draft(request: ComposeDraftRequest, http: Request) -> dict:
    """Собирает кусок монтажа для просмотра и отдаёт ссылку на него.

    Готовый кусок кэшируется по содержимому монтажа и границам отрезка:
    человек нажимает «играть» на одном и том же месте по многу раз, и
    пересобирать одно и то же незачем.
    """
    # Длина — по всем клипам, и по пропавшим тоже: иначе удалённый файл
    # «укорачивал» монтаж, и просмотр отвечал «дальше конца смотреть нечего».
    total = max(request.project.duration, request.total)
    lost: list[str] = []
    try:
        project = await compose.prepare(request.project, skip_missing=True, lost=lost)
    except FileNotFoundError as exc:
        raise HTTPException(404, str(exc)) from exc

    # Выравнивание громкости всего монтажа — только в готовом файле: в кусках
    # оно подстраивалось бы заново на каждом стыке, и громкость прыгала.
    project.loudnorm = False

    if not total:
        raise HTTPException(400, "На таймлайне пусто")

    at = min(request.at, total)
    span = min(request.span, max(total - at, 0.0))
    if span <= 0:
        raise HTTPException(400, "Дальше конца монтажа смотреть нечего")

    # Номер версии сборки — в ключе: исправленная сборка не должна брать из
    # запаса куски, собранные прежней (с пропавшим кадром на стыке).
    stamp = (
        f"{_DRAFT_VERSION}|{_draft_contents(project, at, span)}|"
        f"{at:.3f}|{span:.3f}|{request.height}|{int(request.compare)}|{int(request.use_gpu)}"
    )
    key = hashlib.sha1(stamp.encode("utf-8")).hexdigest()[:20]
    target = _draft_dir() / f"{key}.mp4"

    cached = target.exists()
    if cached:
        # Кусок снова понадобился — он свежий: чистка убирает давно не нужные,
        # а не давно собранные.
        with contextlib.suppress(OSError):
            os.utime(target)
    else:
        async with _draft_lock:
            # Пока ждали очереди, окно могло передумать: просмотр остановили
            # или начали с другого места. Брошенный кусок не собираем — иначе
            # новый просмотр ждал бы, пока доделаются никому не нужные.
            if not target.exists() and await http.is_disconnected():
                raise HTTPException(409, "Кусок больше не нужен")
            # Пока ждали очереди, соседний запрос мог всё собрать за нас.
            if target.exists():
                cached = True
            else:
                height = max(2, round(request.height / 2) * 2)
                width = max(2, round(height * project.width / project.height / 2) * 2)
                await compose.prepare_fills(project, width, height, at=at, span=span)

                part = target.with_name(f"{target.stem}.{uuid.uuid4().hex[:6]}.part.mp4")

                async def _encode_draft(codec_args: list[str]) -> tuple[int, bytes]:
                    # Пишем во временный файл и атомарно переименовываем только по
                    # завершении: иначе параллельный запрос на тот же кусок (например,
                    # перемотка J/L во время фонового предпросчёта) видел `target.exists()`
                    # на недописанном MP4 и падал с MEDIA_ERR_SRC_NOT_SUPPORTED.
                    args = compose.build_segment(
                        project, part, at=at, span=span,
                        width=width, height=height, preview=True,
                        compare=request.compare, codec=codec_args,
                    )
                    proc = await asyncio.create_subprocess_exec(
                        *args,
                        stdout=asyncio.subprocess.DEVNULL,
                        stderr=asyncio.subprocess.PIPE,
                        creationflags=binaries.CREATE_NO_WINDOW,
                        env=binaries.subprocess_env(),
                    )
                    async def watch() -> None:
                        while proc.returncode is None:
                            await asyncio.sleep(0.25)
                            if await http.is_disconnected():
                                with contextlib.suppress(ProcessLookupError):
                                    proc.kill()
                                return

                    watcher = asyncio.create_task(watch())
                    try:
                        _, err_out = await proc.communicate()
                    finally:
                        watcher.cancel()
                    return proc.returncode or 0, err_out

                chosen_codec = await asyncio.to_thread(compose.draft_codec, request.use_gpu)
                rc, err = await _encode_draft(chosen_codec)
                # Если аппаратное кодирование черновика не прошло (например,
                # заняты сессии видеокарты или редкий размер кадра) — тихо
                # повторяем на процессоре, чтобы просмотр не обрывался.
                if (rc != 0 or not part.exists() or not part.stat().st_size) and chosen_codec is not compose.DRAFT_CODEC:
                    part.unlink(missing_ok=True)
                    if not await http.is_disconnected():
                        rc, err = await _encode_draft(compose.DRAFT_CODEC)

                if rc != 0 or not part.exists() or not part.stat().st_size:
                    part.unlink(missing_ok=True)
                    if await http.is_disconnected():
                        raise HTTPException(409, "Кусок больше не нужен")
                    detail = err.decode("utf-8", "replace").strip().splitlines()
                    raise HTTPException(
                        500,
                        "Не удалось собрать просмотр: "
                        + (detail[0] if detail else "неизвестно"),
                    )
                os.replace(part, target)
                _prune_drafts(target.parent)

    sound = await _draft_sound(target, span)
    return {
        "url": f"/api/compose/draft/{target.name}",
        "audio": f"/api/compose/draft/{sound.name}" if sound else None,
        "at": at,
        "span": span,
        "size": target.stat().st_size,
        "cached": cached,
        "missing": lost,
    }


@router.get("/draft/{name}")
async def draft_file(name: str, request: Request) -> Response:
    """Отдаёт собранный черновик. Только из своей папки и только по имени.

    Отвечаем и на запросы диапазона: без них плеер не умеет перематывать, а
    при смене куска он запрашивает файл именно так.
    """
    if not _DRAFT_NAME.fullmatch(name):
        raise HTTPException(404, "Нет такого просмотра")
    target = _draft_dir() / name
    if not target.is_file():
        raise HTTPException(404, "Просмотр уже удалён")
    return media.ranged_file(target, request)


#: Расширение файла монтажа. Внутри обычный JSON — его можно открыть
#: блокнотом, но своё расширение не даёт спутать его с чем-то ещё.
_PROJECT_SUFFIX = ".sghproj"


def _projects_dir() -> Path:
    directory = paths.data_dir() / "projects"
    directory.mkdir(parents=True, exist_ok=True)
    return directory


def _project_path(name: str) -> Path:
    """Путь к файлу проекта по его имени.

    Имя приходит от человека, поэтому чистим его тем же способом, что и имена
    результатов, и приклеиваем расширение сами: так из имени не получится
    выйти в чужую папку.
    """
    stem = fsutil.sanitize_name(name, fallback="Монтаж")
    return _projects_dir() / f"{stem}{_PROJECT_SUFFIX}"


def _autosave_path() -> Path:
    return paths.data_dir() / "compose-autosave.json"


@router.get("/autosave")
async def read_autosave() -> dict:
    """Последний монтаж, записанный автосохранением, или пусто."""
    target = _autosave_path()

    def read() -> dict | None:
        if not target.is_file():
            return None
        try:
            return json.loads(target.read_text("utf-8"))
        except (OSError, ValueError):
            return None

    data = await asyncio.to_thread(read)
    return {"project": data.get("project") if data else None, "savedAt": (data or {}).get("savedAt", 0)}


class ComposeAutosave(BaseModel):
    project: dict
    #: Когда окно записало монтаж (мс, часы окна) — по нему выбирается
    #: более свежий из файла и запасной копии в окне.
    savedAt: float = 0


@router.post("/autosave")
async def write_autosave(request: ComposeAutosave) -> dict:
    """Автосохранение монтажа файлом.

    Прежде монтаж жил в хранилище окна (localStorage): у него предел около
    5 миллионов знаков, и большой проект переставал сохраняться молча, а
    запись на каждую правку тормозила перетаскивание. Пишем во временный
    файл и подменяем: оборванная запись не портит прежний.
    """
    target = _autosave_path()
    body = json.dumps({"savedAt": request.savedAt, "project": request.project}, ensure_ascii=False)

    def write() -> None:
        partial = target.with_suffix(".part")
        partial.write_text(body, "utf-8")
        partial.replace(target)

    # Две записи подряд не должны писать один временный файл разом.
    async with _autosave_lock:
        await asyncio.to_thread(write)
    return {"ok": True}


_autosave_lock = asyncio.Lock()


@router.get("/projects")
async def projects() -> dict:
    """Список сохранённых монтажей, новые сверху."""
    directory = _projects_dir()

    def collect() -> list[dict]:
        found = []
        for item in directory.glob(f"*{_PROJECT_SUFFIX}"):
            try:
                data = json.loads(item.read_text("utf-8"))
            except (OSError, ValueError):
                continue
            tracks = data.get("tracks") or []
            found.append({
                "name": item.stem,
                "savedAt": item.stat().st_mtime,
                "clips": sum(len(track.get("clips") or []) for track in tracks),
            })
        found.sort(key=lambda item: item["savedAt"], reverse=True)
        return found

    return {"folder": str(directory), "projects": await asyncio.to_thread(collect)}


@router.post("/projects")
async def save_project(request: ComposeProjectFile) -> dict:
    """Сохраняет монтаж в файл под выбранным именем.

    Содержимое не разбираем: то, что прислал интерфейс, так и ложится в файл.
    Это нарочно — в монтаже есть поля, нужные только окну (масштаб таймлайна,
    вид шины), и заставлять сервер знать о них незачем.
    """
    target = _project_path(request.name)
    body = json.dumps(
        {"format": "sigame-helper-compose", "version": 1, **request.project},
        ensure_ascii=False,
        indent=1,
    )
    await asyncio.to_thread(target.write_text, body, "utf-8")
    return {"name": target.stem, "path": str(target)}


@router.get("/projects/{name}")
async def open_project(name: str) -> dict:
    """Отдаёт сохранённый монтаж целиком."""
    target = _project_path(name)
    if not target.is_file():
        raise HTTPException(404, "Такого монтажа нет — возможно, файл удалили")
    try:
        data = json.loads(await asyncio.to_thread(target.read_text, "utf-8"))
    except (OSError, ValueError) as exc:
        raise HTTPException(400, "Файл монтажа испорчен и не читается") from exc
    return {"name": target.stem, "project": data}


class ProjectRename(BaseModel):
    to: str


@router.post("/projects/{name}/rename")
async def rename_project(name: str, request: ProjectRename) -> dict:
    """Переименовывает сохранённый проект — это просто другое имя файла.

    Занятое имя не трогаем: молча затереть другой проект хуже, чем попросить
    придумать другое.
    """
    source = _project_path(name)
    if not source.is_file():
        raise HTTPException(404, "Такого проекта нет — возможно, файл удалили")
    target = _project_path(request.to)
    if target == source:
        return {"name": target.stem}
    if target.exists():
        raise HTTPException(409, f"Проект «{target.stem}» уже есть — выберите другое имя")
    await asyncio.to_thread(source.rename, target)
    return {"name": target.stem}


@router.delete("/projects/{name}")
async def remove_project(name: str) -> dict:
    """Убирает сохранённый монтаж.

    Файл уходит в корзину — как и всё остальное, что программа удаляет: часа
    работы человек лишаться не должен из-за промаха по кнопке. Если корзина
    недоступна, удаляем обычным способом.
    """
    target = _project_path(name)
    if not target.is_file():
        raise HTTPException(404, "Такого монтажа нет")
    try:
        await asyncio.to_thread(trash.to_trash, target)
    except OSError:
        await asyncio.to_thread(target.unlink)
    return {"ok": True}


@router.get("/fonts")
async def font_list() -> dict[str, object]:
    """Шрифты, установленные в системе.

    Читается это из реестра Windows, поэтому уходит в отдельный поток: список
    длинный, и на слабой машине обход задержал бы все остальные запросы.
    """
    families = await asyncio.to_thread(fonts.families)
    return {"fonts": [item.to_dict() for item in families]}


@router.get("/fonts/face")
async def font_face(name: str, bold: bool = False, italic: bool = False) -> dict[str, object]:
    """Какой файл шрифта возьмёт сборка и какой у него шаг строк.

    Окно рисует выделенную надпись само и должно брать ровно тот же файл, что
    и программа: по имени браузер находил не всё — «Pribambas-Regular» он не
    знал и молча подставлял Arial. Отсюда ссылка на сам файл и высота строки
    из него же, чтобы строки на экране и в файле стояли одинаково.
    """
    path = await asyncio.to_thread(fonts.path_for, name, bold, italic)
    if not path:
        raise HTTPException(404, "Шрифтов в системе не нашлось")
    ratio = await asyncio.to_thread(fonts.line_height, path)
    return {
        "key": hashlib.sha1(path.encode("utf-8")).hexdigest()[:12],
        "url": (
            "/api/compose/fonts/file?"
            + urllib.parse.urlencode({"name": name, "bold": str(bold).lower(), "italic": str(italic).lower()})
        ),
        "lineHeight": round(ratio, 4),
        # Каких знаков нет в шрифте и чем их заменят окно и сборка.
        "swaps": await asyncio.to_thread(fonts.glyph_swaps, path),
    }


class GlyphCheck(BaseModel):
    name: str = ""
    bold: bool = False
    italic: bool = False
    text: str = ""


@router.post("/fonts/missing")
async def font_missing(request: GlyphCheck) -> dict[str, str]:
    """Каких знаков текста нет в шрифте и заменить нечем.

    На их месте в кадре будет пусто, а ffmpeg ничего не скажет — поэтому
    окно предупреждает заранее. Знаки, у которых есть замена из того же
    шрифта (`fonts.glyph_swaps`), сюда не попадают.
    """
    path = await asyncio.to_thread(fonts.path_for, request.name, request.bold, request.italic)
    if not path:
        return {"missing": ""}
    return {"missing": await asyncio.to_thread(fonts.missing_glyphs, path, request.text)}


@router.get("/speech")
async def speech_status() -> dict:
    """Что из распознавания речи установлено и что можно поставить (`core/speech.py`)."""
    return await asyncio.to_thread(speech.status)


class SpeechItem(BaseModel):
    languages: list[str] | None = None
    kind: str
    id: str


@router.post("/speech/install")
async def speech_install(request: SpeechItem) -> dict:
    """Ставит программу распознавания или модель — задачей в очереди."""
    names = {item.id: item.label for item in (*speech.ENGINES, *speech.MODELS)}
    if request.id not in names:
        raise HTTPException(404, "Такого нет в списке")
    title = (
        f"Установка модели {names[request.id]}" if request.kind == "model"
        else f"Установка распознавания речи ({names[request.id]})"
    )
    if request.languages is not None and (request.id != "tinyasr" or not request.languages
                                          or set(request.languages) - speech.TINY_LANGS.keys()):
        raise HTTPException(422, "Выберите языки TinyASR из списка")
    return pipeline.submit_speech_install(request.kind, request.id, title, request.languages).to_dict()


@router.post("/speech/remove")
async def speech_remove(request: SpeechItem) -> dict:
    await asyncio.to_thread(speech.remove, request.kind, request.id)
    return await asyncio.to_thread(speech.status)


async def _transcript(source: str, language: str = "") -> dict:
    try:
        return await speech.transcript(source, language)
    except RuntimeError as exc:
        raise HTTPException(422, str(exc)) from exc


class SpeechCaption(BaseModel):
    """Надпись и звук под ней: файл и отрезок файла, который звучит под надписью."""

    id: str
    text: str
    source: str
    #: Секунды файла, на которые приходятся начало и конец надписи.
    begin: float
    end: float
    #: Скорость клипа со звуком: секунда надписи — ``speed`` секунд файла.
    speed: float = 1.0
    duration: float


class SpeechTiming(BaseModel):
    captions: list[SpeechCaption]
    language: str = ""


@router.post("/speech/timing")
async def speech_timing(request: SpeechTiming) -> dict:
    """Время каждого слова надписей по речи — секунды от начала надписи.

    Файл расшифровывается целиком один раз (`speech.transcript`), дальше
    каждая надпись только сопоставляется со словами речи. Надпись, слов
    которой в речи нет, получает ``error`` — остальные от неё не страдают.
    """
    results = []
    for caption in request.captions:
        spoken = (await _transcript(caption.source, request.language))["words"]
        placed = speech.align(caption.text, spoken, caption.begin, caption.end)
        if placed is None:
            results.append({"id": caption.id, "error": "Слов надписи нет в речи под ней"})
            continue
        speed = caption.speed or 1.0
        results.append({
            "id": caption.id,
            "words": [
                {
                    "start": start,
                    "end": stop,
                    "at": round(min(caption.duration, max(0.0, (moment - caption.begin) / speed)), 3),
                }
                for start, stop, moment in placed
            ],
        })
    return {"captions": results}


class SpeechPiece(BaseModel):
    """Клип со звуком на таймлайне: какой кусок файла где звучит."""

    source: str
    #: Секунды файла: откуда и докуда звучит.
    begin: float
    end: float
    #: С какой секунды монтажа он звучит.
    start: float
    speed: float = 1.0


class SpeechLines(BaseModel):
    pieces: list[SpeechPiece]
    language: str = ""
    #: По слову на субтитр, а не по фразам.
    words: bool = False
    #: Предел фразы: ``limit`` слов или знаков (``unit``); 0 — сам.
    unit: str = "words"
    limit: int = 0
    #: Длинная фраза — в две строки.
    two_lines: bool = False


async def _timeline_lines(request: SpeechLines) -> list[dict]:
    """Фразы речи монтажа — секунды монтажа, по всем кускам со звуком."""
    lines: list[dict] = []
    for piece in request.pieces:
        found = await _transcript(piece.source, request.language)
        speed = piece.speed or 1.0
        inside = [
            item for item in found["words"]
            if item["start"] >= piece.begin - 0.05 and item["start"] < piece.end
        ]
        for line in speech.phrases(
            inside, request.words, unit=request.unit, limit=request.limit, two_lines=request.two_lines
        ):
            lines.append({
                "start": round(piece.start + (line["start"] - piece.begin) / speed, 3),
                "end": round(piece.start + (min(line["end"], piece.end) - piece.begin) / speed, 3),
                "text": line["text"],
            })
    lines.sort(key=lambda item: item["start"])
    return lines


@router.post("/speech/lines")
async def speech_lines(request: SpeechLines) -> dict:
    """Субтитры для таймлайна: фразы (или слова) речи со временем монтажа."""
    return {"lines": await _timeline_lines(request)}


class CompareSpeech(SpeechLines):
    models: list[str]


def _aligned_splits(anchor: list[dict], boundaries: list[int], words: list[dict]) -> list[int]:
    """Choose one monotone partition per engine, matching words on both sides of each cut."""
    from bisect import bisect_left

    if words is anchor:
        return boundaries
    mids = [(w["start"] + w["end"]) / 2 for w in words]
    reference = [speech._norm(w["word"]) for w in anchor]
    tokens = [speech._norm(w["word"]) for w in words]
    splits = []
    floor = 0
    for index in boundaries:
        at = (anchor[index - 1]["end"] + anchor[index]["start"]) / 2
        nearest = bisect_left(mids, at, lo=floor)
        left = [x for x in reference[max(0, index - 5):index] if x][::-1][:3]
        right = [x for x in reference[index:index + 5] if x][:3]

        def score(j: int) -> float:
            value = 0.0
            for expected, actual in (
                (left, [x for x in tokens[max(0, j - 5):j] if x][::-1]),
                (right, [x for x in tokens[j:j + 5] if x]),
            ):
                for weight, x, y in zip((3, 1.5, 0.75), expected, actual):
                    if x == y:
                        value += weight
            # Standalone dashes introduce the next phrase.
            if j and words[j - 1]["word"].strip() in ("—", "–", "-"):
                value -= 1
            return value - abs(j - nearest) * 0.65

        lower = bisect_left(mids, at - 0.65, lo=floor)
        upper = bisect_left(mids, at + 0.65, lo=nearest)
        floor = max(range(lower, upper + 1), key=score)
        splits.append(floor)
    return splits


def _levels(source: str):
    """10 ms peak envelope, decoded once per source without loading the entire PCM."""
    import array
    import subprocess

    levels = array.array("H")
    with subprocess.Popen([binaries.ffmpeg(), "-nostdin", "-v", "error", "-i", source,
                           "-map", "0:a:0", "-ac", "1", "-ar", "8000", "-f", "s16le", "pipe:1"],
                          stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                          creationflags=binaries.CREATE_NO_WINDOW) as proc:
        while block := proc.stdout.read(16000):
            pcm = array.array("h", block)
            for i in range(0, len(pcm), 80):
                levels.append(max(map(abs, pcm[i:i + 80])))
    return levels if not proc.returncode else []


def _pause(levels, at: float, radius: float) -> float:
    # Prefer a short quiet interval to a waveform zero crossing inside a syllable.
    center = round(at * 100)
    span = int(radius * 100)
    if span < 2 or not 1 <= center < len(levels) - 1:
        return at
    # A quieter pause AFTER the onset may already be after a short word.
    candidates = range(max(1, center - span), center + 1)
    peak = max(levels[center - min(center, span):center + span + 1])
    quiet = [i for i in candidates if max(levels[i-1:i+2]) < peak * 0.18]
    if not quiet:
        return at
    best = min(quiet, key=lambda i: sum(levels[i-1:i+2]) + peak * 0.015 * abs(i - center))
    return min(at, max(at - radius, best / 100))


def _comparison_rows(piece: SpeechPiece, results: list[tuple[str, list[dict]]], request: SpeechLines,
                     levels=()) -> list[dict]:
    from itertools import accumulate

    anchor = next((words for _, words in results if words), [])
    sizes = []
    cues = speech.phrases(anchor, request.words, unit=request.unit, limit=request.limit,
                          two_lines=request.two_lines, group_sizes=sizes)
    if not cues:
        return []
    boundaries = list(accumulate(sizes))[:-1]
    for i, index in enumerate(boundaries, 1):
        prev, cur = cues[i - 1], cues[i]
        gap = cur["start"] - anchor[index - 1]["end"]
        if gap >= 0.5:
            continue
        # Do not back up into the previous word or cross the clip boundary.
        radius = min(0.25, gap, (cur["start"] - prev["start"]) / 3,
                     cur["start"] - piece.begin)
        cut = _pause(levels, cur["start"], radius)
        prev["end"] = cur["start"] = cut
    rows = []
    for cue in cues:
        start = max(piece.begin, cue["start"])
        end = min(piece.end, cue["end"])
        rows.append({"start": round(piece.start + (start - piece.begin) / piece.speed, 3),
                     "end": round(piece.start + (end - piece.begin) / piece.speed, 3),
                     "source": piece.source, "begin": start, "until": end, "options": []})
    for label, words in results:
        ends = _aligned_splits(anchor, boundaries, words) + [len(words)]
        first = 0
        for row, last in zip(rows, ends):
            group = words[first:last]
            text = speech._lines(group, request.two_lines) if group else ""
            row["options"].append({"label": label, "text": text})
            first = last
    for row in rows:
        row["text"] = next(option["text"] for option in row["options"] if option["text"])
    return rows


@router.post("/speech/compare")
async def compare_speech(request: CompareSpeech) -> dict:
    by_id = {m.id: m for m in speech.MODELS}
    models = [by_id[key] for key in request.models if key in by_id]
    if (request.language not in ("ru", "en") or len(models) != len(request.models)
            or not 2 <= len(models) <= 3 or len({m.backend for m in models}) != len(models)):
        raise HTTPException(422, "Выберите два или три разных движка и язык речи")
    for item in models:
        if not speech.available(item, request.language):
            raise HTTPException(422, f"{item.label} · {speech.MISSING_MODEL}")
    cache = {}
    envelopes = {}
    rows = []
    for piece in request.pieces:
        fsutil.safe_path(piece.source)
        if piece.speed <= 0 or piece.end <= piece.begin:
            raise HTTPException(422, "Некорректные границы звука")
        results = []
        for item in models:
            key = (piece.source, item.id)
            if key not in cache:
                try:
                    cache[key] = (await speech.transcript(piece.source, request.language, selected=item))["words"]
                except (RuntimeError, OSError) as exc:
                    raise HTTPException(422, f"{item.label} · {exc}") from exc
            results.append(((speech.runtime(item) or {}).get("label", item.label), [w for w in cache[key] if piece.begin - 0.05 <= w["start"] < piece.end]))
        if piece.source not in envelopes:
            envelopes[piece.source] = await asyncio.to_thread(_levels, piece.source)
        rows.extend(_comparison_rows(piece, results, request, envelopes[piece.source]))
    return {"lines": sorted(rows, key=lambda row: row["start"])}


class ListenSpeech(BaseModel):
    source: str
    begin: float
    until: float


@router.post("/speech/listen")
async def listen_speech(request: ListenSpeech) -> Response:
    source = fsutil.safe_path(request.source)
    duration = request.until - request.begin
    if not source.is_file() or not 0 <= request.begin or not 0 < duration <= 120:
        raise HTTPException(422, "Не удалось открыть фрагмент")
    proc = await asyncio.create_subprocess_exec(
        binaries.ffmpeg(), "-nostdin", "-v", "error", "-ss", str(request.begin), "-i", str(source),
        "-t", str(duration), "-map", "0:a:0", "-ac", "1", "-ar", "24000", "-f", "wav", "pipe:1",
        stdout=asyncio.subprocess.PIPE, stderr=asyncio.subprocess.DEVNULL,
        creationflags=binaries.CREATE_NO_WINDOW,
    )
    audio, _ = await proc.communicate()
    if proc.returncode or not audio:
        raise HTTPException(422, "Не удалось прослушать фрагмент")
    return Response(audio, media_type="audio/wav")


class PreparedCaption(BaseModel):
    start: float
    end: float
    text: str


class SpeechSrt(SpeechLines):
    prepared: list[PreparedCaption] | None = None
    directory: str | None = None
    name: str = "Субтитры"


@router.post("/speech/srt")
async def speech_srt(request: SpeechSrt) -> dict:
    """Субтитры монтажа файлом .srt задачей в очереди — туда же, куда ляжет готовый ролик."""
    if not request.pieces:
        raise HTTPException(422, "В монтаже нет звука — распознавать нечего")
    return pipeline.submit_compose_speech_srt(
        [piece.model_dump() for piece in request.pieces],
        prepared=[line.model_dump() for line in request.prepared] if request.prepared is not None else None,
        language=request.language,
        words=request.words,
        unit=request.unit,
        limit=request.limit,
        two_lines=request.two_lines,
        directory=request.directory,
        name=request.name,
    ).to_dict()


class SpeechSearch(BaseModel):
    pieces: list[SpeechPiece]
    query: str
    language: str = ""


@router.post("/speech/search")
async def speech_search(request: SpeechSearch) -> dict:
    """Где в монтаже звучат слова ``query`` — время монтажа и фраза вокруг.

    Ищем по словам без регистра и знаков («ё» = «е»), а запрос из нескольких
    слов — подряд.
    """
    wanted = [speech._norm(part) for part in request.query.split() if speech._norm(part)]
    if not wanted:
        return {"hits": []}
    hits = []
    for piece in request.pieces:
        found = (await _transcript(piece.source, request.language))["words"]
        norms = [speech._norm(item["word"]) for item in found]
        speed = piece.speed or 1.0
        for index in range(len(found) - len(wanted) + 1):
            moment = found[index]["start"]
            if moment < piece.begin - 0.05 or moment >= piece.end:
                continue
            if all(norms[index + step].startswith(word) if step == len(wanted) - 1 else norms[index + step] == word
                   for step, word in enumerate(wanted)):
                around = found[max(0, index - 4): index + len(wanted) + 4]
                hits.append({
                    "time": round(piece.start + (moment - piece.begin) / speed, 3),
                    "text": " ".join(item["word"] for item in around),
                })
    hits.sort(key=lambda item: item["time"])
    return {"hits": hits[:200]}


class OcrInstallRequest(BaseModel):
    languages: list[str] = ["ru", "en"]
    reinstall: bool = False


class OcrScanRequest(BaseModel):
    source: str
    language: str = "ru"
    sample_fps: float = 4.0
    region: list[float] | None = None
    min_score: float = 0.55
    refine: bool = True
    auto_install: bool = True
    force: bool = False
    wait: bool = True
    device: str = "auto"


class OcrDraftRequest(OcrScanRequest):
    ignore_watermarks: bool = True
    cover_mode: str = "solid"
    font: str = "Pribambas"
    bold: bool = False
    text_color: str = "#ffffff"
    plate_color: str = "#000000"
    font_px_1080: float | None = None
    font_px_min_1080: float = 26.0
    font_px_max_1080: float | None = None
    plate_pad_x_1080: float = 28.0
    plate_pad_y_1080: float = 22.0
    plate_cover_1080: float = 14.0
    signature: dict | None = None
    bridge_gap_frames: int = 2
    save_name: str | None = None
    overwrite: bool = False


class OcrSrtRequest(OcrScanRequest):
    ignore_watermarks: bool = True
    directory: str | None = None
    name: str | None = None


class OcrPiece(ComposeModel):
    """Видеоклип на таймлайне: какой кусок исходника где лежит в монтаже."""

    source: str
    begin: float
    end: float
    start: float
    speed: float = 1.0
    clip_id: str = ""


class OcrTimelineRequest(BaseModel):
    pieces: list[OcrPiece]
    language: str = "ru"
    region: list[float] | None = None
    ignore_watermarks: bool = True
    sample_fps: float = 4.0
    min_score: float = 0.55
    refine: bool = True


class OcrTimelineSrtRequest(OcrTimelineRequest):
    directory: str | None = None
    name: str = "Субтитры"


class OcrSearchRequest(OcrTimelineRequest):
    query: str = ""


async def _start_ocr(*args, **kwargs):
    try:
        return await ocr.start_scan(*args, **kwargs)
    except RuntimeError as exc:
        raise HTTPException(422, str(exc)) from exc


async def _timeline_ocr(request: OcrTimelineRequest) -> tuple[list[dict], int]:
    """Сканирует уникальные ролики таймлайна и переводит события во время монтажа."""
    if not await asyncio.to_thread(ocr.ready):
        raise HTTPException(
            422,
            "Распознавание текста в кадре не установлено: поставьте его в настройках, раздел «Нейросети».",
        )

    opts = {
        "language": request.language,
        "sample_fps": request.sample_fps,
        "region": request.region,
        "min_score": request.min_score,
        "refine": request.refine,
        "auto_install": False,
    }
    scans: dict[str, dict] = {}
    for piece in request.pieces:
        if piece.source in scans:
            continue
        try:
            path = fsutil.safe_path(piece.source)
        except (PermissionError, FileNotFoundError, ValueError) as exc:
            raise HTTPException(404, str(exc)) from exc
        cached, _, waiting = await _start_ocr(path, opts, force=False)
        if cached is not None:
            scans[piece.source] = cached
        else:
            assert waiting is not None
            try:
                scans[piece.source] = await asyncio.shield(waiting)
            except RuntimeError as exc:
                raise HTTPException(422, str(exc)) from exc

    return ocr.map_scan_to_pieces(
        request.pieces, scans, ignore_watermarks=request.ignore_watermarks
    )


def _ocr_scan_options(request: OcrScanRequest) -> dict:
    return {
        "language": request.language,
        "sample_fps": request.sample_fps,
        "region": request.region,
        "min_score": request.min_score,
        "refine": request.refine,
        "auto_install": request.auto_install,
        "device": request.device,
    }


async def _run_ocr_scan(path: Path, request: OcrScanRequest) -> tuple[dict | None, dict | None]:
    """Запускает OCR-сканирование: возвращает (result, None) или (None, job_dict)."""
    cached, job, waiting = await _start_ocr(
        path, _ocr_scan_options(request), force=request.force
    )
    if cached is not None:
        return cached, None
    if not request.wait:
        return None, (job.to_dict() if job is not None else {"status": "running"})
    assert waiting is not None
    try:
        return await asyncio.shield(waiting), None
    except RuntimeError as exc:
        raise HTTPException(422, str(exc)) from exc


@router.get("/ocr")
async def ocr_status() -> dict:
    """Состояние встроенного OCR (`core/ocr.py`)."""
    return await asyncio.to_thread(ocr.status)


@router.post("/ocr/install")
async def ocr_install(request: OcrInstallRequest) -> dict:
    """Ставит RapidOCR и загружает модели выбранных языков задачей в очереди."""
    return pipeline.submit_ocr_install(request.languages, reinstall=request.reinstall).to_dict()


@router.post("/ocr/remove")
async def ocr_remove() -> dict:
    """Удаляет установленные пакеты, модели и кэш OCR из data/ocr."""
    await asyncio.to_thread(ocr.remove)
    return await asyncio.to_thread(ocr.status)


@router.post("/ocr/scan")
async def ocr_scan(request: OcrScanRequest) -> dict:
    """Ищет и распознаёт текст в кадре ролика (с кэшем и очередью задач)."""
    try:
        path = fsutil.safe_path(request.source)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc
    result, job_dict = await _run_ocr_scan(path, request)
    if job_dict is not None:
        return job_dict
    assert result is not None
    return result


@router.post("/ocr/draft")
async def ocr_draft(request: OcrDraftRequest) -> dict:
    """Сканирует ролик через OCR и собирает готовый черновик проекта .sghproj."""
    try:
        path = fsutil.safe_path(request.source)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc

    if request.save_name and not request.overwrite:
        preview_target = _project_path(request.save_name)
        if preview_target.exists():
            raise HTTPException(409, f"Проект «{preview_target.stem}» уже есть — выберите другое имя")

    result, job_dict = await _run_ocr_scan(path, request)
    if job_dict is not None:
        return job_dict
    assert result is not None

    draft_opts = {
        "ignore_watermarks": request.ignore_watermarks,
        "cover_mode": request.cover_mode,
        "font": request.font,
        "bold": request.bold,
        "text_color": request.text_color,
        "plate_color": request.plate_color,
        "font_px_1080": request.font_px_1080,
        "font_px_min_1080": request.font_px_min_1080,
        "font_px_max_1080": request.font_px_max_1080,
        "plate_pad_x_1080": request.plate_pad_x_1080,
        "plate_pad_y_1080": request.plate_pad_y_1080,
        "plate_cover_1080": request.plate_cover_1080,
        "signature": request.signature,
        "bridge_gap_frames": request.bridge_gap_frames,
    }
    built = await asyncio.to_thread(
        ocr.build_draft_project, path, result["info"], result["events"], draft_opts
    )
    saved_path: str | None = None
    if request.save_name:
        target = _project_path(request.save_name)
        if target.exists() and not request.overwrite:
            raise HTTPException(409, f"Проект «{target.stem}» уже есть — выберите другое имя")
        body = json.dumps(built["project"], ensure_ascii=False, indent=1)
        await asyncio.to_thread(target.write_text, body, "utf-8")
        saved_path = str(target)

    return {
        "project": built["project"],
        "events": result["events"],
        "watermarks": result["watermarks"],
        "fontPx": built["fontPx"],
        "lanes": built["lanes"],
        "bridgedGaps": built["bridgedGaps"],
        "savedPath": saved_path,
    }


@router.post("/ocr/srt")
async def ocr_srt(request: OcrSrtRequest) -> dict:
    """Выгружает распознанный в кадре текст отдельным файлом .srt."""
    try:
        path = fsutil.safe_path(request.source)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc

    result, job_dict = await _run_ocr_scan(path, request)
    if job_dict is not None:
        return job_dict
    assert result is not None

    active = [
        e for e in result["events"]
        if not (request.ignore_watermarks and e.get("watermark"))
    ]
    if not active:
        raise HTTPException(422, "В кадре не нашлось текста")

    folder = Path(request.directory).expanduser() if request.directory else path.parent
    folder.mkdir(parents=True, exist_ok=True)
    stem = fsutil.sanitize_name(request.name or path.stem, fallback="Субтитры")
    target = fsutil.unique_path(folder / f"{stem}.srt")
    items = [{"start": e["start"], "end": e["end"], "text": e["text"]} for e in active]
    await asyncio.to_thread(target.write_text, speech.srt(items), "utf-8")
    return {"path": str(target), "count": len(items)}


@router.post("/ocr/timeline")
async def ocr_timeline(request: OcrTimelineRequest) -> dict:
    """Распознанный текст в кадре на отрезках таймлайна монтажа."""
    events, watermarks = await _timeline_ocr(request)
    return {"events": events, "watermarks": watermarks}


@router.post("/ocr/timeline-srt")
async def ocr_timeline_srt(request: OcrTimelineSrtRequest) -> dict:
    """Сохраняет распознанный в кадре текст монтажа файлом .srt задачей в очереди."""
    if not request.pieces:
        raise HTTPException(422, "На выбранной дорожке нет видеоклипов")
    return pipeline.submit_compose_ocr_srt(
        [piece.model_dump() for piece in request.pieces],
        language=request.language,
        region=request.region,
        ignore_watermarks=request.ignore_watermarks,
        sample_fps=request.sample_fps,
        min_score=request.min_score,
        refine=request.refine,
        directory=request.directory,
        name=request.name,
    ).to_dict()


@router.post("/ocr/search")
async def ocr_search(request: OcrSearchRequest) -> dict:
    """Ищет слова и фразы среди распознанного в кадре текста."""
    raw_q = request.query.strip()
    norm_q = speech._norm(raw_q)
    tokens = [speech._norm(part) for part in raw_q.split() if speech._norm(part)]
    if not norm_q and not raw_q:
        return {"hits": []}
    events, _ = await _timeline_ocr(request)
    hits: list[dict] = []
    for ev in events:
        txt = ev.get("text") or ""
        norm_txt = speech._norm(txt)
        ev_words = [speech._norm(w) for w in txt.split() if speech._norm(w)]
        matched = False
        if norm_q and norm_q in norm_txt:
            matched = True
        elif tokens and len(tokens) > 1:
            matched = all(any(w.startswith(tok) or tok in w for w in ev_words) for tok in tokens)
        elif raw_q and raw_q.lower() in txt.lower():
            matched = True
        if matched:
            hits.append({"time": ev["start"], "text": txt.replace("\n", " ")})
    hits.sort(key=lambda item: item["time"])
    return {"hits": hits[:200]}


@router.get("/fonts/file")
async def font_file(name: str, bold: bool = False, italic: bool = False) -> FileResponse:
    """Сам файл шрифта — только из тех, что установлены в системе.

    Путь берётся не из запроса, а из списка шрифтов Windows: отдать через
    эту дверь что-нибудь, кроме шрифта, нельзя.
    """
    path = await asyncio.to_thread(fonts.path_for, name, bold, italic)
    if not path:
        raise HTTPException(404, "Шрифт не найден")
    kind = "font/otf" if path.lower().endswith(".otf") else "font/ttf"
    # Файл шрифта не меняется, пока он установлен, — пусть окно держит его.
    return FileResponse(path, media_type=kind, headers={"Cache-Control": "max-age=3600"})


@router.post("/stabilize")
async def stabilize_status(request: StabilizeRequest) -> dict[str, object]:
    """Готова ли ровная копия ролика — для карточки стабилизатора.

    Только проверяет статус; фоновый просчёт запускается лишь по явному
    нажатию кнопки «Применить эффект» (``request.start=True``).
    """
    from ..core import stabilize

    try:
        path = fsutil.safe_path(request.source)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc
    settings = stabilize.Settings.from_params(request.params)
    answer = stabilize.status(str(path), settings)
    if request.start and answer["state"] in {"idle", "error"}:
        stabilize.ready(str(path), settings, start=True)
        answer = stabilize.status(str(path), settings)
    return answer


#: Самая длинная запись, которую примем: WAV 48 кГц стерео весит около
#: 660 МБ в час. Больше — это уже не запись с микрофона, а ошибка.
_RECORD_LIMIT = 2 * 1024 * 1024 * 1024


def default_record_folder() -> Path:
    """Куда класть записи голоса, если человек не выбрал папку сам."""
    return Path(config.load().resolved_workspace()) / "Записи"


def _allow_folder(folder: Path) -> None:
    """Пускает папку записей в рабочие, если её там нет.

    Клип монтажа читается только из рабочих папок. Папку для записей человек
    выбрал сам — значит, она его. Добавляем её в список проверки путей, но
    медиатеку на неё не переключаем: он сейчас монтирует, а не листает файлы.
    """
    if fsutil.is_allowed(folder):
        return
    settings = config.load()
    resolved = str(folder.resolve())
    workspaces = [item for item in settings.workspaces if item != resolved]
    workspaces.insert(1 if workspaces else 0, resolved)
    config.update({"workspaces": workspaces[:8]})


@router.post("/record")
async def record(request: Request, folder: str = "") -> dict[str, str]:
    """Сохраняет запись с микрофона как есть — WAV без сжатия.

    Окно присылает готовый WAV: звук снимается с микрофона отсчётами, без
    сжатия и без обработки браузером. Файл принимаем потоком, сразу на диск:
    часовая запись весит сотни мегабайт, и держать её в памяти незачем.
    Папку выбирает человек (своя у каждого проекта), иначе — «Записи» в
    рабочей папке.
    """
    target = Path(folder).expanduser() if folder else default_record_folder()
    try:
        await asyncio.to_thread(target.mkdir, parents=True, exist_ok=True)
        await asyncio.to_thread(_allow_folder, target)
    except OSError as exc:
        raise HTTPException(400, f"Не удалось открыть папку для записей: {exc}") from exc
    if not fsutil.is_allowed(target):
        raise HTTPException(400, "Папка для записей недоступна")

    stamp = time.strftime("Запись %Y-%m-%d %H-%M-%S")
    output = fsutil.unique_path(target / f"{stamp}.wav", reserve=True)
    part = output.with_name(f".{output.name}.part")
    size = 0
    try:
        handle = await asyncio.to_thread(part.open, "wb")
        try:
            async for chunk in request.stream():
                if not chunk:
                    continue
                if size == 0 and not chunk.startswith(b"RIFF"):
                    raise HTTPException(400, "Окно прислало не WAV")
                size += len(chunk)
                if size > _RECORD_LIMIT:
                    raise HTTPException(413, "Запись слишком длинная")
                await asyncio.to_thread(handle.write, chunk)
        finally:
            await asyncio.to_thread(handle.close)
        if size <= 44:
            raise HTTPException(400, "Запись пустая — микрофон ничего не передал")
        await asyncio.to_thread(part.replace, output)
    except BaseException:
        part.unlink(missing_ok=True)
        raise
    finally:
        fsutil.release_path(output)
    return {"path": str(output)}


@router.get("/record-folder")
async def record_folder() -> dict[str, str]:
    """Папка записей по умолчанию — её показывают, когда спрашивают, куда писать."""
    return {"path": str(default_record_folder())}


@router.post("/check")
async def check(request: ComposeCheckRequest) -> dict[str, list[str]]:
    """Какие файлы монтажа пропали — для окна при открытии проекта."""
    return await asyncio.to_thread(compose.check_sources, request.sources)


@router.post("/find-near")
async def find_near(request: ComposeFindRequest) -> dict[str, dict[str, str]]:
    """Ищет остальные пропавшие файлы в папке, где нашёлся один из них."""
    return {"found": await asyncio.to_thread(compose.find_near, request.folder, request.sources)}


@router.post("/snapshot")
async def snapshot(request: ComposeSnapshotRequest) -> dict:
    """Сохраняет кадр монтажа под иглой картинкой — обычной задачей."""
    try:
        project = await compose.prepare(request.project)
    except FileNotFoundError as exc:
        raise HTTPException(400, str(exc)) from exc

    if not project.duration:
        raise HTTPException(400, "На таймлайне пусто — нечего снимать")

    try:
        job = pipeline.submit_compose_frame(request, project)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(400, str(exc)) from exc
    return job.to_dict()


@router.post("/build")
async def build(request: ComposeBuildRequest) -> dict:
    """Ставит монтаж в очередь сборки."""
    try:
        project = await compose.prepare(request.project)
    except FileNotFoundError as exc:
        raise HTTPException(400, str(exc)) from exc

    if not project.duration:
        raise HTTPException(400, "На таймлайне пусто — нечего собирать")

    try:
        job = pipeline.submit_compose(request, project)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(400, str(exc)) from exc
    return job.to_dict()


class PausesRequest(BaseModel):
    source: str
    #: Что считать тишиной, дБ: тихая комната — ниже (-45), улица — выше (-30).
    noise_db: float = -35.0
    #: Паузы короче этого не в счёт, секунды.
    min_silence: float = 0.4
    #: Сколько тишины оставить у речи с обеих сторон, секунды.
    pad: float = 0.12
    #: Номер звуковой дорожки файла.
    track: int = 0
    #: Звук короче этого между паузами — щелчок, а не речь, секунды.
    min_speech: float = 0.15


@router.post("/pauses")
async def find_pauses(request: PausesRequest) -> dict:
    """Паузы и куски речи записи — для нарезки по тишине (`core/sounds.py`)."""
    from ..core import sounds

    try:
        path = fsutil.safe_path(request.source)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc
    try:
        return await sounds.pauses(
            path, noise_db=request.noise_db, min_silence=request.min_silence,
            pad=request.pad, track=request.track, min_speech=request.min_speech,
        )
    except RuntimeError as exc:
        raise HTTPException(422, str(exc)) from exc


class OffsetRequest(BaseModel):
    reference: str
    other: str
    #: Насколько далеко искать сдвиг в обе стороны, секунды.
    max_offset: float = 20.0
    #: Сколько секунд первой записи сравнивать.
    window: float = 60.0
    reference_track: int = 0
    other_track: int = 0


@router.post("/offset")
async def find_offset(request: OffsetRequest) -> dict:
    """Насколько вторая запись того же звука сдвинута относительно первой."""
    from ..core import sounds

    try:
        reference = fsutil.safe_path(request.reference)
        other = fsutil.safe_path(request.other)
    except (PermissionError, FileNotFoundError, ValueError) as exc:
        raise HTTPException(404, str(exc)) from exc
    try:
        return await sounds.offset(
            reference, other,
            max_offset=max(0.5, min(120.0, request.max_offset)),
            window=max(5.0, min(300.0, request.window)),
            reference_track=request.reference_track, other_track=request.other_track,
        )
    except RuntimeError as exc:
        raise HTTPException(422, str(exc)) from exc
