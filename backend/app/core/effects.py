"""Эффекты клипа в монтаже: что человек выбрал — в фильтры ffmpeg.

Эффекты встают в цепочку клипа **до** того, как он вписывается в кадр: так
они работают с самим файлом, а не с кадром проекта, и кадр под иглой,
просмотр и рендер получают их одинаково — всё это собирает одна функция.

Каждый эффект — словарь настроек с числами в понятной человеку шкале
(«теплее на 30», «размытие 12»). Здесь же они переводятся в числа ffmpeg и
зажимаются в допустимые пределы: файл проекта могли поправить руками, а
ffmpeg на число вне шкалы отвечает отказом собирать.

Часть настроек меняется по ключам (``ANIMATABLE``). Такие настройки фильтр
получает формулой от времени, если он её понимает (``eq``, ``hue``), или
командами на каждый кадр (``sendcmd``) — размытие, пикселизация, температура.

Отражение, поворот и «задом наперёд» — не эффекты из списка, а свойства
клипа: их включают из меню по правой кнопке одним нажатием.
"""

from __future__ import annotations

import hashlib
import math
import os
import re
import struct
import uuid
import zlib
from dataclasses import dataclass
from pathlib import Path
from typing import Callable

from .. import paths
from ..models import ClipEffect, ComposeClip
from . import anim, stabilize

BACKSLASH = chr(92)

#: Цвет для хромакея — только «#rrggbb», иначе в команду попало бы что угодно.
_HEX = re.compile(r"#?[0-9a-fA-F]{6}")

#: Какие настройки эффектов умеют меняться по ключам. Те же в окне
#: программы (``animatable`` в ``composeEffects.ts``).
ANIMATABLE = {
    "color": {"brightness", "contrast", "saturation", "temperature"},
    "mono": {"strength"},
    "blur": {"strength"},
    "pixelate": {"size"},
    "delogo": {"left", "top", "width", "height", "points"},
}

CROP_FIELDS = ("cropLeft", "cropTop", "cropRight", "cropBottom")

#: Эффекты, которые поддерживает «Корректирующий клип» (``kind: "effect"``).
EFFECT_CLIP_TYPES = frozenset({"color", "lut", "mono", "blur", "denoise", "pixelate", "delogo"})


@dataclass(slots=True)
class Timing:
    """Где в клипе читаемый кусок: для показателей, меняющихся по ключам.

    ``skip`` — сколько клипа прошло к началу куска (время внутри цепочки
    клипа идёт от нуля), ``take`` — длина куска, ``tag`` — метка клипа в
    графе: из неё собираются имена фильтров, которым шлются команды,
    ``offset`` — сдвиг клипа на потоке (для слоя эффектов, где PTS общий).
    """

    skip: float
    take: float
    fps: float
    tag: str
    offset: float = 0.0


def _escaped(path: str) -> str:
    """Путь внутри значения фильтра — двоеточие закрыто дважды (см. compose)."""
    return path.replace(BACKSLASH, "/").replace(":", BACKSLASH * 2 + ":")


def command_file(lines: list[tuple[float, str]]) -> str:
    """Файл с командами для ``sendcmd``, путь уже подготовлен для фильтра.

    Командами меняют настройки фильтров, которые формулой от времени не
    задаются. Файл, а не строка в команде: на длинном клипе строк тысячи, а
    длина команды в Windows ограничена.
    """
    grouped: dict[float, list[str]] = {}
    for moment, command in lines:
        grouped.setdefault(round(moment, 4), []).append(command)
    text = "\n".join(
        f"{moment:.4f} " + ", ".join(items) + ";" for moment, items in sorted(grouped.items())
    )
    folder = paths.data_dir() / "commands"
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / f"{hashlib.sha1(text.encode('utf-8')).hexdigest()[:20]}.txt"
    if not target.exists():
        target.write_bytes(text.encode("utf-8"))
    return _escaped(str(target))


def _number(effect: ClipEffect, key: str, default: float, low: float, high: float) -> float:
    try:
        value = float(effect.params.get(key, default))
    except (TypeError, ValueError):
        value = default
    return min(high, max(low, value))


def _colour(effect: ClipEffect, key: str, default: str) -> str:
    value = str(effect.params.get(key, default))
    if not _HEX.fullmatch(value):
        value = default
    return "0x" + value.lstrip("#")


def parse_delogo_points(effect: ClipEffect) -> list[tuple[float, float]] | None:
    """Вершины многоугольника ретуши в долях 0..1 или None для обычного прямоугольника."""
    if str(effect.params.get("shape", "rect")) != "polygon":
        return None
    raw = str(effect.params.get("points", "")).strip()
    if not raw:
        return None
    points: list[tuple[float, float]] = []
    for part in raw.split(";"):
        piece = part.split(",")
        if len(piece) != 2:
            continue
        try:
            u = min(1.0, max(0.0, float(piece[0])))
            v = min(1.0, max(0.0, float(piece[1])))
        except ValueError:
            continue
        points.append((u, v))
    return points if len(points) >= 3 else None


def delogo_animated(clip: ComposeClip, effect: ClipEffect) -> bool:
    """Меняется ли область ретуши по ключам."""
    return effect.type == "delogo" and anim.animated(
        clip,
        f"fx.{effect.id}.left",
        f"fx.{effect.id}.top",
        f"fx.{effect.id}.width",
        f"fx.{effect.id}.height",
        f"fx.{effect.id}.points",
    )


def delogo_points_animated(clip: ComposeClip, effect: ClipEffect) -> bool:
    """Многоугольная ретушь с ключами (движение или изменение вершин)."""
    return (
        effect.on
        and effect.type == "delogo"
        and str(effect.params.get("shape", "rect")) == "polygon"
        and delogo_animated(clip, effect)
    )


def delogo_points_at(clip: ComposeClip, effect: ClipEffect, local: float) -> list[tuple[float, float]]:
    """Вершины многоугольника ретуши в момент ``local`` (в долях 0..1)."""
    fallback = parse_delogo_points(effect)
    if fallback is None:
        l = _number(effect, "left", 75, 0, 100) / 100.0
        t = _number(effect, "top", 5, 0, 100) / 100.0
        w = max(0.01, min(1.0 - l, _number(effect, "width", 20, 1, 100) / 100.0))
        h = max(0.01, min(1.0 - t, _number(effect, "height", 12, 1, 100) / 100.0))
        fallback = [(l, t), (l + w, t), (l + w, t + h), (l, t + h)]
    return anim.fx_points_at(clip, f"fx.{effect.id}.points", local, fallback)


def has_polygon_delogo(clip: ComposeClip) -> bool:
    """Есть ли на клипе включённая ретушь в форме многоугольника."""
    return any(
        effect.on
        and effect.type == "delogo"
        and (parse_delogo_points(effect) is not None or delogo_points_animated(clip, effect))
        for effect in clip.effects
    )


def _rasterize_polygon_mask(width: int, height: int, points: list[tuple[float, float]]) -> bytearray:
    """Рисует мягкую чёрно-белую маску многоугольника на буфере ``width x height``."""
    buf = bytearray(width * height)
    if len(points) >= 3:
        edges = list(zip(points, points[1:] + points[:1]))
        for row in range(height):
            middle = row + 0.5
            crossings: list[tuple[float, int]] = []
            for (x1, y1), (x2, y2) in edges:
                if (y1 <= middle < y2) or (y2 <= middle < y1):
                    cx = x1 + (middle - y1) * (x2 - x1) / (y2 - y1)
                    delta = 1 if y2 > y1 else -1
                    crossings.append((cx, delta))
            crossings.sort(key=lambda item: item[0])
            base = row * width
            winding = 0
            start_x = 0.0
            for cx, delta in crossings:
                prev = winding
                winding += delta
                if prev == 0 and winding != 0:
                    start_x = cx
                elif prev != 0 and winding == 0:
                    left = max(0, int(start_x + 0.5))
                    right = min(width, int(cx + 0.5))
                    if right > left:
                        buf[base + left:base + right] = b"\xff" * (right - left)

    # Один проход 3×3 размытия — мягкий край без вымывания узких фигур.
    if min(width, height) >= 6:
        nxt = bytearray(width * height)
        for y in range(height):
            row = y * width
            y0 = max(0, y - 1) * width
            y1 = min(height - 1, y + 1) * width
            for x in range(width):
                x0 = max(0, x - 1)
                x1 = min(width - 1, x + 1)
                total = (
                    buf[y0 + x0] + buf[y0 + x] + buf[y0 + x1]
                    + buf[row + x0] + buf[row + x] + buf[row + x1]
                    + buf[y1 + x0] + buf[y1 + x] + buf[y1 + x1]
                )
                nxt[row + x] = total // 9
        buf = nxt
    return buf


