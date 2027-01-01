"""Склейка всего вместе: превращает запросы API в фоновые задачи."""

from __future__ import annotations

import asyncio
import json
import re
import time
from pathlib import Path

from .. import config
from ..models import (
    AnimationRequest,
    AudioOptions,
    ComposeBuildRequest,
    ComposeProject,
    ComposeRender,
    ComposeSnapshotRequest,
    DownloadItem,
    DownloadRequest,
    ExportRequest,
    FrameGrabRequest,
    RawCommandRequest,
    VideoOptions,
)
from . import (
    benchmark, binaries, compose, download, encode, fsutil, images, ocr, presets,
    speech, toolchain, trash,
)
from .events import bus
from .jobs import Job, JobContext, StalledProcessError, failure_text, manager, run_ffmpeg
from .probe import probe


# --- экспорт / сжатие ---------------------------------------------------

def _merge_suffix(source_stem: str, suffix: str) -> str:
    """Аккуратно добавляет приписку к имени, не плодя ``_anvil_anvil``.

    Если в имени исходника уже есть наша приписка (``_anvil`` или
    ``_anvil_экономия``):
    - при простой приписке ``_anvil`` (смена контейнера, вшивка дорожек без
      обрезки, ручные настройки) дубль не дописывается — остаётся прежнее имя,
      а при совпадении ``unique_path`` аккуратно добавит `` (2)``;
    - при новом пресете (``_anvil_баланс``) старый хвост заменяется новым.
    """
    if not suffix:
        return source_stem
    m_suf = re.fullmatch(r"_([^_]+)(?:_(.+))?", suffix)
    if not m_suf:
        return f"{source_stem}{suffix}"
    tag = m_suf.group(1)
    new_word = m_suf.group(2) or ""
    # Снимаем хвост копии вроде « (2)», чтобы не выходило «_anvil (2) (2)».
    cleaned = re.sub(r"\s*\(\d+\)$", "", source_stem).rstrip()
    pat = re.compile(rf"_{re.escape(tag)}(?:_[^\\/]+)?$", re.IGNORECASE)
    if pat.search(cleaned):
        if not new_word:
            return cleaned
        return pat.sub(suffix, cleaned, count=1)
    return f"{source_stem}{suffix}"


def resolve_output(request: ExportRequest, extension: str, *, reserve: bool = False) -> Path:
    """Имя для результата. ``reserve`` занимает его за этой задачей."""
    source = Path(request.source)
    directory = (
        Path(request.output_dir).expanduser()
        if request.output_dir
        else fsutil.default_output_dir(source, request.kind)
    )
    stem = request.output_name or _merge_suffix(source.stem, request.suffix)
    stem = fsutil.sanitize_name(stem, fallback=source.stem or "output")
    candidate = directory / f"{stem}{extension}"
    if request.overwrite and candidate.resolve() == source.resolve():
        candidate = directory / f"{stem}_1{extension}"
    return fsutil.unique_path(candidate, overwrite=request.overwrite, reserve=reserve)


async def _write_subtitles(ctx: JobContext, request: ExportRequest, info, stem: Path) -> list[Path]:
    """Сохраняет выбранные субтитры отдельными файлами рядом с ``stem``."""
    # Номер при повторе ставим к имени, а не после языка: «Серия (2).rus.srt»
    # плеер подхватит, а «Серия.rus (2).srt» — уже нет.
    outputs = encode.subtitle_outputs(request, info, stem)
    attempt = 2
    while not request.overwrite and any(path.exists() for _, path, _ in outputs):
        outputs = encode.subtitle_outputs(request, info, stem.with_name(f"{stem.name} ({attempt})"))
        attempt += 1
    if not outputs:
        return []
    stem.parent.mkdir(parents=True, exist_ok=True)
    args = encode.subtitle_command(request, info, outputs)
    ctx.log("$ " + encode.to_display_string(args))
    try:
        await run_ffmpeg(ctx, args, total_duration=None, label="Субтитры")
    except BaseException:
        for _, path, _ in outputs:
            await _unlink_retry(path)
        raise
    written = [path for _, path, _ in outputs if path.exists()]
    ctx.meta(subtitleFiles=[str(path) for path in written])
    return written


#: Тише этого — не речь, а фон: выравнивать громкость незачем.
QUIET_LUFS = -40.0


async def _loudness(source: Path, request: ExportRequest) -> float | None:
    """Громкость звука файла (LUFS) — быстрым проходом по одному звуку."""
    trim = request.trim
    args = [binaries.ffmpeg(), "-hide_banner", "-nostats", "-vn"]
    args += encode.input_args(trim, str(source), accurate=True)
    # Без построчного вывода: фильтр печатал строку на каждые 0.1 с — у
    # двухчасового фильма это 72 тысячи строк в памяти ради одной итоговой.
    args += ["-map", f"0:a:{request.audio.track}?", "-af", "ebur128=framelog=quiet", "-f", "null", "-"]
    process = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.PIPE,
        creationflags=binaries.BACKGROUND,
        env=binaries.subprocess_env(),
    )
    _, err = await process.communicate()
    found = re.findall(r"I:\s+(-?[\d.]+) LUFS", err.decode("utf-8", "replace"))
    return float(found[-1]) if found else None


def _video_pool(video: VideoOptions) -> str:
    """Очередь для видео: своя у видеокарты, со своим числом задач разом.

    Решает тот же выбор кодека, что и само кодирование: галочка есть, а
    ускорять нечем — задача идёт на процессор и в его очередь.
    """
    return "gpu" if _uses_gpu(video) else "encode"


#: Соответствие аппаратных кодеков процессорным — для запасного запуска на CPU.
_HW_TO_CPU = {
    "h264_nvenc": "h264", "h264_qsv": "h264", "h264_amf": "h264",
    "av1_nvenc": "av1_svt", "av1_qsv": "av1_svt", "av1_amf": "av1_svt",
}

#: Сколько секунд ждём новый кадр перед тем, как признать процесс зависшим.
_GPU_STALL_TIMEOUT = 45.0
_CPU_STALL_TIMEOUT = 180.0


def _uses_gpu(video: VideoOptions) -> bool:
    """Кодируется ли это видео аппаратно на видеокарте."""
    return encode.resolve_codec(video).endswith(("nvenc", "qsv", "amf"))


def _cpu_video(video: VideoOptions) -> VideoOptions:
    """Копия настроек видео, переведённая на процессорный кодек и быстрый пресет."""
    cpu = video.model_copy(deep=True)
    cpu.use_gpu = False
    if cpu.codec in _HW_TO_CPU:
        cpu.codec = _HW_TO_CPU[cpu.codec]
    # При переключении с видеокарты используем быстрый пресет процессора,
    # чтобы спасательное кодирование не растягивалось на десятки минут.
    if cpu.codec == "av1_svt":
        speed = str(cpu.speed_preset or "")
        if not speed.isdigit() or int(speed) < 8:
            cpu.speed_preset = "8"
    elif cpu.codec in {"h264", "h265"}:
        if str(cpu.speed_preset or "") not in {"superfast", "ultrafast"}:
            cpu.speed_preset = "veryfast"
    return cpu


