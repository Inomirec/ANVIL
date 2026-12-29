"""Pydantic-схемы запросов и ответов API."""

from __future__ import annotations

from typing import Any, Literal

from pydantic import AliasChoices, BaseModel, ConfigDict, Field, model_validator
from pydantic.alias_generators import to_camel

MediaKind = Literal["video", "audio", "image", "other"]
VideoCodec = Literal[
    "av1_svt", "av1_nvenc", "av1_qsv", "h264", "h264_nvenc", "h265", "copy"
]
AudioCodec = Literal["opus", "aac", "mp3", "flac", "copy", "none"]
ImageFormat = Literal["avif", "webp", "jpg", "png", "ico"]
Container = Literal["mp4", "webm", "mkv", "auto"]
#: Форма появления и ухода; пусто — как было до выбора форм.
FadeCurve = Literal["", "linear", "fast", "slow", "smooth", "sharp"]


class Trim(BaseModel):
    """Фрагмент исходника. ``None`` = от начала / до конца."""

    start: float | None = Field(default=None, ge=0)
    end: float | None = Field(default=None, ge=0)

    @model_validator(mode="after")
    def _check_order(self) -> "Trim":
        if self.start is not None and self.end is not None and self.end <= self.start:
            raise ValueError("Точка Out должна быть позже точки In")
        return self

    @property
    def is_set(self) -> bool:
        return self.start is not None or self.end is not None

    @property
    def duration(self) -> float | None:
        if self.start is not None and self.end is not None:
            return self.end - self.start
        return None


class AudioOptions(BaseModel):
    codec: AudioCodec = "opus"
    #: Битрейт в кбит/с. Для ``flac``/``copy`` игнорируется.
    bitrate_kbps: int = Field(default=96, ge=1, le=512)
    #: Приводить громкость к единому уровню (EBU R128).
    loudnorm: bool = True
    #: Целевая интегральная громкость, LUFS.
    loudnorm_i: float = -16.0
    #: Максимальный истинный пик, dBTP.
    loudnorm_tp: float = -1.5
    #: Диапазон громкости, LU.
    loudnorm_lra: float = 11.0
    fade_in: float = Field(default=0.0, ge=0)
    fade_out: float = Field(default=0.0, ge=0)
    #: Форма появления и ухода (`core/fades.py`); пусто — как раньше.
    fade_in_curve: FadeCurve = ""
    fade_out_curve: FadeCurve = ""
    #: Привести к моно (заметно экономит вес для речи).
    mono: bool = False
    #: Свести многоканальный звук (5.1, 7.1) в обычное стерео. Монтажные
    #: программы кладут 5.1 несколькими дорожками, стерео — одной.
    stereo: bool = False
    #: Какую звуковую дорожку брать, если их несколько. Считается по порядку
    #: среди звуковых, а не среди всех потоков файла.
    track: int = Field(default=0, ge=0, le=31)
    #: Язык и название выбранной дорожки — по ним она находится и в других
    #: файлах пачки, где номер может значить другое.
    track_language: str | None = None
    track_title: str | None = None
    #: Несколько звуковых дорожек сразу — номера по тому же счёту, -1 — все.
    #: Пусто — берётся одна, ``track``.
    tracks: list[int] = Field(default_factory=list, max_length=32)
    #: Громкость дорожки: 1.0 — как есть, 0 — совсем без звука. Ноль означает
    #: именно «выбросить дорожку», а не записать тишину: пустая дорожка всё
    #: равно занимает место и сбивает с толку в других программах.
    volume: float = Field(default=1.0, ge=0.0, le=2.0)
    #: Внешний файл звука (.mp3, .wav, .aac, .m4a, .opus, .ogg, .flac, .eac3, .ac3, .dts, .mka, .wma).
    external: str | None = None
    #: Несколько внешних аудиофайлов сразу (если выбраны «Все из папки» или несколько файлов).
    externals: list[str] = Field(default_factory=list, max_length=32)
    #: Сохранить встроенные звуковые дорожки вместе с внешними.
    keep_builtin: bool = False
    #: Достать выбранную звуковую дорожку видео отдельным файлом.
    extract: bool = False


class VideoOptions(BaseModel):
    codec: VideoCodec = "av1_svt"
    #: Постоянное качество. Для AV1 ~ 20-63, для x264/x265 ~ 0-51.
    crf: int = Field(default=43, ge=0, le=63)
    #: Целевой битрейт видео, кбит/с. Ноль — кодировать по качеству (обычный
    #: случай). Заданный битрейт нужен, когда важен предсказуемый вес файла.
    bitrate_kbps: int = Field(default=0, ge=0, le=200000)
    #: Скорость кодирования: для SVT-AV1 это 0-13, для x264 — имя пресета.
    speed_preset: str = "6"
    #: Подгонять качество под итоговое разрешение. Для сжатия это правильно:
    #: большому кадру нужно больше сжатия, чтобы вес остался прежним. Для
    #: архива — наоборот, там число должно означать ровно то, что задано.
    adapt_crf: bool = True
    #: Ограничение по высоте кадра (0 = не менять).
    max_height: int = Field(default=720, ge=0, le=4320)
    #: Ограничение по кадровой частоте (0 = не менять). Дробное — для 23.976
    #: и 29.97; файлы с частотой ниже не трогаются.
    max_fps: float = Field(default=0, ge=0, le=240)
    #: Ровная частота кадров. Ролики с телефона пишутся с плавающей, и
    #: монтажные программы такие читают с ошибками: звук расходится с
    #: картинкой. Включено у «Конвертации в H.264» — пресета для монтажа.
    constant_fps: bool = False
    #: Ускорение воспроизведения: 1.0 = как в оригинале, 1.06 = +6%.
    tempo: float = Field(default=1.0, ge=0.5, le=2.0)
    #: Кодировать на видеокарте вместо процессора. Подходящий аппаратный
    #: кодировщик подбирается сам — какой есть в этом компьютере.
    use_gpu: bool = False
    #: HDR переводится в обычный цвет. Выключено — остаётся HDR (10 бит,
    #: пометки BT.2020), если кодек его держит (`encode.keeps_hdr`).
    tonemap: bool = True
    #: Нестандартный полный диапазон цвета (PC, 0–255) переводится в обычный
    #: стандарт (TV, 16–235, BT.709). Выключено — остаётся как в исходнике.
    normalize_range: bool = True
    container: Container = "mp4"
    #: Перемещать индекс в начало файла — обязательно для быстрого старта.
    faststart: bool = True
    #: Плавное появление из чёрного и уход в чёрный, в секундах.
    fade_in: float = Field(default=0.0, ge=0)
    fade_out: float = Field(default=0.0, ge=0)
    #: Форма появления и ухода (`core/fades.py`); пусто — как раньше.
    fade_in_curve: FadeCurve = ""
    fade_out_curve: FadeCurve = ""
    #: Убрать видеодорожку целиком (получить только звук).
    strip_video: bool = False


