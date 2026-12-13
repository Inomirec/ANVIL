"""Скачивание медиа: yt-dlp для видео/аудио, gallery-dl для картинок из соцсетей.

Разделение неслучайное: yt-dlp прекрасно тащит видео и звук, но посты
X/Twitter и Instagram с несколькими картинками он разбирает плохо. gallery-dl
создан ровно для этого и умеет отдавать список файлов заранее (``-j``),
чтобы пользователь мог выбрать нужные кадры до скачивания.
"""

from __future__ import annotations

import asyncio
import contextlib
import http.cookiejar
import json
import os
import re
import shutil
import tempfile
import time
import urllib.request
from uuid import uuid4
from pathlib import Path
from typing import Any
from urllib.parse import parse_qs, urlparse

from .. import config
from . import binaries
from .jobs import JobContext

#: Маркер, по которому мы отличаем строки прогресса от обычного вывода yt-dlp.
_MARK = "[SGH]"
_PROGRESS_TEMPLATE = (
    "download:" + _MARK +
    "%(progress.downloaded_bytes)s;%(progress.total_bytes)s;"
    "%(progress.total_bytes_estimate)s;%(progress.speed)s;%(progress.eta)s;"
    "%(progress.status)s"
)

#: Домены, где почти всегда лежат картинки, а не видео.
_GALLERY_HOSTS = {
    "x.com", "twitter.com", "instagram.com", "pixiv.net", "danbooru.donmai.us",
    "gelbooru.com", "deviantart.com", "artstation.com", "flickr.com",
    "imgur.com", "reddit.com", "redd.it", "tumblr.com", "pinterest.com",
    "vk.com", "boosty.to",
}


#: Сайты, где бывает только видео. Запасной обход через gallery-dl для них
#: бессмысленен: он ответит «Unsupported URL», и его отказ закроет собой
#: настоящую причину, по которой не смог yt-dlp.
_VIDEO_HOSTS = {
    "youtube.com", "youtu.be", "youtube-nocookie.com", "rutube.ru",
    "vimeo.com", "dailymotion.com", "twitch.tv", "coub.com", "ok.ru",
    "vkvideo.ru", "my.mail.ru", "sibnet.ru", "nuum.ru",
}


def host_of(url: str) -> str:
    try:
        return (urlparse(url).hostname or "").lower().removeprefix("www.")
    except ValueError:
        return ""


def looks_like_gallery(url: str) -> bool:
    host = host_of(url)
    return any(host == item or host.endswith("." + item) for item in _GALLERY_HOSTS)


#: Расширения прямых ссылок на картинку.
_IMAGE_EXT = (".jpg", ".jpeg", ".png", ".webp", ".gif", ".avif", ".bmp")


def looks_like_image(url: str) -> bool:
    """Прямая ссылка на картинку: путь кончается её расширением."""
    try:
        return urlparse(url).path.lower().endswith(_IMAGE_EXT)
    except ValueError:
        return False


def page_images(url: str) -> list[str]:
    """Картинки страницы в полном размере — для сайтов, которых не знает gallery-dl.

    Смотрим по порядку, где сайты их обычно указывают: крупная версия у самой
    картинки (``data-large-image``), описание для поисковиков (``ImageObject``
    с ``contentUrl``) и, если ничего этого нет, картинка для превью в соцсетях
    (``og:image``) — она бывает уменьшенной, поэтому последней. Синхронно —
    звать из отдельного потока.
    """
    import html
    import json as jsonlib
    import re
    import urllib.request
    from urllib.parse import urljoin

    from .certs import ipv4_opener

    request = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0", "Accept": "text/html"})
    try:
        with ipv4_opener().open(request, timeout=15) as response:
            page = response.read(3_000_000).decode("utf-8", "replace")
    except (OSError, ValueError):
        return []

    found: list[str] = []

    def add(raw: str) -> None:
        link = urljoin(url, html.unescape(raw.strip()))
        if link not in found and looks_like_image(link):
            found.append(link)

    for match in re.finditer(r'data-large-image=["\']([^"\']+)', page, re.IGNORECASE):
        add(match.group(1))
    if not found:
        for match in re.finditer(r'"contentUrl"\s*:\s*("(?:[^"\\]|\\.)*")', page):
            try:
                add(jsonlib.loads(match.group(1)))
            except ValueError:
                continue
    if not found:
        for name in ("og:image", "twitter:image"):
            for pattern in (
                rf'<meta[^>]+(?:property|name)=["\']{name}["\'][^>]*content=["\']([^"\']+)',
                rf'<meta[^>]+content=["\']([^"\']+)["\'][^>]*(?:property|name)=["\']{name}["\']',
            ):
                match = re.search(pattern, page, re.IGNORECASE)
                if match:
                    add(match.group(1))
    return found


def looks_like_video(url: str) -> bool:
    """Сайт, на котором картинок-галерей не бывает вовсе."""
    host = host_of(url)
    return any(host == item or host.endswith("." + item) for item in _VIDEO_HOSTS)


def _to_float(value: str) -> float | None:
    if not value or value in {"NA", "None", "N/A"}:
        return None
    try:
        return float(value)
    except ValueError:
        return None


def referer_for(url: str) -> str | None:
    """Заголовок Referer для прямых ссылок на файлы.

    Часть видеохостингов (тот же Sibnet) отдаёт 403, если запрос пришёл
    «ниоткуда». Подставляем адрес самого сайта — именно так ведёт себя
    браузер, когда файл играется во встроенном плеере.
    """
    try:
        parts = urlparse(url)
    except ValueError:
        return None
    if not parts.scheme or not parts.hostname:
        return None
    # Ссылке на обычную страницу Referer не нужен — там его выставит экстрактор.
    if not Path(parts.path).suffix:
        return None
    return f"{parts.scheme}://{parts.hostname}/"


#: Приметы того, что компьютер не узнал адрес сайта (DNS).
_DNS_MARKS = (
    "getaddrinfo failed", "failed to resolve", "name or service not known",
    "nodename nor servname", "no address associated with hostname",
    "errno 11001", "errno 11002", "name resolution",
)

#: Где в программе подключают куки и прокси — одной строкой на все тексты.
_SETTINGS_PLACE = "«Настройки» → вкладка «Скачивание» → раздел «Загрузка»"


def is_network_failure(text: str) -> str | None:
    """Похожа ли ошибка загрузчика на обрыв связи, а не на неподходящую ссылку.

    Нужно, чтобы не подсовывать gallery-dl видеоссылку только потому, что
    у человека не открылся сервер видео: он ответит «Unsupported URL»
    и запутает и без того длинный лог.
    """
    low = text.lower()
    for mark in (
        "timed out", "connection reset", "recv failure", "operation too slow",
        "connection aborted", "remotedisconnected", "connection refused",
        "temporary failure in name resolution", "giving up after",
        *_DNS_MARKS,
    ):
        if mark in low:
            return mark
    return None


#: Сколько держим рабочие копии файла кук, прежде чем убрать за собой.
_COOKIE_COPY_AGE = 3600


def _sweep_cookie_copies() -> None:
    """Убирает рабочие копии кук, оставшиеся от прошлых загрузок."""
    folder = Path(tempfile.gettempdir())
    edge = time.time() - _COOKIE_COPY_AGE
    for stale in folder.glob("sgh-cookies-*.txt"):
        with contextlib.suppress(OSError):
            if stale.stat().st_mtime < edge:
                stale.unlink()