def _write_gray_png(path: Path, width: int, height: int, pixels: bytearray) -> None:
    def chunk(tag: bytes, data: bytes) -> bytes:
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    ihdr = struct.pack(">IIBBBBB", width, height, 8, 0, 0, 0, 0)
    raw = bytearray()
    for y in range(height):
        raw.append(0)
        raw.extend(pixels[y * width:(y + 1) * width])
    png = (
        b"\x89PNG\r\n\x1a\n"
        + chunk(b"IHDR", ihdr)
        + chunk(b"IDAT", zlib.compress(bytes(raw), 6))
        + chunk(b"IEND", b"")
    )
    tmp = path.with_suffix(f".{os.getpid()}.{uuid.uuid4().hex[:8]}.tmp")
    tmp.write_bytes(png)
    os.replace(tmp, path)


def delogo_polygon_spec(
    effect: ClipEffect,
    width: int,
    height: int,
    *,
    dx: int = 0,
    dy: int = 0,
    cw: int = 0,
    ch: int = 0,
) -> tuple[tuple[int, int, int, int], Path] | None:
    """Ограничивающий прямоугольник для ``delogo`` и путь к мягкой PNG-маске многоугольника."""
    points = parse_delogo_points(effect)
    if not points:
        return None
    canvas_w = cw or width
    canvas_h = ch or height
    if canvas_w < 8 or canvas_h < 8 or width < 2 or height < 2:
        return None
    pts = [(dx + u * width, dy + v * height) for u, v in points]
    min_x = math.floor(min(x for x, _ in pts)) - 2
    min_y = math.floor(min(y for _, y in pts)) - 2
    max_x = math.ceil(max(x for x, _ in pts)) + 2
    max_y = math.ceil(max(y for _, y in pts)) + 2

    bx = max(1, min(canvas_w - 6, min_x))
    by = max(1, min(canvas_h - 6, min_y))
    bx2 = min(canvas_w - 2, max(bx + 4, max_x))
    by2 = min(canvas_h - 2, max(by + 4, max_y))
    bw = bx2 - bx
    bh = by2 - by
    # Чётные ширина и высота: crop на yuva420p округляет нечётные размеры вниз на 1 px.
    if bw % 2:
        if bx + bw < canvas_w - 2:
            bw += 1
        elif bx > 1:
            bx -= 1
            bw += 1
        else:
            bw -= 1
    if bh % 2:
        if by + bh < canvas_h - 2:
            bh += 1
        elif by > 1:
            by -= 1
            bh += 1
        else:
            bh -= 1
    if bw < 4 or bh < 4:
        return None

    rel = [(px - bx, py - by) for px, py in pts]
    key_src = f"v2|{bw}x{bh}|" + ";".join(f"{px:.2f},{py:.2f}" for px, py in rel)
    digest = hashlib.sha1(key_src.encode("utf-8")).hexdigest()[:20]
    folder = paths.data_dir() / "masks"
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / f"d_{digest}.png"
    if not target.exists():
        pixels = _rasterize_polygon_mask(bw, bh, rel)
        _write_gray_png(target, bw, bh, pixels)
    return (bx, by, bw, bh), target


def _delogo_expr(
    effect: ClipEffect,
    clip: ComposeClip,
    width: int,
    height: int,
    moment: str,
    *,
    dx: int = 0,
    dy: int = 0,
    cw: int = 0,
    ch: int = 0,
    margin: int = 0,
    defaults: tuple[float, float, float, float] = (75.0, 5.0, 20.0, 12.0),
) -> str:
    """Выражение ``delogo`` с покадровым расчётом координат по ключам."""
    canvas_w = cw or width
    canvas_h = ch or height
    if canvas_w < 8 or canvas_h < 8 or width < 2 or height < 2:
        return ""
    d_left, d_top, d_w, d_h = defaults

    def param_expr(param: str, default: float, scale: Callable[[float], float]) -> str:
        field = f"fx.{effect.id}.{param}"
        if anim.animated(clip, field):
            return anim.expression(clip, field, moment, scale)
        return f"{scale(_number(effect, param, default, 0, 100)):.5f}"

    def to_w(v: float) -> float:
        return width * min(100.0, max(1.0, v)) / 100.0 + 2 * margin

    def to_h(v: float) -> float:
        return height * min(100.0, max(1.0, v)) / 100.0 + 2 * margin

    def to_x(v: float) -> float:
        return dx + width * min(100.0, max(0.0, v)) / 100.0 - margin

    def to_y(v: float) -> float:
        return dy + height * min(100.0, max(0.0, v)) / 100.0 - margin

    w_raw = param_expr("width", d_w, to_w)
    h_raw = param_expr("height", d_h, to_h)
    x_raw = param_expr("left", d_left, to_x)
    y_raw = param_expr("top", d_top, to_y)

    w_expr = f"max(4,min({canvas_w - 3},round({w_raw})))"
    h_expr = f"max(4,min({canvas_h - 3},round({h_raw})))"
    x_expr = f"min(max(1,round({x_raw})),{canvas_w}-({w_expr})-2)"
    y_expr = f"min(max(1,round({y_raw})),{canvas_h}-({h_expr})-2)"
    return f"delogo=x='{x_expr}':y='{y_expr}':w='{w_expr}':h='{h_expr}'"


def _delogo(effect: ClipEffect, clip: ComposeClip, timing: Timing | None = None) -> str:
    """Убрать водяной знак: закрасить прямоугольник, подобрав цвет от краёв.

    Место задаётся в процентах картинки, а ffmpeg понимает только пиксели —
    переводим по размеру файла. Повёрнутый на бок клип меняет ширину и высоту
    местами. Прямоугольник обязан лежать внутри кадра с запасом в пиксель:
    иначе ffmpeg отказывается собирать вовсе.
    """
    width, height = clip.source_width, clip.source_height
    if clip.rotate % 180 == 90:
        width, height = height, width
    if width < 8 or height < 8:
        return ""
    if timing is not None and delogo_animated(clip, effect):
        moment = (
            f"(t{timing.skip - timing.offset:+.4f})" if timing.offset else f"(t+{timing.skip:.4f})"
        )
        return _delogo_expr(effect, clip, width, height, moment)
    w = max(4, round(width * _number(effect, "width", 20, 1, 100) / 100))
    h = max(4, round(height * _number(effect, "height", 12, 1, 100) / 100))
    w = min(w, width - 3)
    h = min(h, height - 3)
    x = round(width * _number(effect, "left", 75, 0, 100) / 100)
    y = round(height * _number(effect, "top", 5, 0, 100) / 100)
    x = min(max(1, x), width - w - 2)
    y = min(max(1, y), height - h - 2)
    # Своей рамки ffmpeg не рисует нигде: в кадре и в просмотре она стояла у
    # клипа, даже когда его не выбирали. Область показывает и тянет окно
    # (`ComposeDelogoBox`) — у выбранного клипа.
    return f"delogo=x={x}:y={y}:w={w}:h={h}"


def _keyed(clip: ComposeClip, effect: ClipEffect, param: str) -> bool:
    return param in ANIMATABLE.get(effect.type, ()) and anim.animated(clip, f"fx.{effect.id}.{param}")