class SubtitleOptions(BaseModel):
    """Что делать с субтитрами исходника или внешним файлом (.srt/.ass/.ssa/.vtt).
    Номера ``tracks`` — по счёту среди встроенных субтитров, -1 — все."""

    tracks: list[int] = Field(default_factory=list, max_length=64)
    #: Язык и название выбранных субтитров — для других файлов пачки.
    language: str | None = None
    title: str | None = None
    #: Внешний файл субтитров (.srt, .ass, .ssa, .vtt) для вшивки или вжигания.
    external: str | None = None
    #: Несколько внешних файлов субтитров сразу (вшиваются отдельными дорожками).
    externals: list[str] = Field(default_factory=list, max_length=32)
    #: Положить выбранные субтитры в сам файл (дорожкой или в картинку).
    embed: bool = False
    #: Вжечь субтитры прямо в кадр (hardsub через libass) вместо дорожки.
    burn: bool = False
    #: Сохранить выбранные встроенные субтитры рядом отдельными файлами.
    extract: bool = False


class Rect(BaseModel):
    """Прямоугольник в пикселях исходного изображения.

    У заливки на картинке те же украшения, что у заливки в монтаже, — только
    в пикселях оригинала, а не в долях кадра. У рамки обрезки они не нужны.
    """

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)

    x: int = Field(ge=0)
    y: int = Field(ge=0)
    width: int = Field(gt=0)
    height: int = Field(gt=0)
    #: Цвет заливки. ``None`` — общий цвет из ``box_color``.
    color: str | None = None
    radius: float = Field(default=0.0, ge=0.0, le=10000.0)
    #: Рамка снаружи заливки. Включатель отдельно от толщины, как в монтаже.
    stroke_on: bool = False
    stroke: float = Field(default=0.0, ge=0.0, le=1000.0)
    stroke_color: str = "#ffffff"
    shadow_on: bool = False
    shadow_x: float = Field(default=0.0, ge=-2000.0, le=2000.0)
    shadow_y: float = Field(default=0.0, ge=-2000.0, le=2000.0)
    shadow_alpha: float = Field(default=0.75, ge=0.0, le=1.0)
    shadow_blur: float = Field(default=0.0, ge=0.0, le=1000.0)
    shadow_color: str = "#000000"
    #: Порядок слоя среди остальных правок картинки.
    z: int = 0


class ImageText(BaseModel):
    """Надпись на картинке. Место — середина букв в пикселях оригинала.

    Настройки те же, что у надписи в монтаже, только все размеры — в
    пикселях оригинала: картинка не меняет разрешения, как проект монтажа.
    """

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)

    x: float
    y: float
    text: str = Field(max_length=2000)
    font: str = "Arial"
    bold: bool = False
    italic: bool = False
    #: Высота букв в пикселях оригинала.
    size: float = Field(default=48, ge=1, le=2000)
    color: str = "#ffffff"
    align: Literal["left", "center", "right"] = "center"
    #: Обводка: толщина в пикселях оригинала. Прежние надписи включателя не
    #: знали — у них обводка была, если толщина больше нуля.
    stroke_on: bool = True
    stroke: float = Field(default=0, ge=0, le=500)
    stroke_color: str = "#000000"
    shadow_on: bool = False
    shadow_x: float = Field(default=0.0, ge=-2000.0, le=2000.0)
    shadow_y: float = Field(default=0.0, ge=-2000.0, le=2000.0)
    shadow_alpha: float = Field(default=0.75, ge=0.0, le=1.0)
    shadow_blur: float = Field(default=0.0, ge=0.0, le=1000.0)
    shadow_color: str = "#000000"
    #: Подложка под буквами: цвет, видимость, отступ и скругление.
    box: bool = False
    box_color: str = "#000000"
    box_alpha: float = Field(default=0.5, ge=0.0, le=1.0)
    box_pad: float = Field(default=0.0, ge=0.0, le=2000.0)
    box_radius: float = Field(default=0.0, ge=0.0, le=2000.0)
    #: Порядок слоя среди остальных правок картинки.
    z: int = 0


