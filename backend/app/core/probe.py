"""Чтение технических данных о медиафайле через ffprobe."""

from __future__ import annotations

import asyncio
import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

from . import binaries

#: Кэш ответов ffprobe: путь + mtime + размер -> результат.
_cache: dict[tuple[str, float, int], "MediaInfo"] = {}
_CACHE_LIMIT = 512

#: Кодеки, само название которых означает движение. Неподвижные картинки тех
#: же форматов называются иначе: ``webp``, ``png``.
_ANIMATED_CODECS = {"webp_anim", "apng"}

#: Способы записи яркости, которые означают HDR.
HDR_TRANSFERS = {"smpte2084", "arib-std-b67"}

#: Субтитры картинками: в MP4 их не положить, и текстом их не достать.
BITMAP_SUBTITLES = {"hdmv_pgs_subtitle", "dvd_subtitle", "dvb_subtitle", "xsub"}


@dataclass(slots=True)
class StreamInfo:
    index: int
    kind: str          # video | audio | subtitle | ...
    codec: str | None
    width: int | None = None
    height: int | None = None
    fps: float | None = None
    channels: int | None = None
    sample_rate: int | None = None
    bit_rate: int | None = None
    language: str | None = None
    pix_fmt: str | None = None
    #: Сколько кадров в потоке. У GIF и WebP по этому числу видно анимацию.
    frames: int | None = None
    #: Название дорожки, если его записали: «Русский», «Комментарии режиссёра».
    title: str | None = None
    #: Как записана яркость: ``smpte2084`` и ``arib-std-b67`` — это HDR.
    color_transfer: str | None = None
    #: Охват цвета и матрица — для HDR, который сохраняют как есть.
    color_primaries: str | None = None
    color_space: str | None = None
    #: Диапазон яркости: ``pc`` (полный 0–255) или ``tv`` (обычный 16–235).
    color_range: str | None = None
    #: Отмечена ли дорожка «по умолчанию» — у субтитров и звука это видно плееру.
    default: bool = False
    #: Форма точки: 1 — квадратная. У DVD и HDV-камер точки вытянутые
    #: (1440×1080 с 4:3 показывается как 1920×1080), и без поправки кадр
    #: выходил сплюснутым.
    sar: float = 1.0
    #: Заявленная частота кадров (``r_frame_rate``). У ролика с плавающей
    #: частотой она выше средней ``fps``: телефон снимает 30 к/с, а в темноте
    #: пропускает кадры, и в среднем выходит 24.
    nominal_fps: float | None = None
    #: Глубина перестановки B-кадров (``has_b_frames`` из ffprobe). У H.265 со
    #: значением >= 3 декодер Windows в WebView2 ломает метки времени на перемотке.
    has_b_frames: int | None = None
    #: Собственная длина дорожки в секундах (может отличаться от общей длины файла).
    duration: float | None = None