def _cookie_args(settings: Any) -> list[str]:
    """Откуда брать куки: из файла или прямо из браузера.

    Файл надёжнее: Chrome и его родня с некоторых пор шифруют своё хранилище
    так, что снаружи его не прочитать, а файл, выгруженный расширением,
    понимают все загрузчики одинаково.

    **Свой файл загрузчику не отдаём.** yt-dlp переписывает файл, который ему
    дали, тем, что вернул сайт: после одной загрузки от выгруженных кук
    оставались гостевые, и вход пропадал сам собой. Человек при этом видел,
    что «свежие куки опять устарели», хотя портила их сама программа.
    Проверено: файл с меткой входа после единственного запуска превращался в
    пять гостевых кук без неё. Поэтому каждый раз делаем рабочую копию —
    пусть портится она.
    """
    path = getattr(settings, "cookies_file", None)
    if path and Path(path).is_file():
        _sweep_cookie_copies()
        copy = Path(tempfile.gettempdir()) / f"sgh-cookies-{os.getpid()}-{uuid4().hex}.txt"
        try:
            shutil.copyfile(path, copy)
        except OSError:
            # Копия не удалась — лучше отдать оригинал, чем остаться без кук.
            return ["--cookies", str(path)]
        return ["--cookies", str(copy)]
    if settings.cookies_from_browser:
        return ["--cookies-from-browser", settings.cookies_from_browser]
    return []


def _common_args(url: str | None = None) -> list[str]:
    """Общие флаги, зависящие от настроек (куки, прокси, Referer)."""
    settings = config.load().download
    args: list[str] = []
    if settings.proxy_enabled and settings.proxy:
        args += ["--proxy", settings.proxy]
    else:
        # Без прокси идём строго напрямую и только по IPv4.
        #
        # Обходы блокировок вроде Zapret и GoodbyeDPI перехватывают трафик
        # на уровне пакетов и умеют только IPv4. Если googlevideo.com
        # отвечает по IPv6, обход к нему не применяется: страница YouTube
        # открывается, а сам видеофайл виснет на «Read timed out».
        #
        # Пустой --proxy заставляет yt-dlp игнорировать системный прокси,
        # который иначе может увести трафик мимо обхода.
        args += ["--proxy", "", "--force-ipv4"]
    args += _cookie_args(settings)
    if url:
        referer = referer_for(url)
        if referer:
            args += ["--referer", referer]
        # Возрастные ролики YouTube отдаёт не всякому своему плееру: обычные
        # отвечают «UNPLAYABLE», и загрузка падала на «Sorry, this content is
        # age-restricted» даже при исправном входе. Единственный, кто их
        # отдаёт, — мобильный. Ставим его запасным: на обычных роликах ничего
        # не меняется (проверено, те же 720p AV1), а возрастные начинают
        # скачиваться — правда, только в 360p, больше YouTube ему не даёт.
        if looks_like_video(url) and "youtu" in host_of(url):
            args += ["--extractor-args", "youtube:player_client=default,mweb"]
    return args


def _mark(seconds: float | None, fallback: str) -> str:
    """Время для имени файла: 95.5 -> «1-35»."""
    if seconds is None:
        return fallback
    total = int(round(seconds))
    return f"{total // 60}-{total % 60:02d}"


#: Приписка к имени файла у выбранного руками кодека видео.
_CODEC_MARKS = {"h264": "H.264", "vp9": "VP9", "av1": "AV1"}


def codec_template(template: str, video_codec: str) -> str:
    """Дописывает в шаблон имени выбранный кодек видео.

    Иначе один ролик в «Лучшем» и в H.264 метил в один файл: yt-dlp считал
    второй уже скачанным и не качал ничего, а если первый был открыт в
    программе — падал на «Отказано в доступе», пытаясь его заменить. С
    припиской рядом лежат оба варианта. «Лучший» остаётся без приписки.
    """
    mark = _CODEC_MARKS.get(video_codec)
    if not mark:
        return template
    tail = ".%(ext)s"
    if template.endswith(tail):
        return template[: -len(tail)] + f" ({mark})" + tail
    return template + f" ({mark})"


def section_template(template: str, start: float | None, end: float | None) -> str:
    """Дописывает в шаблон имени границы отрезка.

    Без этого два куска одного ролика метят в один и тот же файл: yt-dlp
    видит, что он уже скачан, и молча ничего не делает. Человек при этом
    уверен, что качает второй фрагмент.
    """
    mark = f" [{_mark(start, '0-00')}..{_mark(end, 'конец')}]"
    tail = ".%(ext)s"
    if template.endswith(tail):
        return template[: -len(tail)] + mark + tail
    return template + mark


def _name_template(template: str, mode: str, video_codec: str) -> str:
    """Шаблон имени с припиской кодека — только у видео (`codec_template`)."""
    return codec_template(template, video_codec) if mode == "video" else template


#: Под каким кодом сайты кладут субтитры языка, кроме него самого: у
#: английского бывают американские и британские, у португальского —
#: бразильские, у русского — ru-RU. Переводы YouTube («ru-en» — русские из
#: английских) сюда не попадают.
_SUB_VARIANTS = {
    "ru": ["ru", "ru-RU"],
    "en": ["en", "en-US", "en-GB"],
    "pt": ["pt", "pt-BR", "pt-PT"],
    "es": ["es", "es-419", "es-ES"],
    "zh": ["zh", "zh-Hans", "zh-Hant", "zh-CN", "zh-TW"],
}

_SUB_LANG_GENITIVE = {
    "ru": "русских",
    "en": "английских",
    "ja": "японских",
    "uk": "украинских",
    "de": "немецких",
    "fr": "французских",
    "es": "испанских",
    "it": "итальянских",
    "pt": "португальских",
    "ko": "корейских",
    "zh": "китайских",
}


def missing_subtitles_message(language: str) -> str:
    """Понятное сообщение, когда нужных субтитров у ролика не оказалось."""
    if not language or language == "all":
        return "У видео не было субтитров"
    adj = _SUB_LANG_GENITIVE.get(language.lower())
    if adj:
        return f"У видео не было {adj} субтитров"
    return f"У видео не было субтитров «{language}»"


def _is_translated_caption(formats: Any) -> bool:
    """Переведённые на лету субтитры (YouTube tlang=...) — их не качаем."""
    if not isinstance(formats, list) or not formats:
        return True
    for fmt in formats:
        if not isinstance(fmt, dict):
            continue
        url = fmt.get("url")
        if isinstance(url, str) and url:
            if "tlang" not in parse_qs(urlparse(url).query):
                return False
    return True


def _native_auto_sub_langs(info: dict[str, Any], subtitles: str) -> list[str]:
    """Коды родных (без tlang=) автосубтитров из info.json, если ручных нет."""
    manual = info.get("subtitles") or {}
    auto = info.get("automatic_captions") or {}
    if not isinstance(auto, dict) or not auto:
        return []
    manual_keys = {k.lower() for k in manual.keys()} if isinstance(manual, dict) else set()
    auto_lower = {k.lower(): k for k in auto.keys()}

    def is_native(key: str) -> bool:
        return key in auto and not _is_translated_caption(auto.get(key))

    if subtitles == "all":
        native = [k for k in auto if is_native(k)]
        picked: list[str] = []
        seen_bases: set[str] = set()
        for key in sorted(native, key=lambda k: (0 if k.lower().endswith("-orig") else 1, k)):
            base = key[:-5].lower() if key.lower().endswith("-orig") else key.lower()
            if base in manual_keys or base in seen_bases:
                continue
            seen_bases.add(base)
            picked.append(key)
        return picked

    wanted = _SUB_VARIANTS.get(subtitles, [subtitles])
    if any(code.lower() in manual_keys for code in wanted):
        return []
    for code in wanted:
        orig_key = auto_lower.get(f"{code.lower()}-orig")
        if orig_key and is_native(orig_key):
            return [orig_key]
    for code in wanted:
        exact_key = auto_lower.get(code.lower())
        if exact_key and is_native(exact_key):
            return [exact_key]
    return []


