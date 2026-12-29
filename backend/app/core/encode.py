"""Сборка командных строк ffmpeg для видео и аудио.

Здесь нет запуска процессов — только чистая логика построения аргументов,
чтобы её можно было спокойно тестировать и показывать пользователю
(в интерфейсе есть кнопка «показать команду ffmpeg»).
"""

from __future__ import annotations

import shlex
from pathlib import Path
from typing import Any

from ..models import AudioOptions, ExportRequest, Trim, VideoOptions
from .probe import BITMAP_SUBTITLES, MediaInfo
from . import fades

#: Расширения контейнеров по кодекам, когда пользователь выбрал «auto».
_AUDIO_EXT = {
    "opus": ".opus",
    "aac": ".m4a",
    "mp3": ".mp3",
    "flac": ".flac",
}


def _fmt_time(value: float) -> str:
    """Секунды -> строка с миллисекундной точностью для -ss/-t."""
    return f"{max(value, 0.0):.3f}"


def clip_duration(trim: Trim, info: MediaInfo | None) -> float | None:
    """Сколько длится то, что получится после обрезки.

    Считается от обеих меток сразу. Раньше случай «поставлена только метка
    Out» брал длину всего файла: у ролика на час с меткой Out на минуте
    затухание вставало на 59-й минуте — то есть за концом результата, и его
    просто не было. Молча: ни ошибки, ни предупреждения.
    """
    total = info.duration if info else None
    start = trim.start or 0.0
    end = trim.end if trim.end is not None else total
    if end is None:
        return None
    return max(end - start, 0.0)


#: Привычные частоты кадров: к ним приводим «30.01» и прочие странные числа.
STANDARD_FPS = (23.976, 24, 25, 29.97, 30, 48, 50, 59.94, 60, 90, 100, 119.88, 120)


def steady_fps(info: MediaInfo | None) -> float | None:
    """Ровная частота для ролика: заявленная, если она разумна, иначе средняя.

    Заявленная (``r_frame_rate``) у плавающей частоты — та, с которой снимали:
    телефон пишет 30 к/с и в темноте пропускает кадры. Выравнивая по средней
    (24), выбросили бы кадры там, где их было 30. Бывает, что заявленная —
    служебное число вроде 90000, тогда берём среднюю. Близкую к привычной
    частоту округляем до неё: 30.01 → 30, 29.969 → 29.97.
    """
    video = info.video if info else None
    if not video:
        return None
    average = video.fps or 0.0
    nominal = video.nominal_fps or 0.0
    fps = nominal if average * 0.98 <= nominal <= 121 else average
    if fps <= 0:
        return None
    near = min(STANDARD_FPS, key=lambda value: abs(value - fps))
    return near if abs(near - fps) <= fps * 0.005 else round(fps, 3)


#: Расширения внешних текстовых субтитров, которые понимает ffmpeg / libass.
EXTERNAL_SUBTITLE_EXTS = {".srt", ".ass", ".ssa", ".vtt"}

#: Расширения внешних аудиофайлов для подстановки в видео.
EXTERNAL_AUDIO_EXTS = {
    ".mp3", ".wav", ".aac", ".m4a", ".opus", ".ogg", ".flac",
    ".eac3", ".ac3", ".dts", ".mka", ".wma",
}

#: Кодеки внешних файлов, которые MP4 не принимает в режиме ``-c copy`` без перекодирования.
_MP4_REENCODE_AUDIO_EXTS = {".wav", ".dts", ".wma"}

#: Известные коды языков (2- и 3-буквенные) для разбора имени внешнего файла.
_KNOWN_LANG_CODES = {
    "rus", "ru", "eng", "en", "jpn", "ja", "jp", "ukr", "uk", "kor", "ko",
    "chi", "zho", "zh", "cn", "ger", "deu", "de", "fre", "fra", "fr",
    "spa", "es", "ita", "it", "por", "pt", "pol", "pl",
}


def external_audio_files(request: ExportRequest) -> list[str]:
    """Все внешние аудиофайлы, выбранные для вшивки в видео (без повторов)."""
    raw = list(request.audio.externals)
    if request.audio.external:
        raw.insert(0, request.audio.external)
    seen: set[str] = set()
    result: list[str] = []
    for item in raw:
        if item and item not in seen:
            seen.add(item)
            result.append(item)
    return result


def external_subtitle_files(request: ExportRequest) -> list[str]:
    """Все внешние файлы субтитров, выбранные для вшивки (без повторов)."""
    raw = list(request.subtitles.externals)
    if request.subtitles.external:
        raw.insert(0, request.subtitles.external)
    seen: set[str] = set()
    result: list[str] = []
    for item in raw:
        if item and item not in seen:
            seen.add(item)
            result.append(item)
    return result


def _infer_track_meta(file_path: str, source_video: str) -> tuple[str | None, str | None]:
    """Достаёт название дорожки и язык из имени внешнего файла.

    Например, для ``Серия - Полные (Anilibria).rus.ass`` вернёт
    ``("Полные (Anilibria)", "rus")``, чтобы плеер показывал понятное название
    вместо безликого ``ass`` или ``Undetermined``.
    """
    import re

    stem = Path(file_path).stem
    lang: str | None = None
    # Хвост «.rus» или «.2.rus» перед расширением.
    m_lang = re.search(r"\.([a-zA-Z]{2,3})$", stem)
    if m_lang and m_lang.group(1).lower() in _KNOWN_LANG_CODES:
        lang = _language(m_lang.group(1))
        stem = stem[: m_lang.start()]
        stem = re.sub(r"\.\d+$", "", stem)

    # Убираем имя самого видео в начале, чтобы осталось чистое название дорожки.
    vid_stem = Path(source_video).stem
    vid_base = re.sub(r"(?:_anvil[^\\/]*|_без сжатия|\s*\(\d+\))+$", "", vid_stem, flags=re.IGNORECASE).strip()
    title = stem
    for prefix in (vid_stem, vid_base):
        if prefix and title.lower().startswith(prefix.lower()):
            rest = title[len(prefix):].lstrip(" ._-")
            title = rest
            break

    title = title.strip(" ._-")
    if title.lower() in _SAME_AS_LANG_TITLES:
        title = ""
    return (title or None), (lang if lang and lang != "und" else None)

#: Родное расширение для извлечения звуковой дорожки без перекодирования.
_AUDIO_EXTRACT_EXT = {
    "aac": ".m4a",
    "opus": ".opus",
    "mp3": ".mp3",
    "flac": ".flac",
    "vorbis": ".ogg",
    "ac3": ".ac3",
    "eac3": ".eac3",
    "pcm_s16le": ".wav",
    "pcm_s24le": ".wav",
}