async def _unlink_retry(path: Path) -> None:
    """Удаляет недописанный файл с повторами: на Windows убитый процесс может
    держать его открытым ещё доли секунды."""
    for delay in (0.0, 0.25, 0.75, 1.5):
        if delay:
            await asyncio.sleep(delay)
        try:
            await asyncio.to_thread(path.unlink)
            return
        except FileNotFoundError:
            return
        except OSError:
            continue


def submit_export(request: ExportRequest) -> Job:
    """Ставит один файл в очередь обработки."""
    source = fsutil.safe_path(request.source)
    request.source = str(source)

    async def runner(ctx: JobContext) -> None:
        size_before = source.stat().st_size
        started = time.monotonic()
        ctx.meta(sizeBefore=size_before)
        # Имя результата занимается за этой задачей сразу, ещё до того как
        # появится сам файл: при нескольких задачах разом соседняя выбирала
        # то же самое свободное имя и затирала чужую работу.
        output: Path | None = None

        try:
            if request.kind == "image":
                # Гифку в AVIF не сжать. Меняем формат, только если человек на это
                # согласился: решаем до выбора имени, от формата зависит
                # расширение.
                asked = request.image.format
                if request.allow_format_switch:
                    request.image.format = await images.resolve_format(source, request.image)
                if request.image.format != asked:
                    ctx.meta(formatSwitched=request.image.format.upper())
                    ctx.log(
                        f"Это движущаяся картинка: {asked.upper()} сохранил бы только "
                        f"один кадр, поэтому сжимаем в {request.image.format.upper()}."
                    )

                extension = images.EXTENSIONS[request.image.format]
                output = resolve_output(request, extension, reserve=True)
                ctx.job.output = str(output)

                async def report(value: float, message: str) -> None:
                    ctx.progress(value, message)

                result = await images.compress(source, output, request.image, report, ctx=ctx)
                ctx.meta(
                    sizeAfter=result.size,
                    width=result.width,
                    height=result.height,
                    qualityUsed=result.quality_used,
                )
            elif encode.audio_extract_only(request):
                # Достаём выбранную (или все) звуковую дорожку отдельными файлами.
                # Если одновременно выбрано «Достать» у субтитров — вытаскиваем и их.
                info = await probe(source)
                if not info.has_audio:
                    raise RuntimeError("В этом видео нет звуковой дорожки")
                place = resolve_output(request, ".m4a")
                place.parent.mkdir(parents=True, exist_ok=True)
                targets = encode.audio_extract_outputs(request, info, place.with_name(source.stem))
                duration = encode.clip_duration(request.trim, info) or 0.0
                written: list[Path] = []
                for idx, raw_target in targets:
                    target = fsutil.unique_path(raw_target, reserve=True)
                    ctx.job.output = str(target)
                    try:
                        args = encode.audio_extract_command(request, target, info, track=idx)
                        await run_ffmpeg(
                            ctx, args, total_duration=duration or None,
                            label="Извлечение звука", stall_timeout=90.0, stall_mode="copy",
                        )
                        written.append(target)
                    except BaseException:
                        await _unlink_retry(target)
                        raise
                    finally:
                        fsutil.release_path(target)
                sub_written: list[Path] = []
                if request.subtitles.extract and request.subtitles.tracks:
                    sub_written = await _write_subtitles(ctx, request, info, place.with_name(source.stem))
                all_files = written + sub_written
                ctx.job.output = str(all_files[0]) if all_files else None
                ctx.meta(
                    preset="Звук и субтитры" if sub_written else "Звук",
                    sizeAfter=sum(path.stat().st_size for path in all_files if path.exists()),
                    audioExtract=True,
                    **({"subtitlesExtracted": len(sub_written)} if sub_written else {}),
                )
            else:
                info = await probe(source)
                if encode.subtitles_only(request, info):
                    # Видео осталось бы прежним — пишем одни субтитры, рядом с
                    # тем местом, куда легла бы копия, и под именем исходника.
                    place = resolve_output(request, ".mks")
                    outputs = await _write_subtitles(ctx, request, info, place.with_name(source.stem))
                    if not outputs:
                        raise RuntimeError("В файле нет выбранных субтитров")
                    ctx.job.output = str(outputs[0])
                    ctx.meta(
                        preset="Субтитры",
                        subtitlesOnly=True,
                        sizeAfter=sum(path.stat().st_size for path in outputs if path.exists()),
                    )
                    return

                for raw_aud in encode.external_audio_files(request):
                    ext_aud = Path(raw_aud)
                    if not ext_aud.is_file():
                        raise RuntimeError(f"Файл звука не найден: {ext_aud.name}")
                    if ext_aud.suffix.lower() not in encode.EXTERNAL_AUDIO_EXTS:
                        raise RuntimeError(
                            f"Неподдерживаемый формат звука: {ext_aud.suffix or 'без расширения'}"
                        )
                if request.subtitles.embed:
                    for raw_sub in encode.external_subtitle_files(request):
                        ext_sub = Path(raw_sub)
                        if not ext_sub.is_file():
                            raise RuntimeError(f"Файл субтитров не найден: {ext_sub.name}")
                        if ext_sub.suffix.lower() not in encode.EXTERNAL_SUBTITLE_EXTS:
                            raise RuntimeError(
                                f"Неподдерживаемый формат субтитров: {ext_sub.suffix or 'без расширения'}"
                            )

                extension = encode.container_extension(request, info)
                output = resolve_output(request, extension, reserve=True)
                ctx.job.output = str(output)
                output.parent.mkdir(parents=True, exist_ok=True)

                # Ускорение сокращает итоговую длительность — прогресс считаем по ней.
                duration = encode.clip_duration(request.trim, info) or 0.0
                tempo = request.video.tempo if request.kind == "video" else 1.0
                effective = duration / tempo if tempo else duration

                options = request
                if (
                    request.audio.loudnorm
                    and info.has_audio
                    and not request.stream_copy
                    and request.audio.codec != "none"
                    and request.audio.volume > 0
                ):
                    level = await _loudness(source, request)
                    if level is not None and level <= QUIET_LUFS:
                        # Тишина, шум комнаты, фон без речи: выравнивание
                        # подняло бы его до громкости голоса — на 40-50 дБ
                        # (замер: шум на -65 LUFS выходил на -16). Оставляем
                        # как есть и говорим об этом.
                        options = request.model_copy(deep=True)
                        options.audio.loudnorm = False
                        ctx.meta(quietKept=True)
                        ctx.log(
                            f"Громкость {level:.0f} LUFS — это тишина или фон без речи. "
                            "Выравнивать не стали: шум поднялся бы до громкости голоса."
                        )
                args = encode.build_command(options, output, info)
                ctx.log("$ " + encode.to_display_string(args))
                # Смещение и скорость нужны окну «До и после»: результат обрезан
                # и может идти быстрее, поэтому напрямую с исходником он
                # не совпадает — без этих чисел половинки разъезжаются.
                ctx.meta(
                    command=encode.to_display_string(args),
                    trimStart=request.trim.start or 0.0,
                    tempo=tempo or 1.0,
                )

                on_gpu = (
                    request.kind == "video"
                    and not request.stream_copy
                    and not options.video.strip_video
                    and _uses_gpu(options.video)
                )
                timeout = (
                    _GPU_STALL_TIMEOUT if on_gpu
                    else (_CPU_STALL_TIMEOUT if not request.stream_copy else 90.0)
                )
                stall_mode = (
                    "gpu" if on_gpu
                    else ("copy" if request.stream_copy else "cpu")
                )
                try:
                    await run_ffmpeg(
                        ctx, args,
                        total_duration=effective or None,
                        label="Кодирование" if not request.stream_copy else "Нарезка",
                        stall_timeout=timeout,
                        stall_mode=stall_mode,
                    )
                except StalledProcessError as exc:
                    if not on_gpu:
                        raise
                    ctx.log(
                        f"Видеокарта зависла на отметке {exc.out_time:.1f} с — "
                        "автоматически переключаем файл на процессор."
                    )
                    await _unlink_retry(output)
                    fallback = options.model_copy(deep=True)
                    fallback.video = _cpu_video(options.video)
                    fallback_args = encode.build_command(fallback, output, info)
                    ctx.log("$ " + encode.to_display_string(fallback_args))
                    ctx.meta(
                        command=encode.to_display_string(fallback_args),
                        fallbackToCpu=True,
                    )
                    ctx.progress(0.0, "Ожидание слота процессора…")
                    async with manager.cpu_slot():
                        ctx.progress(0.0, "Переключение на процессор…")
                        await run_ffmpeg(
                            ctx, fallback_args,
                            total_duration=effective or None,
                            label="Кодирование (процессор)",
                            stall_timeout=_CPU_STALL_TIMEOUT,
                            stall_mode="gpu_fallback",
                        )
                ctx.meta(sizeAfter=output.stat().st_size if output.exists() else 0)
                if request.subtitles.extract and request.kind == "video":
                    await _write_subtitles(ctx, request, info, output.with_name(source.stem))

            # Исходник убираем только после того, как результат оказался на диске
            # и весит больше нуля: иначе неудачная задача унесла бы оригинал.
            size_after = ctx.job.meta.get("sizeAfter") or 0
            # Одни субтитры исходник не заменяют: видео в них нет.
            ready = bool(size_after) and output is not None and output.exists()
            # Результат не всегда легче исходника: у картинок с малым числом
            # цветов AVIF порой проигрывает обычному PNG. Удалять оригинал в
            # таком случае нельзя — человек остался бы с файлом потяжелее и без
            # возможности вернуться к лёгкому.
            grew = ready and bool(size_before) and size_after >= size_before
            if request.replace_original and grew:
                ctx.meta(keptOriginal=True)
                ctx.log(
                    f"Исходник оставлен: результат тяжелее "
                    f"({fsutil.human_size(size_before)} → {fsutil.human_size(size_after)})"
                )
            elif request.replace_original and ready:
                # В корзину, а не насовсем: галочка запоминается между файлами,
                # и человек легко забудет, что она включена.
                try:
                    # Корзина Windows — вызов системы, занимающий мгновения;
                    # на пачке из сотни файлов сервер всё это время молчал бы.
                    await asyncio.to_thread(trash.to_trash, source)
                    ctx.log(f"Исходник убран в корзину: {source.name}")
                    # Пометка для очереди: сравнивать «до и после» больше не с чем,
                    # и кнопку сравнения у такой задачи показывать нечестно.
                    ctx.meta(sourceRemoved=True)
                except OSError as exc:
                    # Обработка уже прошла, результат на месте — ронять из-за
                    # занятого исходника всю задачу незачем.
                    ctx.log(f"Исходник не удалось убрать в корзину: {exc}")

            if size_before and size_after and not ctx.job.meta.get("subtitlesOnly") and not ctx.job.meta.get("audioExtract"):
                ctx.meta(
                    ratio=round(size_after / size_before, 4),
                    saved=size_before - size_after,
                )
            ctx.meta(elapsed=round(time.monotonic() - started, 1))
            ctx.progress(1.0, "Готово")
            bus.publish("library.changed", {"path": str(Path(ctx.job.output or "").parent)})
            if ctx.job.meta.get("sourceRemoved"):
                # Исходник ушёл в корзину — его папке тоже есть что показать.
                bus.publish("library.changed", {"path": str(source.parent)})
        finally:
            # Файл дописан (или задача сорвалась) — дальше имя защищает сам файл.
            if output is not None:
                fsutil.release_path(output)

    if encode.audio_extract_only(request):
        label = "Звук и субтитры" if (request.subtitles.extract and request.subtitles.tracks) else "Звук"
    elif encode.subtitles_only(request):
        label = "Субтитры"
    else:
        label = request.preset_label or encode.describe(request)["summary"]
    return manager.submit(
        kind="image" if request.kind == "image" else "encode",
        title=source.name,
        runner=runner,
        pool="image" if request.kind == "image" else _video_pool(request.video) if request.kind == "video" else "encode",
        source=str(source),
        meta={"preset": label, "kind": request.kind},
        # Вернуть после перезапуска, если не успеет доделаться (`core/leftover.py`).
        resume={"type": "export", "request": request.model_dump(mode="json")},
    )