def _with_tracks(
    args: list[str], audio_language: str, subtitles: str, as_file: bool, embed: bool,
) -> list[str]:
    """Язык звуковой дорожки и готовые (ручные) субтитры к ролику.

    Язык — предпочтение, а не требование: выбор дорожек дописывается вперёд
    с ``[language^=xx]``, а прежний остаётся запасным — нет у ролика такой
    озвучки, скачается как обычно. Проверено на ролике с двадцатью
    озвучками: «ru» — русская, «ja» — японская, без языка — оригинал.

    Субтитры — только готовые выбранного языка (с областью: «en-US»,
    «pt-BR»). Автоматические субтитры в основной запуск не включаем,
    чтобы yt-dlp не дёргал автоперевод YouTube (``tlang=...``, ошибка 429):
    родные автосубтитры без перевода докачиваются вторым шагом по
    ``info.json``, если ручных не нашлось.
    """
    args = list(args)
    if audio_language and "-f" in args:
        index = args.index("-f") + 1
        selector = args[index]
        wanted = f"[language^={audio_language}]"
        preferred = (
            selector.replace("+ba", f"+ba{wanted}")
            if "+ba" in selector
            else f"ba{wanted}" if selector.startswith("bestaudio") else ""
        )
        if preferred:
            args[index] = f"{preferred}/{selector}"
    if subtitles and (as_file or embed):
        sub_langs = "all" if subtitles == "all" else ",".join(_SUB_VARIANTS.get(subtitles, [subtitles]))
        args += [
            "--write-subs",
            # Коды — списком, а не шаблоном: yt-dlp сравнивает без учёта
            # регистра, и «ru-[A-Z]…» ловил и переводы «ru-ar».
            "--sub-langs", sub_langs,
            # Рядом — обычным .srt: его открывает любой плеер и монтажная
            # программа, в отличие от .vtt и .json3, которые отдаёт сайт.
            "--convert-subs", "srt",
        ]
        # Вшивает программа сама (`_finish_subtitles`): yt-dlp не подрезает
        # субтитры под скачанный отрезок — в куске с 1:00 шли реплики с
        # начала ролика, — а вшитый файл и рядом оставлял.
    return args


def _output_template(
    template: str, mode: str, video_codec: str,
    section: tuple[float | None, float | None] | None,
) -> str:
    """Шаблон имени выходного файла для основного и дополнительного запусков yt-dlp."""
    base = _name_template(template, mode, video_codec)
    return section_template(base, *section) if section else base


def build_ytdlp_args(
    url: str,
    output_dir: Path,
    *,
    mode: str,
    max_height: int,
    audio_format: str,
    print_file: Path,
    section: tuple[float | None, float | None] | None = None,
    container: str | None = None,
    video_codec: str = "any",
    audio_codec: str = "any",
    audio_quality: int = 0,
    audio_language: str = "",
    subtitles: str = "",
    subtitles_file: bool = True,
    subtitles_embed: bool = False,
    info_dir: Path | None = None,
) -> list[str]:
    """Аргументы yt-dlp для одной ссылки.

    ``mode`` ``thumbnail`` — только превью ролика, без самого ролика.
    """
    settings = config.load().download
    if container is None:
        container = "mp4" if settings.force_mp4 else "auto"
    template = _output_template(settings.filename_template, mode, video_codec, section)
    args = [
        binaries.require("yt-dlp"),
        "--newline",
        "--no-color",
        "--progress",
        "--progress-template", _PROGRESS_TEMPLATE,
        "--no-warnings",
        "--ignore-config",
        # Windows не любит длинные имена и запрещённые символы.
        "--windows-filenames",
        # Время файла — момент скачивания, а не дата публикации ролика:
        # иначе в папке, отсортированной по времени, его не найти.
        "--no-mtime",
        "--trim-filenames", "180",
        # Фильтры провайдеров чаще не блокируют наглухо, а «подвешивают»
        # соединение: одна попытка из нескольких проходит. Поэтому лучше
        # быстро сдаваться и пробовать снова, чем ждать по 20 секунд:
        # раньше пять попыток съедали полторы минуты, теперь за то же время
        # их будет вдвое больше.
        "--socket-timeout", "8",
        "--retries", "10",
        "--fragment-retries", "15",
        # Фильтры провайдеров душат именно длинные соединения: файл начинает
        # качаться и замирает. Отдельный запрос на каждые 10 МБ переживает
        # это лучше — оборвался кусок, повторяется только он.
        "--http-chunk-size", "10M",
        "--concurrent-fragments", "4",
        "-P", str(output_dir),
        "-o", template,
        # Итоговые пути пишем в отдельный файл, чтобы не мешать их с прогрессом.
        "--print-to-file", "after_move:filepath", str(print_file),
        "--no-simulate",
    ]
    if info_dir is not None:
        args += ["-P", f"infojson:{info_dir}", "--write-info-json"]
    args += _common_args(url)

    if section:
        start, end = section
        # yt-dlp скачает только нужный кусок, а не весь файл. Ключевые кадры
        # на границах нужны, чтобы срез не начинался с рассыпающейся картинки.
        left = f"{start:.3f}" if start is not None else "0"
        right = f"{end:.3f}" if end is not None else "inf"
        args += ["--download-sections", f"*{left}-{right}", "--force-keyframes-at-cuts"]

    if settings.download_playlists:
        args += ["--yes-playlist"]
        if settings.playlist_limit:
            args += ["--playlist-items", f"1:{settings.playlist_limit}"]
    else:
        args += ["--no-playlist"]

    if mode == "thumbnail":
        # Превью ролика вместо ролика: «Картинки» по ссылке на видео.
        args += ["--skip-download", "--write-thumbnail"]
    elif mode == "subtitles":
        # Только субтитры, без ролика: режим «Сабы».
        args += ["--skip-download"]
    elif mode == "audio":
        args += ["-f", "bestaudio/best", "-x"]
        if audio_format != "best":
            args += ["--audio-format", audio_format]
        # Битрейт действует, только когда звук перекодируется в выбранный
        # формат; «как у сайта» берёт звук как есть.
        args += ["--audio-quality", f"{audio_quality}K" if audio_quality else "0"]
        if settings.embed_metadata:
            args += ["--embed-metadata", "--embed-thumbnail"]
    else:
        height_filter = f"[height<={max_height}]" if max_height else ""
        # Кодеки — предпочтение, а не требование: если у ролика такого нет,
        # скачается лучшее, что есть. Кодек видео важнее разрешения: «H.264»
        # значит H.264, даже если в AV1 у сайта есть кадр крупнее (у YouTube
        # H.264 бывает только до 1080p).
        order = []
        if video_codec != "any":
            # «vcodec:X» у yt-dlp — лучший кодек не лучше X: при «vp9» AV1
            # уступает VP9, а H.264 остаётся запасным.
            order.append(f"vcodec:{ {'h264': 'h264', 'vp9': 'vp9'}.get(video_codec, 'av01') }")
        if audio_codec != "any":
            order.append(f"acodec:{audio_codec}")
        if order:
            args += ["-S", ",".join([*order, "res"])]
        if container == "mp4":
            # Дорожки, которые штатно живут в MP4 (H.264/AV1 + AAC), — гарантия
            # того, что файл откроется во встроенном плеере со звуком. Звук
            # выбран руками — берём его, куда бы сайт его ни положил.
            audio = "ba" if audio_codec != "any" else "ba[ext=m4a]"
            selector = (
                f"bv*[ext=mp4]{height_filter}+{audio}/"
                f"bv*{height_filter}+ba/b{height_filter}/b"
            )
            args += ["-f", selector, "--merge-output-format", "mp4"]
            # Если исходник всё же оказался в другом контейнере — переупакуем
            # без перекодирования.
            args += ["--remux-video", "mp4"]
        elif container == "mkv":
            selector = f"bv*{height_filter}+ba/b{height_filter}/b"
            args += ["-f", selector, "--merge-output-format", "mkv", "--remux-video", "mkv"]
        elif container == "webm":
            # В WebM кладутся только VP9/AV1 с Opus. Нет таких дорожек —
            # файл соберётся в MKV, чем падать.
            selector = (
                f"bv*[ext=webm]{height_filter}+ba[ext=webm]/"
                f"bv*{height_filter}+ba/b{height_filter}/b"
            )
            args += ["-f", selector, "--merge-output-format", "webm/mkv"]
        else:
            selector = f"bv*{height_filter}+ba/b{height_filter}/b"
            args += ["-f", selector]
        if settings.embed_metadata:
            args += ["--embed-metadata"]

    if mode != "thumbnail":
        args = _with_tracks(args, audio_language, subtitles, subtitles_file, subtitles_embed)
    args.append(url)
    return args