def _subtitle_filter_path(path: str) -> str:
    """Путь к файлу субтитров для фильтра ``subtitles=`` в ffmpeg.

    На Windows путь содержит ``\\`` и ``C:`` — разворачиваем слэши в прямые и
    экранируем служебные знаки, чтобы не ломались пробелы, кириллица и скобки.
    """
    escaped = path.replace("\\", "/")
    for char in (":", "'", "[", "]", ",", ";"):
        escaped = escaped.replace(char, "\\" + char)
    return escaped


_FONT_EXTS = {".ttf", ".otf", ".ttc", ".woff", ".woff2"}


def _has_font_files(directory: Path) -> bool:
    try:
        return any(p.is_file() and p.suffix.lower() in _FONT_EXTS for p in directory.iterdir())
    except OSError:
        return False


def _find_fonts_dir(
    sub_path: Path,
    video_path: Path | None = None,
    max_depth: int = 2,
    max_dirs: int = 60,
) -> Path | None:
    """Ищет папку со шрифтами рядом с субтитрами или видео (в любых подпапках до 2 уровней)."""
    from . import fsutil

    roots = [sub_path.parent]
    if video_path is not None and video_path.parent != sub_path.parent:
        roots.append(video_path.parent)

    seen: set[Path] = set()
    scanned = 0
    for root in roots:
        try:
            resolved_root = root.resolve()
        except OSError:
            continue
        if not resolved_root.is_dir():
            continue
        queue: list[tuple[int, Path]] = [(0, resolved_root)]
        while queue:
            depth, current = queue.pop(0)
            if current in seen:
                continue
            seen.add(current)
            if depth > 0 and _has_font_files(current):
                return current
            if depth < max_depth:
                try:
                    children = sorted(
                        (p for p in current.iterdir() if p.is_dir()),
                        key=lambda p: (
                            0 if ("font" in p.name.lower() or "шрифт" in p.name.lower()) else 1,
                            p.name.lower(),
                        ),
                    )
                except OSError:
                    children = []
                for child in children:
                    if child.name in fsutil.SKIP_DIRS or child.name.startswith("."):
                        continue
                    scanned += 1
                    if scanned > max_dirs:
                        break
                    try:
                        resolved_child = child.resolve()
                    except OSError:
                        continue
                    if resolved_child not in seen:
                        queue.append((depth + 1, resolved_child))
        if _has_font_files(resolved_root):
            return resolved_root
    return None


def _burn_subtitle_filter(
    request: ExportRequest, info: MediaInfo | None
) -> str | None:
    """Фильтр вжигания субтитров (hardsub через libass), если он запрошен."""
    subs = request.subtitles
    if not subs.embed or not subs.burn:
        return None
    ext_subs = external_subtitle_files(request)
    if ext_subs:
        sub_file = Path(ext_subs[0])
        base = f"subtitles=filename='{_subtitle_filter_path(ext_subs[0])}'"
        fonts_dir = _find_fonts_dir(sub_file, Path(request.source) if request.source else None)
        if fonts_dir is not None:
            base += f":fontsdir='{_subtitle_filter_path(str(fonts_dir))}'"
    else:
        streams = info.subtitle_tracks if info else []
        chosen = [
            n for n in chosen_subtitles(request, info)
            if (streams[n].codec or "") not in BITMAP_SUBTITLES
        ]
        if not chosen:
            return None
        base = f"subtitles=filename='{_subtitle_filter_path(request.source)}':si={chosen[0]}"
    if request.trim.start:
        shift = _fmt_time(request.trim.start)
        return f"setpts=PTS+{shift}/TB,{base},setpts=PTS-{shift}/TB"
    return base


def build_video_filters(
    options: VideoOptions,
    info: MediaInfo | None,
    duration: float | None = None,
    *,
    burn_filter: str | None = None,
) -> list[str]:
    """Цепочка видеофильтров: даунскейл, цвет, вжигание субтитров, темп, fps, затухания."""
    filters: list[str] = []

    if options.tempo and abs(options.tempo - 1.0) > 1e-6 and not burn_filter:
        # setpts делит длительность кадров: PTS/1.06 = ускорение на 6%.
        filters.append(f"setpts=PTS/{options.tempo:.6g}")

    if options.max_height > 0:
        source_height = info.video.height if info and info.video else None
        if source_height is None or source_height > options.max_height:
            # min(target, ih) гарантирует, что маленькое видео не растянется вверх.
            filters.append(
                "scale=-2:" + f"'min({options.max_height},ih)'" + ":flags=lanczos"
            )

    scaled = any(item.startswith("scale=") for item in filters)
    if not scaled and info and info.video and (info.video.width % 2 or info.video.height % 2):
        # Цвет в видео живёт на вдвое меньшей сетке, и кодировщик отказывается
        # от кадра с нечётной стороной. У роликов так почти не бывает, а у
        # GIF, которые перегоняют в видео, — сплошь и рядом.
        filters.append("scale=trunc(iw/2)*2:trunc(ih/2)*2")

    if info and info.hdr and not keeps_hdr(options, info):
        # Уменьшаем раньше перевода: переводить 4K вчетверо дольше.
        filters.append(TONEMAP)
    elif normalizes_range(options, info):
        # Полный диапазон (PC, 0–255) в стандартный (TV, 16–235, BT.709)
        # переводим после уменьшения кадра, но до затуханий.
        filters.append(FULL_RANGE_TO_TV)

    if burn_filter:
        # Вжигаем субтитры в целевом разрешении по исходным таймингам — до
        # ускорения и до затуханий.
        filters.append(burn_filter)
        if options.tempo and abs(options.tempo - 1.0) > 1e-6:
            filters.append(f"setpts=PTS/{options.tempo:.6g}")

    if options.max_fps > 0:
        from .compose import rate

        source_fps = info.video.fps if info and info.video else None
        # Темп уже умножает фактический fps, учитываем это при сравнении.
        effective = (source_fps or 0) * (options.tempo or 1.0)
        if not source_fps or effective > options.max_fps + 0.01:
            filters.append(f"fps={rate(options.max_fps)}")

    if options.constant_fps and not any(item.startswith("fps=") for item in filters):
        steady = steady_fps(info)
        if steady:
            from .compose import rate

            filters.append(f"fps={rate(steady * (options.tempo or 1.0))}")

    # Затухания ставим последними: они должны работать по итоговому времени,
    # уже с учётом изменённого темпа.
    if fades.custom(options.fade_in_curve) or fades.custom(options.fade_out_curve):
        filters.append(_shaped_fades(options, duration))
        return filters
    if options.fade_in > 0:
        filters.append(f"fade=t=in:st=0:d={options.fade_in:g}")
    if options.fade_out > 0 and duration:
        start = max(duration - options.fade_out, 0.0)
        filters.append(f"fade=t=out:st={start:.3f}:d={options.fade_out:g}")

    return filters