# --- команда, отредактированная вручную ---------------------------------

def submit_raw_command(request: RawCommandRequest) -> Job:
    """Запускает команду ffmpeg, которую пользователь поправил сам.

    Запускать разрешено только наш же ffmpeg: строка приходит из интерфейса,
    но подменять в ней исполняемый файл на что угодно — плохая идея даже для
    локальной программы.
    """
    import shlex

    try:
        args = shlex.split(request.command.strip())
    except ValueError as exc:
        raise ValueError(f"Не удалось разобрать команду: {exc}") from exc

    if len(args) < 2:
        raise ValueError("Команда слишком короткая")

    first = Path(args[0]).name.lower()
    if first not in {"ffmpeg", "ffmpeg.exe"}:
        raise ValueError(
            "Запускать можно только ffmpeg. Первым словом команды должен быть он."
        )

    # Подставляем найденный нами ffmpeg — путь в строке мог устареть.
    args[0] = binaries.ffmpeg()
    output = Path(args[-1])

    # Длительность из -t, если она есть: по ней считается прогресс.
    total: float | None = None
    if "-t" in args:
        try:
            total = float(args[args.index("-t") + 1])
        except (ValueError, IndexError):
            total = None

    async def runner(ctx: JobContext) -> None:
        output.parent.mkdir(parents=True, exist_ok=True)
        ctx.job.output = str(output)
        ctx.log("$ " + encode.to_display_string(args))

        source = Path(request.source) if request.source else None
        if source and source.exists():
            ctx.meta(sizeBefore=source.stat().st_size)

        # Свой -progress добавляем, только если пользователь его не оставил.
        command = list(args)
        if "-progress" not in command:
            command = command[:-1] + ["-progress", "pipe:1", "-nostats", command[-1]]

        await run_ffmpeg(ctx, command, total_duration=total, label="Ручная команда")

        if output.exists():
            ctx.meta(sizeAfter=output.stat().st_size)
        ctx.progress(1.0, "Готово")
        bus.publish("library.changed", {"path": str(output.parent)})

    return manager.submit(
        kind="encode",
        title=f"Ручная команда · {output.name}",
        runner=runner,
        pool="encode",
        source=request.source,
        meta={"preset": "команда отредактирована вручную"},
        # Вернуть после перезапуска, если не успеет доделаться (`core/leftover.py`).
        resume={"type": "raw", "request": request.model_dump(mode="json")},
    )