def _readable_args(args: list[str]) -> str:
    """Строка запуска для журнала: без пути к самому загрузчику и без плюмбинга.

    Служебные ключи (шаблон прогресса, временный файл с путями) занимают
    полстроки и человеку ничего не говорят, поэтому их прячем. Всё, что
    влияет на результат — сеть, куки, формат, отрезок — остаётся.
    """
    # Ключ -> сколько значений за ним съесть.
    hidden = {
        "--progress-template": 1, "-P": 1, "-o": 1, "--trim-filenames": 1,
        "--print-to-file": 2, "--write-info-json": 0,
    }
    parts: list[str] = []
    skip = 0
    for item in args[1:]:
        if skip:
            skip -= 1
            continue
        if item in hidden:
            skip = hidden[item]
            continue
        parts.append(f'"{item}"' if " " in item else item or '""')
    return " ".join(parts)


#: Куда yt-dlp начал писать: «[download] Destination: путь», «[ExtractAudio]
#: Destination: путь», «[Merger] Merging formats into "путь"».
_WRITING = re.compile(r'(?:Destination: (.+)$|Merging formats into "(.+)"$)')


def _note_writing(ctx: JobContext, line: str) -> None:
    """Отмечает файл, который загрузчик начал писать, — его уберут при отмене.

    Уже скачанный раньше файл сюда не попадает: о нём yt-dlp пишет «has
    already been downloaded», а не «Destination».
    """
    found = _WRITING.search(line)
    if not found:
        return
    path = Path(found.group(1) or found.group(2))
    ctx.partial(path)
    if found.group(2):
        # Склейка пишет сперва «имя.temp.mp4» и только потом переименовывает.
        ctx.partial(path.with_name(f"{path.stem}.temp{path.suffix}"))


def _matches_sub_language(video_stem: str, sub: Path, language: str) -> bool:
    """Подходит ли найденный рядом .srt под выбранный язык субтитров."""
    if language == "all":
        return True
    prefix = f"{video_stem}."
    if not sub.name.startswith(prefix) or sub.suffix.lower() != ".srt":
        return False
    lang_part = sub.name[len(prefix) : -4].lower()
    variants = [c.lower() for c in _SUB_VARIANTS.get(language, [language])]
    allowed = set(variants) | {f"{c}-orig" for c in variants}
    return lang_part in allowed


async def _download_native_auto_subs(
    ctx: JobContext,
    info_dir: Path,
    output_dir: Path,
    *,
    template: str,
    subtitles: str,
    url: str,
) -> tuple[list[Path], list[str]]:
    """Докачивает родные (без автоперевода tlang=) автосубтитры по сохранённому info.json."""
    added: list[Path] = []
    errors: list[str] = []
    common = _common_args(url)
    for info_file in sorted(info_dir.glob("*.info.json")):
        try:
            info = json.loads(info_file.read_text("utf-8", errors="replace"))
        except (OSError, ValueError):
            continue
        if not isinstance(info, dict):
            continue
        if info.get("_type") == "playlist" or "entries" in info:
            continue
        native_langs = _native_auto_sub_langs(info, subtitles)
        if not native_langs:
            continue

        before = await asyncio.to_thread(_subs_mtimes, output_dir)
        args = [
            binaries.require("yt-dlp"),
            "--newline",
            "--no-color",
            "--no-warnings",
            "--ignore-config",
            "--windows-filenames",
            "--no-mtime",
            "--trim-filenames", "180",
            "--socket-timeout", "8",
            "--retries", "10",
            "--fragment-retries", "15",
            "-P", str(output_dir),
            "-o", template,
            "--no-simulate",
            *common,
            "--load-info-json", str(info_file),
            "--skip-download",
            "--write-auto-subs",
            "--sub-langs", ",".join(native_langs),
            "--convert-subs", "srt",
        ]
        ctx.log("$ yt-dlp " + _readable_args(args))
        process = await asyncio.create_subprocess_exec(
            *args,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            creationflags=binaries.CREATE_NO_WINDOW,
            env=binaries.subprocess_env(),
        )
        ctx.track(process)

        async def read_out() -> None:
            assert process.stdout is not None
            async for raw in process.stdout:
                line = raw.decode("utf-8", "replace").rstrip()
                if line and not line.startswith(_MARK):
                    _note_writing(ctx, line)
                    ctx.log(line)

        async def read_err() -> None:
            assert process.stderr is not None
            async for raw in process.stderr:
                line = raw.decode("utf-8", "replace").rstrip()
                if line:
                    errors.append(line)
                    ctx.log(line)

        try:
            await asyncio.gather(read_out(), read_err())
            await process.wait()
        finally:
            ctx.untrack(process)

        after = await asyncio.to_thread(_subs_mtimes, output_dir)
        for sub in sorted(p for p, m in after.items() if before.get(p) != m):
            if sub.name.lower().endswith("-orig.srt"):
                renamed = sub.with_name(sub.name[:-9] + ".srt")
                try:
                    sub.replace(renamed)
                    sub = renamed
                except OSError:
                    pass
            added.append(sub)
    return added, errors


async def run_ytdlp(
    ctx: JobContext,
    url: str,
    output_dir: Path,
    *,
    mode: str = "video",
    max_height: int = 0,
    audio_format: str = "opus",
    section: tuple[float | None, float | None] | None = None,
    container: str | None = None,
    video_codec: str = "any",
    audio_codec: str = "any",
    audio_quality: int = 0,
    audio_language: str = "",
    subtitles: str = "",
    subtitles_file: bool = True,
    subtitles_embed: bool = False,
) -> list[Path]:
    """Скачивает ссылку через yt-dlp, отдавая прогресс в задачу."""
    output_dir.mkdir(parents=True, exist_ok=True)
    # Превью yt-dlp в список готовых файлов не пишет — находим их по папке.
    # Только верхний уровень: превью ложится рядом с роликом, а обходить всё
    # «Скачанное» ради него незачем.
    pictures = mode == "thumbnail"
    only_subs = mode == "subtitles"
    want_subs = bool(subtitles and (subtitles_file or subtitles_embed) and not pictures)
    before = (
        await asyncio.to_thread(_pictures_in, output_dir)
        if pictures
        else set()
    )
    before_subs = (
        await asyncio.to_thread(_subs_mtimes, output_dir)
        if only_subs
        else {}
    )
    handle, tmp_name = tempfile.mkstemp(suffix=".txt", prefix="sgh-dl-")
    os.close(handle)
    print_file = Path(tmp_name)
    info_dir = Path(tempfile.mkdtemp(prefix="sgh-info-")) if want_subs else None
    settings = config.load().download
    template = _output_template(settings.filename_template, mode, video_codec, section)

    try:
        args = build_ytdlp_args(
            url, output_dir,
            mode=mode, max_height=max_height,
            audio_format=audio_format, print_file=print_file,
            section=section, container=container, video_codec=video_codec,
            audio_codec=audio_codec, audio_quality=audio_quality,
            audio_language=audio_language, subtitles=subtitles,
            subtitles_file=subtitles_file, subtitles_embed=subtitles_embed,
            info_dir=info_dir,
        )
        # Пишем команду целиком, а не только ссылку: когда что-то не качается,
        # первый вопрос — с какими флагами запустился загрузчик. Без этой строки
        # по журналу нельзя отличить старую версию программы от новой.
        ctx.log("$ yt-dlp " + _readable_args(args))

        process = await asyncio.create_subprocess_exec(
            *args,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            creationflags=binaries.CREATE_NO_WINDOW,
            env=binaries.subprocess_env(),
        )
        ctx.track(process)

        async def read_stdout() -> None:
            assert process.stdout is not None
            async for raw in process.stdout:
                line = raw.decode("utf-8", "replace").rstrip()
                if not line:
                    continue
                if line.startswith(_MARK):
                    _handle_progress(ctx, line[len(_MARK):])
                else:
                    _note_writing(ctx, line)
                    ctx.log(line)

        errors: list[str] = []

        async def read_stderr() -> None:
            assert process.stderr is not None
            async for raw in process.stderr:
                line = raw.decode("utf-8", "replace").rstrip()
                if line:
                    errors.append(line)
                    ctx.log(line)

        try:
            await asyncio.gather(read_stdout(), read_stderr())
            code = await process.wait()
        finally:
            ctx.untrack(process)

        files: list[Path] = []
        try:
            for line in print_file.read_text("utf-8", errors="replace").splitlines():
                candidate = Path(line.strip())
                if line.strip() and candidate.exists():
                    files.append(candidate)
        except OSError:
            pass
        finally:
            print_file.unlink(missing_ok=True)
        if pictures:
            fresh = await asyncio.to_thread(_pictures_in, output_dir)
            files += sorted(fresh - before - set(files))

        if code != 0 and not files:
            tail = "\n".join(errors[-4:]) or f"yt-dlp завершился с кодом {code}"
            raise failure(tail)

        auto_subs: list[Path] = []
        auto_errors: list[str] = []
        if want_subs and info_dir is not None:
            auto_subs, auto_errors = await _download_native_auto_subs(
                ctx, info_dir, output_dir,
                template=template, subtitles=subtitles, url=url,
            )

        if only_subs:
            fresh_subs = await asyncio.to_thread(_subs_mtimes, output_dir)
            changed = {p for p, m in fresh_subs.items() if before_subs.get(p) != m}
            new_subs = sorted((changed - set(files)) | {p for p in auto_subs if p.exists()})
            if section:
                start, end = section
                for sub in new_subs:
                    text = sub.read_text("utf-8", errors="replace")
                    sub.write_text(_shift_srt(text, start or 0.0, end), "utf-8")
            files += new_subs
            if not files:
                if auto_errors:
                    raise failure("\n".join(auto_errors[-4:]))
                raise failure(missing_subtitles_message(subtitles))

        if want_subs and files and not only_subs:
            await _finish_subtitles(ctx, files, subtitles, section, subtitles_file, subtitles_embed)
        return files
    finally:
        print_file.unlink(missing_ok=True)
        if info_dir is not None:
            shutil.rmtree(info_dir, ignore_errors=True)