class ImageRasterLayer(BaseModel):
    """Растровый слой (мазки кисти, вырезанные/трансформированные фрагменты или изменённый фон)."""

    png: str
    z: int = 0


class ImageOptions(BaseModel):
    format: ImageFormat = "avif"
    #: Закрашиваемые области (бренды, надписи, спойлеры). Координаты — в пикселях
    #: оригинала, до кадрирования и масштабирования.
    boxes: list[Rect] = Field(default_factory=list)
    #: Цвет закраски. По умолчанию непрозрачный чёрный.
    box_color: str = "black"
    #: Нарисованное кистью — прозрачный PNG размером с оригинал, в base64.
    #: Прямоугольником не закрыть надпись, идущую дугой, поэтому мазки
    #: приходят готовой картинкой и просто накладываются сверху.
    paint_png: str | None = None
    #: Порядок слоя кисти среди заливок и надписей.
    paint_z: int = 0
    #: Фон изменён (поднят, вырезан или удалён) — базовую картинку берём из растрового слоя.
    replace_base: bool = False
    #: Растровые слои в общем порядке z (фон, мазки, фрагменты).
    raster_layers: list[ImageRasterLayer] = Field(default_factory=list)
    #: Надписи — тоже в пикселях оригинала, до обрезки.
    texts: list[ImageText] = Field(default_factory=list)
    #: Обрезка кадра. ``None`` = оставить как есть.
    crop: Rect | None = None
    #: Качество 1-100.
    quality: int = Field(default=80, ge=1, le=100)
    #: Ограничение по длинной стороне в пикселях (0 = не менять).
    max_dimension: int = Field(default=1920, ge=0, le=16384)
    #: Усилие кодера: 0 = медленно и качественно, 8 = быстро.
    effort: int = Field(default=4, ge=0, le=9)
    #: Повернуть по часовой стрелке: 0, 90, 180 или 270 градусов — после
    #: правок и обрезки, которые нарисованы на картинке как она есть.
    rotate: Literal[0, 90, 180, 270] = 0
    #: Отразить по горизонтали — уже после поворота.
    flip_h: bool = False


class ExportRequest(BaseModel):
    """Задание на обработку одного файла."""

    source: str
    kind: MediaKind
    trim: Trim = Field(default_factory=Trim)
    video: VideoOptions = Field(default_factory=VideoOptions)
    audio: AudioOptions = Field(default_factory=AudioOptions)
    image: ImageOptions = Field(default_factory=ImageOptions)
    subtitles: SubtitleOptions = Field(default_factory=SubtitleOptions)
    #: Куда сохранить. ``None`` = подпапка рядом с исходником, её имя берётся
    #: из настроек.
    output_dir: str | None = None
    #: Имя файла без расширения. ``None`` = имя исходника + суффикс.
    output_name: str | None = None
    #: Суффикс, добавляемый к имени по умолчанию.
    suffix: str = "_anvil"
    #: Быстрая нарезка потока без перекодирования (режет по ключевым кадрам).
    stream_copy: bool = False
    #: Человекочитаемое имя пресета — только для отображения в очереди.
    preset_label: str | None = None
    #: Перезаписывать существующий файл вместо добавления номера.
    overwrite: bool = False
    #: Убрать исходник в корзину после успешной обработки.
    replace_original: bool = False
    #: Разрешено ли взять другой формат, если выбранный не сохранит движение.
    #: Решает человек: программа спрашивает и подставляет ответ сюда.
    allow_format_switch: bool = False


class BatchExportRequest(BaseModel):
    items: list[ExportRequest]


class DownloadItem(BaseModel):
    """Одна ссылка в очереди загрузки, с необязательным отрезком."""

    url: str
    #: Начало и конец нужного фрагмента в секундах. Пусто = скачать целиком.
    start: float | None = Field(default=None, ge=0)
    end: float | None = Field(default=None, ge=0)

    @model_validator(mode="after")
    def _check_order(self) -> "DownloadItem":
        if self.start is not None and self.end is not None and self.end <= self.start:
            raise ValueError("Конец отрезка должен быть позже начала")
        return self

    @property
    def has_section(self) -> bool:
        return self.start is not None or self.end is not None


class DownloadRequest(BaseModel):
    items: list[DownloadItem] = Field(min_length=1)
    #: ``auto`` сам решает по ссылке; остальные режимы принудительные.
    mode: Literal["auto", "video", "audio", "images", "subtitles"] = "auto"
    output_dir: str | None = None
    #: Ограничение высоты кадра при скачивании (0 = максимум).
    max_height: int = 0
    #: Для режима ``images``: индексы (с 1) выбранных картинок галереи.
    selection: list[int] | None = None
    #: Извлекать только звук (для режима ``audio``).
    audio_format: Literal["mp3", "opus", "m4a", "best"] = "opus"
    #: Контейнер видео. ``None`` — по прежней настройке «Всегда MP4».
    container: Literal["mp4", "mkv", "webm", "auto"] | None = None
    #: Какой кодек видео брать, если у сайта их несколько. ``any`` — лучший.
    video_codec: Literal["any", "h264", "vp9", "av1"] = "any"
    #: Какой звук брать к видео. Opus не все программы открывают в MP4.
    audio_codec: Literal["any", "aac", "opus"] = "any"
    #: Битрейт звука при скачивании одного звука, кбит/с. 0 — лучшее.
    audio_quality: int = Field(default=0, ge=0, le=512)
    #: Язык звуковой дорожки («ru», «ja»…). Пусто — оригинал: у роликов с
    #: озвучками на разных языках YouTube отдаёт их отдельными дорожками.
    audio_language: str = Field(default="", max_length=12, pattern=r"^[A-Za-z-]*$")
    #: Язык субтитров. Пусто — без субтитров. Обычных нет — берутся
    #: автоматические того же языка.
    subtitles: str = Field(default="", max_length=12, pattern=r"^[A-Za-z-]*$")
    #: Субтитры файлом .srt рядом с роликом.
    subtitles_file: bool = True
    #: Субтитры дорожкой внутри ролика.
    subtitles_embed: bool = False