def _video_effect(
    effect: ClipEffect, clip: ComposeClip, preview: bool, timing: Timing | None = None
) -> str:
    kind = effect.type

    def field(param: str) -> str:
        return f"fx.{effect.id}.{param}"

    def keyed(param: str) -> bool:
        return timing is not None and _keyed(clip, effect, param)

    if timing and timing.offset:
        moment = f"(t{timing.skip - timing.offset:+.4f})"
    else:
        moment = f"(t+{timing.skip:.4f})" if timing else "t"
    name = f"{timing.tag}e{clip.effects.index(effect)}" if timing else ""

    def first(param: str, convert: Callable[[float], float]) -> float:
        assert timing is not None
        return convert(anim.value_at(clip, field(param), timing.skip))

    def sent(filter_name: str, options: list[tuple[str, str, Callable[[float], float]]]) -> str:
        """Начало цепочки для фильтра, настройки которого идут командами."""
        assert timing is not None
        lines: list[tuple[float, str]] = []
        for option, param, convert in options:
            cmds = anim.commands(
                clip, field(param), f"{filter_name}@{name}", option,
                skip=timing.skip, take=timing.take, fps=timing.fps, scale=convert,
            )
            if timing.offset:
                cmds = [(max(0.0, t + timing.offset), c) for t, c in cmds]
            lines += cmds
        return f"sendcmd=f={command_file(lines)},"

    if kind == "delogo":
        return _delogo(effect, clip, timing)
    if kind == "color":
        # Шкалы -100…100, ноль — как было.
        def bright(value: float) -> float:
            return max(-100.0, min(100.0, value)) / 100 * 0.3

        def contrast(value: float) -> float:
            return 1 + max(-100.0, min(100.0, value)) / 100 * 0.8

        def saturation(value: float) -> float:
            return 1 + max(-100.0, min(100.0, value)) / 100

        # Теплее — ниже температура, холоднее — выше. 6500 K — нейтральный
        # белый, вдвое ниже — заметно жёлто, вдвое выше — заметно синё.
        def kelvin(value: float) -> float:
            return 6500 * 2 ** (-max(-100.0, min(100.0, value)) / 100)

        if any(keyed(param) for param in ("brightness", "contrast", "saturation")):
            # Формулы от времени — eq пересчитывает их на каждом кадре.
            parts = [
                "eq="
                f"brightness='{anim.expression(clip, field('brightness'), moment, bright)}'"
                f":contrast='{anim.expression(clip, field('contrast'), moment, contrast)}'"
                f":saturation='{anim.expression(clip, field('saturation'), moment, saturation)}'"
                ":eval=frame"
            ]
        else:
            parts = [
                f"eq=brightness={bright(_number(effect, 'brightness', 0, -100, 100)):.3f}"
                f":contrast={contrast(_number(effect, 'contrast', 0, -100, 100)):.3f}"
                f":saturation={saturation(_number(effect, 'saturation', 0, -100, 100)):.3f}"
            ]
        if keyed("temperature"):
            parts.append(
                sent("colortemperature", [("temperature", "temperature", kelvin)])
                + f"colortemperature@{name}=temperature={first('temperature', kelvin):.0f}"
            )
        else:
            warm = _number(effect, "temperature", 0, -100, 100)
            if abs(warm) > 0.5:
                parts.append(f"colortemperature=temperature={kelvin(warm):.0f}")
        return ",".join(parts)
    if kind == "mono":
        def grey(value: float) -> float:
            return 1 - max(0.0, min(100.0, value)) / 100

        if keyed("strength"):
            return f"hue=s='{anim.expression(clip, field('strength'), moment, grey)}'"
        return f"hue=s={grey(_number(effect, 'strength', 100, 0, 100)):.3f}"
    if kind == "blur":
        def sigma(value: float) -> float:
            return max(0.5, min(80.0, value))

        if keyed("strength"):
            return sent("gblur", [("sigma", "strength", sigma)]) + f"gblur@{name}=sigma={first('strength', sigma):.2f}"
        return f"gblur=sigma={_number(effect, 'strength', 10, 0.5, 80):.2f}"
    if kind == "denoise":
        # Соотношение между четырьмя числами — как у обычных настроек фильтра,
        # ползунок двигает их вместе.
        s = _number(effect, "strength", 4, 1, 12)
        return f"hqdn3d={s:.2f}:{s * 0.75:.2f}:{s * 1.5:.2f}:{s * 1.125:.2f}"
    if kind == "pixelate":
        def block(value: float) -> float:
            return float(round(max(2.0, min(120.0, value))))

        if keyed("size"):
            size = int(first("size", block))
            return (
                sent("pixelize", [("w", "size", block), ("h", "size", block)])
                + f"pixelize@{name}=w={size}:h={size}"
            )
        size = int(_number(effect, "size", 16, 2, 120))
        return f"pixelize=w={size}:h={size}"
    if kind == "chromakey":
        colour = _colour(effect, "color", "#00ff00")
        similar = _number(effect, "similarity", 15, 1, 60) / 100
        blend = _number(effect, "blend", 5, 0, 40) / 100
        # Прозрачность нужна до вырезания, иначе вырезанное станет чёрным.
        return f"format=yuva420p,chromakey=color={colour}:similarity={similar:.3f}:blend={blend:.3f}"
    if kind == "lut":
        # Готовый образ или свой файл .cube; сила уже «запечена» в таблицу
        # (`luts.prepared`): у lut3d своей силы нет.
        from . import luts

        try:
            table = luts.prepared(
                str(effect.params.get("look", "warm")),
                str(effect.params.get("file", "")),
                _number(effect, "strength", 100, 0, 100) / 100,
            )
        except (ValueError, OSError) as exc:
            raise RuntimeError(f"LUT: {exc}") from exc
        if table is None:
            return ""
        return f"lut3d=file={_escaped(str(table))}:interp=tetrahedral"
    return ""


def _audio_effect(effect: ClipEffect) -> str:
    kind = effect.type
    if kind == "voice_denoise":
        # Насколько приглушать шум, в децибелах (0 — выключено).
        amount = _number(effect, "strength", 0, 0, 40)
        return f"afftdn=nr={amount:.1f}:nf=-30" if amount >= 0.5 else ""
    if kind == "leveler":
        # Насколько можно подтянуть тихое место (0 — выключено).
        gain = _number(effect, "strength", 0, 0, 30)
        return f"dynaudnorm=f=250:g=15:p=0.95:m={gain:.1f}" if gain >= 0.5 else ""
    if kind == "gain":
        # Усиление одного клипа (0 — без изменений).
        db = _number(effect, "db", 0, 0, 20)
        return f"volume={db:.1f}dB" if db > 0.01 else ""
    if kind == "echo":
        delay = _number(effect, "delay", 300, 20, 1500)
        decay = _number(effect, "decay", 40, 5, 90) / 100
        return f"aecho=0.8:0.9:{delay:.0f}:{decay:.2f}"
    if kind == "compressor":
        # Всё, что громче порога, сжимается в `ratio` раз, а затем весь звук
        # поднимается на `makeup` (0/0/0 — выключено).
        threshold = _number(effect, "threshold", 0, -40, 0)
        ratio = _number(effect, "ratio", 0, 0, 10)
        makeup = _number(effect, "makeup", 0, 0, 20)
        if ratio <= 0.01 and makeup <= 0.01:
            return ""
        return (
            f"acompressor=threshold={10 ** (threshold / 20):.6f}:ratio={max(1.0, ratio):.1f}"
            f":attack=10:release=150:makeup={10 ** (makeup / 20):.4f}"
        )
    if kind == "gate":
        # Тише порога — приглушается почти до тишины: гул и дыхание в паузах.
        threshold = _number(effect, "threshold", -45, -70, -10)
        return f"agate=threshold={10 ** (threshold / 20):.6f}:ratio=4:attack=5:release=150:range=0.06"
    if kind == "deesser":
        # Резкие «с» и «ш».
        amount = _number(effect, "strength", 50, 0, 100) / 100
        return f"deesser=i={amount:.2f}:m=0.5:f=0.5"
    if kind == "eq":
        low = _number(effect, "low", 0, -12, 12)
        mid = _number(effect, "mid", 0, -12, 12)
        high = _number(effect, "high", 0, -12, 12)
        bands = []
        if low:
            bands.append(f"bass=g={low:.1f}:f=100")
        if mid:
            bands.append(f"equalizer=f=1000:t=q:w=1:g={mid:.1f}")
        if high:
            bands.append(f"treble=g={high:.1f}:f=8000")
        return ",".join(bands)
    return ""


def crop_animated(clip: ComposeClip) -> bool:
    return anim.animated(clip, *CROP_FIELDS)


def crop_filter(clip: ComposeClip) -> str:
    """Обрезка: отрезанное прозрачное, оставшееся на своём месте.

    Не просто ``crop``: тот уменьшил бы картинку, и при вписывании в кадр
    оставшаяся часть растянулась бы на всё место клипа. Человек тянет край
    рамки и ждёт, что отрежется край, а не что картинка прыгнет. Поэтому
    после обрезки картинка добивается прозрачными полями до прежнего размера
    — ровно на том месте, где отрезали. Обрезка идёт после поворота и
    отражения: режут то, что видят.

    Обрезка по ключам сюда не попадает — её собирает ``clip_graph``.
    """
    if crop_animated(clip):
        return ""
    left, top = clip.crop_left, clip.crop_top
    right, bottom = clip.crop_right, clip.crop_bottom
    if max(left, top, right, bottom) < 1e-3:
        return ""
    keep_w = max(0.05, 1 - left - right)
    keep_h = max(0.05, 1 - top - bottom)
    return (
        f"crop=w=iw*{keep_w:.5f}:h=ih*{keep_h:.5f}:x=iw*{left:.5f}:y=ih*{top:.5f},"
        "format=yuva420p,"
        f"pad=w=ceil(iw/{keep_w:.5f}/2)*2:h=ceil(ih/{keep_h:.5f}/2)*2"
        f":x=ow*{left:.5f}:y=oh*{top:.5f}:color=black@0"
    )