@dataclass(slots=True)
class MediaInfo:
    path: str
    size: int
    duration: float | None
    container: str | None
    bit_rate: int | None
    streams: list[StreamInfo] = field(default_factory=list)
    tags: dict[str, str] = field(default_factory=dict)

    @property
    def video(self) -> StreamInfo | None:
        return next((s for s in self.streams if s.kind == "video"), None)

    @property
    def audio(self) -> StreamInfo | None:
        return next((s for s in self.streams if s.kind == "audio"), None)

    @property
    def audio_tracks(self) -> list[StreamInfo]:
        """Все звуковые дорожки по порядку.

        У аниме и фильмов их часто две: оригинал и озвучка. Программа брала
        первую молча, и человек узнавал о подмене уже после обработки.
        """
        return [s for s in self.streams if s.kind == "audio"]

    @property
    def animated(self) -> bool:
        """Движущаяся картинка: GIF, WebP или APNG из нескольких кадров.

        Такой файл нельзя молча сжать в AVIF или JPEG: в них помещается один
        кадр, и от анимации осталась бы первая картинка — потеря, о которой
        человек узнал бы только открыв результат.

        По числу кадров одному верить нельзя: у GIF ffprobe его сообщает, а у
        движущегося WebP и APNG оставляет пустым — и проверка пропускала их,
        как обычные картинки. Зато кодек у них называется иначе, чем у
        неподвижных: ``webp_anim`` против ``webp``, ``apng`` против ``png``.
        """
        video = self.video
        if not video:
            return False
        if video.frames and video.frames > 1:
            return True
        return (video.codec or "") in _ANIMATED_CODECS

    @property
    def subtitle_tracks(self) -> list[StreamInfo]:
        """Все дорожки субтитров по порядку."""
        return [s for s in self.streams if s.kind == "subtitle"]

    @property
    def hdr(self) -> bool:
        """Видео в HDR: яркость записана по PQ (HDR10, Dolby Vision) или HLG.

        Такой кадр нельзя просто переложить в обычное 8-битное видео: цифры
        те же, а значат другое, и без перевода картинка выходит серой и
        бледной — так её и показывают монтажные программы.
        """
        video = self.video
        return bool(video and video.color_transfer in HDR_TRANSFERS)

    @property
    def full_range(self) -> bool:
        """Видео в нестандартном полном диапазоне яркости (PC, 0–255, yuvj*).

        Обычные ролики используют диапазон TV (16–235). Встроенный плеер окна
        и браузеры на Windows часто читают PC-видео как TV — тени проваливаются
        в чёрный, а картинка становится переконтращенной. RGB-исходники и HDR
        идут своими ветками.
        """
        video = self.video
        if not video or self.hdr:
            return False
        pix = video.pix_fmt or ""
        if pix.startswith(("rgb", "bgr", "argb", "abgr", "0rgb", "0bgr", "gbr", "pal8")):
            return False
        return video.color_range == "pc" or pix.startswith("yuvj")

    @property
    def has_audio(self) -> bool:
        return self.audio is not None

    @property
    def has_alpha(self) -> bool:
        """Есть ли в картинке/видео альфа-канал (важно при конвертации в AVIF)."""
        video = self.video
        if not video or not video.pix_fmt:
            return False
        return video.pix_fmt.startswith(
            ("yuva", "rgba", "bgra", "argb", "abgr", "gbrap", "ya", "pal8")
        )

    @property
    def video_bit_rate(self) -> int | None:
        """Битрейт картинки: из потока, а нет его — общий за вычетом звука."""
        video = self.video
        if not video:
            return None
        if video.bit_rate:
            return video.bit_rate
        if not self.bit_rate:
            return None
        sound = sum(s.bit_rate or 0 for s in self.streams if s.kind == "audio")
        rest = self.bit_rate - sound
        return rest if rest > 0 else None

    def to_dict(self) -> dict[str, Any]:
        video, audio = self.video, self.audio
        return {
            "path": self.path,
            "size": self.size,
            "duration": self.duration,
            "videoDuration": video.duration if video else None,
            "container": self.container,
            "bitRate": self.bit_rate,
            # Ширина — как её показывают: у вытянутых точек больше, чем в файле.
            "width": round(video.width * video.sar) if video and video.width else None,
            "height": video.height if video else None,
            "fps": video.fps if video else None,
            "videoCodec": video.codec if video else None,
            "videoBFrames": video.has_b_frames if video else None,
            "audioCodec": audio.codec if audio else None,
            "audioChannels": audio.channels if audio else None,
            "videoBitRate": self.video_bit_rate,
            "audioBitRate": audio.bit_rate if audio else None,
            "sampleRate": audio.sample_rate if audio else None,
            "hasAudio": self.has_audio,
            "hasAlpha": self.has_alpha,
            "animated": self.animated,
            "pixFmt": video.pix_fmt if video else None,
            "hdr": self.hdr,
            "fullRange": self.full_range,
            "tags": self.tags,
            "streams": [
                {
                    "index": s.index,
                    "kind": s.kind,
                    "codec": s.codec,
                    "width": s.width,
                    "height": s.height,
                    "fps": s.fps,
                    "channels": s.channels,
                    "sampleRate": s.sample_rate,
                    "bitRate": s.bit_rate,
                    "language": s.language,
                    "pixFmt": s.pix_fmt,
                    "duration": s.duration,
                }
                for s in self.streams
            ],
            # Отдельным списком, чтобы интерфейсу не пришлось самому отбирать
            # звуковые потоки и считать их порядковые номера.
            "audioTracks": [
                {
                    "index": number,
                    "codec": s.codec,
                    "channels": s.channels,
                    "language": s.language,
                    "title": s.title,
                    "default": s.default,
                    "duration": s.duration,
                }
                for number, s in enumerate(self.audio_tracks)
            ],
            "subtitleTracks": [
                {
                    "index": number,
                    "codec": s.codec,
                    "language": s.language,
                    "title": s.title,
                    "default": s.default,
                    "bitmap": (s.codec or "") in BITMAP_SUBTITLES,
                }
                for number, s in enumerate(self.subtitle_tracks)
            ],
        }