class ProbeGalleryRequest(BaseModel):
    url: str


class SettingsPatch(BaseModel):
    """Свободная форма — валидируется при слиянии с текущим конфигом."""

    model_config = {"extra": "allow"}

    def as_dict(self) -> dict[str, Any]:
        return self.model_dump(exclude_unset=True)


class FrameGrabRequest(BaseModel):
    """Сохранение стоп-кадра из видео в отдельную картинку."""

    source: str
    #: Момент в секундах, с которого берём кадр.
    time: float = Field(ge=0)
    output_dir: str | None = None
    suffix: str = "_кадр"


class AnimationRequest(BaseModel):
    """Движущаяся картинка (WebP или GIF) из отрезка видео."""

    source: str
    #: Отрезок ролика, секунды. ``None`` — от начала / до конца.
    start: float | None = Field(default=None, ge=0)
    end: float | None = Field(default=None, ge=0)
    format: Literal["webp", "gif"] = "webp"
    #: Ширина картинки в точках; 0 — как у ролика.
    width: int = Field(default=480, ge=0, le=3840)
    #: Кадров в секунду: у движущихся картинок их держат меньше, чем у видео.
    fps: float = Field(default=15, gt=0, le=60)
    #: Куда сохранить. ``None`` = подпапка рядом с исходником.
    output_dir: str | None = None
    suffix: str = "_anvil"


class ImagePreviewRequest(BaseModel):
    """Просчёт превью: те же настройки, что и у экспорта, но без очереди."""

    source: str
    image: ImageOptions = Field(default_factory=ImageOptions)


class RawCommandRequest(BaseModel):
    """Запуск отредактированной вручную команды ffmpeg."""

    command: str
    #: Исходник — нужен только для подписи задачи в очереди.
    source: str | None = None


class PathRequest(BaseModel):
    path: str


class PickFileRequest(BaseModel):
    """В какой папке открыть окно выбора файла."""

    directory: str | None = None
    #: Какие файлы показывать, как их понимает окно Windows: «LUT (*.cube)».
    #: Пусто — все.
    file_types: list[str] = Field(default_factory=list, max_length=8)
    #: Разрешить выбор сразу нескольких файлов.
    allow_multiple: bool = False


class PathsRequest(BaseModel):
    paths: list[str]


class RenameRequest(BaseModel):
    path: str
    new_name: str


# --- монтаж -------------------------------------------------------------

ClipKind = Literal["video", "image", "audio", "color", "text", "effect"]


class ComposeModel(BaseModel):
    """Общая основа для моделей монтажа.

    Интерфейс пишет имена полей по-своему (``sourceIn``), а Python — по-своему
    (``source_in``). Раньше это расходилось молча: лишние поля Pydantic просто
    отбрасывал, и обрезка клипа до сервера не доходила — вторая половина
    разрезанного ролика собиралась с начала файла. Теперь понимаются оба
    написания.
    """

    model_config = ConfigDict(alias_generator=to_camel, populate_by_name=True)


class ClipEffect(ComposeModel):
    """Эффект клипа: какой, включён ли и с какими настройками.

    Настройки — числа в шкале, которую видит человек («теплее на 30»);
    в числа ffmpeg их переводит ``core.effects``. Поля, нужные только окну
    (свёрнут ли эффект в колонке), сервер просто не читает.
    """

    id: str
    type: str
    on: bool = True
    params: dict[str, float | str] = Field(default_factory=dict)


class AnimKey(ComposeModel):
    """Ключ анимации одного показателя: значение ``v`` в момент ``t``.

    ``t`` — секунды от начала клипа на таймлайне. Бывает и меньше нуля, и
    больше длины клипа: после обрезки или разреза ключи остаются на тех же
    кадрах ролика и продолжают задавать движение.
    """

    t: float
    v: float = 0.0
    #: Точки своей формы маски — у показателя ``mask.points`` вместо числа.
    p: list[tuple[float, float]] | None = None
    #: Как идёт переход от этого ключа к следующему (``anim.EASES``); пусто —
    #: плавно, с разгоном и торможением.
    e: str | None = None


class ClipMask(ComposeModel):
    """Маска клипа: форма, где клип виден и где действуют его эффекты.

    Место — в долях картинки клипа (уже повёрнутой и отражённой): середина
    ``x``/``y`` и размер ``w``/``h``. Своя форма — точки ``points`` в долях
    этого прямоугольника. Мягкость края — доля меньшей стороны маски.

    ``show_inside`` / ``show_outside`` — что остаётся видно: внутри маски,
    снаружи или и то и другое. ``effects_area`` — где действуют эффекты
    клипа: везде, только внутри или только снаружи.
    """

    shape: Literal["rect", "ellipse", "custom"] = "rect"
    x: float = Field(default=0.5, ge=-1.0, le=2.0)
    y: float = Field(default=0.5, ge=-1.0, le=2.0)
    w: float = Field(default=0.5, gt=0.0, le=3.0)
    h: float = Field(default=0.5, gt=0.0, le=3.0)
    angle: float = Field(default=0.0, ge=-3600.0, le=3600.0)
    points: list[tuple[float, float]] = Field(default_factory=list, max_length=200)
    feather: float = Field(default=0.0, ge=0.0, le=1.0)
    show_inside: bool = True
    show_outside: bool = False
    effects_area: Literal["all", "inside", "outside"] = "all"
    on: bool = True