def base_chain(clip: ComposeClip, *, seek_pad: float = 0.0) -> str:
    """Задом наперёд, скорость, поворот и отражение — с запятой в конце или ""."""
    parts: list[str] = []
    if clip.reverse and clip.kind == "video":
        parts.append("reverse")
    if clip.kind == "video" and abs(clip.speed - 1.0) > 1e-3:
        # Ускорение — сжать время кадров; лишние кадры потом отбросит fps.
        # Когда вход уже сдвинут к точному началу отрезка (seek_pad > 0), кадр
        # запаса имеет PTS < 0 — вычитать STARTPTS нельзя, иначе он встанет в 0.
        expr = f"PTS/{clip.speed:.4f}" if seek_pad > 0 else f"(PTS-STARTPTS)/{clip.speed:.4f}"
        parts.append(f"setpts={expr}")
    turn = clip.rotate % 360
    if turn == 90:
        parts.append("transpose=clock")
    elif turn == 180:
        parts.append("hflip,vflip")
    elif turn == 270:
        parts.append("transpose=cclock")
    if clip.flip_h:
        parts.append("hflip")
    if clip.flip_v:
        parts.append("vflip")
    return ",".join(parts) + "," if parts else ""


def effect_chain(clip: ComposeClip, *, preview: bool = False, timing: Timing | None = None) -> str:
    """Только эффекты из списка — с запятой в конце или ""."""
    parts = [
        chunk
        for effect in clip.effects
        if effect.on and (chunk := _video_effect(effect, clip, preview, timing))
    ]
    return ",".join(parts) + "," if parts else ""


def video_chain(
    clip: ComposeClip,
    *,
    preview: bool = False,
    timing: Timing | None = None,
    seek_pad: float = 0.0,
) -> str:
    """Фильтры картинки клипа одной цепочкой — с запятой в конце или "".

    Сначала «задом наперёд», поворот и отражение: эффекты должны видеть кадр
    уже в том виде, в каком его покажут, — иначе пикселизация или хромакей
    считались бы по лежащему на боку кадру. Клипу с маской или обрезкой по
    ключам одной цепочки мало — для них ``clip_graph``.
    """
    parts = [
        base_chain(clip, seek_pad=seek_pad).rstrip(","),
        crop_filter(clip),
        effect_chain(clip, preview=preview, timing=timing).rstrip(","),
    ]
    parts = [part for part in parts if part]
    return ",".join(parts) + "," if parts else ""


def blurred_fill(clip: ComposeClip) -> tuple[float, float] | None:
    """Размытый фон под клипом: насколько размыть и насколько притемнить.

    Это не фильтр цепочки, а другая раскладка клипа: под ним та же картинка,
    растянутая на всё его место и размытая. Поэтому его собирает сама сборка,
    а здесь только настройки. ``None`` — эффекта нет или он выключен.
    """
    for effect in clip.effects:
        if effect.on and effect.type == "blurfill":
            return (
                _number(effect, "strength", 30, 5, 80),
                _number(effect, "dim", 20, 0, 80) / 100,
            )
    return None


def stabilizer(clip: ComposeClip) -> "stabilize.Settings | None":
    """Настройки стабилизатора или ``None``, если его нет, он выключен или не применён кнопкой."""
    if clip.kind != "video":
        return None
    for effect in clip.effects:
        if effect.on and effect.type == "stabilize":
            if _number(effect, "applied", 0, 0, 1) < 0.5:
                return None
            settings = stabilize.Settings.from_params(effect.params)
            return settings if settings.active() else None
    return None


def preview_factor(clip: ComposeClip, width: int, height: int) -> float:
    """Во сколько раз можно уменьшить файл для окна программы.

    Столько, чтобы клип в кадре просмотра всё ещё был не мельче своего
    места: у крупного (увеличенного) клипа запас больше.
    """
    if not clip.source_width or not clip.source_height:
        return 1.0
    grow = max(1.0, clip.size, clip.size_y, *(key.v for key in clip.anim.get("size", [])))
    side = max(width, height) * grow
    return min(1.0, side / max(clip.source_width, clip.source_height))


def scaled_for_preview(clip: ComposeClip, factor: float) -> ComposeClip:
    """Копия клипа для уменьшенного файла: всё, что задано в пикселях файла.

    Размер файла (им считаются маска и водяной знак), сила размытия и
    размер квадратов пикселизации — иначе на уменьшенном файле размытие
    вышло бы сильнее, а квадраты крупнее, чем в готовом файле.
    """
    copy = clip.model_copy(deep=True)
    copy.source_width = max(2, int(clip.source_width * factor / 2) * 2)
    copy.source_height = max(2, int(clip.source_height * factor / 2) * 2)
    pixel = {"blur": "strength", "pixelate": "size"}
    for effect in copy.effects:
        param = pixel.get(effect.type)
        if not param:
            continue
        try:
            effect.params[param] = float(effect.params.get(param, 0)) * factor
        except (TypeError, ValueError):
            pass
        field = f"fx.{effect.id}.{param}"
        for key in copy.anim.get(field, []):
            key.v *= factor
    return copy


def has_mask(clip: ComposeClip) -> bool:
    """Маска у картинки, ролика, заливки или корректирующего клипа."""
    return clip.kind in {"video", "image", "color", "effect"} and clip.mask is not None and clip.mask.on


def has_effect_layer_fx(clip: ComposeClip) -> bool:
    """Есть ли на корректирующем клипе хотя бы один поддерживаемый эффект."""
    return any(e.on and e.type in EFFECT_CLIP_TYPES for e in clip.effects)


def patch_padding(clip: ComposeClip, scale_ratio: float = 1.0) -> int:
    """Нужный запас вокруг вырезаемой области для blur и delogo."""
    pad = 0
    for effect in clip.effects:
        if not effect.on:
            continue
        if effect.type == "delogo":
            pad = max(pad, 8)
        elif effect.type == "blur":
            sigma = _number(effect, "strength", 10, 0.5, 80) * scale_ratio
            for key in clip.anim.get(f"fx.{effect.id}.strength", []):
                sigma = max(sigma, float(key.v) * scale_ratio)
            pad = max(pad, min(24, max(8, math.ceil(sigma * 2))))
    return pad


def _prepare_effect_patch_clip(clip: ComposeClip, scale_ratio: float) -> ComposeClip:
    fx_clip = clip.model_copy(deep=True)
    fx_clip.effects = [
        e.model_copy(deep=True)
        for e in clip.effects
        if e.on and e.type in EFFECT_CLIP_TYPES
    ]
    if fx_clip.effects and abs(scale_ratio - 1.0) > 1e-3:
        pixel = {"blur": "strength", "pixelate": "size"}
        for effect in fx_clip.effects:
            param = pixel.get(effect.type)
            if not param:
                continue
            try:
                effect.params[param] = float(effect.params.get(param, 0)) * scale_ratio
            except (TypeError, ValueError):
                pass
            for key in fx_clip.anim.get(f"fx.{effect.id}.{param}", []):
                key.v *= scale_ratio
    return fx_clip


def _delogo_rect_in_patch(
    effect: ClipEffect,
    clip: ComposeClip,
    pw: int,
    ph: int,
    cw: int,
    ch: int,
    dx: int,
    dy: int,
    timing: Timing | None = None,
) -> str:
    if cw < 8 or ch < 8:
        return ""
    if timing is not None and delogo_animated(clip, effect):
        moment = (
            f"(t{timing.skip - timing.offset:+.4f})" if timing.offset else f"(t+{timing.skip:.4f})"
        )
        return _delogo_expr(
            effect, clip, pw, ph, moment,
            dx=dx, dy=dy, cw=cw, ch=ch, defaults=(0.0, 0.0, 100.0, 100.0),
        )
    left = _number(effect, "left", 0, 0, 100) / 100
    top = _number(effect, "top", 0, 0, 100) / 100
    w_pct = _number(effect, "width", 100, 1, 100) / 100
    h_pct = _number(effect, "height", 100, 1, 100) / 100
    rw = max(4, min(cw - 3, round(pw * w_pct)))
    rh = max(4, min(ch - 3, round(ph * h_pct)))
    rx = min(max(1, round(dx + pw * left)), cw - rw - 2)
    ry = min(max(1, round(dy + ph * top)), ch - rh - 2)
    return f"delogo=x={rx}:y={ry}:w={rw}:h={rh}"