# --- движущаяся картинка из отрезка ------------------------------------------

#: Дольше этого GIF и WebP из ролика не делаем: картинка выйдет на десятки
#: мегабайт, а для длинного куска есть обычное видео.
ANIMATION_LIMIT = 60.0


def animation_args(request: AnimationRequest, source: Path, output: Path, duration: float) -> list[str]:
    """Команда ffmpeg для GIF или WebP из отрезка.

    GIF держит 256 цветов, поэтому палитру собираем по самому отрезку
    (`palettegen` + `paletteuse`, кадры описываются разницей с прежним —
    меньше вес), иначе ffmpeg берёт общую палитру, и лица идут пятнами.
    WebP цвета не режет и обычно в разы легче GIF того же отрезка.
    Качество WebP — `-qscale:v`: `-quality` встроенный ffmpeg не читает.
    """
    start = request.start or 0.0
    span = max(0.05, duration - start if request.end is None else request.end - start)
    scale = f",scale={request.width}:-2:flags=lanczos" if request.width else ""
    rate = compose.rate(request.fps)
    args = [binaries.ffmpeg(), "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
            "-ss", f"{start:.3f}", "-t", f"{span:.3f}", "-i", str(source), "-an"]
    if request.format == "gif":
        args += [
            "-vf",
            f"fps={rate}{scale},split[a][b];[a]palettegen=stats_mode=diff[p];"
            "[b][p]paletteuse=dither=bayer:bayer_scale=5:diff_mode=rectangle",
            "-loop", "0",
        ]
    else:
        args += [
            "-vf", f"fps={rate}{scale},format=bgra",
            "-c:v", "libwebp", "-pix_fmt", "bgra", "-qscale:v", "75", "-compression_level", "4", "-loop", "0",
        ]
    args.append(str(output))
    return args


def submit_animation(request: AnimationRequest) -> Job:
    """GIF или WebP из отрезка видео — обычной задачей в очереди картинок."""
    source = fsutil.safe_path(request.source)
    if request.start is not None and request.end is not None and request.end <= request.start:
        raise ValueError("Конец отрезка раньше начала")

    async def runner(ctx: JobContext) -> None:
        info = await probe(source)
        duration = info.duration if info and info.duration else 0.0
        start = request.start or 0.0
        end = request.end if request.end is not None else duration
        if end - start > ANIMATION_LIMIT + 0.01:
            raise ValueError(
                f"Отрезок длиннее {int(ANIMATION_LIMIT)} секунд — картинка вышла бы на десятки "
                "мегабайт. Поставьте метки I и O покороче или сохраните отрезок обычным видео."
            )
        directory = (
            Path(request.output_dir).expanduser()
            if request.output_dir
            else fsutil.default_output_dir(source, "image")
        )
        directory.mkdir(parents=True, exist_ok=True)
        stem = fsutil.sanitize_name(f"{source.stem}{request.suffix}", fallback="анимация")
        output = fsutil.unique_path(directory / f"{stem}.{request.format}", reserve=True)
        ctx.job.output = str(output)
        try:
            ctx.progress(0.1, "Собираю картинку")
            args = animation_args(request, source, output, duration)
            ctx.log("$ " + encode.to_display_string(args))
            process = await asyncio.create_subprocess_exec(
                *args,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.PIPE,
                creationflags=binaries.CREATE_NO_WINDOW,
                env=binaries.subprocess_env(),
            )
            ctx.track(process)
            try:
                _, err = await process.communicate()
            finally:
                ctx.untrack(process)
            if process.returncode != 0 or not output.exists():
                raise RuntimeError(
                    failure_text(err.decode("utf-8", "replace").splitlines()) or "не удалось собрать картинку"
                )
            # Только вес: сравнивать картинку с роликом незачем, «−99%» вводило бы в заблуждение.
            ctx.meta(sizeAfter=output.stat().st_size)
        finally:
            fsutil.release_path(output)
        ctx.progress(1.0, "Готово")
        bus.publish("library.changed", {"path": str(directory)})

    width = f" · {request.width} px" if request.width else ""
    return manager.submit(
        kind="image",
        title=f"{request.format.upper()} из «{source.name}»",
        runner=runner,
        pool="image",
        source=str(source),
        # Сравнивать картинку с роликом нечего — как у стоп-кадра.
        meta={"preset": f"{request.format.upper()}{width} · {request.fps:g} к/с", "kind": "image", "frame": True},
        # Вернуть после перезапуска, если не успеет доделаться (`core/leftover.py`).
        resume={"type": "animation", "request": request.model_dump(mode="json")},
    )


# --- стоп-кадр из видео -------------------------------------------------

def submit_frame_grab(request: FrameGrabRequest) -> Job:
    """Сохраняет кадр из видео как есть, без сжатия.

    Кнопка нужна, чтобы забрать картинку из ролика — в том же разрешении и
    том же качестве, что и сам ролик. Если её потом нужно сжать, для этого
    есть обычная панель картинок: сжимать дважды подряд смысла нет.
    """
    source = fsutil.safe_path(request.source)

    async def runner(ctx: JobContext) -> None:
        directory = (
            Path(request.output_dir).expanduser()
            if request.output_dir
            else fsutil.default_output_dir(source, "image")
        )
        directory.mkdir(parents=True, exist_ok=True)

        stamp = f"{int(request.time // 60):02d}-{request.time % 60:05.2f}".replace(".", "_")
        stem = fsutil.sanitize_name(f"{source.stem}{request.suffix} {stamp}", fallback="кадр")
        output = fsutil.unique_path(directory / f"{stem}.png", reserve=True)
        ctx.job.output = str(output)

        ctx.progress(0.15, "Достаю кадр")
        args = [
            binaries.ffmpeg(), "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
            "-ss", f"{request.time:.3f}",
            "-i", str(source),
            "-frames:v", "1",
            "-c:v", "png",
            # «%d» в имени ролика иначе стал бы номером кадра.
            "-update", "1",
            str(output),
        ]
        ctx.log("$ " + encode.to_display_string(args))
        process = await asyncio.create_subprocess_exec(
            *args,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.PIPE,
            creationflags=binaries.CREATE_NO_WINDOW,
            env=binaries.subprocess_env(),
        )
        # Имя занято заранее — освобождаем его и при неудаче, иначе следующий
        # кадр без причины получил бы «(2)».
        try:
            ctx.track(process)
            try:
                _, err = await process.communicate()
            finally:
                ctx.untrack(process)

            if process.returncode != 0 or not output.exists():
                raise RuntimeError(
                    failure_text(err.decode("utf-8", "replace").splitlines())
                    or "не удалось получить кадр"
                )

            info = await probe(output)
            stream = info.video if info else None
            ctx.meta(
                sizeAfter=output.stat().st_size,
                width=stream.width if stream else 0,
                height=stream.height if stream else 0,
            )
        finally:
            fsutil.release_path(output)
        ctx.progress(1.0, "Готово")
        bus.publish("library.changed", {"path": str(directory)})

    return manager.submit(
        kind="image",
        title=f"Кадр из «{source.name}»",
        runner=runner,
        pool="image",
        source=str(source),
        # Кадр — не сжатая копия ролика, сравнивать его с роликом нечего.
        meta={"preset": "стоп-кадр · PNG", "kind": "image", "frame": True},
        # Вернуть после перезапуска, если не успеет доделаться (`core/leftover.py`).
        resume={"type": "frame", "request": request.model_dump(mode="json")},
    )


