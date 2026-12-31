"""Сжатие изображений через ffmpeg.

У каждого формата своя «ручка качества», и направление у них разное: у AVIF
меньше CRF — лучше, у WebP больше quality — лучше. Мы приводим её к единой
шкале 1..100 «чем больше, тем лучше», а дальше сжимаем одним проходом с тем
качеством, которое задал человек.

Подбора веса здесь больше нет. Он упирался в один и тот же потолок на любых
обычных картинках и выдавал одинаковый результат, зато занимал четыре прохода
вместо одного.
"""

from __future__ import annotations

import asyncio
import base64
import contextlib
import shutil
from dataclasses import dataclass
from pathlib import Path
from typing import TYPE_CHECKING, Awaitable, Callable

from ..models import ComposeClip, ImageOptions, ImageText, Rect
from . import binaries
from .jobs import failure_text
from .probe import MediaInfo, probe

if TYPE_CHECKING:
    from .jobs import JobContext

ProgressCb = Callable[[float, str], Awaitable[None] | None]

#: Диапазоны «ручки качества» в родных единицах кодера.
_AVIF_CRF = (20, 63)      # меньше = лучше
_JPEG_QSCALE = (2, 31)    # меньше = лучше
_WEBP_QUALITY = (10, 100)  # больше = лучше

EXTENSIONS = {"avif": ".avif", "webp": ".webp", "jpg": ".jpg", "png": ".png", "ico": ".ico"}

#: Больше 256 точек по стороне значок Windows не вмещает.
ICO_LIMIT = 256


@dataclass(slots=True)
class ImageResult:
    output: Path
    size: int
    width: int
    height: int
    quality_used: int


def _target_dimensions(
    width: int, height: int, max_dimension: int
) -> tuple[int, int] | None:
    """Новые размеры при ограничении длинной стороны. None = ресайз не нужен."""
    if max_dimension <= 0:
        return None
    longest = max(width, height)
    if longest <= max_dimension:
        return None
    ratio = max_dimension / longest
    new_w = max(2, round(width * ratio / 2) * 2)
    new_h = max(2, round(height * ratio / 2) * 2)
    return new_w, new_h


def _quality_to_native(fmt: str, quality: int) -> int:
    """Переводит шкалу 1..100 (больше = лучше) в параметр конкретного кодера."""
    quality = max(1, min(100, quality))
    if fmt == "avif":
        lo, hi = _AVIF_CRF
        return round(hi - (hi - lo) * (quality / 100))
    if fmt == "jpg":
        lo, hi = _JPEG_QSCALE
        return round(hi - (hi - lo) * (quality / 100))
    if fmt == "webp":
        lo, hi = _WEBP_QUALITY
        return round(lo + (hi - lo) * (quality / 100))
    return quality


def _ffmpeg_color(value: str) -> str:
    """Приводит цвет к виду, который ffmpeg понимает однозначно.

    Из палитры браузера цвет приходит как ``#rrggbb``. ffmpeg такую запись
    принимает не везде, а ``0xrrggbb`` — всегда.
    """
    value = (value or "").strip()
    if value.startswith("#") and len(value) in (7, 9):
        return "0x" + value[1:]
    return value or "black"


def _text_clip(mark: ImageText, index: int, width: int, height: int) -> ComposeClip:
    """Надпись картинки как надпись монтажа — её рисует тот же код.

    В монтаже размеры хранятся долями высоты кадра, здесь — пикселями
    оригинала: переводим, а дальше всё общее, включая тень и подложку.
    Проверку значений пропускаем (`model_construct`): пределы у монтажа
    рассчитаны на кадр, а не на картинку в десять тысяч точек.
    """
    return ComposeClip.model_construct(
        id=f"image-text-{index}",
        source="",
        kind="text",
        duration=1.0,
        anim={},
        text=mark.text,
        font=mark.font,
        bold=mark.bold,
        italic=mark.italic,
        font_size=max(1.0, mark.size) / height,
        text_color=mark.color,
        align=mark.align,
        x=mark.x / width,
        y=mark.y / height,
        stroke_on=mark.stroke_on and mark.stroke > 0,
        stroke=mark.stroke / height,
        stroke_color=mark.stroke_color,
        shadow_on=mark.shadow_on,
        shadow_x=mark.shadow_x / height,
        shadow_y=mark.shadow_y / height,
        shadow_alpha=mark.shadow_alpha,
        shadow_blur=mark.shadow_blur / height,
        shadow_color=mark.shadow_color,
        box=mark.box,
        box_color=mark.box_color,
        box_alpha=mark.box_alpha,
        box_pad=mark.box_pad / height,
        box_radius=mark.box_radius / height,
    )