class TextHighlight(ComposeModel):
    """Выделенный кусок надписи: свой цвет букв и/или подложка под ним.

    ``start``/``end`` — номера знаков в тексте надписи (конец не входит).
    Отступ и скругление подложки — в долях размера букв: выделение растёт
    вместе с надписью.
    """

    start: int = Field(ge=0)
    end: int = Field(ge=0)
    #: Цвет букв выделенного куска. Пусто — как у всей надписи.
    color: str = Field(default="", pattern=r"^(#[0-9a-fA-F]{6})?$")
    #: Относительный размер букв выделенного куска (множитель к размеру надписи).
    size: float = Field(default=1.0, ge=0.25, le=4.0)
    box: bool = False
    box_color: str = Field(default="#ffd23f", pattern=r"^#[0-9a-fA-F]{6}$")
    box_alpha: float = Field(default=1.0, ge=0.0, le=1.0)
    box_pad: float = Field(default=0.12, ge=0.0, le=2.0)
    box_radius: float = Field(default=0.15, ge=0.0, le=2.0)
    #: Форма подложки (`compose.plate_geometry`): прямоугольник, с наклоном,
    #: таблетка, маркер по нижней половине, линия под словом, овал контуром.
    box_shape: Literal["rect", "slant", "pill", "marker", "underline", "oval"] = "rect"
    #: Когда выделение видно: секунды от начала надписи. ``None`` — с начала
    #: (до конца). Так слово за словом подсвечивается одной надписью.
    shown_from: float | None = Field(default=None, ge=0.0)
    shown_to: float | None = Field(default=None, ge=0.0)


class TextSpan(ComposeModel):
    """Оформление выделенного участка текста: свой цвет и/или размер букв.

    ``start``/``end`` — номера знаков в тексте надписи (конец не входит, могут
    охватывать и переводы строк — чтобы сжимать или раздвигать пустые строки).
    ``font_size == 0`` означает базовый размер клипа.
    """

    start: int = Field(ge=0)
    end: int = Field(ge=0)
    color: str = Field(default="", pattern=r"^(#[0-9a-fA-F]{6})?$")
    font_size: float = Field(default=0.0, ge=0.0, le=1.0)
    font: str = ""


class HighlightMark(ComposeModel):
    """Где на кадре лежит кусок выделения — считает сервер (`compose`).

    Доли размера букв от точки, где стоит надпись (`x`, `y` клипа):
    ``cut`` — полоса, в которой буквы перекрашиваются (по середине пробелов
    и между строками), ``box`` — сама подложка.
    """

    kind: Literal["cut", "box"]
    index: int
    x0: float
    x1: float
    y0: float
    y1: float