# --- монтаж -------------------------------------------------------------

def submit_compose_frame(request: ComposeSnapshotRequest, project: ComposeProject) -> Job:
    """Сохраняет кадр монтажа под иглой картинкой.

    То же, что «Сохранить кадр» в медиатеке, только кадр собирается из всего
    монтажа: со всеми слоями, затуханиями и приближением — ровно таким, каким
    человек видит его в окне просмотра. Размер берём полный, проектный:
    в окне картинка мельче, а забирают её обычно чтобы использовать.
    """
    # Та же папка, что и у сборки: снимок кадра — это тоже готовый файл, и
    # искать его человек будет там же.
    directory = (
        Path(request.output_dir).expanduser()
        if request.output_dir
        else fsutil.downloads_dir()
    )

    async def runner(ctx: JobContext) -> None:
        directory.mkdir(parents=True, exist_ok=True)
        stamp = f"{int(request.at // 60):02d}-{request.at % 60:05.2f}".replace(".", "_")
        stem = fsutil.sanitize_name(f"{request.output_name} {stamp}", fallback="кадр")
        output = fsutil.unique_path(directory / f"{stem}.png", reserve=True)
        ctx.job.output = str(output)
        try:
            ctx.progress(0.15, "Собираю кадр")
            await compose.stabilize_all(project)
            await compose.prepare_fills(project)
            args = compose.build_segment(
                project, output, at=request.at,
                span=1.0 / max(project.fps, 1), still=True, codec=["-c:v", "png"],
            )
            ctx.log("$ " + encode.to_display_string(args))
            process = await asyncio.create_subprocess_exec(
                *args,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.PIPE,
                creationflags=binaries.CREATE_NO_WINDOW,
                env=binaries.subprocess_env(),
            )
            ctx.track(process)
            try:
                _, err = await process.communicate()
            finally:
                ctx.untrack(process)
            if process.returncode != 0 or not output.exists():
                raise RuntimeError(
                    failure_text(err.decode("utf-8", "replace").splitlines())
                    or "не удалось собрать кадр"
                )
            ctx.meta(
                sizeAfter=output.stat().st_size,
                width=project.width,
                height=project.height,
            )
            ctx.progress(1.0, "Готово")
            bus.publish("library.changed", {"path": str(directory)})
        finally:
            fsutil.release_path(output)

    return manager.submit(
        kind="image",
        title=f"{fsutil.sanitize_name(request.output_name, fallback='Кадр')}.png",
        runner=runner,
        pool="image",
        meta={"preset": "стоп-кадр · PNG", "kind": "image", "frame": True},
    )


def submit_compose(request: ComposeBuildRequest, project: ComposeProject) -> Job:
    """Собирает монтаж в готовый файл — обычной задачей в очереди.

    ``project`` приходит уже проверенным (``compose.prepare``): пути внутри
    рабочих папок, про каждый ролик известно, есть ли у него звук.
    """
    # Отрезок сборки: без меток берём всё от начала до конца последнего клипа.
    begin = max(request.start or 0.0, 0.0)
    finish = min(request.end, project.duration) if request.end else project.duration
    total = max(finish - begin, 0.0)
    # Куда сохранять — решает человек, и решает один раз. Прежнее умолчание
    # «рядом с первым файлом» меняло папку само, стоило собрать монтаж из
    # другого материала, и готовое уходило неизвестно куда.
    directory = (
        Path(request.output_dir).expanduser()
        if request.output_dir
        else fsutil.downloads_dir()
    )

    # Настройки сборки приходят от монтажа, а не из общего списка пресетов:
    # там они про то, как ужать готовый файл, а монтаж человек
    # собирает начисто. Команду кодека всё равно собирает общий код — свой
    # список кодеков монтаж не заводит.
    render = request.render or ComposeRender()
    label = f"{render.video_codec} · {render.audio_codec}"
    video = VideoOptions(
        codec=render.video_codec,
        crf=render.crf,
        bitrate_kbps=render.bitrate_kbps,
        speed_preset=render.speed_preset,
        use_gpu=render.use_gpu,
        container=render.container,
        # Размер кадра и частоту задаёт проект, а не настройки сборки.
        max_height=0,
        max_fps=0,
        # Число качества должно значить ровно то, что задано: подгонка под
        # разрешение нужна сжатию, а здесь она молча меняла бы картинку.
        adapt_crf=False,
    )
    audio = AudioOptions(
        codec=render.audio_codec,
        bitrate_kbps=render.audio_bitrate_kbps,
        # Выравнивание громкости у монтажа своё, на мастер-шине.
        loudnorm=False,
    )
    # Только звук — по просьбе или потому, что картинки в монтаже нет вовсе
    # (оставили от ролика одну звуковую дорожку): тогда и файл звуковой, а
    # не видео с чёрным кадром.
    visual = any(
        clip.kind in {"video", "image", "text", "color", "effect"}
        for track in project.tracks
        for clip in track.clips
    )
    sound_only = render.audio_only or not visual
    if sound_only:
        if render.audio_codec in {"none", "copy"}:
            raise ValueError("Для сборки одного звука выберите звуковой кодек: MP3, AAC, Opus или FLAC")
        suffix = encode.audio_extension(render.audio_codec)
        label = f"только звук · {render.audio_codec}"
    else:
        suffix = render.container if render.container != "auto" else "mp4"

    async def runner(ctx: JobContext) -> None:
        directory.mkdir(parents=True, exist_ok=True)
        stem = fsutil.sanitize_name(request.output_name, fallback="Project")
        output = fsutil.unique_path(directory / f"{stem}.{suffix}", reserve=True)
        ctx.job.output = str(output)
        try:
            if sound_only:
                codec = encode.audio_codec_args(audio)
            else:
                codec = encode.video_codec_args(video, encode.effective_crf(video, None))
                codec += encode.audio_codec_args(audio)
            if any(compose.effects.stabilizer(clip) for track in project.tracks for clip in track.clips):
                ctx.progress(0.0, "Стабилизация")
            await compose.stabilize_all(project)
            await compose.prepare_fills(project)
            args = compose.build_segment(
                project, output, at=begin, span=total or None, codec=codec,
                progress=True, audio_only=sound_only,
            )
            ctx.log("$ " + encode.to_display_string(args))
            ctx.meta(command=encode.to_display_string(args))

            on_gpu = not sound_only and _uses_gpu(video)
            try:
                await run_ffmpeg(
                    ctx, args,
                    total_duration=total or None,
                    label="Сборка",
                    stall_timeout=_GPU_STALL_TIMEOUT if on_gpu else _CPU_STALL_TIMEOUT,
                    stall_mode="gpu" if on_gpu else "cpu",
                )
            except StalledProcessError as exc:
                if not on_gpu:
                    raise
                ctx.log(
                    f"Видеокарта зависла при сборке на отметке {exc.out_time:.1f} с — "
                    "автоматически переключаем на процессор."
                )
                await _unlink_retry(output)
                cpu_video = _cpu_video(video)
                cpu_codec = encode.video_codec_args(cpu_video, encode.effective_crf(cpu_video, None))
                cpu_codec += encode.audio_codec_args(audio)
                fallback_args = compose.build_segment(
                    project, output, at=begin, span=total or None, codec=cpu_codec,
                    progress=True, audio_only=False,
                )
                ctx.log("$ " + encode.to_display_string(fallback_args))
                ctx.meta(
                    command=encode.to_display_string(fallback_args),
                    fallbackToCpu=True,
                )
                ctx.progress(0.0, "Ожидание слота процессора…")
                async with manager.cpu_slot():
                    ctx.progress(0.0, "Переключение на процессор…")
                    await run_ffmpeg(
                        ctx, fallback_args,
                        total_duration=total or None,
                        label="Сборка (процессор)",
                        stall_timeout=_CPU_STALL_TIMEOUT,
                        stall_mode="gpu_fallback",
                    )

            ctx.meta(sizeAfter=output.stat().st_size if output.exists() else 0)
            ctx.progress(1.0, "Готово")
            bus.publish("library.changed", {"path": str(directory)})
        finally:
            fsutil.release_path(output)

    # В строке очереди пишем имя будущего файла: «Монтаж · 4 клипов» ничего не
    # говорит, когда монтажей за вечер собрано несколько, а по имени человек
    # сразу узнаёт свой.
    clips = sum(len(track.clips) for track in project.tracks)
    stem = fsutil.sanitize_name(request.output_name, fallback="Монтаж")
    return manager.submit(
        kind="encode",
        title=f"{stem}.{suffix}",
        runner=runner,
        pool=_video_pool(video),
        meta={
            "preset": label,
            "kind": "video",
            "compose": True,
            "clips": clips,
        },
        # Вернуть после перезапуска, если не успеет доделаться (`core/leftover.py`).
        resume={"type": "compose", "request": request.model_dump(mode="json")},
    )