#: Перевод HDR в обычное видео (BT.709). Без него цифры кадра остаются
#: прежними, а значат другое: картинка выходит серой и бледной, а пометка
#: «HDR» в файле заставляет плееры гадать. Подобрано по тому, как серию
#: показывает обычный плеер: ``hable`` с белым на 100 нит. Первый выбор —
#: ``mobius`` с белым на 203 нит, ближайший к libplacebo, — приподнимал тени,
#: и картинка выходила выцветшей.
TONEMAP = (
    "zscale=t=linear:npl=100,format=gbrpf32le,zscale=p=bt709,"
    "tonemap=hable:desat=0,zscale=t=bt709:m=bt709:r=tv,format=yuv420p"
)

#: Перевод видео в полном диапазоне цвета (PC / yuvj*) в обычный стандарт
#: (TV, 16–235, BT.709). Заодно снимаем встроенный ICC-профиль: с ним муксер
#: MP4 писал бы блок ``colr/prof`` вместо ``colr/nclx``, и браузеры снова
#: угадывали бы цвет наугад.
FULL_RANGE_TO_TV = (
    "sidedata=mode=delete:type=ICC_PROFILE,"
    "scale=in_range=full:out_color_matrix=bt709:out_range=tv,"
    "setparams=color_primaries=bt709:color_trc=bt709:colorspace=bt709:range=tv,"
    "format=yuv420p"
)


#: Кодеки, которые держат HDR, и 10-битный формат кадра для каждого. H.264
#: и аппаратные кодировщики Intel и AMD здесь не держат — им всегда перевод.
_HDR_FORMATS = {"av1_svt": "yuv420p10le", "h265": "yuv420p10le", "av1_nvenc": "p010le"}


#: Форматы точек с цветом в RGB, а не в YUV видео: картинки, GIF, PNG-ролики.
_RGB_FORMATS = ("rgb", "bgr", "argb", "abgr", "0rgb", "0bgr", "gbr", "pal8")


def rgb_source(info: MediaInfo | None) -> bool:
    """Цвет исходника хранится в RGB — в видео его надо переводить самим."""
    video = info.video if info else None
    return bool(video and video.pix_fmt and video.pix_fmt.startswith(_RGB_FORMATS) and not info.hdr)


def normalizes_range(options: VideoOptions, info: MediaInfo | None) -> bool:
    """Перевести нестандартный полный диапазон цвета (PC) в обычный TV (BT.709)."""
    return bool(
        info
        and info.full_range
        and options.normalize_range
        and not rgb_source(info)
        and not info.hdr
    )


def keeps_hdr(options: VideoOptions, info: MediaInfo | None) -> bool:
    """Оставить HDR как есть: так просили, и выбранный кодек это умеет."""
    return bool(
        info and info.hdr and not options.tonemap and resolve_codec(options) in _HDR_FORMATS
    )


def _hdr_args(args: list[str], options: VideoOptions, info: MediaInfo) -> list[str]:
    """Аргументы кодека для HDR: 10 бит и пометки исходника.

    Без пометок плеер принял бы цифры за обычный цвет и показал бы ту же
    серую картинку, от которой спасает перевод.
    """
    args = list(args)
    if "-pix_fmt" in args:
        args[args.index("-pix_fmt") + 1] = _HDR_FORMATS[resolve_codec(options)]
    video = info.video
    return args + [
        "-color_primaries", (video.color_primaries if video else None) or "bt2020",
        "-color_trc", (video.color_transfer if video else None) or "smpte2084",
        "-colorspace", (video.color_space if video else None) or "bt2020nc",
    ]


#: Пометки обычного цвета для файла, переведённого из HDR.
SDR_TAGS = [
    "-colorspace", "bt709", "-color_primaries", "bt709",
    "-color_trc", "bt709", "-color_range", "tv",
]


def normal_rate(sample_rate: int | None) -> int:
    """Обычная частота звука: как у исходника, если она из привычных, иначе 48 кГц."""
    return sample_rate if sample_rate in {44100, 48000} else 48000


def build_audio_filters(
    options: AudioOptions,
    *,
    tempo: float = 1.0,
    duration: float | None = None,
    sample_rate: int | None = None,
) -> list[str]:
    """Цепочка аудиофильтров: темп, нормализация громкости, фейды.

    ``sample_rate`` — частота звука исходника: к ней звук возвращается после
    выравнивания громкости.
    """
    filters: list[str] = []

    if tempo and abs(tempo - 1.0) > 1e-6:
        # atempo принимает 0.5-2.0 за проход; для крайних значений цепляем каскад.
        remaining = tempo
        while remaining > 2.0:
            filters.append("atempo=2.0")
            remaining /= 2.0
        while remaining < 0.5:
            filters.append("atempo=0.5")
            remaining /= 0.5
        if abs(remaining - 1.0) > 1e-6:
            filters.append(f"atempo={remaining:.6g}")

    if options.loudnorm:
        params = [
            f"I={options.loudnorm_i:g}",
            f"TP={options.loudnorm_tp:g}",
            f"LRA={options.loudnorm_lra:g}",
        ]
        filters.append("loudnorm=" + ":".join(params))
        # loudnorm работает и отдаёт звук на 192 кГц. Opus всё равно пишет 48,
        # а AAC брал самое большое, что умеет, — 96 кГц, и монтажные
        # программы такой файл читали неверно: звук повторялся и не сходился
        # с картинкой по длине. Возвращаем частоту исходника.
        filters.append(f"aresample={normal_rate(sample_rate)}")

    # Громкость двигаем ПОСЛЕ выравнивания: иначе loudnorm тут же подтянул бы
    # убавленный шторкой звук обратно вверх, и ползунок не работал бы.
    if abs(options.volume - 1.0) > 1e-6:
        filters.append(f"volume={options.volume:.3g}")

    # curve=qsin — четверть синусоиды: громкость по ней уходит равномерно на
    # слух, а не «проваливается» в конце, как при линейном затухании. Именно
    # такую кривую по умолчанию рисуют монтажные программы.
    if options.fade_in > 0:
        filters.append(
            f"afade=t=in:curve={fades.afade_curve(options.fade_in_curve, 'in')}:st=0:d={options.fade_in:g}"
        )

    if options.fade_out > 0 and duration:
        start = max(duration - options.fade_out, 0.0)
        filters.append(
            f"afade=t=out:curve={fades.afade_curve(options.fade_out_curve, 'out')}"
            f":st={start:.3f}:d={options.fade_out:g}"
        )

    if options.codec == "opus" and not options.mono and not options.stereo:
        # Opus знает только свои раскладки каналов: 5.1 с боковыми
        # колонками («5.1(side)», так у фильмов с E-AC-3) он не принимает, и
        # сборка падала. Приводим к ближайшей знакомой — каналов столько же.
        filters.append("aformat=channel_layouts=" + "|".join(_OPUS_LAYOUTS))

    return filters


#: Раскладки каналов, которые принимает Opus.
_OPUS_LAYOUTS = ["mono", "stereo", "3.0", "quad", "5.0", "5.1", "6.1", "7.1"]