_SRT_TIME = re.compile(r"(\d+):(\d\d):(\d\d)[,.](\d{3})")


def _srt_seconds(text: str) -> float:
    found = _SRT_TIME.match(text.strip())
    if not found:
        return 0.0
    hours, minutes, seconds, millis = (int(part) for part in found.groups())
    return hours * 3600 + minutes * 60 + seconds + millis / 1000


def _srt_stamp(value: float) -> str:
    millis = max(0, round(value * 1000))
    return (
        f"{millis // 3600000:02d}:{millis // 60000 % 60:02d}:"
        f"{millis // 1000 % 60:02d},{millis % 1000:03d}"
    )


def _shift_srt(text: str, start: float, end: float | None) -> str:
    """Субтитры под скачанный отрезок: время от его начала, лишнее — прочь."""
    kept: list[str] = []
    for block in re.split(r"\r?\n\s*\r?\n", text.strip()):
        lines = block.splitlines()
        timing = next((index for index, line in enumerate(lines) if "-->" in line), None)
        if timing is None:
            continue
        begin_text, finish_text = lines[timing].split("-->", 1)
        begin, finish = _srt_seconds(begin_text), _srt_seconds(finish_text)
        if finish <= start or (end is not None and begin >= end):
            continue
        begin = max(begin, start) - start
        finish = (min(finish, end) if end is not None else finish) - start
        body = "\n".join(lines[timing + 1:])
        kept.append(f"{len(kept) + 1}\n{_srt_stamp(begin)} --> {_srt_stamp(finish)}\n{body}")
    return "\n\n".join(kept) + "\n"


async def _finish_subtitles(
    ctx: JobContext, files: list[Path], language: str,
    section: tuple[float | None, float | None] | None, keep_file: bool, embed: bool,
) -> None:
    """Субтитры после загрузки: под отрезок, внутрь ролика, лишнее — прочь.

    yt-dlp кладёт рядом «Имя.ru.srt» на весь ролик. Скачан отрезок — время
    сдвигаем к его началу и выбрасываем реплики вне него. «Вшить» — дорожкой
    внутри того же файла (в MP4 — mov_text, в MKV — как есть, в WebM —
    WebVTT), без перекодирования. Файл рядом не просили — убираем.
    """
    import glob

    from .encode import _language

    for video in [path for path in files if path.suffix.lower() in {".mp4", ".mkv", ".webm", ".mov"}]:
        subs = [
            sub
            for sub in sorted(video.parent.glob(f"{glob.escape(video.stem)}.*.srt"))
            if _matches_sub_language(video.stem, sub, language)
        ]
        if not subs:
            msg = missing_subtitles_message(language)
            ctx.log(f"{msg} — ролик скачан без субтитров")
            ctx.meta(subtitlesMissing=msg)
            continue
        if section:
            start, end = section
            for sub in subs:
                text = sub.read_text("utf-8", errors="replace")
                sub.write_text(_shift_srt(text, start or 0.0, end), "utf-8")
        if embed:
            codec = {".mp4": "mov_text", ".mov": "mov_text", ".webm": "webvtt"}.get(video.suffix.lower(), "srt")
            temp = video.with_name(f"{video.stem}.subs{video.suffix}")
            args = [binaries.ffmpeg(), "-hide_banner", "-v", "error", "-y", "-i", str(video)]
            for sub in subs:
                args += ["-i", str(sub)]
            # Служебные дорожки данных (главы в MP4) не переносим: ffmpeg
            # перекладывает их битыми и ругается при каждом чтении файла.
            args += ["-map", "0", "-map", "-0:d?"]
            for index in range(len(subs)):
                args += ["-map", f"{index + 1}:0"]
            args += ["-c", "copy", "-c:s", codec]
            for index, sub in enumerate(subs):
                code = sub.suffixes[-2].lstrip(".") if len(sub.suffixes) >= 2 else language
                args += [f"-metadata:s:s:{index}", f"language={_language(code.split('-')[0])}"]
            args.append(str(temp))
            process = await asyncio.create_subprocess_exec(
                *args, stdout=asyncio.subprocess.DEVNULL, stderr=asyncio.subprocess.PIPE,
                creationflags=binaries.CREATE_NO_WINDOW, env=binaries.subprocess_env(),
            )
            _, err = await process.communicate()
            if process.returncode == 0 and temp.exists():
                temp.replace(video)
                ctx.log("Субтитры вшиты в ролик")
            else:
                temp.unlink(missing_ok=True)
                ctx.log("Вшить субтитры не вышло: " + err.decode("utf-8", "replace").strip()[-300:])
        if not keep_file:
            for sub in subs:
                sub.unlink(missing_ok=True)


class ExplainedFailure(RuntimeError):
    """Ошибка загрузчика с объяснением отдельно от его вывода.

    Склеенные в одну строку, они показывались одинаково — мелким красным
    моноширинным, и объяснение тонуло в английском выводе. Очередь кладёт
    ``hint`` в своё поле (`job.hint`), а сам текст ошибки остаётся выводом
    загрузчика: по нему же другие места узнают, что случилось.
    """

    def __init__(self, raw: str, hint: str) -> None:
        super().__init__(raw)
        self.hint = hint


def failure(text: str) -> RuntimeError:
    """Ошибка для очереди: с объяснением, если оно нашлось."""
    explained = explain_failure(text)
    # Каждое объяснение — это «что случилось и что делать» плюс сам вывод.
    if explained != text and explained.endswith(text):
        return ExplainedFailure(text, explained[: -len(text)].strip())
    return RuntimeError(text)