def _parse_sar(value: str | None) -> float:
    """Форма точки из «4:3»; нет её или «0:1» — квадратная."""
    try:
        num, den = (int(part) for part in (value or "").split(":"))
    except ValueError:
        return 1.0
    return num / den if num > 0 and den > 0 else 1.0


def _parse_fps(value: str | None) -> float | None:
    """``30000/1001`` -> 29.97."""
    if not value or value in {"0/0", "0/1"}:
        return None
    try:
        if "/" in value:
            num, den = value.split("/", 1)
            denominator = float(den)
            return round(float(num) / denominator, 3) if denominator else None
        return float(value)
    except ValueError:
        return None


def _to_int(value: Any) -> int | None:
    try:
        return int(value)
    except (TypeError, ValueError):
        return None


def _to_float(value: Any) -> float | None:
    try:
        result = float(value)
    except (TypeError, ValueError):
        return None
    return result if result >= 0 else None


def _stream_duration(raw: dict[str, Any]) -> float | None:
    """Собственная длина дорожки: из поля ``duration`` или тега MKV ``DURATION``."""
    direct = _to_float(raw.get("duration"))
    if direct and direct > 0:
        return direct
    tags = raw.get("tags") or {}
    text = tags.get("DURATION") or tags.get("duration")
    if isinstance(text, str) and ":" in text:
        parts = text.strip().split(":")
        if len(parts) == 3:
            try:
                sec = int(parts[0]) * 3600 + int(parts[1]) * 60 + float(parts[2])
                if sec > 0:
                    return sec
            except ValueError:
                pass
    return None


#: Расширения, у которых поворот хранится меткой EXIF, а не в самих данных.
_EXIF_SUFFIXES = {".jpg", ".jpeg", ".jpe", ".tif", ".tiff"}

#: Метка поворота в EXIF.
_ORIENTATION_TAG = 0x0112

#: Значения метки, при которых стороны кадра меняются местами.
TURNED = (5, 6, 7, 8)


def _orientation_from_tiff(block: bytes) -> int:
    """Достаёт метку поворота из блока TIFF внутри EXIF."""
    if len(block) < 8:
        return 1
    if block[:2] == b"II":
        endian = "little"
    elif block[:2] == b"MM":
        endian = "big"
    else:
        return 1

    start = int.from_bytes(block[4:8], endian)
    if start + 2 > len(block):
        return 1

    count = int.from_bytes(block[start : start + 2], endian)
    for index in range(count):
        at = start + 2 + index * 12
        if at + 12 > len(block):
            break
        if int.from_bytes(block[at : at + 2], endian) == _ORIENTATION_TAG:
            return int.from_bytes(block[at + 8 : at + 10], endian) or 1
    return 1


def exif_orientation(path: Path) -> int:
    """Метка поворота фотографии: 1 — как есть, 5-8 — повёрнута на бок.

    Телефон снимает всегда одинаково, а поворот дописывает меткой. ffmpeg
    её применяет при обработке, но ffprobe отдаёт размеры до поворота —
    поэтому вертикальное фото программа считала бы горизонтальным: маски
    ложились бы мимо, а уменьшение плющило бы кадр.
    """
    if path.suffix.lower() not in _EXIF_SUFFIXES:
        return 1
    try:
        with path.open("rb") as handle:
            if handle.read(2) != bytes((0xFF, 0xD8)):
                return 1
            while True:
                marker = handle.read(2)
                if len(marker) < 2 or marker[0] != 0xFF:
                    return 1
                kind = marker[1]
                # Дошли до самих данных картинки — метки уже не будет.
                if kind in (0xD8, 0xD9, 0xDA):
                    return 1
                size = int.from_bytes(handle.read(2), "big") - 2
                if size < 0:
                    return 1
                block = handle.read(size)
                if kind == 0xE1 and block[:4] == b"Exif":
                    return _orientation_from_tiff(block[6:])
    except OSError:
        return 1