def inplace_delogo_filters(
    clip: ComposeClip,
    x0: int,
    y0: int,
    pw: int,
    ph: int,
    width: int,
    height: int,
    *,
    scale_ratio: float = 1.0,
) -> list[str] | None:
    """Фильтры ``delogo`` прямо поверх кадра (без ``split``/``crop``/``overlay``).

    Когда корректирующий клип состоит только из статичной прямоугольной ретуши
    без маски и без затухания, накладывать его напрямую через ``delogo=...:enable=...``
    попиксельно равносильно ``split+overlay``, но убирает цепочку ``split``→``overlay``,
    на которой у ffmpeg при десятке и более слоёв время сборки растёт экспоненциально.
    """
    if width < 8 or height < 8:
        return None
    fx_clip = _prepare_effect_patch_clip(clip, scale_ratio)
    if not fx_clip.effects:
        return None
    out: list[str] = []
    for effect in fx_clip.effects:
        if effect.type != "delogo":
            return None
        if parse_delogo_points(effect) is not None or delogo_animated(fx_clip, effect):
            return None
        left = _number(effect, "left", 0, 0, 100) / 100
        top = _number(effect, "top", 0, 0, 100) / 100
        w_pct = _number(effect, "width", 100, 1, 100) / 100
        h_pct = _number(effect, "height", 100, 1, 100) / 100
        rw = max(4, min(width - 3, round(pw * w_pct)))
        rh = max(4, min(height - 3, round(ph * h_pct)))
        rx = min(max(1, round(x0 + pw * left)), width - rw - 2)
        ry = min(max(1, round(y0 + ph * top)), height - rh - 2)
        out.append(f"delogo=x={rx}:y={ry}:w={rw}:h={rh}")
    return out


def effect_patch_chain(
    clip: ComposeClip,
    pw: int,
    ph: int,
    cw: int,
    ch: int,
    dx: int,
    dy: int,
    *,
    preview: bool,
    timing: Timing,
    scale_ratio: float = 1.0,
) -> str:
    """Цепочка фильтров для корректирующего клипа внутри области ``cw x ch``."""
    fx_clip = _prepare_effect_patch_clip(clip, scale_ratio)
    if not fx_clip.effects:
        return ""

    parts: list[str] = []
    for effect in fx_clip.effects:
        if effect.type == "delogo":
            chunk = _delogo_rect_in_patch(effect, fx_clip, pw, ph, cw, ch, dx, dy, timing)
            if chunk:
                parts.append(chunk)
        else:
            chunk = _video_effect(effect, fx_clip, preview, timing)
            if chunk:
                parts.append(chunk)
    return ",".join(parts)


def effect_patch_graph(
    clip: ComposeClip,
    source: str,
    out: str,
    tag: str,
    pw: int,
    ph: int,
    cw: int,
    ch: int,
    dx: int,
    dy: int,
    px0: int,
    py0: int,
    width: int,
    height: int,
    *,
    preview: bool,
    timing: Timing,
    scale_ratio: float = 1.0,
    register_mask: Callable[[Path], str],
    delogo_seq_masks: dict[str, str] | None = None,
) -> list[str]:
    """Граф корректирующего клипа, когда среди эффектов есть многоугольная ретушь."""
    fx_clip = _prepare_effect_patch_clip(clip, scale_ratio)
    if not fx_clip.effects:
        return []

    seq_masks = delogo_seq_masks or {}
    parts: list[str] = []
    pre = f"crop={cw}:{ch}:{px0}:{py0}," if (cw < width or ch < height) else ""
    parts.append(f"{source}{pre}format=yuva420p[{tag}in]")
    cur = f"[{tag}in]"
    step = 0
    batch: list[str] = []

    def flush() -> None:
        nonlocal cur, step
        if not batch:
            return
        nxt = f"[{tag}b{step}]"
        step += 1
        parts.append(f"{cur}{','.join(batch)}{nxt}")
        cur = nxt
        batch.clear()

    for effect in fx_clip.effects:
        if effect.type == "delogo" and effect.id in seq_masks:
            moment = (
                f"(t{timing.skip - timing.offset:+.4f})" if timing.offset else f"(t+{timing.skip:.4f})"
            )
            dl_expr = _delogo_expr(
                effect, fx_clip, pw, ph, moment,
                dx=dx, dy=dy, cw=cw, ch=ch, margin=2, defaults=(0.0, 0.0, 100.0, 100.0),
            )
            if not dl_expr:
                continue
            flush()
            m_in = seq_masks[effect.id]
            t = f"{tag}p{step}"
            step += 1
            shift_pts = f"+{timing.offset:.4f}/TB" if timing.offset else ""
            pad_mask = f",pad={cw}:{ch}:{dx}:{dy}:color=black" if (cw != pw or ch != ph) else ""
            parts.append(f"{cur}format=yuva444p,split[{t}bg][{t}fg]")
            parts.append(f"[{t}fg]{dl_expr},format=yuva444p[{t}dl]")
            parts.append(f"{m_in}setpts=PTS-STARTPTS{shift_pts},format=gray,scale={pw}:{ph}:flags=bilinear{pad_mask}[{t}dm]")
            parts.append(f"[{t}dl][{t}dm]alphamerge=eof_action=repeat:shortest=0[{t}dlp]")
            parts.append(f"[{t}bg][{t}dlp]overlay=eof_action=repeat:shortest=0:format=auto,format=yuva444p[{t}out]")
            cur = f"[{t}out]"
        elif effect.type == "delogo" and parse_delogo_points(effect) is not None:
            spec = delogo_polygon_spec(effect, pw, ph, dx=dx, dy=dy, cw=cw, ch=ch)
            if not spec:
                continue
            flush()
            (bx, by, bw, bh), mask_path = spec
            m_in = register_mask(mask_path)
            t = f"{tag}p{step}"
            step += 1
            parts.append(f"{cur}format=yuva444p,split[{t}bg][{t}fg]")
            parts.append(f"[{t}fg]delogo=x={bx}:y={by}:w={bw}:h={bh},crop={bw}:{bh}:{bx}:{by}:exact=1,format=yuva444p[{t}dl]")
            parts.append(f"{m_in}format=gray[{t}dm]")
            parts.append(f"[{t}dl][{t}dm]alphamerge=eof_action=repeat:shortest=0[{t}dlp]")
            parts.append(f"[{t}bg][{t}dlp]overlay=x={bx}:y={by}:eof_action=repeat:shortest=0:format=auto,format=yuva444p[{t}out]")
            cur = f"[{t}out]"
        elif effect.type == "delogo":
            chunk = _delogo_rect_in_patch(effect, fx_clip, pw, ph, cw, ch, dx, dy, timing)
            if chunk:
                batch.append(chunk)
        else:
            chunk = _video_effect(effect, fx_clip, preview, timing)
            if chunk:
                batch.append(chunk)

    flush()
    tail = f"crop={pw}:{ph}:{dx}:{dy}," if (cw != pw or ch != ph) else ""
    parts.append(f"{cur}{tail}format=gbrap{out}")
    return parts


def _mask_rotate_filter(clip: ComposeClip, moment: str) -> str:
    """Поворот маски по часовой стрелке в градусах (для static и animated угла)."""
    assert clip.mask is not None
    if abs(clip.mask.angle) <= 1e-4 and not anim.animated(clip, "mask.angle"):
        return ""
    expr = anim.expression(clip, "mask.angle", moment)
    return f",rotate=a='({expr})*PI/180':ow='ceil(hypot(iw,ih))':oh='ceil(hypot(iw,ih))':c=black"