# --- скачивание ---------------------------------------------------------

def _download_dir(request: DownloadRequest) -> Path:
    """Куда качать: выбор человека важнее умолчания программы."""
    settings = config.load()
    if request.output_dir:
        return Path(request.output_dir).expanduser()
    if settings.download.directory:
        return Path(settings.download.directory).expanduser()
    return Path(settings.resolved_workspace()) / "Скачанное"


def submit_download(request: DownloadRequest, item: DownloadItem) -> Job:
    """Ставит одну ссылку в очередь скачивания."""
    base = _download_dir(request)
    url = item.url
    section = (item.start, item.end) if item.has_section else None

    # Раскладку по типам убрали: имена подпапок навязывались всем, а разложить
    # скачанное под свои нужды человек может и сам.
    target = base

    async def runner(ctx: JobContext) -> None:
        mode = request.mode
        if mode == "auto":
            images = download.looks_like_gallery(url) or download.looks_like_image(url)
            mode = "images" if images else "video"
        if mode in {"video", "audio", "subtitles"} and download.looks_like_image(url):
            # Иначе yt-dlp честно «скачивал видео» из картинки: выходил ролик с
            # чёрным экраном, а со звуком — непонятная ошибка ffprobe.
            raise RuntimeError(
                "По ссылке картинка, а не видео. Выберите вверху «Пикчи» или «Авто» "
                "и скачайте её снова."
            )
        # «Картинки» по ссылке на видео — это его превью: галерей на
        # видеохостинге не бывает, и gallery-dl ответил бы ошибкой.
        if mode == "images" and download.looks_like_video(url):
            mode = "thumbnail"
        extra = {
            "container": request.container,
            "video_codec": request.video_codec,
            "audio_codec": request.audio_codec,
            "audio_quality": request.audio_quality,
            "audio_language": request.audio_language,
            "subtitles": request.subtitles,
            "subtitles_file": request.subtitles_file,
            "subtitles_embed": request.subtitles_embed,
        }

        files: list[Path] = []
        if mode == "thumbnail":
            files = await download.run_ytdlp(ctx, url, target, mode="thumbnail")
        elif mode == "subtitles":
            files = await download.run_ytdlp(
                ctx, url, target,
                mode="subtitles", max_height=0,
                audio_format="", section=section,
                subtitles=request.subtitles or "ru",
                subtitles_file=True, subtitles_embed=False,
            )
        elif mode == "images":
            try:
                try:
                    files = await download.run_gallery_dl(
                        ctx, url, target, selection=request.selection
                    )
                except RuntimeError as exc:
                    # Сайт gallery-dl не знает (Pikabu и подобные) — берём
                    # картинки со страницы сами и качаем их прямыми ссылками.
                    pictures = (
                        await asyncio.to_thread(download.page_images, url)
                        if "unsupported url" in str(exc).lower()
                        else []
                    )
                    if request.selection:
                        pictures = [
                            picture for index, picture in enumerate(pictures, start=1)
                            if index in request.selection
                        ]
                    if not pictures:
                        raise
                    ctx.log(f"Сайт gallery-dl не знает — беру картинки со страницы: {len(pictures)}")
                    files = []
                    for picture in pictures:
                        files += await download.run_gallery_dl(ctx, picture, target)
            except RuntimeError as exc:
                if request.mode != "auto":
                    raise
                # В посте могло не быть картинок — пробуем как видео.
                ctx.log(f"gallery-dl: {exc}. Пробую yt-dlp…")
                try:
                    files = await download.run_ytdlp(
                        ctx, url, target,
                        mode="video", max_height=request.max_height,
                        audio_format=request.audio_format, section=section, **extra,
                    )
                except RuntimeError:
                    # Для таких ссылок главный загрузчик — gallery-dl, и
                    # рассказывать надо про его беду. Иначе человек видит
                    # «в посте нет видео» и ищет несуществующую проблему,
                    # хотя на самом деле сайт просил войти в аккаунт.
                    raise exc from None
        else:
            try:
                files = await download.run_ytdlp(
                    ctx, url, target,
                    mode=mode, max_height=request.max_height,
                    audio_format=request.audio_format, section=section, **extra,
                )
            except RuntimeError as exc:
                if (
                    request.mode != "auto"
                    or download.is_network_failure(str(exc))
                    # На видеохостинге картинок-галерей не бывает: gallery-dl
                    # ответит «Unsupported URL», и человек прочитает про «пост
                    # с картинками» вместо настоящей причины.
                    or download.looks_like_video(url)
                ):
                    raise
                ctx.log(f"yt-dlp: {exc}. Пробую gallery-dl…")
                try:
                    files = await download.run_gallery_dl(
                        ctx, url, target, selection=request.selection
                    )
                except RuntimeError:
                    # Не вышло ни так, ни эдак — рассказываем про первый
                    # загрузчик: ссылку человек давал на видео, и отказ
                    # запасного пути ничего ему не объясняет.
                    raise exc from None

        if not files:
            raise RuntimeError("Скачивание завершилось, но новых файлов не появилось")

        total = sum(f.stat().st_size for f in files if f.exists())
        ctx.job.output = str(files[0])
        ctx.meta(
            files=[str(f) for f in files],
            count=len(files),
            sizeAfter=total,
        )
        ctx.progress(1.0, f"Готово · {len(files)} файл(ов) · {fsutil.human_size(total)}")
        bus.publish("library.changed", {"path": str(target)})

    title = url
    if section:
        from ..core.encode import _fmt_time  # локально, чтобы не тянуть цикл импортов

        title = f"{url}  [{_fmt_time(item.start or 0)} — {_fmt_time(item.end) if item.end else 'конец'}]"

    return manager.submit(
        kind="download",
        title=title,
        runner=runner,
        pool="download",
        source=url,
        meta={
            "mode": request.mode,
            "target": str(target),
            "section": [item.start, item.end] if section else None,
        },
        # Вернуть после перезапуска, если не успеет доделаться (`core/leftover.py`).
        resume={"type": "download", "request": request.model_dump(mode="json"), "item": item.model_dump(mode="json")},
    )