#: Поправка к CRF в зависимости от итоговой высоты кадра.
#:
#: Одно и то же число CRF на разных разрешениях выглядит по-разному: на мелком
#: кадре артефакты заметнее, потому что зритель видит его растянутым на весь
#: экран. Пресет задаёт качество «как на 720p», а здесь мы приводим его
#: к реальному разрешению — иначе 360p-исходник, сжатый «пресетом 720p»,
#: получался бы неоправданно грязным.
_CRF_BY_HEIGHT: list[tuple[int, int]] = [
    (2160, +7),
    (1440, +5),
    (1080, +3),
    (720, 0),
    (540, -3),
    (360, -5),
    (0, -7),
]


def target_height(options: VideoOptions, info: MediaInfo | None) -> int | None:
    """Какая высота кадра получится на выходе. None, если определить нельзя."""
    source = info.video.height if info and info.video else None
    if options.max_height > 0:
        return min(options.max_height, source) if source else options.max_height
    return source


#: Скорость процессорных кодировщиков — в пресет видеокарты (p7 — медленно и
#: качественно, p1 — быстро). Иначе на видеокарте выбранная скорость молча
#: превращалась в средний p5.
_GPU_BY_NAME = {
    "veryslow": "p7", "slower": "p7", "slow": "p6", "medium": "p5",
    "fast": "p4", "faster": "p3", "veryfast": "p2", "superfast": "p1", "ultrafast": "p1",
}


def _gpu_preset(speed: str) -> str:
    """Пресет скорости для NVENC: p1 — быстро, p7 — качественно."""
    if not isinstance(speed, str):
        return "p5"
    if speed.startswith("p"):
        return speed
    if speed in _GPU_BY_NAME:
        return _GPU_BY_NAME[speed]
    if speed.isdigit():
        # Скорость SVT-AV1: меньше — медленнее и качественнее.
        level = int(speed)
        return "p7" if level <= 2 else "p6" if level <= 4 else "p5" if level <= 6 else "p3" if level <= 8 else "p2"
    return "p5"


def resolve_codec(options: VideoOptions) -> str:
    """Кодек с учётом галочки «на видеокарте».

    Если ускорять нечем, молча остаёмся на процессоре: лучше кодировать
    медленнее, чем уронить задачу непонятной ошибкой.
    """
    from . import binaries

    if not options.use_gpu or options.codec == "copy":
        return options.codec
    if options.codec.endswith(("nvenc", "qsv", "amf")):
        return options.codec

    chosen = binaries.hardware_codec(options.codec) or options.codec
    # Режим без потерь из видеокарт умеет только NVIDIA. У остальных ноль
    # превратился бы в обычное сжатие — молча и незаметно, поэтому для них
    # остаёмся на процессоре.
    if options.crf == 0 and not chosen.endswith("nvenc"):
        return options.codec
    return chosen


def gpu_quality(codec: str, crf: int) -> int:
    """Переводит CRF в шкалу аппаратного кодировщика.

    У NVENC своя шкала, и то же число даёт совсем другой вес файла. Смещение
    подобрано замером на реальном ролике: для сжатия важнее предсказуемый
    размер, чем последние проценты качества. Совсем сравнять не получится —
    видеокарта при равном весе всегда рисует чуть хуже процессора.
    """
    if codec.startswith("av1"):
        return max(15, min(51, crf + 4))
    return max(15, min(51, crf + 2))


def effective_crf(options: VideoOptions, info: MediaInfo | None) -> int:
    """CRF пресета, подогнанный под фактическое разрешение."""
    if options.crf == 0:
        return 0

    adjusted = options.crf
    height = target_height(options, info)
    if options.adapt_crf and height:
        offset = next(delta for threshold, delta in _CRF_BY_HEIGHT if height >= threshold)
        adjusted = max(0, min(63, options.crf + offset))

    # У аппаратных кодировщиков своя шкала — переводим в неё.
    codec = resolve_codec(options)
    if codec.endswith(("nvenc", "qsv", "amf")):
        return gpu_quality(codec, adjusted)
    return adjusted


def video_codec_args(options: VideoOptions, crf: int | None = None) -> list[str]:
    """Аргументы кодека видео. ``crf`` перебивает значение из пресета."""
    codec = resolve_codec(options)
    if codec == "copy":
        return ["-c:v", "copy"]

    quality = options.crf if crf is None else crf
    rate = options.bitrate_kbps

    def by_quality(flag: str = "-crf") -> list[str]:
        """Чем задаём вес: качеством или битрейтом.

        Качество — обычный случай: кодировщик сам решает, сколько потратить на
        каждый кадр. Битрейт нужен, когда важен предсказуемый вес файла; тогда
        сжатие идёт одним проходом с ограничением пика — двухпроходное здесь
        не окупается, а времени занимает вдвое.
        """
        if rate <= 0:
            return [flag, str(quality)]
        return [
            "-b:v", f"{rate}k",
            "-maxrate", f"{int(rate * 1.5)}k",
            "-bufsize", f"{rate * 2}k",
        ]

    if codec == "av1_svt":
        return [
            "-c:v", "libsvtav1",
            # Предел пика SVT-AV1 принимает только в режиме качества («Max
            # Bitrate only supported with CRF mode») — с битрейтом даём одно
            # среднее, кодировщик держит его сам.
            *(by_quality() if rate <= 0 else ["-b:v", f"{rate}k"]),
            "-preset", str(options.speed_preset),
            # tune=0 оптимизирует под субъективное восприятие, а не под PSNR.
            "-svtav1-params", "tune=0",
            "-pix_fmt", "yuv420p",
        ]

    if codec == "av1_nvenc":
        return [
            "-c:v", "av1_nvenc",
            # Пресеты SVT («6») NVENC не понимает — у него своя шкала p1..p7.
            "-preset", _gpu_preset(options.speed_preset),
            "-rc", "vbr",
            *(["-cq", str(quality), "-b:v", "0"] if rate <= 0 else ["-b:v", f"{rate}k"]),
            "-pix_fmt", "yuv420p",
        ]

    if codec in {"av1_qsv", "h264_qsv"}:
        return [
            "-c:v", codec,
            "-global_quality", str(quality),
            "-preset", "medium",
            "-pix_fmt", "yuv420p",
        ]

    if codec in {"av1_amf", "h264_amf"}:
        return [
            "-c:v", codec,
            "-quality", "balanced",
            "-qp_i", str(quality),
            "-qp_p", str(quality),
            "-pix_fmt", "yuv420p",
        ]

    if codec == "h264":
        return [
            "-c:v", "libx264",
            *by_quality(),
            "-preset", str(options.speed_preset or "fast"),
            # Профиль указываем только для сжатия с потерями: в режиме без
            # потерь x264 с ним просто не запускается.
            *([] if quality == 0 and rate <= 0 else ["-profile:v", "high"]),
            "-pix_fmt", "yuv420p",
        ]

    if codec == "h264_nvenc":
        # Ноль означает «без потерь». У видеокарты это отдельный режим, а не
        # значение качества: с обычным -cq 0 она отдала бы просто очень
        # хороший, но всё же сжатый файл.
        if quality == 0:
            return [
                "-c:v", "h264_nvenc",
                "-tune", "lossless",
                "-pix_fmt", "yuv420p",
            ]
        return [
            "-c:v", "h264_nvenc",
            "-preset", _gpu_preset(options.speed_preset),
            "-rc", "vbr",
            *(["-cq", str(quality), "-b:v", "0"] if rate <= 0 else ["-b:v", f"{rate}k"]),
            "-pix_fmt", "yuv420p",
        ]

    if codec == "h265":
        return [
            "-c:v", "libx265",
            *by_quality(),
            "-preset", str(options.speed_preset or "medium"),
            # hvc1 нужен, чтобы файл открывался в плеерах Apple.
            "-tag:v", "hvc1",
            "-pix_fmt", "yuv420p",
        ]

    raise ValueError(f"Неизвестный видеокодек: {codec}")