def _matte_overlay_filters(
    clip: ComposeClip,
    bg_in: str,
    shape: str,
    tag: str,
    w: int,
    h: int,
    moment: str,
) -> list[str]:
    """Собирает одноканальную маску ``[{tag}m]``; при анимации — с субпиксельным сглаживанием."""
    px, py = mask_margin(clip)
    wide = anim.expression(clip, "mask.w", moment)
    tall = anim.expression(clip, "mask.h", moment)
    mx = anim.expression(clip, "mask.x", moment)
    my = anim.expression(clip, "mask.y", moment)
    rot = _mask_rotate_filter(clip, moment)

    if anim.animated_prefix(clip, "mask."):
        # 4x на небольших кадрах и 2x на HD: без суперсэмплинга и format=yuv444
        # движение и масштаб маски дёргаются шагами по 2 пикселя («лесенкой»).
        ss = 4 if max(w, h) <= 720 else 2
        sw, sh = w * ss, h * ss
        return [
            f"{bg_in}format=gray,lut=c0=0,scale={sw}:{sh}:flags=neighbor[{tag}mb]",
            (
                f"{shape}format=gray,scale=w='max(2,round({sw}*({wide})*{1 + 2 * px:.5f}))'"
                f":h='max(2,round({sh}*({tall})*{1 + 2 * py:.5f}))':eval=frame{rot}[{tag}ms]"
            ),
            (
                f"[{tag}mb][{tag}ms]overlay=x='round(W*({mx})-w/2)'"
                f":y='round(H*({my})-h/2)':eval=frame:format=yuv444,"
                f"scale={w}:{h}:flags=area,format=gray[{tag}m]"
            ),
        ]

    return [
        f"{bg_in}format=gray,lut=c0=0[{tag}mb]",
        (
            f"{shape}format=gray,scale=w='max(2,round({w}*({wide})*{1 + 2 * px:.5f}))'"
            f":h='max(2,round({h}*({tall})*{1 + 2 * py:.5f}))':eval=frame{rot}[{tag}ms]"
        ),
        (
            f"[{tag}mb][{tag}ms]overlay=x='round(W*({mx})-w/2)'"
            f":y='round(H*({my})-h/2)':eval=frame:format=yuv444,format=gray[{tag}m]"
        ),
    ]


def patch_mask_filters(
    clip: ComposeClip,
    source: str,
    out: str,
    tag: str,
    shape: str,
    pw: int,
    ph: int,
    timing: Timing,
) -> list[str]:
    """Ограничивает маской ``clip.mask`` область действия корректирующего клипа."""
    mask = clip.mask
    assert mask is not None
    if mask.show_inside and mask.show_outside:
        return [f"{source}null{out}"]

    parts: list[str] = []
    moment = f"(t{timing.skip - timing.offset:+.4f})" if timing.offset else f"(t+{timing.skip:.4f})"
    if points_animated(clip):
        box = min(mask.w * pw, mask.h * ph)
        sigma = _feather(clip) * box / 2 / 2.5
        soft = f",gblur=sigma={sigma:.2f},lut=c0='min(255,2*val)'" if sigma > 0.3 else ""
        parts.append(
            f"{shape}setpts=PTS-STARTPTS,format=gray,scale={pw}:{ph}:flags=bilinear{soft}[{tag}m]"
        )
        cur = source
    else:
        parts.append(f"{source}split[{tag}s][{tag}mc]")
        cur = f"[{tag}s]"
        parts.extend(_matte_overlay_filters(clip, f"[{tag}mc]", shape, tag, pw, ph, moment))

    if feather_animated(clip):
        lines: list[tuple[float, str]] = []
        last = ""
        for number in range(max(1, int(math.ceil(timing.take * timing.fps)) + 1)):
            tau = number / timing.fps
            local = tau + timing.skip
            box = min(
                anim.value_at(clip, "mask.w", local) * pw,
                anim.value_at(clip, "mask.h", local) * ph,
            )
            sigma = f"{max(0.01, anim.value_at(clip, 'mask.feather', local) * box / 2 / 2.5):.2f}"
            if sigma != last:
                lines.append((tau + timing.offset, f"gblur@{tag}mg sigma {sigma}"))
                last = sigma
        first = lines[0][1].rsplit(" ", 1)[1]
        parts.append(
            f"[{tag}m]sendcmd=f={command_file(lines)},gblur@{tag}mg=sigma={first},"
            f"lut=c0='min(255,2*val)'[{tag}mf]"
        )
        matte = f"[{tag}mf]"
    else:
        matte = f"[{tag}m]"

    if mask.show_outside and not mask.show_inside:
        parts.append(f"{matte}lut=c0='255-val'[{tag}vo]")
        matte = f"[{tag}vo]"
    elif not mask.show_inside and not mask.show_outside:
        parts.append(f"{matte}lut=c0=0[{tag}vo]")
        matte = f"[{tag}vo]"

    parts.append(_multiply(cur, matte, out, f"{tag}v"))
    return parts


def needs_graph(clip: ComposeClip) -> bool:
    """Нужен ли клипу граф, а не одна цепочка: маска, обрезка по ключам или полигональная ретушь."""
    return has_mask(clip) or crop_animated(clip) or has_polygon_delogo(clip)


def needs_size(clip: ComposeClip) -> bool:
    """Нужен ли сборке размер файла в пикселях."""
    return has_mask(clip) or any(effect.on and effect.type == "delogo" for effect in clip.effects)


def mask_size(clip: ComposeClip) -> tuple[int, int]:
    """Размер кадра клипа после поворота — в нём считается маска."""
    width, height = clip.source_width, clip.source_height
    if clip.rotate % 180 == 90:
        width, height = height, width
    return width, height


def feather_animated(clip: ComposeClip) -> bool:
    """Мягкость края маски меняется по ключам.

    Тогда картинка формы рисуется резкой, а мягкий край даёт размытие уже
    собранной маски — его силу можно менять на каждом кадре командой.
    """
    return has_mask(clip) and anim.animated(clip, "mask.feather")


def _feather(clip: ComposeClip) -> float:
    """Мягкость, нарисованная в самой картинке формы."""
    assert clip.mask is not None
    return 0.0 if feather_animated(clip) else clip.mask.feather


def mask_margin(clip: ComposeClip) -> tuple[float, float]:
    """Запас вокруг формы на картинке маски — под мягкий край, в долях формы."""
    assert clip.mask is not None
    width, height = mask_size(clip)
    box_w = max(clip.mask.w * width, 2.0)
    box_h = max(clip.mask.h * height, 2.0)
    if clip.mask.shape == "ellipse":
        # Край овала считается в долях самого овала (`shape_render`): у
        # вытянутого вдоль длинной стороны он шире в пикселях. Запас поровну
        # «в пикселях» обрезал его там резкой линией — края не хватало места.
        # Поэтому и запас — та же доля от каждой стороны.
        return _feather(clip) / 2, _feather(clip) / 2
    soft = _feather(clip) * min(box_w, box_h) / 2
    return soft / box_w, soft / box_h


def shape_render(clip: ComposeClip) -> tuple[tuple[int, int], str, float]:
    """Как нарисовать картинку формы маски: размер, выражение `geq`, размытие.

    Картинка — сама форма во весь прямоугольник маски плюс запас под мягкий
    край; на кадре её растягивают до нужного размера. Своя форма рисуется
    резкой (точка внутри многоугольника — по числу пересечений его сторон
    лучом), а мягкий край ей даёт размытие.
    """
    assert clip.mask is not None
    m = clip.mask
    width, height = mask_size(clip)
    box_w = max(m.w * width, 8.0)
    box_h = max(m.h * height, 8.0)
    # Картинка формы — не больше тысячи точек по длинной стороне: её всё равно
    # растягивают, а рисуется она попиксельно.
    ratio = min(1.0, 1000.0 / max(box_w, box_h))
    box_w, box_h = box_w * ratio, box_h * ratio
    px, py = mask_margin(clip)
    full_w = max(8, int(round(box_w * (1 + 2 * px))))
    full_h = max(8, int(round(box_h * (1 + 2 * py))))
    left, top = px * box_w, py * box_h
    hw, hh = box_w / 2, box_h / 2
    cx, cy = left + hw, top + hh
    feather = _feather(clip)
    soft = max(0.5, feather * min(hw, hh))
    if m.shape == "custom" and len(m.points) >= 3:
        points = [
            (left + min(1.2, max(-0.2, u)) * box_w, top + min(1.2, max(-0.2, v)) * box_h)
            for u, v in m.points
        ]
        terms = []
        for (xi, yi), (xj, yj) in zip(points, points[1:] + points[:1]):
            if abs(yj - yi) < 1e-6:
                continue
            terms.append(
                f"abs(gt({yi:.2f},Y+0.5)-gt({yj:.2f},Y+0.5))"
                f"*lt(X+0.5,{(xj - xi) / (yj - yi):.5f}*(Y+0.5-{yi:.2f})+{xi:.2f})"
            )
        inside = f"mod({'+'.join(terms) or '0'},2)"
        return (full_w, full_h), f"255*{inside}", (soft / 2.5 if feather > 0 else 0.0)
    if m.shape == "ellipse":
        distance = f"(hypot((X-{cx:.2f})/{hw:.2f},(Y-{cy:.2f})/{hh:.2f})-1)*{min(hw, hh):.2f}"
    else:
        distance = f"max(abs(X-{cx:.2f})-{hw:.2f},abs(Y-{cy:.2f})-{hh:.2f})"
    # Мягкий край — только снаружи формы: внутри маска видна целиком.
    return (full_w, full_h), f"255*clip(1-max({distance},0)/{soft:.2f},0,1)", 0.0