def _gif_moves(handle: Any) -> bool:
    """В GIF больше одного кадра — считаем блоки картинок, не распаковывая их."""
    head = handle.read(13)
    if len(head) < 13 or head[:3] != b"GIF":
        return False
    if head[10] & 0x80:  # общая палитра: 3 байта на цвет
        handle.seek(3 * (2 ** ((head[10] & 0x07) + 1)), 1)
    frames = 0
    while True:
        kind = handle.read(1)
        if not kind or kind == b"\x3b":  # конец файла
            return False
        if kind == b"\x2c":  # кадр
            frames += 1
            if frames > 1:
                return True
            desc = handle.read(9)
            if len(desc) < 9:
                return False
            if desc[8] & 0x80:  # своя палитра кадра
                handle.seek(3 * (2 ** ((desc[8] & 0x07) + 1)), 1)
            handle.read(1)  # размер кода LZW
        elif kind == b"\x21":  # служебный блок
            handle.read(1)
        else:
            return False
        # Данные идут кусками: байт длины, потом сами байты, ноль — конец.
        while True:
            size = handle.read(1)
            if not size or size == b"\x00":
                break
            handle.seek(size[0], 1)


def _png_moves(handle: Any) -> bool:
    """APNG: блок acTL с числом кадров больше одного стоит до данных картинки."""
    if handle.read(8) != b"\x89PNG\r\n\x1a\n":
        return False
    while True:
        head = handle.read(8)
        if len(head) < 8:
            return False
        size = int.from_bytes(head[:4], "big")
        name = head[4:]
        if name == b"acTL":
            return int.from_bytes(handle.read(4), "big") > 1
        if name in (b"IDAT", b"IEND"):
            return False
        handle.seek(size + 4, 1)


def moves(path: str | Path) -> bool:
    """Движется ли картинка — по заголовку файла, без ffprobe.

    Нужно для вопроса перед пачкой: по одному расширению программа считала
    движущимся любой WebP, хотя почти все они обычные картинки. Заголовок
    отвечает точно и стоит несколько байт чтения: у WebP это флаг анимации в
    блоке VP8X, у PNG — блок acTL, у GIF — второй кадр.
    """
    target = Path(path)
    try:
        with target.open("rb") as handle:
            head = handle.read(21)
            if head[:4] == b"RIFF" and head[8:12] == b"WEBP":
                return head[12:16] == b"VP8X" and len(head) > 20 and bool(head[20] & 0x02)
            handle.seek(0)
            if head[:3] == b"GIF":
                return _gif_moves(handle)
            if head[:8] == b"\x89PNG\r\n\x1a\n":
                return _png_moves(handle)
    except OSError:
        return False
    return False