def explain_failure(text: str) -> str:
    """Переводит типовые ошибки загрузчиков на человеческий язык.

    Пользователю без разбора в сетях строка вида «HTTPSConnectionPool(...):
    Read timed out» ничего не говорит и выглядит как поломка программы.
    Чаще всего это провайдер: сам сайт отвечает, а сервер с видеофайлами
    недоступен.
    """
    low = text.lower()

    if any(mark in low for mark in _DNS_MARKS):
        return (
            "Компьютер не смог узнать адрес сайта — программа до него даже не "
            "достучалась.\n\n"
            "Если в браузере сайт при этом открывается, дело почти наверняка в "
            "DNS — «справочной», где компьютер узнаёт адреса сайтов. Браузеры "
            "ходят в свою, защищённую, а остальные программы спрашивают Windows, "
            "и ей провайдер адрес не выдаёт. Обходы блокировок вроде Zapret "
            "здесь не помогают: до соединения дело не доходит.\n\n"
            "Что делать:\n"
            "  1. Включите защищённый DNS в самой Windows: «Параметры» → «Сеть и "
            "Интернет» → ваше подключение (Ethernet или Wi-Fi) → «Назначение "
            "DNS-сервера» → «Изменить» → «Вручную» → включите IPv4, впишите "
            "1.1.1.1 и дополнительный 8.8.8.8, а в «DNS через HTTPS» выберите "
            "«Вкл. (автоматический шаблон)». В Windows 10 этого пункта нет — "
            "хватит самих адресов.\n"
            "  2. Если VPN работает только в браузере или в режиме прокси, "
            "включите в нём режим для всего компьютера — или впишите его адрес: "
            + _SETTINGS_PLACE + " → «Качать через прокси».\n"
            "  3. Проверьте, что интернет вообще есть.\n\n"
            + text
        )

    blocked_host = any(
        host in low for host in ("googlevideo.com", "ytimg.com", "youtube.com")
    )
    if blocked_host and is_network_failure(text):
        return (
            "YouTube не отдаёт сам видеофайл: сайт отвечает, а сервер с видео — нет.\n"
            "Это блокировка у провайдера, и программа обойти её не может.\n\n"
            "Что делать:\n"
            "  1. Включить VPN — помогает всегда.\n"
            "  2. Либо прописать прокси в настройках программы.\n"
            "  3. Если пользуетесь Zapret или GoodbyeDPI — попробуйте у них "
            "другую стратегию обхода: часть роликов проходит не при всякой.\n\n"
            "На другие сайты это не влияет: VK, Rutube и остальные качаются "
            "как обычно.\n\n"
            + text
        )

    if "not a bot" in low or "confirm you" in low or "login_required" in low:
        settings = config.load().download
        подключены = bool(settings.cookies_file) or bool(settings.cookies_from_browser)
        if подключены:
            return (
                "YouTube не признал вход: куки программе переданы, но по ним он "
                "видит гостя, а не вошедшего человека.\n\n"
                "Скорее всего они просто устарели. Сайт отзывает вход когда "
                "захочет, и срок, записанный в самом файле, об этом ничего не "
                "говорит: там может значиться ещё год.\n\n"
                "Что делать:\n"
                "  1. Откройте youtube.com и убедитесь, что вошли в аккаунт "
                "(вверху справа ваш значок, а не кнопка «Войти»).\n"
                "  2. Прямо на этой странице выгрузите куки расширением — "
                "именно на ней, а не на google.com: YouTube смотрит на свою "
                "собственную метку входа.\n"
                "  3. Загрузите файл заново в настройках программы и нажмите "
                "там «Проверить» — программа спросит у YouTube сама.\n\n"
                "Если не помогло, выгрузите куки из приватного окна: обычная "
                "вкладка иногда обновляет вход, и файл устаревает сразу после "
                "сохранения.\n\n"
                + text
            )
        return (
            "YouTube просит подтвердить, что скачивает человек, а не программа.\n"
            "Пока он этого не увидит, ролик не отдаст.\n\n"
            "Что делать:\n"
            "  1. Откройте youtube.com в браузере и войдите в свой аккаунт.\n"
            "  2. Выгрузите куки расширением прямо с этой страницы и загрузите "
            "файл: " + _SETTINGS_PLACE + ".\n"
            "  3. Повторите загрузку.\n\n"
            + text
        )

    if "age-restricted" in low or "age restricted" in low:
        settings = config.load().download
        подключены = bool(settings.cookies_file) or bool(settings.cookies_from_browser)
        если_нет = (
            "Что делать: подключите куки — " + _SETTINGS_PLACE + ". Без входа "
            "возрастное не скачивается вовсе.\n\n"
        )
        если_есть = (
            "Вход у программы есть, но YouTube отдаёт такие ролики только "
            "одному своему плееру, и тот ограничен качеством: обычно это "
            "360p. Выше взять неоткуда — это ограничение самого YouTube, а не "
            "программы.\n\n"
            "Если и 360p не вышло, проверьте вход: " + _SETTINGS_PLACE + " → "
            "«Проверить». Возрастное отдают только тем, кто вошёл, "
            "и у кого в аккаунте подтверждён возраст.\n\n"
        )
        return (
            "Ролик с возрастным ограничением.\n\n"
            + (если_есть if подключены else если_нет)
            + text
        )

    if "login" in low or "войдите" in low or "authentication" in low:
        return (
            "Сайт отдаёт этот пост только тем, кто вошёл в аккаунт.\n\n"
            "Что делать:\n"
            "  1. Откройте сайт в Firefox и войдите в свой аккаунт.\n"
            "  2. Включите куки из Firefox: " + _SETTINGS_PLACE + " → «Firefox».\n"
            "  3. Повторите загрузку — программа возьмёт вход из браузера.\n\n"
            "Так работают Instagram, закрытые и возрастные посты.\n\n"
            + text
        )

    if "unsupported url" in low and "gallery-dl" in low:
        import re

        found = re.search(r"https?://\S+?(?=['\"\s]|$)", text)
        if found and looks_like_video(found.group(0)):
            return (
                "Это ссылка на видео, а не на пост с картинками.\n"
                "Выберите вверху «Видео», а не «Пикчи», и попробуйте снова.\n\n"
                + text
            )
        return (
            "Этот сайт программа разбирать не умеет, и главной картинки на "
            "странице не нашлось.\n\n"
            "Что делать: откройте картинку на сайте, нажмите по ней правой "
            "кнопкой → «Копировать адрес изображения» и вставьте эту ссылку.\n\n"
            + text
        )

    if "unable to obtain file audio codec" in low:
        return (
            "В скачанном файле нет звука — вытащить его не из чего. Скорее "
            "всего, по ссылке картинка или видео без звуковой дорожки.\n\n"
            + text
        )

    if "requested format is not available" in low:
        mismatch = binaries.ejs_mismatch()
        if mismatch:
            installed, required, _ = mismatch
            return (
                f"Компонент YouTube (yt-dlp-ejs: {installed or 'нет'}) не подходит "
                f"к текущей версии yt-dlp (нужен {required}), поэтому сайт не отдал "
                "ни одной дорожки видео.\n\n"
                "Что делать:\n"
                "  1. Обновите yt-dlp: «Настройки» → вкладка «Скачивание» → "
                "раздел «Инструменты» → «Обновить».\n"
                "  2. Либо перезапустите программу — она доустановит этот компонент сама.\n\n"
                + text
            )

    status = http_status(text)
    if status:
        return _explain_status(status, low) + text

    return text


#: Код ответа сайта в выводе загрузчиков. Пишут его по-разному:
#: «HTTP Error 403: Forbidden», «HttpError: '403 Blocked'», «status code 429»,
#: «404 Client Error: Not Found». Число без таких слов рядом не берём: в
#: ссылках и именах файлов цифр полно.
_STATUS_MARKS = (
    re.compile(r"http\s*error\W{0,4}([45]\d\d)\b", re.IGNORECASE),
    re.compile(r"status(?:\s*code)?\W{0,4}([45]\d\d)\b", re.IGNORECASE),
    re.compile(
        r"\b([45]\d\d)\W{0,3}(?:client error|server error|forbidden|blocked|unauthorized|"
        r"not found|gone|too many requests|bad gateway|service unavailable|gateway timeout|"
        r"internal server error)",
        re.IGNORECASE,
    ),
)