# --- установка инструментов ------------------------------------------------

def submit_benchmark() -> Job:
    """Замер числа одновременных задач — обычной задачей в очереди.

    Пул для него отдельный: в очереди кодирования замер стоял бы за чужими
    файлами, а рядом с ними мерить нечего — цифры вышли бы про соседей.
    """

    async def runner(ctx: JobContext) -> None:
        await benchmark.run(ctx)

    return manager.submit(
        kind="download",
        title="Подбор числа задач",
        runner=runner,
        pool="download",
        meta={"benchmark": True},
    )


def submit_speech_install(kind: str, ident: str, title: str, languages: list[str] | None = None) -> Job:
    """Программа распознавания речи или модель — обычной задачей в очереди."""

    async def runner(ctx: JobContext) -> None:
        async def report(value: float, message: str) -> None:
            ctx.progress(value, message)

        ctx.job.output = await speech.install(kind, ident, report, languages)

    return manager.submit(
        kind="download",
        title=title,
        runner=runner,
        pool="download",
        meta={"speech": kind, "speechId": ident},
    )


def submit_transcription(
    source: Path, model: speech.Model, language: str, target: Path, waiting: asyncio.Future
) -> Job:
    """Расшифровка речи файла — задачей в очереди, чтобы была видна полоса готовности."""

    async def runner(ctx: JobContext) -> None:
        result = await speech.run_transcription(ctx, source, language, target, waiting, selected=model)
        ctx.meta(words=len(result["words"]))
        ctx.log(f"Распознано слов: {len(result['words'])}")

    return manager.submit(
        kind="download",
        title=f"{model.label} · {source.name}",
        runner=runner,
        pool="download",
        source=str(source),
        meta={"speech": "transcribe", "model": model.label, "ephemeral": True},
    )


def submit_subtitles(
    source: Path, language: str, by_words: bool, output: Path | None,
    shape: dict | None = None,
    *,
    audio_track: int = 0,
) -> Job:
    """Субтитры файлом .srt по речи ролика — рядом с обработанными файлами."""
    track = max(0, int(audio_track))

    async def runner(ctx: JobContext) -> None:
        item = speech.model(language=language)
        if item is None:
            raise RuntimeError("Распознавание речи не установлено: поставьте его в настройках.")
        wanted = "ru-en" if item.backend == "gigaam" else (language or "auto")
        folder = output or fsutil.default_output_dir(source)
        folder.mkdir(parents=True, exist_ok=True)
        place = fsutil.unique_path(folder / f"{source.stem}.srt", reserve=True)
        try:
            cache = speech._cache_file(source, item, wanted, audio_track=track)
            if cache.exists():
                result = json.loads(cache.read_text("utf-8"))
            else:
                loop = asyncio.get_running_loop()
                result = await speech.run_transcription(
                    ctx, source, wanted, cache, loop.create_future(), audio_track=track
                )
            items = speech.phrases(result["words"], by_words, **(shape or {}))
            place.write_text(speech.srt(items), "utf-8")
        finally:
            fsutil.release_path(place)
        ctx.job.output = str(place)
        ctx.meta(subtitles=len(items))
        ctx.progress(1.0, f"Готово · субтитров: {len(items)}")

    return manager.submit(
        kind="download",
        title=f"Субтитры · {source.name}",
        runner=runner,
        pool="download",
        source=str(source),
        meta={"speech": "subtitles"},
        resume={"type": "subtitles", "source": str(source), "language": language, "by_words": by_words,
                "output": str(output) if output else None, "shape": shape, "audio_track": track},
    )


def submit_ffmpeg_install(*, upgrade: bool = False) -> Job:
    """Скачивание и распаковку ffmpeg показываем обычной задачей в очереди."""

    async def runner(ctx: JobContext) -> None:
        async def report(value: float, message: str) -> None:
            ctx.progress(value, message)

        result = await toolchain.install_ffmpeg(report)
        ctx.meta(**result)
        ctx.job.output = str(result.get("path") or "")
        ctx.log(f"ffmpeg {result.get('version')} -> {result.get('path')}")
        found = await asyncio.to_thread(binaries.probe_hardware)
        bus.publish("tools.changed", {"hardware": found})

    return manager.submit(
        kind="download",
        title="Обновление ffmpeg (стабильная сборка)" if upgrade else "Установка ffmpeg",
        runner=runner,
        pool="download",
        meta={"tool": "ffmpeg", "upgrade": upgrade},
    )


def submit_deno_install() -> Job:
    """Ставит Deno — движок JavaScript, без которого YouTube не отдаёт ссылки."""

    async def runner(ctx: JobContext) -> None:
        async def report(value: float, message: str) -> None:
            ctx.progress(value, message)

        result = await toolchain.install_deno(report)
        ctx.meta(**{key: value for key, value in result.items() if key != "files"})
        ctx.job.output = str(result.get("path") or "")
        ctx.log(f"Deno {result.get('version')} -> {result.get('path')}")

    return manager.submit(
        kind="download",
        title="Установка Deno (нужен для YouTube)",
        runner=runner,
        pool="download",
        meta={"tool": "deno"},
    )


def submit_ejs_repair() -> Job:
    """Доустанавливает совместимый компонент YouTube (yt-dlp-ejs)."""

    async def runner(ctx: JobContext) -> None:
        ok, output = await binaries.repair_ytdlp_ejs()
        if output.strip():
            ctx.log(output.strip())
        if not ok:
            raise RuntimeError("Не удалось обновить компонент YouTube (yt-dlp-ejs)")
        ctx.progress(1.0, "Готово")
        bus.publish("tools.changed", {})

    return manager.submit(
        kind="download",
        title="Обновление компонента YouTube (yt-dlp-ejs)",
        runner=runner,
        pool="download",
        meta={"tool": "yt-dlp-ejs"},
    )