def audio_extension(codec: str) -> str:
    """Расширение звукового файла для кодека — без точки."""
    return _AUDIO_EXT.get(codec, ".m4a").lstrip(".")


def audio_codec_args(options: AudioOptions, channels: int | None = None) -> list[str]:
    """Аргументы кодека звука. ``channels`` — сколько каналов в исходнике,
    если известно."""
    codec = options.codec
    if codec == "none":
        return ["-an"]
    if codec == "copy":
        return ["-c:a", "copy"]

    args: list[str]
    if codec == "opus":
        # У libopus предел 256 кбит/с на канал: для моно (512 в стерео — ок,
        # а в 1 канале кодировщик падает с ошибкой) аккуратно поджимаем до 256.
        out_channels = 1 if options.mono else (2 if options.stereo else (channels or 2))
        rate = min(options.bitrate_kbps, 256) if out_channels == 1 else options.bitrate_kbps
        args = [
            "-c:a", "libopus",
            "-b:a", f"{rate}k",
            # Без этого Opus принимает только моно и стерео.
            "-mapping_family", "1",
            "-vbr", "on",
            "-application", "audio",
        ]
    elif codec == "aac":
        args = ["-c:a", "aac", "-b:a", f"{options.bitrate_kbps}k"]
    elif codec == "mp3":
        args = ["-c:a", "libmp3lame", "-b:a", f"{options.bitrate_kbps}k"]
        # Больше двух каналов MP3 не держит: звук 5.1 сводим в стерео, иначе
        # кодировщик отказывается. Моно так и остаётся моно — прежде из него
        # получалось стерео с двумя одинаковыми каналами.
        if not options.mono and (channels is None or channels > 2):
            args += ["-ac", "2"]
    elif codec == "flac":
        args = ["-c:a", "flac"]
    else:
        raise ValueError(f"Неизвестный аудиокодек: {codec}")

    if options.mono:
        args += ["-ac", "1"]
    elif options.stereo:
        args += ["-ac", "2"]
    return args


def container_extension(request: ExportRequest, info: MediaInfo | None) -> str:
    """Расширение выходного файла."""
    if request.kind == "audio" or request.video.strip_video:
        if request.audio.codec == "copy":
            return Path(request.source).suffix or ".m4a"
        return _AUDIO_EXT.get(request.audio.codec, ".m4a")

    container = request.video.container
    if container == "auto":
        # Opus официально живёт в MP4, но WebM для него — родной дом.
        if request.video.codec.startswith("av1") and request.audio.codec == "opus":
            return ".webm"
        return ".mp4"
    return f".{container}"


#: Двухбуквенные и запасные коды языка — к трёхбуквенным: в одной пачке
#: серий японский бывает записан и «jpn», и «ja», и «jp».
_LANGUAGE_CODES = {
    "ja": "jpn", "jp": "jpn", "ru": "rus", "en": "eng", "de": "ger", "deu": "ger",
    "fr": "fre", "fra": "fre", "es": "spa", "it": "ita", "pt": "por", "pl": "pol",
    "uk": "ukr", "ko": "kor", "zh": "chi", "zho": "chi", "cn": "chi",
}


def _language(code: str | None) -> str:
    """Код языка в одном написании; нет языка — «und»."""
    code = (code or "").strip().lower()
    return _LANGUAGE_CODES.get(code, code) or "und"


def _same_track(streams: list, number: int, language: str | None, title: str | None) -> int:
    """Дорожка с тем же языком и названием, что выбрали в открытом файле.

    Пачка серий обрабатывается с выбором, сделанным в одной из них, а
    дорожки в разных файлах бывают в разном порядке: по номеру у остальных
    бралась бы чужая озвучка. Без языка ищем по одному названию. Не нашлась
    такая — остаётся номер.
    """
    wanted = _language(language)
    by_language = (
        [i for i, s in enumerate(streams) if _language(s.language) == wanted] if wanted != "und" else []
    )
    # Название уточняет язык, а когда язык не помог (у выбранной дорожки или
    # у этого файла его нет) — ищем по одному названию среди всех.
    pool = by_language or range(len(streams))
    named = [i for i in pool if title and (streams[i].title or "") == title]
    same = named or by_language
    if number in same or not same:
        return number
    return same[0]


def chosen_audio(request: ExportRequest, info: MediaInfo | None) -> list[int]:
    """Номера звуковых дорожек, которые берём, — среди звуковых, по порядку."""
    single = request.audio.track
    if info and not request.audio.tracks:
        single = _same_track(
            info.audio_tracks, single, request.audio.track_language, request.audio.track_title
        )
    wanted = request.audio.tracks or [single]
    total = len(info.audio_tracks) if info else None
    # -1 — «все, сколько есть»: так пачка файлов просит все дорожки, не зная,
    # сколько их у каждого.
    if -1 in wanted and total is not None:
        wanted = list(range(total))
    picked: list[int] = []
    for number in wanted:
        if number < 0 or (total is not None and number >= total) or number in picked:
            continue
        picked.append(number)
    # Ничего подходящего (файл без звука или номер устарел) — первая, если есть.
    if not picked and (total is None or total > 0):
        picked = [0]
    return picked


def chosen_subtitles(request: ExportRequest, info: MediaInfo | None) -> list[int]:
    """Номера дорожек субтитров, которые попросили, — только существующие."""
    total = len(info.subtitle_tracks) if info else 0
    if -1 in request.subtitles.tracks:
        return list(range(total))
    wanted = request.subtitles.tracks
    if info and len(wanted) == 1:
        wanted = [_same_track(info.subtitle_tracks, wanted[0], request.subtitles.language, request.subtitles.title)]
    return sorted({n for n in wanted if 0 <= n < total})


#: Чем писать субтитры внутри видео, по контейнеру. ``None`` — как есть.
_SUBTITLE_CODEC = {".mp4": "mov_text", ".mov": "mov_text", ".webm": "webvtt", ".mkv": None}