def decorated(box: Rect) -> bool:
    """Заливка со скруглением, рамкой или тенью — её рисуем картинкой."""
    shadow = box.shadow_on and box.shadow_alpha > 0
    return box.radius > 0 or (box.stroke_on and box.stroke > 0) or shadow


def _fill_clip(box: Rect, color: str, width: int, height: int) -> ComposeClip:
    """Заливка картинки как заливка монтажа: место и размер — долями кадра."""
    return ComposeClip.model_construct(
        id="image-fill",
        source="",
        kind="color",
        duration=1.0,
        anim={},
        effects=[],
        color=color,
        size=box.width / width,
        size_y=box.height / height,
        x=(box.x + box.width / 2) / width,
        y=(box.y + box.height / 2) / height,
        radius=box.radius / height,
        stroke_on=box.stroke_on,
        stroke=box.stroke / height,
        stroke_color=box.stroke_color,
        shadow_on=box.shadow_on,
        shadow_x=box.shadow_x / height,
        shadow_y=box.shadow_y / height,
        shadow_alpha=box.shadow_alpha,
        shadow_blur=box.shadow_blur / height,
        shadow_color=box.shadow_color,
    )


def _orient_filters(options: ImageOptions) -> list[str]:
    """Поворот и отражение — уже после правок и обрезки."""
    turn = {90: ["transpose=1"], 180: ["hflip", "vflip"], 270: ["transpose=2"]}.get(options.rotate, [])
    return turn + (["hflip"] if options.flip_h else [])


def has_edits(options: ImageOptions) -> bool:
    """Есть ли нарисованное поверх картинки — его кладём отдельным проходом."""
    return bool(
        options.boxes
        or any(mark.text.strip() for mark in options.texts)
        or options.paint_png
        or options.raster_layers
        or options.replace_base
    )