def http_status(text: str) -> int | None:
    """Код ответа сайта (4xx или 5xx), если он есть в тексте ошибки."""
    for pattern in _STATUS_MARKS:
        found = pattern.search(text)
        if found:
            return int(found.group(1))
    return None


def _explain_status(status: int, low: str) -> str:
    """Что значит код ответа сайта — одинаково для любого сайта."""
    settings = config.load().download
    with_cookies = bool(settings.cookies_file) or bool(settings.cookies_from_browser) or (
        "cookies from" in low
    )
    if status in (401, 403):
        blocked = "blocked" in low
        head = (
            f"Сайт отказал в доступе (ошибка {status}"
            + (", «Blocked»" if blocked else "")
            + ").\n\n"
        )
        if with_cookies:
            return (
                head
                + "Вход программе передан, но сайт всё равно не пускает. Так бывает, "
                "когда сайт не любит программы для скачивания или не доверяет "
                "вашей сети — например, VPN или общему адресу провайдера.\n\n"
                "Что делать:\n"
                "  1. Откройте ссылку в браузере: если и там просит войти или "
                "показывает ошибку — пост закрыт или удалён.\n"
                "  2. Если в браузере открывается — попробуйте с включённым VPN, "
                "а если он уже включён, то без него.\n"
                "  3. Обновите загрузчики: «Настройки» → вкладка «Скачивание» → "
                "раздел «Инструменты» → «Обновить».\n"
                "  4. Подождите час-другой: часть сайтов блокирует ненадолго.\n\n"
            )
        return (
            head
            + "Чаще всего сайт пускает только вошедших в аккаунт или не любит "
            "программы для скачивания.\n\n"
            "Что делать:\n"
            "  1. Откройте сайт в Firefox и войдите в свой аккаунт.\n"
            "  2. Включите куки из Firefox: " + _SETTINGS_PLACE + " → «Firefox».\n"
            "  3. Повторите загрузку.\n\n"
            "Если и со входом не пускает — попробуйте включить или выключить "
            "VPN: сайт может не доверять вашей сети.\n\n"
        )
    if status in (404, 410):
        return (
            f"Сайт не нашёл эту страницу (ошибка {status}).\n\n"
            "Пост или ролик удалён, скрыт автором или ссылка скопирована не "
            "целиком. Откройте её в браузере и проверьте.\n\n"
        )
    if status == 429:
        return (
            "Сайт просит не так часто (ошибка 429): программа сделала слишком "
            "много запросов подряд.\n\n"
            "Что делать: подождите 10–30 минут и повторите. Если качаете много "
            "сразу — по нескольку штук. Со входом в аккаунт (куки) такие "
            "ограничения обычно мягче.\n\n"
        )
    if status >= 500:
        return (
            f"Сбой на стороне сайта (ошибка {status}) — программа тут ни при "
            "чём.\n\nПовторите загрузку чуть позже.\n\n"
        )
    return f"Сайт ответил ошибкой {status}.\n\n"


#: Страница, по которой видно, признан ли вход. YouTube сам пишет в неё
#: «LOGGED_IN»: у вошедшего true, у гостя false.
_LOGIN_PROBE_URL = "https://www.youtube.com/"
_LOGIN_MARK = re.compile(r'"LOGGED_IN"\s*:\s*(true|false)')

#: Представляемся обычным браузером: без этого YouTube отдаёт урезанную
#: страницу, где метки входа может не быть вовсе.
_PROBE_HEADERS = {
    "User-Agent": (
        "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 "
        "(KHTML, like Gecko) Chrome/131.0 Safari/537.36"
    ),
    "Accept-Language": "ru,en;q=0.9",
}


def _ask_youtube(cookies_path: str) -> dict[str, str]:
    """Спрашивает у YouTube, вошли ли мы. Зовётся только из отдельного потока."""
    jar = http.cookiejar.MozillaCookieJar()
    try:
        # Срок, записанный в файле, намеренно игнорируем: он ничего не решает,
        # отзывает вход сам сайт. Пусть ответит он, а не арифметика.
        jar.load(cookies_path, ignore_discard=True, ignore_expires=True)
    except (OSError, http.cookiejar.LoadError):
        return {
            "state": "broken",
            "message": "Файл не читается как куки. Выгрузите его заново расширением.",
        }

    opener = urllib.request.build_opener(urllib.request.HTTPCookieProcessor(jar))
    try:
        with opener.open(
            urllib.request.Request(_LOGIN_PROBE_URL, headers=_PROBE_HEADERS), timeout=30
        ) as answer:
            page = answer.read(2_000_000).decode("utf-8", "replace")
    except UnicodeEncodeError:
        # В куках бывают только обычные латинские символы; всё прочее значит,
        # что файл не тот или испорчен при сохранении.
        return {
            "state": "broken",
            "message": (
                "В файле есть символы, которых в куках не бывает. "
                "Похоже, сохранилось что-то другое — выгрузите куки заново."
            ),
        }
    except Exception as exc:  # сеть бывает какой угодно
        return {
            "state": "network",
            "message": f"Не удалось достучаться до YouTube: {exc}",
        }

    found = _LOGIN_MARK.search(page)
    if not found:
        return {
            "state": "unknown",
            "message": "YouTube ответил, но понять по ответу, вошли ли мы, не вышло.",
        }
    if found.group(1) == "true":
        return {"state": "ok", "message": "YouTube видит вас вошедшим — куки рабочие"}
    return {
        "state": "rejected",
        "message": (
            "YouTube видит гостя. Чаще всего это значит, что куки устарели: "
            "сайт отзывает вход когда захочет, и срок, записанный в файле, "
            "об этом ничего не говорит. Выгрузите куки заново со страницы "
            "youtube.com, где вы вошли в аккаунт."
        ),
    }


async def _cookies_from_firefox() -> str | None:
    """Выкладывает куки Firefox во временный файл — проверять удобнее файл."""
    target = Path(tempfile.gettempdir()) / "sgh-cookies-check.txt"
    args = [
        binaries.require("yt-dlp"),
        "--cookies-from-browser", "firefox",
        "--cookies", str(target),
        "--simulate", "--no-warnings", "--skip-download",
        "--playlist-items", "0",
        "https://www.youtube.com/feed/history",
    ]
    try:
        process = await asyncio.create_subprocess_exec(
            *args,
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.DEVNULL,
            creationflags=binaries.CREATE_NO_WINDOW,
            env=binaries.subprocess_env(),
        )
        await asyncio.wait_for(process.wait(), timeout=60)
    except (asyncio.TimeoutError, OSError):
        return None
    return str(target) if target.is_file() else None


async def check_cookies() -> dict[str, str]:
    """Проверяет, принимает ли YouTube подключённые куки.

    Куки живут не по своему сроку, а пока их не отозвал сайт: в файле они
    могут значиться годными ещё год, а вход уже недействителен. Разбор файла
    об этом не скажет — знает только сам YouTube, поэтому и спрашиваем его.

    Запрос синхронный, поэтому уходит в отдельный поток: прямо в обработчике
    он подвесил бы весь сервер, пока YouTube думает.
    """
    settings = config.load().download
    path = settings.cookies_file if settings.cookies_file else None
    if not path and settings.cookies_from_browser:
        path = await _cookies_from_firefox()
        if not path:
            return {
                "state": "broken",
                "message": (
                    "Не вышло прочитать куки Firefox. Проверьте, что он "
                    "установлен и в нём выполнен вход."
                ),
            }
    if not path or not Path(path).is_file():
        return {"state": "none", "message": "Куки не подключены"}

    return await asyncio.to_thread(_ask_youtube, path)


def _handle_progress(ctx: JobContext, payload: str) -> None:
    parts = payload.split(";")
    if len(parts) < 6:
        return
    downloaded = _to_float(parts[0]) or 0.0
    total = _to_float(parts[1]) or _to_float(parts[2])
    speed = _to_float(parts[3])
    eta = _to_float(parts[4])
    status = parts[5]

    if status == "finished":
        ctx.progress(0.98, "Постобработка (склейка дорожек)")
        return

    ratio = (downloaded / total) if total else 0.0
    bits: list[str] = []
    if speed:
        bits.append(f"{speed / 1024 / 1024:.1f} МБ/с")
    if eta:
        bits.append(f"осталось {int(eta)} с")
    suffix = " · ".join(bits)
    # 0.95 — потолок для стадии скачивания: остаток отдан склейке и ремуксу.
    ctx.progress(min(ratio, 1.0) * 0.95, f"Скачивание{' · ' + suffix if suffix else ''}")