#: Отдельный файл субтитров: (расширение, кодек), ``None`` — без перекодирования.
_SUBTITLE_FILE = {
    "subrip": (".srt", None),
    "srt": (".srt", None),
    "mov_text": (".srt", "srt"),
    "text": (".srt", "srt"),
    "ass": (".ass", None),
    "ssa": (".ass", None),
    "webvtt": (".vtt", None),
    "hdmv_pgs_subtitle": (".sup", None),
}


def _is_trimmed(trim: Trim, info: MediaInfo | None) -> bool:
    """Действительно ли обрезается отрезок, а не переданы края всего файла."""
    if not trim.is_set:
        return False
    total = info.duration if info else None
    if not total:
        return True
    if (trim.start or 0.0) > 0.05:
        return True
    if trim.end is not None and trim.end < total - 0.05:
        return True
    return False


def audio_extract_only(request: ExportRequest) -> bool:
    """Достать выбранную (или все) звуковую дорожку видео отдельными файлами."""
    return request.kind == "video" and request.audio.extract


def audio_extract_extension(
    request: ExportRequest, info: MediaInfo | None, track: int | None = None
) -> str:
    """Расширение файла при извлечении звуковой дорожки из видео."""
    stream_copy = request.stream_copy or request.audio.codec == "copy"
    if stream_copy:
        tracks = [track] if track is not None else chosen_audio(request, info)
        streams = info.audio_tracks if info else []
        first = streams[tracks[0]] if tracks and 0 <= tracks[0] < len(streams) else None
        codec = (first.codec or "").lower() if first else ""
        return _AUDIO_EXTRACT_EXT.get(codec, ".m4a")
    return _AUDIO_EXT.get(request.audio.codec, ".m4a")


#: Названия дорожек, которые просто повторяют язык и не добавляют смысла в имени файла.
_SAME_AS_LANG_TITLES = {
    "russian", "русский", "english", "английский", "japanese", "японский",
    "ukrainian", "украинский", "korean", "корейский", "chinese", "китайский",
    "german", "немецкий", "french", "французский", "spanish", "испанский",
}


def _clean_track_title(title: str | None) -> str:
    """Безопасное для имени файла название дорожки (например, «Надписи (Anilibria)»)."""
    if not title:
        return ""
    from . import fsutil

    cleaned = fsutil.sanitize_name(title, fallback="").strip(" .-")
    if not cleaned or cleaned.lower() in _SAME_AS_LANG_TITLES:
        return ""
    return cleaned[:60].rstrip(" .-")


def _named_track_path(
    stem: Path,
    extension: str,
    *,
    index: int,
    language: str | None,
    title: str | None,
    duplicates: bool,
    multi: bool,
) -> Path:
    """Собирает понятное имя извлечённой дорожки: ``Серия - Полные (Anilibria).rus.ass``."""
    lang = (language or "").strip().lower()
    if lang == "und":
        lang = ""
    clean_title = _clean_track_title(title)
    base = f"{stem.name} - {clean_title}" if clean_title else stem.name
    if duplicates:
        suffix = f".{index + 1}.{lang}" if lang else f".{index + 1}"
    elif lang:
        suffix = f".{lang}"
    elif multi and not clean_title:
        suffix = f".{index + 1}"
    else:
        suffix = ""
    return stem.with_name(f"{base}{suffix}{extension}")


def audio_extract_outputs(
    request: ExportRequest, info: MediaInfo | None, stem: Path
) -> list[tuple[int, Path]]:
    """Файлы для извлечения одной или всех звуковых дорожек видео."""
    tracks = chosen_audio(request, info)
    streams = info.audio_tracks if info else []
    multi = len(tracks) > 1
    keys = [
        (
            _clean_track_title(streams[n].title if n < len(streams) else None).lower(),
            ((streams[n].language if n < len(streams) else None) or "").strip().lower(),
        )
        for n in tracks
    ]
    result: list[tuple[int, Path]] = []
    for idx, key in zip(tracks, keys):
        stream = streams[idx] if idx < len(streams) else None
        ext = audio_extract_extension(request, info, idx)
        path = _named_track_path(
            stem,
            ext,
            index=idx,
            language=stream.language if stream else None,
            title=stream.title if stream else None,
            duplicates=keys.count(key) > 1,
            multi=multi,
        )
        result.append((idx, path))
    return result


def audio_extract_command(
    request: ExportRequest,
    output: Path,
    info: MediaInfo | None,
    *,
    track: int | None = None,
) -> list[str]:
    """Команда ffmpeg для извлечения звуковой дорожки из видео отдельным файлом."""
    from . import binaries

    stream_copy = request.stream_copy or request.audio.codec == "copy"
    args = [
        binaries.ffmpeg(),
        "-hide_banner",
        "-nostdin",
        "-loglevel", "error",
        "-y",
    ]
    args += input_args(request.trim, request.source, accurate=not stream_copy)
    if track is None:
        tracks = chosen_audio(request, info)
        track = tracks[0] if tracks else 0
    args += ["-vn", "-sn", "-map", f"0:a:{track}?"]
    if stream_copy:
        args += ["-c:a", "copy"]
    else:
        streams = info.audio_tracks if info else []
        first = streams[track] if track < len(streams) else None
        duration = clip_duration(request.trim, info)
        audio_filters = build_audio_filters(
            request.audio,
            tempo=1.0,
            duration=duration,
            sample_rate=first.sample_rate if first else None,
        )
        args += audio_codec_args(request.audio, first.channels if first else None)
        if audio_filters:
            args += ["-af", ",".join(audio_filters)]
    args += ["-progress", "pipe:1", "-nostats", str(output)]
    return args


def subtitles_only(request: ExportRequest, info: MediaInfo | None = None) -> bool:
    """Нужны одни субтитры: видео осталось бы прежним, и копия его ни к чему.

    Так бывает, когда субтитры достают пресетом «Без сжатия»: без отрезка,
    вшивки и вырезки звука картинка и звук копируются как есть, и рядом
    появилась бы вторая такая же серия.
    """
    audio_trimmed = (
        info is not None
        and len(info.audio_tracks) > 1
        and bool(request.audio.tracks)
        and len(chosen_audio(request, info)) < len(info.audio_tracks)
    )
    return (
        request.subtitles.extract
        and not request.subtitles.embed
        and not request.audio.extract
        and not external_audio_files(request)
        and not audio_trimmed
        and bool(request.subtitles.tracks)
        and request.stream_copy
        and not _is_trimmed(request.trim, info)
        and request.audio.codec != "none"
        and request.audio.volume > 0
    )