class ComposeClip(ComposeModel):
    """Один кусок на дорожке монтажа.

    ``start`` и ``duration`` — про место на таймлайне, ``source_in`` — про сам
    файл: с какой его секунды начинать. Разрезать клип надвое значит сделать
    из него два с общим файлом и разными ``source_in``.
    """

    id: str
    source: str
    kind: ClipKind
    #: Где стоит на таймлайне, в секундах от начала.
    start: float = Field(default=0.0, ge=0)
    #: Сколько занимает на таймлайне. У картинки — сколько висит на экране.
    duration: float = Field(gt=0)
    #: С какой секунды самого файла берём. У картинок не имеет смысла.
    source_in: float = Field(default=0.0, ge=0)
    #: Есть ли в файле звуковая дорожка. ``None`` = ещё не выясняли; сервер
    #: узнаёт это сам перед сборкой. Просить у ffmpeg дорожку, которой нет, —
    #: значит уронить всю сборку.
    has_audio: bool | None = None
    #: Какую звуковую дорожку брать из файла, когда их несколько (0 — первая).
    audio_track: int = Field(default=0, ge=0, le=31)
    #: Число каналов выбранной звуковой дорожки (заполняет ``compose.prepare``
    #: для корректного сведения 5.1/7.1 E-AC-3/AC-3/DTS в стерео).
    audio_channels: int = 0
    #: Громкость: 1.0 — как есть, 0 — тишина.
    volume: float = Field(default=1.0, ge=0.0, le=4.0)
    #: Куда идёт звук: −1 — весь в левое ухо, 1 — весь в правое, 0 — как в
    #: файле. Звук переводится на другую сторону, а не глушится: ролик со
    #: звуком в одном ухе так можно вывести в другое.
    pan: float = Field(default=0.0, ge=-1.0, le=1.0)
    #: Плавное появление и уход звука, в секундах.
    fade_in: float = Field(default=0.0, ge=0)
    fade_out: float = Field(default=0.0, ge=0)
    #: Форма появления и ухода (`core/fades.py`); пусто — как раньше.
    fade_in_curve: FadeCurve = ""
    fade_out_curve: FadeCurve = ""
    #: Выбросить звук у этого клипа. Нужно, когда под видео кладут музыку и
    #: родная дорожка ролика только мешает.
    muted: bool = False
    #: Непрозрачность картинки: 1 — как есть, 0 — совсем не видно. Нужна для
    #: наложений: сквозь полупрозрачный верхний слой виден нижний.
    opacity: float = Field(default=1.0, ge=0.0, le=1.0)
    #: Приближение внутри кадра: 1 — вписать целиком, 2 — вдвое крупнее с
    #: обрезкой по краям.
    zoom: float = Field(default=1.0, ge=1.0, le=8.0)
    #: Цвет сплошной заливки — только у клипов вида ``color``. Файла у такого
    #: клипа нет, картинку рисует сам ffmpeg.
    color: str = Field(default="#000000", pattern=r"^#[0-9a-fA-F]{6}$")
    #: Размер клипа в кадре: 1 — вписан в кадр целиком, 0.5 — вчетверо меньше,
    #: 2 — вдвое крупнее кадра (края уйдут за границы). Так делают «картинку в
    #: картинке» и наезды.
    size: float = Field(default=1.0, gt=0.0, le=4.0)
    #: Высота клипа в долях кадра, если она задана отдельно от ширины. Ноль —
    #: «как ширина»: клип сохраняет свою форму. Нужно, чтобы растянуть заливку
    #: полосой или прямоугольником любой формы.
    size_y: float = Field(default=0.0, ge=0.0, le=4.0)
    #: Форма исходника: ширина, делённая на высоту. Ноль — неизвестна. По ней
    #: считается высота рамки, когда её не задали отдельно: иначе квадратная
    #: картинка в широком кадре лежала бы внутри пустой рамки, и выровнять её
    #: по краю было бы не по чему.
    ratio: float = Field(default=0.0, ge=0.0, le=100.0)
    #: Где стоит середина клипа, в долях кадра: 0.5 — посередине, 0 — у левого
    #: (верхнего) края. Значения за пределами 0..1 допустимы: клип можно увести
    #: за край кадра частично.
    x: float = Field(default=0.5, ge=-1.0, le=2.0)
    y: float = Field(default=0.5, ge=-1.0, le=2.0)

    # --- эффекты ------------------------------------------------------------
    #: Эффекты по порядку: цветокоррекция, размытие, шумоподавление голоса…
    effects: list[ClipEffect] = Field(default_factory=list)
    #: Отразить по горизонтали и по вертикали.
    flip_h: bool = False
    flip_v: bool = False
    #: Повернуть по часовой стрелке: 0, 90, 180 или 270 градусов.
    rotate: int = Field(default=0, ge=0, le=270)
    #: Произвольный поворот по своей оси (для надписей и заливок), в градусах.
    angle: float = Field(default=0.0, ge=-3600.0, le=3600.0)
    #: Играть задом наперёд — и картинку, и звук.
    reverse: bool = False
    #: Ключи анимации по показателям: ``{"x": [...], "cropLeft": [...]}``.
    #: Нет ключей у показателя — он стоит, как задан в самом клипе.
    anim: dict[str, list[AnimKey]] = Field(default_factory=dict)
    #: Маска — прямоугольник или овал. ``None`` — маски нет.
    mask: ClipMask | None = None
    #: Готовая картинка маски: рисует сервер перед сборкой.
    mask_image: str = ""
    #: Готовые видео-маски анимированной многоугольной ретуши (effect_id -> путь .mkv).
    delogo_mask_images: dict[str, str] = Field(default_factory=dict)
    #: Обрезка: сколько отрезать с каждой стороны, в долях картинки. Отрезанное
    #: становится прозрачным, оставшееся стоит на своём месте и своего размера.
    crop_left: float = Field(default=0.0, ge=0.0, le=0.95)
    crop_top: float = Field(default=0.0, ge=0.0, le=0.95)
    crop_right: float = Field(default=0.0, ge=0.0, le=0.95)
    crop_bottom: float = Field(default=0.0, ge=0.0, le=0.95)
    #: Скорость: 2 — вдвое быстрее, 0.5 — вдвое медленнее. ``duration`` —
    #: место на таймлайне, а из файла берётся ``duration * speed`` секунд.
    speed: float = Field(default=1.0, ge=0.25, le=4.0)
    #: Размер самого файла в пикселях. Узнаёт сервер перед сборкой, и только
    #: когда нужно: удаление водяного знака берёт место в пикселях файла.
    source_width: int = 0
    source_height: int = 0
    #: Кадров в секунду у файла. Узнаёт сервер: кадру под иглой нужно
    #: знать, где у ролика границы кадров.
    source_fps: float = 0.0
    #: Ровная копия ролика после стабилизатора. Ставит сервер перед сборкой,
    #: когда копия готова: тогда монтаж читает её вместо исходника.
    stable_source: str = ""
    #: Ролик в HDR — его цвет переводится в обычный. Узнаёт сервер.
    hdr: bool = False
    #: Ролик HD и крупнее без пометки цвета: плееры читают такой по BT.709,
    #: а ffmpeg при переводе в RGB — по старому BT.601. Узнаёт сервер.
    untagged_hd: bool = False
    #: Форма точки ролика (`StreamInfo.sar`): не 1 — кадр растягивается до
    #: показываемой формы первым делом. Узнаёт сервер.
    sar: float = 1.0

    # --- надпись (только у клипов вида ``text``) --------------------------
    #: Что написать. Переводы строк сохраняются: так набирают субтитры в две
    #: строки, и ломать их по ширине кадра за человека не надо.
    text: str = ""
    #: Имя семейства шрифта, как его знает Windows: «Arial», «Segoe UI».
    #: Пустое — возьмём то, что найдётся: монтаж могли принести с другой
    #: машины, где этого шрифта нет.
    font: str = ""
    bold: bool = False
    italic: bool = False
    #: Высота букв в долях высоты кадра. Так надпись не меняет размера, когда
    #: проект переводят с 720p на 1080p.
    font_size: float = Field(default=0.08, gt=0.0, le=1.0)
    #: Цвет букв и насколько они видны.
    text_color: str = Field(default="#ffffff", pattern=r"^#[0-9a-fA-F]{6}$")
    #: Обводка вокруг букв: её толщина в долях высоты кадра и цвет. Без неё
    #: светлый текст теряется на светлом кадре. Включатель отдельно от
    #: толщины: выключенная обводка помнит свои настройки и возвращается
    #: такой же, какой была.
    stroke_on: bool = False
    stroke: float = Field(default=0.0, ge=0.0, le=0.2)
    stroke_color: str = Field(default="#000000", pattern=r"^#[0-9a-fA-F]{6}$")
    #: Тень: сдвиг в долях высоты кадра (может быть отрицательным) и цвет.
    #: Включатель, как и у обводки, отдельно от настроек.
    shadow_on: bool = False
    shadow_x: float = Field(default=0.0, ge=-0.5, le=0.5)
    shadow_y: float = Field(default=0.0, ge=-0.5, le=0.5)
    shadow_color: str = Field(default="#000000", pattern=r"^#[0-9a-fA-F]{6}$")
    #: Насколько видна тень: 0 — её нет вовсе.
    shadow_alpha: float = Field(default=0.6, ge=0.0, le=1.0)
    #: Размытие тени в долях высоты кадра (как сигма размытия): 0 — резкая.
    shadow_blur: float = Field(default=0.0, ge=0.0, le=0.2)
    #: Подложка под текстом: цвет, прозрачность и отступ от букв.
    box: bool = False
    box_color: str = Field(default="#000000", pattern=r"^#[0-9a-fA-F]{6}$")
    box_alpha: float = Field(default=0.5, ge=0.0, le=1.0)
    box_pad: float = Field(default=0.02, ge=0.0, le=0.5)
    #: Скругление углов подложки в долях высоты кадра.
    box_radius: float = Field(default=0.0, ge=0.0, le=0.5)
    #: Выравнивание строк между собой, когда их несколько.
    align: Literal["left", "center", "right"] = "center"
    #: Выделенные слова: свой цвет букв или подложка под словом.
    highlights: list[TextHighlight] = Field(default_factory=list, max_length=200)
    #: Произвольное оформление кусков текста (цвет и размер шрифта любого участка).
    text_spans: list[TextSpan] = Field(default_factory=list, max_length=500)
    #: Время выделений расставлено по речи («Время по речи»). Сборке не нужно —
    #: хранится, чтобы «Вставить вид надписи» расставлял время так же.
    speech_timed: bool = False
    #: Где лежат выделения. Считает сервер перед сборкой
    #: (``compose.prepare_fills``), интерфейс их не шлёт.
    highlight_marks: list[HighlightMark] = Field(default_factory=list)

    # --- заливка (только у клипов вида ``color``) ------------------------
    #: Скругление углов в долях высоты кадра. Обводка и тень у заливки общие
    #: с надписью — те же поля ``stroke*`` и ``shadow*``.
    radius: float = Field(default=0.0, ge=0.0, le=1.0)
    #: Готовая картинка заливки со скруглением, рамкой и тенью. Заполняет её
    #: сервер перед сборкой (``compose.prepare_fills``), интерфейс её не шлёт.
    fill_image: str = ""
    #: Неподвижная надпись, нарисованная заранее картинкой во весь кадр
    #: (``compose.prepare_fills``). Интерфейс её не шлёт.
    text_image: str = ""
    #: Сдвиг подложки надписи вбок, в долях размера букв: чтобы она стояла
    #: вокруг самих букв, а не вокруг их ячеек. Заполняет сервер перед
    #: сборкой (``compose.prepare_texts``), интерфейс его не шлёт.
    box_shift: float = 0.0

    @property
    def end(self) -> float:
        return self.start + self.duration