async def probe(path: str | Path, use_cache: bool = True) -> MediaInfo:
    """Запускает ffprobe и возвращает разобранную информацию о файле."""
    file = Path(path)
    stat = file.stat()
    key = (str(file), stat.st_mtime, stat.st_size)
    if use_cache and key in _cache:
        return _cache[key]

    args = [
        binaries.ffprobe(),
        "-v", "error",
        "-print_format", "json",
        "-show_format",
        "-show_streams",
        str(file),
    ]
    proc = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        creationflags=binaries.CREATE_NO_WINDOW,
        env=binaries.subprocess_env(),
    )
    out, err = await proc.communicate()
    if proc.returncode != 0:
        raise RuntimeError(
            # Режем щедро: причина обычно в первой строке, но обрывать её
            # на половине слова незачем — читать всё равно человеку.
            "ffprobe не смог прочитать файл: "
            + err.decode("utf-8", "replace").strip()[:2000]
        )

    data = json.loads(out.decode("utf-8", "replace") or "{}")
    fmt = data.get("format", {}) or {}

    streams: list[StreamInfo] = []
    for raw in data.get("streams", []) or []:
        streams.append(
            StreamInfo(
                index=_to_int(raw.get("index")) or 0,
                kind=raw.get("codec_type", "unknown"),
                codec=raw.get("codec_name"),
                width=_to_int(raw.get("width")),
                height=_to_int(raw.get("height")),
                fps=_parse_fps(raw.get("avg_frame_rate") or raw.get("r_frame_rate")),
                channels=_to_int(raw.get("channels")),
                sample_rate=_to_int(raw.get("sample_rate")),
                # У MKV и WebM битрейт потока лежит не в поле, а в теге BPS.
                bit_rate=_to_int(raw.get("bit_rate")) or _to_int((raw.get("tags") or {}).get("BPS")),
                language=(raw.get("tags") or {}).get("language"),
                title=(raw.get("tags") or {}).get("title"),
                pix_fmt=raw.get("pix_fmt"),
                frames=_to_int(raw.get("nb_frames")),
                color_transfer=raw.get("color_transfer"),
                color_primaries=raw.get("color_primaries"),
                color_space=raw.get("color_space"),
                color_range=raw.get("color_range"),
                default=bool((raw.get("disposition") or {}).get("default")),
                nominal_fps=_parse_fps(raw.get("r_frame_rate")),
                has_b_frames=_to_int(raw.get("has_b_frames")),
                sar=_parse_sar(raw.get("sample_aspect_ratio")),
                duration=_stream_duration(raw),
            )
        )

    # Ролик с телефона хранит кадр лёжа и метку «повернуть на 90°». ffmpeg при
    # сборке его развернёт, а ffprobe отдаёт размеры до поворота — и вертикальный
    # ролик считался бы горизонтальным.
    rotated = False
    for raw, stream in zip(data.get("streams", []) or [], streams):
        if stream.kind != "video" or not stream.width or not stream.height:
            continue
        turns = [side.get("rotation") for side in raw.get("side_data_list") or []]
        turns.append((raw.get("tags") or {}).get("rotate"))
        if any(_to_int(turn) is not None and abs(_to_int(turn)) % 180 == 90 for turn in turns):
            stream.width, stream.height = stream.height, stream.width
            rotated = True

    # Повёрнутое меткой фото ffmpeg развернёт сам, а ffprobe отдаёт размеры
    # до поворота — приводим их к тому, что человек видит на экране. Если
    # поворот уже нашёлся выше, второй раз не разворачиваем.
    if not rotated and exif_orientation(file) in TURNED:
        for stream in streams:
            if stream.kind == "video" and stream.width and stream.height:
                stream.width, stream.height = stream.height, stream.width

    info = MediaInfo(
        path=str(file),
        size=stat.st_size,
        duration=_to_float(fmt.get("duration")),
        container=fmt.get("format_name"),
        bit_rate=_to_int(fmt.get("bit_rate")),
        streams=streams,
        tags={k: str(v) for k, v in (fmt.get("tags") or {}).items()},
    )

    if len(_cache) > _CACHE_LIMIT:
        _cache.clear()
    _cache[key] = info
    return info


async def duration_of(path: str | Path) -> float:
    """Длительность в секундах (0, если определить не удалось)."""
    try:
        info = await probe(path)
    except (OSError, RuntimeError, json.JSONDecodeError):
        return 0.0
    return info.duration or 0.0


#: Кэш опорных кадров (keyframe) видео: путь + mtime + размер -> секунды.
_kf_cache: dict[tuple[str, float, int], list[float]] = {}
_KF_CACHE_LIMIT = 128


async def keyframes(path: str | Path) -> list[float]:
    """Времена опорных кадров видео (в секундах) без декодирования кадра.

    Читает только заголовки пакетов через ffprobe: для длинного ролика это
    доли секунды. Нужно для подсказки границ реальной обрезки в режиме
    «Без сжатия».
    """
    file = Path(path).resolve()
    stat = file.stat()
    key = (str(file), stat.st_mtime, stat.st_size)
    cached = _kf_cache.get(key)
    if cached is not None:
        return cached

    args = [
        binaries.require("ffprobe"),
        "-v", "error",
        "-select_streams", "v:0",
        "-show_entries", "packet=pts_time,dts_time,flags",
        "-of", "csv=p=0",
        str(file),
    ]
    proc = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        creationflags=binaries.CREATE_NO_WINDOW,
        env=binaries.subprocess_env(),
    )
    out, _ = await proc.communicate()
    if proc.returncode != 0:
        return []

    times: list[float] = []
    for line in out.decode("utf-8", "replace").splitlines():
        parts = line.split(",")
        if len(parts) < 3 or "K" not in parts[2]:
            continue
        raw = parts[0] if parts[0] not in ("", "N/A") else parts[1]
        if raw in ("", "N/A"):
            continue
        try:
            t = round(float(raw), 4)
            if t >= 0:
                times.append(t)
        except ValueError:
            continue

    result = sorted(set(times))
    if len(_kf_cache) >= _KF_CACHE_LIMIT:
        _kf_cache.clear()
    _kf_cache[key] = result
    return result