def subtitle_outputs(
    request: ExportRequest, info: MediaInfo | None, stem: Path
) -> list[tuple[int, Path, str | None]]:
    """Отдельные файлы субтитров: номер дорожки, путь и кодек.

    Имя — как у видео плюс название дорожки (если есть) и язык:
    «Серия - Полные (Anilibria).rus.ass». Так и человеку сразу видно, какие
    субтитры полные/надписи и от кого, и плеер подхватывает язык по ``.rus``.
    """
    tracks = info.subtitle_tracks if info else []
    chosen = chosen_subtitles(request, info)
    multi = len(chosen) > 1
    keys = [
        (
            _clean_track_title(tracks[n].title).lower(),
            (tracks[n].language or "").strip().lower(),
        )
        for n in chosen
    ]
    result: list[tuple[int, Path, str | None]] = []
    for number, key in zip(chosen, keys):
        stream = tracks[number]
        extension, codec = _SUBTITLE_FILE.get(stream.codec or "", (".mks", None))
        path = _named_track_path(
            stem,
            extension,
            index=number,
            language=stream.language,
            title=stream.title,
            duplicates=keys.count(key) > 1,
            multi=multi,
        )
        result.append((number, path, codec))
    return result


def subtitle_command(
    request: ExportRequest, info: MediaInfo | None, outputs: list[tuple[int, Path, str | None]]
) -> list[str]:
    """Одна команда, которая пишет все отдельные файлы субтитров разом."""
    from . import binaries

    args = [binaries.ffmpeg(), "-hide_banner", "-nostdin", "-loglevel", "error", "-y"]
    args += input_args(request.trim, request.source, accurate=True)
    for number, path, codec in outputs:
        args += ["-map", f"0:s:{number}", "-c:s", codec or "copy"]
        if path.suffix == ".mks":
            args += ["-f", "matroska"]
        args.append(str(path))
    return args


def input_args(trim: Trim, source: str, *, accurate: bool) -> list[str]:
    """Аргументы ввода с учётом обрезки.

    ``-ss`` до ``-i`` работает быстро (перемотка по индексу контейнера) и при
    перекодировании остаётся точным: ffmpeg декодирует от ближайшего ключевого
    кадра и отбрасывает лишнее. При ``-c copy`` точность ограничена ключевыми
    кадрами: начало уходит к ближайшему раньше (замер: просили 5 с, вышло 6),
    об этом панель пишет под отрезком.
    """
    args: list[str] = []
    if trim.start:
        args += ["-ss", _fmt_time(trim.start)]

    duration = trim.duration
    if duration is None and trim.end is not None:
        duration = trim.end
    if duration is not None:
        # -t перед -i ограничивает объём читаемого исходника. Это важно при
        # изменении темпа: иначе лимит применился бы к уже ускоренному выходу
        # и хвост фрагмента потерялся бы.
        args += ["-t", _fmt_time(duration)]

    args += ["-i", source]

    if not accurate:
        # Иначе первый кадр среза может получить отрицательную метку времени.
        args += ["-avoid_negative_ts", "make_zero"]
    return args


def build_command(
    request: ExportRequest,
    output: Path,
    info: MediaInfo | None,
    *,
    crf: int | None = None,
) -> list[str]:
    """Полная команда ffmpeg для одного задания экспорта."""
    from . import binaries

    audio_only = request.kind == "audio" or request.video.strip_video
    stream_copy = request.stream_copy or (
        request.video.codec == "copy" and request.audio.codec == "copy"
    )

    args = [
        binaries.ffmpeg(),
        "-hide_banner",
        "-nostdin",
        "-loglevel", "error",
        "-y",
    ]
    args += input_args(request.trim, request.source, accurate=not stream_copy)

    # Нулевая громкость или «Без звука» (codec='none') — дорожку не берём вовсе.
    muted = not audio_only and (request.audio.volume <= 0 or request.audio.codec == "none")
    duration = clip_duration(request.trim, info)

    next_input = 1
    # Внешние файлы звука (один или несколько). Ограничиваем длиной ролика,
    # чтобы длинная песня не растянула короткое видео.
    ext_audios = [] if (audio_only or muted) else external_audio_files(request)
    ext_audio_inputs: list[tuple[int, str]] = []
    for path in ext_audios:
        ext_trim = Trim(
            start=request.trim.start,
            end=request.trim.end if request.trim.end is not None else (
                (request.trim.start or 0.0) + duration if duration else None
            ),
        )
        args += input_args(ext_trim, path, accurate=True)
        ext_audio_inputs.append((next_input, path))
        next_input += 1

    # Внешние файлы субтитров для мягкой вшивки отдельными дорожками.
    ext_subs = external_subtitle_files(request)
    soft_external_subs = (
        ext_subs
        if (not audio_only and request.subtitles.embed and (stream_copy or not request.subtitles.burn))
        else []
    )
    ext_sub_inputs: list[tuple[int, str]] = []
    for path in soft_external_subs:
        args += input_args(request.trim, path, accurate=True)
        ext_sub_inputs.append((next_input, path))
        next_input += 1

    # Какие встроенные звуковые дорожки оставляем: если внешних нет или включено
    # ``keep_builtin`` — берём выбранные встроенные.
    include_builtin_audio = (not ext_audio_inputs) or request.audio.keep_builtin
    tracks = chosen_audio(request, info) if include_builtin_audio else []
    builtin_audio = (info.has_audio if info else True) and bool(tracks) and include_builtin_audio
    has_audio = (builtin_audio or bool(ext_audio_inputs)) and not muted

    audio_filters: list[str] = []
    if has_audio and not stream_copy and request.audio.codec not in {"copy", "none"}:
        streams = info.audio_tracks if info else []
        first = (streams[tracks[0]] if builtin_audio and tracks and tracks[0] < len(streams) else None)
        audio_filters = build_audio_filters(
            request.audio,
            tempo=1.0 if audio_only else request.video.tempo,
            duration=duration,
            sample_rate=first.sample_rate if first else None,
        )

    if not audio_only:
        args += ["-map", "0:v:0"]
    else:
        args += ["-vn"]

    audio_meta_args: list[str] = []
    out_audio_idx = 0
    if has_audio:
        if builtin_audio:
            for number in tracks:
                args += ["-map", f"0:a:{number}?"]
                out_audio_idx += 1
        for in_idx, path in ext_audio_inputs:
            args += ["-map", f"{in_idx}:a:0?"]
            title, lang = _infer_track_meta(path, request.source)
            if title:
                audio_meta_args += [f"-metadata:s:a:{out_audio_idx}", f"title={title}"]
            if lang:
                audio_meta_args += [f"-metadata:s:a:{out_audio_idx}", f"language={lang}"]
            out_audio_idx += 1

    # Субтитры внутрь видео отдельными дорожками (встроенные и/или внешние).
    extension = output.suffix.lower()
    subtitle_codec = _SUBTITLE_CODEC.get(extension, "mov_text")
    burn_filter = None if (audio_only or stream_copy) else _burn_subtitle_filter(request, info)
    embedded_soft = False
    sub_meta_args: list[str] = []
    out_sub_idx = 0
    if request.subtitles.embed and not audio_only and not burn_filter:
        streams = info.subtitle_tracks if info else []
        for number in chosen_subtitles(request, info):
            if (streams[number].codec or "") in BITMAP_SUBTITLES and subtitle_codec:
                continue
            args += ["-map", f"0:s:{number}"]
            embedded_soft = True
            out_sub_idx += 1
        for in_idx, path in ext_sub_inputs:
            args += ["-map", f"{in_idx}:0"]
            embedded_soft = True
            title, lang = _infer_track_meta(path, request.source)
            if title:
                sub_meta_args += [f"-metadata:s:s:{out_sub_idx}", f"title={title}"]
            if lang:
                sub_meta_args += [f"-metadata:s:s:{out_sub_idx}", f"language={lang}"]
            out_sub_idx += 1

    if stream_copy:
        args += ["-c", "copy"]
        if not has_audio:
            args += ["-an"]
        elif ext_audio_inputs and extension in {".mp4", ".mov"}:
            # WAV/DTS/WMA не кладутся в MP4 без перекодирования — кодируем их в AAC.
            base_idx = len(tracks) if builtin_audio else 0
            for offset, (_, path) in enumerate(ext_audio_inputs):
                if Path(path).suffix.lower() in _MP4_REENCODE_AUDIO_EXTS:
                    args += [f"-c:a:{base_idx + offset}", "aac", f"-b:a:{base_idx + offset}", "192k"]
    else:
        if not audio_only:
            codec_args = video_codec_args(
                request.video, crf if crf is not None else effective_crf(request.video, info)
            )
            if info and keeps_hdr(request.video, info):
                codec_args = _hdr_args(codec_args, request.video, info)
            args += codec_args
            # Длительность результата с поправкой на темп — по ней ставится затухание.
            tempo = request.video.tempo or 1.0
            visible = (duration / tempo) if duration else None
            video_filters = build_video_filters(
                request.video, info, visible, burn_filter=burn_filter
            )
            rgb = rgb_source(info)
            if rgb:
                # Картинки и GIF хранят цвет в RGB. ffmpeg переводил их в видео
                # по старому стандарту (BT.601) и без пометки, а плееры читают
                # такое HD по нынешнему (BT.709): красный выходил (255, 24, 0),
                # бирюза синела. Переводим явно и помечаем, как монтаж.
                video_filters.append("scale=out_color_matrix=bt709:out_range=tv,format=yuv420p")
            if video_filters:
                args += ["-vf", ",".join(video_filters)]
            if (
                rgb
                or normalizes_range(request.video, info)
                or (info and info.hdr and request.video.codec != "copy" and not keeps_hdr(request.video, info))
            ):
                args += SDR_TAGS

        if has_audio:
            # Каналов у выбранной дорожки (у «Все» — у самой многоканальной).
            tracks = info.audio_tracks if info else []
            chosen = request.audio.track
            single = not request.audio.tracks and chosen < len(tracks)
            picked = [tracks[chosen]] if single else tracks
            counts = [s.channels for s in picked if s.channels]
            args += audio_codec_args(request.audio, max(counts) if counts else None)
            if audio_filters:
                args += ["-af", ",".join(audio_filters)]
        else:
            args += ["-an"]

    if embedded_soft:
        args += ["-c:s", subtitle_codec or "copy"]
    else:
        args += ["-sn"]
    args += audio_meta_args + sub_meta_args

    suffix = output.suffix.lower()
    if suffix in {".mp4", ".m4a", ".mov"} and request.video.faststart:
        args += ["-movflags", "+faststart"]
    if suffix == ".mp4" and request.audio.codec == "opus" and not stream_copy:
        # Opus в MP4 официально разрешён, но ffmpeg просит явного согласия.
        args += ["-strict", "-2"]

    # Прогресс машиночитаемым потоком в stdout — его парсит планировщик задач.
    args += ["-progress", "pipe:1", "-nostats", str(output)]
    return args