class ComposeTrack(ComposeModel):
    """Дорожка. Порядок в списке — порядок слоёв: **первая поверх всех**.

    Так же она и нарисована на таймлайне: верхняя дорожка — верхний слой, как
    в монтажных программах.
    """

    id: str
    kind: Literal["video", "audio"] = "video"
    clips: list[ComposeClip] = Field(default_factory=list)
    #: Название дорожки. Пустое — человек его не задавал.
    name: str = ""
    #: Уровень всей дорожки: у звука это громкость, у видео — насколько видно
    #: то, что на ней лежит. Умножается на то же самое у каждого клипа.
    level: float = Field(default=1.0, ge=0.0, le=4.0)
    #: Кнопка M: дорожка выключена — её нет ни в кадре, ни в звуке.
    muted: bool = False
    #: Кнопка S: только эта дорожка. Остальные дорожки того же вида молчат.
    solo: bool = False
    #: Эффекты на всю дорожку: добавляются к эффектам каждого её клипа.
    effects: list[ClipEffect] = Field(default_factory=list)


class ComposeProject(ComposeModel):
    """Монтаж целиком — то, что видно на таймлайне."""

    #: Размер итогового кадра. Всё, что не подходит, вписывается внутрь с
    #: чёрными полями: обрезать чужой кадр за человека нельзя.
    width: int = Field(default=1280, ge=16, le=7680)
    height: int = Field(default=720, ge=16, le=4320)
    #: Частота кадров. Бывает дробной: 23.976, 29.97, 59.94 — частоты
    #: телевидения, на деле 24000/1001 и т. п. (`compose.rate`).
    fps: float = Field(default=60, ge=1, le=120)
    #: Громкость всего монтажа разом — фейдер мастер-шины. Влияет на готовый
    #: файл, в отличие от громкости прослушивания.
    master_volume: float = Field(default=1.0, ge=0.0, le=4.0)
    #: Привести громкость готового файла к единому уровню (EBU R128) — то же
    #: выравнивание, что и при обычной обработке.
    loudnorm: bool = False
    tracks: list[ComposeTrack] = Field(default_factory=list)

    @property
    def duration(self) -> float:
        """До какой секунды тянется самый дальний клип."""
        return max(
            (clip.end for track in self.tracks for clip in track.clips),
            default=0.0,
        )