def points_animated(clip: ComposeClip) -> bool:
    """Своя форма, у которой по ключам меняются сами точки."""
    return (
        has_mask(clip)
        and clip.mask is not None
        and clip.mask.shape == "custom"
        and anim.animated(clip, "mask.points")
    )


#: Длинная сторона кадров маски со своей формой, меняющейся по ключам. Их
#: рисует сама программа, кадр за кадром, — крупнее незачем: край потом
#: всё равно размывается и растягивается до размера клипа.
SEQUENCE_SIDE = 640


def sequence_size(clip: ComposeClip) -> tuple[int, int]:
    width, height = mask_size(clip)
    ratio = min(1.0, SEQUENCE_SIDE / max(width, height, 1))
    return max(8, int(round(width * ratio / 2)) * 2), max(8, int(round(height * ratio / 2)) * 2)


def _rasterize_aa_polygon(width: int, height: int, points: list[tuple[float, float]]) -> bytes:
    """Сглаженный белый многоугольник на чёрном фоне, байты gray."""
    canvas = bytearray(width * height)
    if len(points) < 3:
        return bytes(canvas)
    edges = list(zip(points, points[1:] + points[:1]))
    row_cov = [0.0] * width
    fwidth = float(width)
    for row in range(height):
        for col in range(width):
            row_cov[col] = 0.0
        for sub_y in (row + 0.25, row + 0.75):
            crossings: list[tuple[float, int]] = []
            for (x1, y1), (x2, y2) in edges:
                if (y1 <= sub_y < y2) or (y2 <= sub_y < y1):
                    cx_ = x1 + (sub_y - y1) * (x2 - x1) / (y2 - y1)
                    delta = 1 if y2 > y1 else -1
                    crossings.append((cx_, delta))
            crossings.sort(key=lambda item: item[0])
            winding = 0
            start_x = 0.0
            for cx_, delta in crossings:
                prev = winding
                winding += delta
                if prev == 0 and winding != 0:
                    start_x = cx_
                elif prev != 0 and winding == 0:
                    x0 = max(0.0, min(fwidth, start_x))
                    x1 = max(0.0, min(fwidth, cx_))
                    if x1 <= x0:
                        continue
                    ix0 = int(x0)
                    ix1 = int(x1)
                    if ix0 == ix1:
                        if 0 <= ix0 < width:
                            row_cov[ix0] += 0.5 * (x1 - x0)
                    else:
                        if 0 <= ix0 < width:
                            row_cov[ix0] += 0.5 * (ix0 + 1 - x0)
                        for col in range(max(0, ix0 + 1), min(width, ix1)):
                            row_cov[col] += 0.5
                        if 0 <= ix1 < width and x1 > ix1:
                            row_cov[ix1] += 0.5 * (x1 - ix1)
        base = row * width
        for col in range(width):
            cov = row_cov[col]
            if cov > 0.0:
                canvas[base + col] = 255 if cov >= 1.0 else int(round(cov * 255.0))
    return bytes(canvas)


def delogo_sequence_frame(
    clip: ComposeClip, effect: ClipEffect, local: float, size: tuple[int, int]
) -> bytes:
    """Один кадр анимированной многоугольной маски ретуши, байты gray."""
    width, height = size
    points = [(u * width, v * height) for u, v in delogo_points_at(clip, effect, local)]
    return _rasterize_aa_polygon(width, height, points)


def sequence_frame(clip: ComposeClip, local: float, size: tuple[int, int]) -> bytes:
    """Один кадр маски своей формы: сглаженный белый многоугольник на чёрном, байты gray."""
    assert clip.mask is not None
    width, height = size
    x = anim.value_at(clip, "mask.x", local)
    y = anim.value_at(clip, "mask.y", local)
    w = anim.value_at(clip, "mask.w", local)
    h = anim.value_at(clip, "mask.h", local)
    angle = anim.value_at(clip, "mask.angle", local)
    points = [
        ((x - w / 2 + u * w) * width, (y - h / 2 + v * h) * height)
        for u, v in anim.points_at(clip, local)
    ]
    if abs(angle) > 1e-4:
        rad = math.radians(angle)
        cx, cy = x * width, y * height
        c, s = math.cos(rad), math.sin(rad)
        points = [
            (cx + (px - cx) * c - (py - cy) * s, cy + (px - cx) * s + (py - cy) * c)
            for px, py in points
        ]
    return _rasterize_aa_polygon(width, height, points)


def _multiply(source: str, matte: str, out: str, tag: str) -> str:
    """Умножить прозрачность картинки на чёрно-белую маску того же размера.

    Умножить, а не заменить: иначе у картинки с прозрачным фоном (логотипа)
    фон стал бы чёрным.
    """
    return (
        f"{source}split[{tag}x][{tag}y];[{tag}y]alphaextract[{tag}al];"
        f"[{tag}al]{matte}blend=all_mode=multiply[{tag}am];[{tag}x][{tag}am]alphamerge{out}"
    )


def _apply_effects_graph(
    clip: ComposeClip,
    source: str,
    out: str,
    tag: str,
    *,
    preview: bool,
    timing: Timing,
    delogo_masks: dict[str, tuple[tuple[int, int, int, int] | None, str]],
) -> list[str]:
    """Применяет список эффектов клипа по порядку, смешивая многоугольные ретуши через их маски."""
    parts: list[str] = []
    cur = source
    step = 0
    batch: list[str] = []

    def flush() -> None:
        nonlocal cur, step
        if not batch:
            return
        nxt = f"[{tag}eb{step}]"
        step += 1
        parts.append(f"{cur}{','.join(batch)}{nxt}")
        cur = nxt
        batch.clear()

    for effect in clip.effects:
        if not effect.on:
            continue
        if effect.id in delogo_masks:
            box, m_in = delogo_masks[effect.id]
            if box is None:
                dw, dh = mask_size(clip)
                moment = f"(t+{timing.skip:.4f})"
                dl_expr = _delogo_expr(effect, clip, dw, dh, moment, margin=2)
                if not dl_expr:
                    continue
                flush()
                t = f"{tag}ed{step}"
                step += 1
                parts.append(f"{cur}format=yuva444p,split[{t}bg][{t}fg]")
                parts.append(f"[{t}fg]{dl_expr},format=yuva444p[{t}dl]")
                parts.append(f"{m_in}setpts=PTS-STARTPTS,format=gray,scale={dw}:{dh}:flags=bilinear[{t}dm]")
                parts.append(f"[{t}dl][{t}dm]alphamerge=eof_action=repeat:shortest=0[{t}dlp]")
                parts.append(f"[{t}bg][{t}dlp]overlay=eof_action=repeat:shortest=0:format=auto,format=yuva444p[{t}out]")
                cur = f"[{t}out]"
            else:
                flush()
                bx, by, bw, bh = box
                t = f"{tag}ed{step}"
                step += 1
                parts.append(f"{cur}format=yuva444p,split[{t}bg][{t}fg]")
                parts.append(f"[{t}fg]delogo=x={bx}:y={by}:w={bw}:h={bh},crop={bw}:{bh}:{bx}:{by}:exact=1,format=yuva444p[{t}dl]")
                parts.append(f"{m_in}format=gray[{t}dm]")
                parts.append(f"[{t}dl][{t}dm]alphamerge=eof_action=repeat:shortest=0[{t}dlp]")
                parts.append(f"[{t}bg][{t}dlp]overlay=x={bx}:y={by}:eof_action=repeat:shortest=0:format=auto,format=yuva444p[{t}out]")
                cur = f"[{t}out]"
        else:
            chunk = _video_effect(effect, clip, preview, timing)
            if chunk:
                batch.append(chunk)

    flush()
    parts.append(f"{cur}format=yuva420p{out}")
    return parts