def to_display_string(args: list[str]) -> str:
    """Команда в виде строки — для показа в интерфейсе и в логах."""
    return " ".join(shlex.quote(part) for part in args)


def describe(request: ExportRequest) -> dict[str, Any]:
    """Краткое человекочитаемое описание того, что произойдёт с файлом."""
    if request.kind == "image":
        image = request.image
        parts = [image.format.upper(), f"качество {image.quality}"]
        if image.max_dimension:
            parts.append(f"до {image.max_dimension}px")
        return {"summary": " · ".join(parts)}

    if request.stream_copy:
        return {"summary": "Копирование потока без перекодирования"}

    if request.kind == "audio" or request.video.strip_video:
        parts = [request.audio.codec.upper(), f"{request.audio.bitrate_kbps} кбит/с"]
        if request.audio.loudnorm:
            parts.append("нормализация")
        return {"summary": " · ".join(parts)}

    # Задан битрейт — он и решает вес, а не CRF (очередь писала «CRF 43»
    # при любом битрейте).
    weight = (
        f"{request.video.bitrate_kbps} кбит/с"
        if request.video.bitrate_kbps
        else f"CRF {request.video.crf}"
    )
    parts = [resolve_codec(request.video).replace("_", " ").upper(), weight]
    if request.video.max_height:
        parts.append(f"{request.video.max_height}p")
    if request.video.max_fps:
        parts.append(f"{request.video.max_fps:g} к/с")
    if abs(request.video.tempo - 1.0) > 1e-6:
        parts.append(f"×{request.video.tempo:g}")
    parts.append(f"{request.audio.codec.upper()} {request.audio.bitrate_kbps}k")
    return {"summary": " · ".join(parts)}


def _shaped_fades(options: VideoOptions, duration: float | None) -> str:
    """Появление и уход из чёрного с формой (`core/fades.py`).

    `fade` умеет только прямую линию, поэтому силу кадра считает формула
    `geq` — и только на кадрах появления и ухода (`enable`), остальные
    проходят мимо. Чёрный — 16, середина цвета — 128: файл всё равно
    сохраняется в 8-битном yuv420p.
    """
    gain = ["1"]
    when: list[str] = []
    if options.fade_in > 0:
        share = f"T/{options.fade_in:g}"
        gain.append(f"if(lt(T,{options.fade_in:g}),{fades.expression(options.fade_in_curve or 'linear', share)},1)")
        when.append(f"lt(t,{options.fade_in:g})")
    if options.fade_out > 0 and duration:
        start = max(duration - options.fade_out, 0.0)
        left = f"({duration:.3f}-T)/{options.fade_out:g}"
        curve = fades.expression(options.fade_out_curve or "linear", f"1-{left}")
        gain.append(f"if(gt(T,{start:.3f}),1-{curve},1)")
        when.append(f"gt(t,{start:.3f})")
    g = "*".join(gain)
    return (
        "format=yuv420p,"
        f"geq=lum='16+(lum(X,Y)-16)*{g}':cb='128+(cb(X,Y)-128)*{g}':cr='128+(cr(X,Y)-128)*{g}'"
        f":enable='{'+'.join(when) or '0'}'"
    )