async def probe_url(url: str) -> dict[str, Any]:
    """Быстрая справка о ссылке: название, длительность, обложка, тип."""
    args = [
        binaries.require("yt-dlp"),
        "--dump-single-json",
        "--no-warnings",
        "--ignore-config",
        "--no-playlist",
        "--flat-playlist",
        *_common_args(url),
        url,
    ]
    process = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        creationflags=binaries.CREATE_NO_WINDOW,
        env=binaries.subprocess_env(),
    )
    out, err = await process.communicate()
    if process.returncode != 0:
        raise RuntimeError(
            err.decode("utf-8", "replace").strip().splitlines()[-1]
            if err else "yt-dlp не смог разобрать ссылку"
        )

    data = json.loads(out.decode("utf-8", "replace") or "{}")
    return {
        "url": url,
        "title": data.get("title") or url,
        "uploader": data.get("uploader") or data.get("channel"),
        "duration": data.get("duration"),
        "thumbnail": data.get("thumbnail"),
        "extractor": data.get("extractor_key"),
        "isPlaylist": data.get("_type") == "playlist",
        "entries": len(data.get("entries") or []) if data.get("entries") else 0,
        "hasVideo": any(
            f.get("vcodec") not in (None, "none")
            for f in (data.get("formats") or [])
        ),
    }


# --- gallery-dl ---------------------------------------------------------

async def probe_gallery(url: str) -> list[dict[str, Any]]:
    """Список файлов в посте/галерее без скачивания."""
    args = [
        binaries.require("gallery-dl"),
        "--dump-json",
        "--quiet",
        *_gallery_common_args(),
        url,
    ]
    process = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        creationflags=binaries.CREATE_NO_WINDOW,
        env=binaries.subprocess_env(),
    )
    out, err = await process.communicate()
    if process.returncode != 0 and not out:
        message = err.decode("utf-8", "replace").strip()
        if "unsupported url" in message.lower() and not looks_like_video(url):
            # Сайт gallery-dl не знает — берём картинки со страницы сами.
            pictures = await asyncio.to_thread(page_images, url)
            if pictures:
                return [
                    {"index": index, "url": picture, "extension": Path(urlparse(picture).path).suffix.lstrip(".")}
                    for index, picture in enumerate(pictures, start=1)
                ]
        raise RuntimeError(
            explain_failure(message.splitlines()[-1])
            if message
            else "gallery-dl не смог открыть ссылку"
        )

    try:
        payload = json.loads(out.decode("utf-8", "replace") or "[]")
    except json.JSONDecodeError:
        return []

    items: list[dict[str, Any]] = []
    index = 0
    for entry in payload:
        # Формат gallery-dl: [3, "<url>", {...метаданные}] для каждого файла.
        if not isinstance(entry, list) or len(entry) < 2 or entry[0] != 3:
            continue
        index += 1
        meta = entry[2] if len(entry) > 2 and isinstance(entry[2], dict) else {}
        file_url = entry[1]
        items.append(
            {
                "index": index,
                "url": file_url,
                "extension": meta.get("extension") or Path(str(file_url)).suffix.lstrip("."),
                "width": meta.get("width"),
                "height": meta.get("height"),
                "filename": meta.get("filename"),
                "author": (meta.get("author") or {}).get("name") if isinstance(meta.get("author"), dict) else meta.get("author"),
                "description": meta.get("content") or meta.get("description"),
            }
        )
    return items


def _gallery_common_args() -> list[str]:
    settings = config.load().download
    # Без --no-mtime файлу ставится дата публикации поста, и в «Загрузках»,
    # отсортированных по времени, свежескачанное уезжает куда-то в прошлую
    # неделю. Человек ищет его и не находит.
    args: list[str] = ["--no-mtime"]
    if settings.proxy_enabled and settings.proxy:
        args += ["--proxy", settings.proxy]
    args += _cookie_args(settings)
    return args


#: Чем бывает превью ролика.
_PICTURE_EXT = {".jpg", ".jpeg", ".png", ".webp", ".avif"}


def _pictures_in(folder: Path) -> set[Path]:
    """Картинки прямо в папке, без подпапок. Зовётся только из потока."""
    try:
        return {p for p in folder.iterdir() if p.is_file() and p.suffix.lower() in _PICTURE_EXT}
    except OSError:
        return set()


def _subs_in(folder: Path) -> set[Path]:
    """Файлы субтитров прямо в папке, без подпапок. Зовётся только из потока."""
    try:
        return {p for p in folder.iterdir() if p.is_file() and p.suffix.lower() == ".srt"}
    except OSError:
        return set()


def _subs_mtimes(folder: Path) -> dict[Path, int]:
    """Время изменения файлов .srt прямо в папке. Зовётся только из потока."""
    result: dict[Path, int] = {}
    for p in _subs_in(folder):
        with contextlib.suppress(OSError):
            result[p] = p.stat().st_mtime_ns
    return result


def _files_in(folder: Path) -> set[Path]:
    """Снимок содержимого папки. Зовётся только из отдельного потока."""
    return {p for p in folder.rglob("*") if p.is_file()}


async def run_gallery_dl(
    ctx: JobContext,
    url: str,
    output_dir: Path,
    *,
    selection: list[int] | None = None,
) -> list[Path]:
    """Скачивает картинки из поста. ``selection`` — номера с 1, как в предпросмотре."""
    output_dir.mkdir(parents=True, exist_ok=True)
    args = [
        binaries.require("gallery-dl"),
        "--directory", str(output_dir),
        "--no-part",
        *_gallery_common_args(),
    ]
    if selection:
        args += ["--range", ",".join(str(i) for i in sorted(set(selection)))]
    args.append(url)

    # Запоминаем содержимое папки, чтобы отличить новые файлы от старых.
    # Обход уводим в отдельный поток: папка «Скачанное» со временем разрастается
    # до тысяч файлов, и прямо здесь он останавливал бы всё приложение.
    before = await asyncio.to_thread(_files_in, output_dir)

    ctx.log(f"$ gallery-dl {url}")
    process = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        creationflags=binaries.CREATE_NO_WINDOW,
        env=binaries.subprocess_env(),
    )
    ctx.track(process)

    files: list[Path] = []
    expected = len(selection) if selection else 0

    async def read_stdout() -> None:
        assert process.stdout is not None
        async for raw in process.stdout:
            line = raw.decode("utf-8", "replace").rstrip()
            if not line:
                continue
            ctx.log(line)
            # gallery-dl печатает путь каждого сохранённого файла отдельной строкой.
            candidate = Path(re.sub(r"^# ", "", line).strip())
            if candidate.exists() and candidate.is_file():
                files.append(candidate)
                ratio = len(files) / expected if expected else min(len(files) / 10, 0.9)
                ctx.progress(min(ratio, 0.95), f"Скачано файлов: {len(files)}")

    errors: list[str] = []

    async def read_stderr() -> None:
        assert process.stderr is not None
        async for raw in process.stderr:
            line = raw.decode("utf-8", "replace").rstrip()
            if line:
                errors.append(line)
                ctx.log(line)

    try:
        await asyncio.gather(read_stdout(), read_stderr())
        code = await process.wait()
    finally:
        ctx.untrack(process)

    if not files:
        # На часть сайтов gallery-dl молча кладёт файлы, не печатая пути, —
        # добираем их сравнением снимков папки.
        files = sorted(await asyncio.to_thread(_files_in, output_dir) - before)

    if code != 0 and not files:
        tail = "\n".join(errors[-4:]) or f"gallery-dl завершился с кодом {code}"
        raise failure(tail)
    return files