def submit_ocr_install(languages: list[str] | None = None, *, reinstall: bool = False) -> Job:
    """Ставит RapidOCR и загружает модели распознавания текста в очередь задач."""

    async def runner(ctx: JobContext) -> None:
        async def report(value: float, message: str) -> None:
            ctx.progress(value, message)

        ctx.job.output = await ocr.install(report, languages, reinstall=reinstall, ctx=ctx)

    return manager.submit(
        kind="download",
        title="Установка распознавания текста (OCR)",
        runner=runner,
        pool="download",
        meta={"ocr": "install", "languages": languages or ["auto", "ru"]},
    )


def submit_ocr_scan(
    source: Path, options: dict, cache_target: Path, waiting: asyncio.Future
) -> Job:
    """Сканирование текста в кадре — задачей в очереди с прогрессом и отменой."""

    async def runner(ctx: JobContext) -> None:
        result = await ocr.run_scan(ctx, source, options, cache_target, waiting)
        events = result.get("events", [])
        wms = result.get("watermarks", [])
        ctx.meta(
            events=len(events),
            watermarks=len(wms),
            info=result.get("info"),
        )
        ctx.log(f"Найдено реплик: {len(events) - len(wms)}, вотермарок: {len(wms)}")

    return manager.submit(
        kind="download",
        title=f"Поиск текста в кадре · {source.name}",
        runner=runner,
        pool="download",
        source=str(source),
        meta={"ocr": "scan", "language": options.get("language", "auto"), "ephemeral": True},
    )


def submit_compose_speech_srt(
    pieces: list[dict],
    *,
    language: str,
    words: bool,
    unit: str,
    limit: int,
    two_lines: bool,
    directory: str | None,
    prepared: list[dict] | None = None,
    name: str,
) -> Job:
    """Создаёт файл .srt по речи монтажа задачей в очереди."""
    folder = Path(directory).expanduser() if directory else fsutil.downloads_dir()
    stem = fsutil.sanitize_name(name, fallback="Субтитры")

    async def transcribe(ctx: JobContext) -> list[dict]:
        item = speech.model(language=language)
        if item is None:
            raise RuntimeError("Распознавание речи не установлено: поставьте его в настройках.")
        wanted = "ru-en" if item.backend == "gigaam" else (language or "auto")
        transcripts: dict[str, dict] = {}
        loop = asyncio.get_running_loop()
        for piece in pieces:
            src_str = str(piece["source"])
            if src_str in transcripts:
                continue
            path = fsutil.safe_path(src_str)
            cache = speech._cache_file(path, item, wanted)
            if cache.exists():
                transcripts[src_str] = json.loads(cache.read_text("utf-8"))
            else:
                transcripts[src_str] = await speech.run_transcription(
                    ctx, path, wanted, cache, loop.create_future()
                )

        lines: list[dict] = []
        for piece in pieces:
            found = transcripts[str(piece["source"])]
            speed = float(piece.get("speed") or 1.0)
            begin = float(piece["begin"])
            end = float(piece["end"])
            start = float(piece["start"])
            inside = [
                w for w in found["words"]
                if w["start"] >= begin - 0.05 and w["start"] < end
            ]
            for line in speech.phrases(inside, words, unit=unit, limit=limit, two_lines=two_lines):
                lines.append({
                    "start": round(start + (line["start"] - begin) / speed, 3),
                    "end": round(start + (min(line["end"], end) - begin) / speed, 3),
                    "text": line["text"],
                })
        return lines

    async def runner(ctx: JobContext) -> None:
        lines = prepared if prepared is not None else await transcribe(ctx)
        lines.sort(key=lambda row: row["start"])
        if not lines:
            raise RuntimeError("В звуке монтажа не нашлось речи")

        folder.mkdir(parents=True, exist_ok=True)
        place = fsutil.unique_path(folder / f"{stem}.srt", reserve=True)
        try:
            await asyncio.to_thread(place.write_text, speech.srt(lines), "utf-8")
        finally:
            fsutil.release_path(place)

        ctx.job.output = str(place)
        size = place.stat().st_size if place.exists() else 0
        ctx.meta(speech="subtitles", subtitles=len(lines), subtitlesOnly=True, sizeAfter=size)
        ctx.progress(1.0, f"Готово · субтитров: {len(lines)}")

    return manager.submit(
        kind="download",
        title=f"{stem}.srt",
        runner=runner,
        pool="download",
        meta={"speech": "subtitles", "subtitlesOnly": True},
    )


def submit_compose_ocr_srt(
    pieces: list[dict],
    *,
    language: str,
    region: list[float] | None,
    ignore_watermarks: bool,
    sample_fps: float,
    min_score: float,
    refine: bool,
    directory: str | None,
    name: str,
) -> Job:
    """Создаёт файл .srt по тексту в кадре монтажа задачей в очереди."""
    folder = Path(directory).expanduser() if directory else fsutil.downloads_dir()
    stem = fsutil.sanitize_name(name, fallback="Субтитры")

    async def runner(ctx: JobContext) -> None:
        if not await asyncio.to_thread(ocr.ready):
            raise RuntimeError(
                "Распознавание текста в кадре не установлено: поставьте его в настройках, раздел «Нейросети»."
            )
        opts = {
            "language": language,
            "sample_fps": sample_fps,
            "region": region,
            "min_score": min_score,
            "refine": refine,
            "auto_install": False,
        }
        scans: dict[str, dict] = {}
        loop = asyncio.get_running_loop()
        for piece in pieces:
            src_str = str(piece["source"])
            if src_str in scans:
                continue
            path = fsutil.safe_path(src_str)
            cache = ocr._cache_file(path, language, sample_fps, region, min_score, refine)
            if cache.is_file():
                try:
                    scans[src_str] = json.loads(cache.read_text("utf-8"))
                    continue
                except (OSError, ValueError):
                    pass
            waiting = ocr._running.get(cache)
            if waiting is not None:
                scans[src_str] = await asyncio.shield(waiting)
            else:
                scans[src_str] = await ocr.run_scan(ctx, path, opts, cache, loop.create_future())

        events, _ = ocr.map_scan_to_pieces(pieces, scans, ignore_watermarks=ignore_watermarks)
        if not events:
            raise RuntimeError("Текст в кадре не нашёлся")

        items = [{"start": e["start"], "end": e["end"], "text": e["text"]} for e in events]
        folder.mkdir(parents=True, exist_ok=True)
        place = fsutil.unique_path(folder / f"{stem}.srt", reserve=True)
        try:
            await asyncio.to_thread(place.write_text, speech.srt(items), "utf-8")
        finally:
            fsutil.release_path(place)

        ctx.job.output = str(place)
        size = place.stat().st_size if place.exists() else 0
        ctx.meta(ocr="subtitles", subtitles=len(items), subtitlesOnly=True, sizeAfter=size)
        ctx.progress(1.0, f"Готово · субтитров: {len(items)}")

    return manager.submit(
        kind="download",
        title=f"{stem}.srt",
        runner=runner,
        pool="download",
        meta={"ocr": "subtitles", "subtitlesOnly": True},
    )