def clip_graph(
    clip: ComposeClip,
    source: str,
    out: str,
    tag: str,
    *,
    shape: str,
    preview: bool,
    timing: Timing,
    delogo_masks: dict[str, tuple[tuple[int, int, int, int] | None, str]] | None = None,
    seek_pad: float = 0.0,
) -> str:
    """Граф клипа с маской, обрезкой по ключам или многоугольной ретушью: от входа до ``out``.

    Маска — картинка формы (``shape`` — её вход), которую на каждом кадре
    растягивают до нужного размера и кладут на чёрный холст размером с клип;
    так её можно двигать и менять ключами без перерисовки. Холст берётся из
    самого клипа, поэтому совпадает с ним и по размеру, и по времени.

    Эффекты «только внутри» или «только снаружи» — клип раздваивается,
    эффекты считаются на копии, копия вырезается маской и ложится поверх.
    Потом — что видно: внутри, снаружи или всё. Последней идёт обрезка.
    """
    moment = f"(t+{timing.skip:.4f})"
    parts = [f"{source}{base_chain(clip, seek_pad=seek_pad)}format=yuva420p[{tag}0]"]
    current = f"[{tag}0]"
    d_masks = delogo_masks or {}
    fx = "" if d_masks else effect_chain(clip, preview=preview, timing=timing)
    has_fx = bool(d_masks) or bool(fx)
    mask = clip.mask if has_mask(clip) and shape else None

    if mask is not None:
        uses: list[str] = []
        if has_fx and mask.effects_area != "all":
            uses.append("fx")
        if not (mask.show_inside and mask.show_outside):
            uses.append("vis")
    else:
        uses = []

    if mask is not None and uses:
        width, height = mask_size(clip)
        if points_animated(clip):
            # Своя форма с меняющимися точками — готовые кадры маски (их
            # рисует программа, см. ``sequence_frame``): растягиваем до
            # размера клипа, мягкий край — размытием, и только наружу:
            # удвоенная яркость размытого края внутри формы снова белая.
            box = min(mask.w * width, mask.h * height)
            sigma = _feather(clip) * box / 2 / 2.5
            soft = f",gblur=sigma={sigma:.2f},lut=c0='min(255,2*val)'" if sigma > 0.3 else ""
            parts.append(
                f"{shape}setpts=PTS-STARTPTS,format=gray,scale={width}:{height}:flags=bilinear{soft}[{tag}m]"
            )
        else:
            parts.append(f"{current}split[{tag}1][{tag}mc]")
            current = f"[{tag}1]"
            parts.extend(_matte_overlay_filters(clip, f"[{tag}mc]", shape, tag, width, height, moment))
        if feather_animated(clip):
            # Мягкий край по ключам: размываем уже собранную маску, силу
            # размытия шлёт sendcmd на каждый кадр. Удвоенная яркость
            # оставляет край мягким только снаружи, как и без ключей.
            lines: list[tuple[float, str]] = []
            last = ""
            for number in range(max(1, int(math.ceil(timing.take * timing.fps)) + 1)):
                local = number / timing.fps + timing.skip
                box = min(
                    anim.value_at(clip, "mask.w", local) * width,
                    anim.value_at(clip, "mask.h", local) * height,
                )
                sigma = f"{max(0.01, anim.value_at(clip, 'mask.feather', local) * box / 2 / 2.5):.2f}"
                if sigma != last:
                    lines.append((number / timing.fps, f"gblur@{tag}mg sigma {sigma}"))
                    last = sigma
            first = lines[0][1].rsplit(" ", 1)[1]
            parts.append(
                f"[{tag}m]sendcmd=f={command_file(lines)},gblur@{tag}mg=sigma={first},"
                f"lut=c0='min(255,2*val)'[{tag}mf]"
            )
            matte = f"[{tag}mf]"
        else:
            matte = f"[{tag}m]"
        if len(uses) == 2:
            parts.append(f"{matte}split[{tag}mfx][{tag}mvis]")
            matte_for = {"fx": f"[{tag}mfx]", "vis": f"[{tag}mvis]"}
        else:
            matte_for = {uses[0]: matte}

        if "fx" in matte_for:
            parts.append(f"{current}split[{tag}o][{tag}e]")
            if d_masks:
                parts.extend(
                    _apply_effects_graph(
                        clip, f"[{tag}e]", f"[{tag}f]", f"{tag}fx",
                        preview=preview, timing=timing, delogo_masks=d_masks,
                    )
                )
            else:
                parts.append(f"[{tag}e]{fx}format=yuva420p[{tag}f]")
            area = matte_for["fx"]
            if mask.effects_area == "outside":
                parts.append(f"{area}lut=c0='255-val'[{tag}fo]")
                area = f"[{tag}fo]"
            parts.append(_multiply(f"[{tag}f]", area, f"[{tag}fm]", f"{tag}f"))
            parts.append(f"[{tag}o][{tag}fm]overlay=format=auto:shortest=1,format=yuva420p[{tag}2]")
            current = f"[{tag}2]"
        elif has_fx:
            if d_masks:
                parts.extend(
                    _apply_effects_graph(
                        clip, current, f"[{tag}2]", f"{tag}fx",
                        preview=preview, timing=timing, delogo_masks=d_masks,
                    )
                )
            else:
                parts.append(f"{current}{fx}format=yuva420p[{tag}2]")
            current = f"[{tag}2]"

        if "vis" in matte_for:
            visible = matte_for["vis"]
            if mask.show_outside and not mask.show_inside:
                parts.append(f"{visible}lut=c0='255-val'[{tag}vo]")
                visible = f"[{tag}vo]"
            elif not mask.show_inside and not mask.show_outside:
                parts.append(f"{visible}lut=c0=0[{tag}vo]")
                visible = f"[{tag}vo]"
            parts.append(_multiply(current, visible, f"[{tag}3]", f"{tag}v"))
            current = f"[{tag}3]"
    elif has_fx:
        if d_masks:
            parts.extend(
                _apply_effects_graph(
                    clip, current, f"[{tag}2]", f"{tag}fx",
                    preview=preview, timing=timing, delogo_masks=d_masks,
                )
            )
        else:
            parts.append(f"{current}{fx}format=yuva420p[{tag}2]")
        current = f"[{tag}2]"

    if crop_animated(clip):
        # Обрезка по ключам — белое окно с резким краем на чёрном холсте,
        # размер и место — формулами от времени.
        left = anim.expression(clip, "cropLeft", moment)
        top = anim.expression(clip, "cropTop", moment)
        right = anim.expression(clip, "cropRight", moment)
        bottom = anim.expression(clip, "cropBottom", moment)
        parts.append(f"{current}split[{tag}4][{tag}cc]")
        parts.append(f"[{tag}cc]format=gray,split[{tag}cb0][{tag}cw0]")
        parts.append(f"[{tag}cb0]lut=c0=0[{tag}cb]")
        parts.append(
            f"[{tag}cw0]lut=c0=255,scale=w='max(2,iw*(1-({left})-({right})))'"
            f":h='max(2,ih*(1-({top})-({bottom})))':eval=frame[{tag}cw]"
        )
        parts.append(
            f"[{tag}cb][{tag}cw]overlay=x='W*({left})':y='H*({top})':eval=frame,format=gray[{tag}cm]"
        )
        parts.append(_multiply(f"[{tag}4]", f"[{tag}cm]", f"[{tag}5]", f"{tag}c"))
        current = f"[{tag}5]"
    else:
        crop = crop_filter(clip)
        if crop:
            parts.append(f"{current}{crop}[{tag}5]")
            current = f"[{tag}5]"

    parts.append(f"{current}null{out}")
    return ";".join(parts)


def audio_chain(clip: ComposeClip) -> str:
    """Фильтры звука клипа — с запятой в конце или пустая строка."""
    parts: list[str] = []
    if clip.reverse:
        parts.append("areverse")
    if abs(clip.speed - 1.0) > 1e-3:
        # atempo меняет скорость, не трогая высоту голоса, — без «бурундука».
        # Медленнее половины за один раз он не умеет — тогда дважды по корню.
        if clip.speed < 0.5:
            half = clip.speed ** 0.5
            parts.append(f"atempo={half:.4f},atempo={half:.4f}")
        else:
            parts.append(f"atempo={clip.speed:.4f}")
    for effect in clip.effects:
        if effect.on:
            chunk = _audio_effect(effect)
            if chunk:
                parts.append(chunk)
    return ",".join(parts) + "," if parts else ""