class ComposeCheckRequest(BaseModel):
    """Пути файлов монтажа — проверить, на месте ли они."""

    sources: list[str]


class ComposeFindRequest(BaseModel):
    """Где искать пропавшие файлы и какие именно."""

    folder: str
    sources: list[str]


class StabilizeRequest(BaseModel):
    """Готова ли ровная копия ролика с такими настройками стабилизатора."""

    source: str
    params: dict[str, float | str] = Field(default_factory=dict)
    start: bool = False


class ComposeFrameRequest(ComposeModel):
    """Кадр композиции под иглой — для окна просмотра."""

    project: ComposeProject
    #: Момент на таймлайне, в секундах.
    at: float = Field(default=0.0, ge=0)
    #: Ширина картинки предпросмотра. Кадр проекта может быть 4K, а окну
    #: столько не нужно — лишние пиксели только замедляют просчёт.
    preview_width: int = Field(default=960, ge=160, le=3840)


class ComposeDraftRequest(ComposeModel):
    """Черновик куска монтажа — чтобы посмотреть, как оно играет.

    Собирается быстрым кодеком и в мелком кадре: живёт этот файл секунды и
    нужен только для просмотра, а вес и качество здесь не важны.
    """

    project: ComposeProject
    #: С какой секунды монтажа начинать.
    at: float = Field(default=0.0, ge=0)
    #: Сколько секунд собрать за раз.
    span: float = Field(default=12.0, gt=0, le=60)
    #: Длина всего монтажа. Окно присылает только клипы около куска, и по
    #: ним одним длина вышла бы короче — кусок обрезался бы раньше времени.
    total: float = Field(default=0.0, ge=0)
    #: Высота кадра черновика. Меньше — быстрее собирается.
    height: int = Field(default=360, ge=144, le=4320)
    #: Режим сравнения «без эффектов / с эффектами» в одном потоке (левая / правая половина).
    compare: bool = False
    #: Кодировать черновик просмотра видеокартой (H.264 NVENC/QSV/AMF).
    use_gpu: bool = False


class ComposeProjectFile(ComposeModel):
    """Сохранение монтажа в файл.

    ``project`` — то, что прислал интерфейс, как есть. Разбирать его серверу
    незачем: часть полей нужна только окну, а состав меняется вместе с
    вкладкой.
    """

    name: str = "Монтаж"
    project: dict


class ComposeSnapshotRequest(ComposeModel):
    """Снимок кадра монтажа — то же, что «Сохранить кадр» в медиатеке.

    Кадр берётся в полном размере проекта и сохраняется PNG без сжатия:
    сжимать его, если понадобится, есть чем — обычной панелью картинок.
    """

    project: ComposeProject
    #: Момент на таймлайне, в секундах.
    at: float = Field(default=0.0, ge=0)
    #: Куда сохранить. ``None`` = подпапка рядом с первым файлом монтажа.
    output_dir: str | None = None
    #: Имя файла без расширения; к нему приписывается время кадра.
    output_name: str = "Монтаж"


class ComposeRender(ComposeModel):
    """Чем кодировать готовый монтаж.

    Пресеты обычной обработки сюда не годятся: они про то, как ужать чужой
    файл, а монтаж человек собирает начисто и сам решает, что ему
    нужно. Поэтому настройки заданы прямо здесь, а пресеты к ним человек
    складывает свои.
    """

    video_codec: VideoCodec = "av1_svt"
    #: Постоянное качество: меньше число — лучше картинка и больше файл.
    crf: int = Field(default=24, ge=0, le=63)
    #: Целевой битрейт видео, кбит/с. Ноль — считать по качеству.
    bitrate_kbps: int = Field(default=0, ge=0, le=200000)
    #: Скорость кодирования: у AV1 это число, у H.264 — название пресета.
    speed_preset: str = "5"
    #: Кодировать на видеокарте. Подходящий кодировщик подбирается сам.
    use_gpu: bool = False
    audio_codec: AudioCodec = "opus"
    audio_bitrate_kbps: int = Field(default=192, ge=1, le=512)
    container: Container = "mp4"
    #: Собрать только звук — файл MP3, M4A, Opus или FLAC, без картинки.
    audio_only: bool = False


class ComposeBuildRequest(ComposeModel):
    """Сборка монтажа в готовый файл — обычной задачей в очереди."""

    project: ComposeProject
    #: Чем кодировать. ``None`` — старое поведение через ``preset_id``.
    render: ComposeRender | None = None
    #: Куда сохранить. ``None`` = подпапка рядом с первым файлом монтажа.
    output_dir: str | None = None
    #: Имя файла без расширения.
    output_name: str = "Монтаж"
    #: Пресет сжатия из общего каталога. ``None`` = «Баланс».
    preset_id: str | None = None
    #: Отрезок монтажа, который собираем. ``None`` = от начала и до конца
    #: последнего клипа. Метки ставит человек клавишами I и O.
    start: float | None = Field(default=None, ge=0)
    end: float | None = Field(default=None, ge=0)