def build_args(
    source: Path,
    output: Path,
    options: ImageOptions,
    info: MediaInfo | None,
    quality: int,
    alpha_used: bool | None = None,
) -> list[str]:
    """Команда ffmpeg для одной попытки кодирования."""
    fmt = options.format
    native = _quality_to_native(fmt, quality)
    # У движущейся картинки нельзя брать только первый кадр: получился бы
    # стоп-кадр вместо анимации, причём молча — задача считалась бы успешной.
    animated = bool(info and info.animated) and fmt == "webp"
    still = [] if animated else ["-frames:v", "1"]

    args = [binaries.ffmpeg(), "-hide_banner", "-nostdin", "-loglevel", "error", "-y"]
    args += ["-i", str(source)]

    # Порядок фильтров важен: сначала закрашиваем и обрезаем в координатах
    # оригинала (их и рисует пользователь), и только потом уменьшаем.
    # Нарисованное поверх (заливки, надписи, кисть) накладывается раньше,
    # отдельным проходом (`_apply_edits`): сюда картинка приходит уже с ним.
    chain: list[str] = []

    source_width = info.video.width if info and info.video else None
    source_height = info.video.height if info and info.video else None

    if options.crop:
        crop = options.crop
        chain.append(f"crop={crop.width}:{crop.height}:{crop.x}:{crop.y}")
        source_width, source_height = crop.width, crop.height

    chain += _orient_filters(options)
    if options.rotate in (90, 270) and source_width and source_height:
        source_width, source_height = source_height, source_width

    resize = None
    if fmt == "ico":
        # Значок — квадрат не больше 256 точек: картинку вписываем целиком,
        # а лишнее по краям оставляем прозрачным, иначе Windows её растянет.
        limit = min(ICO_LIMIT, options.max_dimension) if options.max_dimension else ICO_LIMIT
        if source_width and source_height:
            # Размер известен — считаем числами: команду потом читает человек
            # в окне «своей команды», и формулы в кавычках там нечитаемы.
            ratio = min(1.0, limit / max(source_width, source_height))
            wide = max(1, round(source_width * ratio))
            tall = max(1, round(source_height * ratio))
            side = max(wide, tall)
            chain += [
                f"scale={wide}:{tall}:flags=lanczos",
                "format=rgba",
                f"pad={side}:{side}:{(side - wide) // 2}:{(side - tall) // 2}:color=black@0",
            ]
        else:
            chain += [
                f"scale=w='min({limit},iw)':h='min({limit},ih)':force_original_aspect_ratio=decrease:flags=lanczos",
                "format=rgba",
                "pad=w='max(iw,ih)':h='max(iw,ih)':x='(ow-iw)/2':y='(oh-ih)/2':color=black@0",
            ]
    elif source_width and source_height:
        resize = _target_dimensions(source_width, source_height, options.max_dimension)
    if resize:
        chain.append(f"scale={resize[0]}:{resize[1]}:flags=lanczos+accurate_rnd+full_chroma_int")

    scale = ",".join(chain) if chain else None

    has_alpha = bool(info and info.has_alpha) if alpha_used is None else alpha_used
    keep_alpha = has_alpha and fmt in {"avif", "webp", "png"}

    if fmt == "avif":
        out_w = resize[0] if resize else (source_width or 0)
        out_h = resize[1] if resize else (source_height or 0)
        # 10-битный полный диапазон BT.709 (full/pc): 8-битный TV-диапазон
        # (16–235) сжимает 256 градаций в 219 (тёмные оттенки 32→31, 39→40,
        # скачок контраста на тёмных интерфейсах), а без явной матрицы BT.709
        # Windows «Фотографии» читают BT.601-пиксели по BT.709 и сдвигают цвет.
        # zscale точнее swscale на чётных размерах, но на нечётных отказывается
        # от 4:2:0 — для них используем scale с accurate_rnd+full_chroma_int.
        even = out_w > 0 and out_h > 0 and out_w % 2 == 0 and out_h % 2 == 0
        avif_tags = "setparams=colorspace=bt709:color_primaries=bt709:color_trc=iec61966-2-1:range=full"
        color_after_rgb = (
            f"format=rgb24,zscale=matrix=709:range=full,format=yuv420p10le,{avif_tags}"
            if even
            else f"scale=out_color_matrix=bt709:out_range=pc:flags=accurate_rnd+full_chroma_int,format=yuv420p10le,{avif_tags}"
        )
        if keep_alpha:
            # Муксер AVIF хранит прозрачность отдельным потоком, поэтому
            # альфу приходится выдёргивать фильтром и подавать вторым входом.
            #
            # Разрядность альфы обязана совпадать с цветом (10 бит → gray10le),
            # иначе Chromium/Edge отбрасывает канал прозрачности.
            # setparams обязателен: без него ffmpeg помечает канал
            # прозрачности «тождественной» цветовой матрицей, а с ней libaom
            # требует полной цветности и отказывается кодировать —
            # «Subsampling must be 0 with AOM_CICP_MC_IDENTITY».
            # format=rgba обязателен: у палитровых PNG (а логотипы почти всегда
            # такие) отдельного канала прозрачности нет, и alphaextract падает
            # с «Requested planes not available».
            prefix = (
                f"scale=flags=accurate_rnd+full_chroma_int,format=rgba,{scale},"
                if scale
                else "scale=flags=accurate_rnd+full_chroma_int,format=rgba,"
            )
            alpha = f"alphaextract,format=gray10le,{avif_tags}"
            args += [
                "-filter_complex",
                f"[0:v]{prefix}split=2[base][tmp];[base]{color_after_rgb}[color];[tmp]{alpha}[alpha]",
                "-map", "[color]",
                "-map", "[alpha]",
            ]
        else:
            if even:
                avif_vf = f"scale=flags=accurate_rnd+full_chroma_int,{color_after_rgb}"
            else:
                avif_vf = color_after_rgb
            args += ["-vf", f"{scale},{avif_vf}" if scale else avif_vf]
            args += ["-map", "0:v:0"]
        large_avif = max(out_w, out_h) >= 1920
        args += [
            "-c:v", "libaom-av1",
            "-still-picture", "1",
            "-crf", str(native),
            "-b:v", "0",
            # cpu-used: 0 — медленно и максимально компактно, 8 — быстро.
            "-cpu-used", str(max(0, min(8, options.effort))),
            "-row-mt", "1",
            *(["-tiles", "2x2"] if large_avif else []),
            *still,
            "-f", "avif",
        ]
    elif fmt == "webp":
        # accurate_rnd+full_chroma_int обязателен перед bgra: при перекодировании
        # 10-битного AVIF или YUV-исходников в WebP дефолтный swscale даёт
        # фиолетовый сдвиг (−2 в зелёном канале).
        webp_vf = f"{scale},scale=flags=accurate_rnd+full_chroma_int" if scale else "scale=flags=accurate_rnd+full_chroma_int"
        args += ["-vf", webp_vf]
        # На качестве 100 включаем режим без потерь (VP8L, настоящий RGB 0–255):
        # формат WebP с потерями (VP8) по стандарту ограничен 8-битным
        # TV-диапазоном 16–235, где часть градаций тёмного интерфейса не
        # существует физически (32→31, 39→40). VP8L хранит точный RGB.
        webp_lossless = quality >= 100 and not animated
        args += [
            "-c:v", "libwebp",
            *(["-lossless", "1"] if webp_lossless else []),
            # Именно -qscale:v. Параметр -quality в свежих сборках ffmpeg
            # кодировщиком не читается: файл получался одинаковым при любом
            # значении ползунка, а текст на скриншотах превращался в кашу.
            "-qscale:v", str(native),
            "-compression_level", str(max(0, min(6, 6 - options.effort // 2))),
            # Подаём в libwebp RGB (bgra), а не yuv420p: при прямой подаче
            # YUV из BT.709-исходников (AVIF, кадры видео) libwebp кодирует
            # плоскости как BT.601 без пересчёта матрицы, и цвета уходят в
            # зелёный. Из bgra libwebp сам переводит цвет точно; прозрачность
            # сохраняется при наличии и отбрасывается у непрозрачных картинок.
            "-pix_fmt", "bgra",
            *(["-loop", "0"] if animated else []),
            *still,
            "-f", "webp",
        ]
    elif fmt == "jpg":
        # Явный перевод в полный диапазон BT.601 (стандарт JFIF): без него
        # ffmpeg на PNG с пометкой bt709 мог путать матрицу и давать зелёный
        # оттенок на серых панелях и сдвиг бирюзы.
        jpg_color = "scale=out_color_matrix=bt470bg:out_range=pc:flags=accurate_rnd+full_chroma_int,format=yuvj420p"
        args += ["-vf", f"{scale},{jpg_color}" if scale else jpg_color]
        args += [
            "-c:v", "mjpeg",
            "-q:v", str(native),
            "-colorspace", "bt470bg",
            "-color_range", "pc",
            *still,
            "-f", "image2",
        ]
    elif fmt == "png":
        png_vf = f"{scale},scale=flags=accurate_rnd+full_chroma_int" if scale else "scale=flags=accurate_rnd+full_chroma_int"
        args += ["-vf", png_vf]
        args += [
            "-c:v", "png",
            "-compression_level", "9",
            "-frames:v", "1",
            "-f", "image2",
        ]
    elif fmt == "ico":
        # Внутри значка — PNG: его понимают все Windows начиная с Vista, и
        # прозрачность он держит.
        args += [
            "-vf", scale,
            "-c:v", "png",
            "-pix_fmt", "rgba",
            "-frames:v", "1",
            "-f", "ico",
        ]
    else:
        raise ValueError(f"Неизвестный формат изображения: {fmt}")

    if fmt in {"jpg", "png"}:
        # image2 читает «%d», «%03d» в имени как номер кадра: «photo%20dog.png»
        # (так сохраняются файлы из интернета) писался под чужим именем, и
        # задача падала. `-update 1` велит взять имя как есть.
        args += ["-update", "1"]
    args.append(str(output))
    return args


async def _run(args: list[str], *, ctx: JobContext | None = None) -> None:
    proc = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        creationflags=binaries.CREATE_NO_WINDOW,
        env=binaries.subprocess_env(),
    )
    if ctx is not None:
        ctx.track(proc)
    try:
        _, err = await proc.communicate()
    except BaseException:
        with contextlib.suppress(ProcessLookupError, OSError):
            proc.kill()
        with contextlib.suppress(Exception):
            await proc.wait()
        raise
    finally:
        if ctx is not None:
            ctx.untrack(proc)
    if proc.returncode != 0:
        raise RuntimeError(
            failure_text(err.decode("utf-8", "replace").splitlines(), proc.returncode)
        )


async def alpha_is_used(source: Path, *, ctx: JobContext | None = None) -> bool:
    """Действительно ли картинка что-то скрывает прозрачностью.

    Наличие альфа-канала ещё ничего не значит: у PNG из скриншотов и
    экспортов он сплошь и рядом присутствует, но полностью непрозрачен.
    Хранить его тогда незачем — файл выходит крупнее и сложнее, а для AVIF
    это ещё и второй поток внутри, лишний повод чему-нибудь сломаться.

    Смотрим минимум канала: 255 означает, что прозрачных точек нет вовсе.
    """
    args = [
        binaries.require("ffmpeg"), "-hide_banner", "-nostdin", "-v", "error",
        "-i", str(source),
        # file=- обязателен: без него вывод фильтра идёт в журнал
        # и глохнет на уровне логов "error", а проверка молча
        # начинает всегда отвечать «прозрачность нужна».
        "-vf",
        "format=rgba,alphaextract,signalstats,"
        "metadata=print:key=lavfi.signalstats.YMIN:file=-",
        "-f", "null", "-",
    ]
    proc: asyncio.subprocess.Process | None = None
    try:
        proc = await asyncio.create_subprocess_exec(
            *args,
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.STDOUT,
            creationflags=binaries.CREATE_NO_WINDOW,
            env=binaries.subprocess_env(),
        )
        if ctx is not None:
            ctx.track(proc)
        out, _ = await asyncio.wait_for(proc.communicate(), timeout=30)
    except asyncio.CancelledError:
        if proc is not None and proc.returncode is None:
            with contextlib.suppress(ProcessLookupError, OSError):
                proc.kill()
            with contextlib.suppress(Exception):
                await proc.wait()
        raise
    except Exception:
        if proc is not None and proc.returncode is None:
            with contextlib.suppress(ProcessLookupError, OSError):
                proc.kill()
            with contextlib.suppress(Exception):
                await proc.wait()
        # Не смогли проверить — считаем, что прозрачность нужна.
        return True
    finally:
        if proc is not None and ctx is not None:
            ctx.untrack(proc)

    for line in out.decode("utf-8", "replace").splitlines():
        if "YMIN=" in line:
            try:
                return float(line.split("YMIN=")[1].strip()) < 255
            except ValueError:
                return True
    return True


async def _apply_edits(
    source: Path,
    options: ImageOptions,
    info: MediaInfo | None,
    workdir: Path,
    *,
    ctx: JobContext | None = None,
) -> Path:
    """Кладёт нарисованное поверх картинки отдельным проходом в PNG без потерь.

    Мазки кистью, заливки и надписи рисуются в координатах оригинала, до
    обрезки и уменьшения, — так их и рисует человек. Отдельный шаг держит
    команду сжатия простой: в ней остаются только обрезка, поворот и размер.

    Заливку со скруглением, рамкой или тенью и надпись с тенью и подложкой
    рисует код монтажа (`compose`): у картинки ровно те же украшения, что у
    кадра монтажа. Каждая надпись — на своём прозрачном слое: у слоёв
    подложки и размытой тени цвет и прозрачность меняются по всему слою, и
    общий слой испортил бы соседние надписи.
    """
    from . import compose

    workdir.mkdir(parents=True, exist_ok=True)
    width = info.video.width if info and info.video else 0
    height = info.video.height if info and info.video else 0
    if not width or not height:
        raise ValueError("Не удалось узнать размер картинки — правки наложить не на что.")

    inputs: list[str] = [] if options.replace_base else ["-i", str(source)]
    graph: list[str] = [
        f"color=c=black@0:s={width}x{height}:d=1,format=rgba[e0]"
        if options.replace_base
        else "[0:v]format=rgba[e0]"
    ]
    step = 0

    def put_over(picture: Path, x: int, y: int) -> None:
        nonlocal step
        inputs.extend(["-i", str(picture)])
        number = len(inputs) // 2 - 1
        graph.append(f"[e{step}][{number}:v]overlay=x={x}:y={y}:format=auto[e{step + 1}]")
        step += 1

    layers: list[tuple[int, int, str, object]] = []
    if options.paint_png:
        layers.append((options.paint_z, 0, "paint", options.paint_png))
    for r_idx, rl in enumerate(options.raster_layers):
        layers.append((rl.z, r_idx, "raster", (r_idx, rl.png)))
    for index, box in enumerate(options.boxes):
        layers.append((box.z, 1 + index, "box", box))
    for index, mark in enumerate(options.texts):
        if mark.text.strip():
            layers.append((mark.z, 10000 + index, "text", (index, mark)))
    layers.sort(key=lambda item: (item[0], item[1]))

    for _, _, kind, payload in layers:
        if kind == "paint":
            # Мазки кистью приходят готовым прозрачным PNG размером с оригинал:
            # описывать каждый фильтрами ffmpeg — бессмысленно сложно.
            paint = workdir / "paint.png"
            data = str(payload)
            raw = data.split(",", 1)[-1] if data.startswith("data:") else data
            paint.write_bytes(base64.b64decode(raw))
            put_over(paint, 0, 0)
        elif kind == "raster":
            r_idx, data = payload  # type: ignore[misc]
            raster = workdir / f"raster_{r_idx}.png"
            raw = data.split(",", 1)[-1] if str(data).startswith("data:") else str(data)
            raster.write_bytes(base64.b64decode(raw))
            put_over(raster, 0, 0)
        elif kind == "box":
            box = payload
            assert isinstance(box, Rect)
            color = _ffmpeg_color(box.color or options.box_color)
            if decorated(box):
                hex_color = "#" + color[2:] if color.startswith("0x") else "#000000"
                clip = _fill_clip(box, hex_color, width, height)
                margin = compose.fill_margin(clip, height)
                put_over(await compose._render_fill(clip, width, height), box.x - margin, box.y - margin)
            else:
                # Маски рисуем в обычном RGB: в «телевизионном» виде drawbox
                # укладывает цвет в диапазон 16-235, и выбранный пипеткой фон
                # переставал совпадать с самим фоном.
                graph.append(
                    f"[e{step}]drawbox=x={box.x}:y={box.y}:w={box.width}:h={box.height}"
                    f":color={color}:t=fill[e{step + 1}]"
                )
                step += 1
        elif kind == "text":
            index, mark = payload  # type: ignore[misc]
            assert isinstance(mark, ImageText)
            clip = _text_clip(mark, index, width, height)
            if clip.box:
                clip.box_shift = await compose._ink_shift(clip)
            if compose.text_layered(clip):
                chain = compose.text_layers(clip, width, height).removesuffix(",format=yuva420p") + ",format=rgba"
            else:
                chain = compose.text_filter(clip, width, height)
            graph.append(f"color=c=black@0:s={width}x{height}:d=1,format=rgba[t{index}in]")
            graph.append(f"[t{index}in]{chain}[t{index}]")
            graph.append(f"[e{step}][t{index}]overlay=format=auto[e{step + 1}]")
            step += 1

    edited = workdir / "edited.png"
    await _run([
        binaries.ffmpeg(), "-hide_banner", "-nostdin", "-loglevel", "error", "-y",
        *inputs,
        "-filter_complex", ";".join(graph) + f";[e{step}]format=rgba[out]",
        "-map", "[out]",
        "-pix_fmt", "rgba",
        "-frames:v", "1",
        str(edited),
    ], ctx=ctx)
    return edited


async def resolve_format(source: Path, options: ImageOptions) -> str:
    """Формат, которым файл получится сжать на самом деле.

    Движение держит только WebP. Человек, который поставил гифку в очередь,
    хочет её сжать, а не выбрать формат — поэтому молча берём тот, который
    это умеет, вместо того чтобы ронять задачу и заставлять начинать заново.
    """
    if options.format == "webp":
        return options.format
    info = await probe(source)
    return "webp" if info and info.animated else options.format


async def compress(
    source: Path,
    output: Path,
    options: ImageOptions,
    progress: ProgressCb | None = None,
    *,
    ctx: JobContext | None = None,
) -> ImageResult:
    """Сжимает изображение с заданным качеством."""
    output.parent.mkdir(parents=True, exist_ok=True)

    paint_dir: Path | None = None
    if has_edits(options):
        paint_dir = output.parent / f".{output.stem}.paint"
        try:
            source = await _apply_edits(source, options, await probe(source), paint_dir, ctx=ctx)
        except BaseException:
            shutil.rmtree(paint_dir, ignore_errors=True)
            raise

    info = await probe(source)
    if info and info.animated and options.format != "webp":
        # Молча отдать первый кадр нельзя: задача считалась бы успешной, а от
        # анимации остался бы стоп-кадр — и человек узнал бы об этом, только
        # открыв результат, возможно уже удалив оригинал.
        # Число кадров известно не всегда: у движущегося WebP ffprobe его не
        # сообщает. Писать «None кадров» в таком случае незачем.
        frames = info.video.frames if info.video else None
        count = f" ({frames} кадров)" if frames and frames > 1 else ""
        raise ValueError(
            f"Это движущаяся картинка{count}. "
            f"{options.format.upper()} хранит только один кадр — "
            "выберите формат WebP, он умеет анимацию."
        )
    alpha_used = await alpha_is_used(source, ctx=ctx) if info and info.has_alpha else False

    async def report(value: float, message: str) -> None:
        if progress:
            result = progress(value, message)
            if asyncio.iscoroutine(result):
                await result

    await report(0.1, "Кодирование")
    try:
        await _run(build_args(source, output, options, info, options.quality, alpha_used), ctx=ctx)
        size = output.stat().st_size
    finally:
        if paint_dir:
            shutil.rmtree(paint_dir, ignore_errors=True)
    await report(1.0, "Готово")
    return _result(output, size, info, options, options.quality)


def _result(
    output: Path,
    size: int,
    info: MediaInfo,
    options: ImageOptions,
    quality: int,
) -> ImageResult:
    width = info.video.width if info.video else 0
    height = info.video.height if info.video else 0
    if options.crop:
        width, height = options.crop.width, options.crop.height
    if options.rotate in (90, 270):
        width, height = height, width
    if options.format == "ico":
        limit = min(ICO_LIMIT, options.max_dimension) if options.max_dimension else ICO_LIMIT
        side = min(limit, max(width or 0, height or 0))
        return ImageResult(output=output, size=size, width=side, height=side, quality_used=quality)
    resized = _target_dimensions(width or 0, height or 0, options.max_dimension)
    if resized:
        width, height = resized
    return ImageResult(
        output=output,
        size=size,
        width=width or 0,
        height=height or 0,
        quality_used=quality,
    )
