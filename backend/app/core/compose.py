"""Монтаж: превращение таймлайна в команду ffmpeg.

Здесь нет запуска процессов — только сборка аргументов, как в ``encode.py``.
Одна и та же функция строит и кадр под иглой, и черновик куска, и итоговый
файл: разница лишь в том, какой отрезок времени просят и чем кодируют.

Главный приём — **в команду попадают только те клипы, которые живут в
запрошенном отрезке**. Кадру под иглой обычно нужен один-два файла, а не весь
монтаж, поэтому игла бегает быстро даже в длинном проекте: замер на монтаже из
четырёх картинок, двух роликов и музыки дал 0.09-0.14 с на кадр.

Как устроена команда:

* каждый клип — отдельный вход ``-i``; картинке дополнительно нужен ``-loop 1``,
  иначе она кончится через один кадр;
* ``-ss``/``-t`` перед входом отрезают от файла ровно нужный кусок — читать
  остальное незачем;
* ``scale``+``pad`` вписывают чужой кадр в кадр проекта, не обрезая его;
* ``setpts=PTS-STARTPTS+смещение/TB`` ставит клип на своё место во времени;
* ``overlay`` кладёт дорожки одна на другую снизу вверх;
* ``adelay``+``amix`` делают то же со звуком.
"""

from __future__ import annotations

import asyncio
import contextlib
import hashlib
import json
import math
import os
import re
import time
import uuid
from pathlib import Path

from .. import paths
from ..models import ComposeClip, ComposeProject, HighlightMark
from . import anim, binaries, effects, encode, fades, fonts, fsutil, stabilize
from .probe import moves as probe_moves
from .probe import probe

#: Черновой кодек: быстрее всего, что есть. Черновик живёт секунды и нужен
#: только чтобы посмотреть. crf 23, а не 30: при 30 сплошная заливка от
#: кадра к кадру дрожала на пару единиц цвета, а время сборки то же самое.
DRAFT_CODEC = [
    "-c:v", "libx264", "-preset", "ultrafast", "-crf", "23", "-pix_fmt", "yuv420p",
]


def draft_codec(use_gpu: bool = False) -> list[str]:
    """Кодек черновика просмотра: процессор или аппаратный H.264 на видеокарте."""
    if not use_gpu:
        return DRAFT_CODEC
    hw = binaries.hardware_codec("h264")
    if hw == "h264_nvenc":
        return ["-c:v", "h264_nvenc", "-preset", "p1", "-rc", "vbr", "-cq", "25", "-b:v", "0", "-pix_fmt", "yuv420p"]
    if hw == "h264_qsv":
        return ["-c:v", "h264_qsv", "-preset", "veryfast", "-global_quality", "25", "-pix_fmt", "yuv420p"]
    if hw == "h264_amf":
        return ["-c:v", "h264_amf", "-quality", "speed", "-rc", "cqp", "-qp_i", "25", "-qp_p", "25", "-pix_fmt", "yuv420p"]
    return DRAFT_CODEC

#: Пометка цвета готового видео: все куски и итог — одинаково, bt709.
COLOUR_TAGS = [
    "-colorspace", "bt709", "-color_primaries", "bt709", "-color_trc", "bt709", "-color_range", "tv",
]

#: Затухание короче этого не пишем в команду. Клипы, поставленные встык,
#: пересекаются на миллионные доли секунды — обычная погрешность дробных
#: чисел. На слух такого затухания нет, а ffmpeg от него падал: очень малое
#: число записывается в научном виде (``1.77636e-15``), а он такую запись
#: длительности не понимает. Поэтому все длительности ниже выводятся как
#: обычные дроби (``.3f``), а совсем короткие отбрасываются.
MIN_FADE = 0.01

#: Обратный слэш. В путях меняем его на прямой, а двоеточие закрываем им же.
BACKSLASH = chr(92)
#: Знаки конца строки: возврат каретки и перевод строки.
CARRIAGE_RETURN = chr(13)
LINE_FEED = chr(10)


def apply_crossfades(project: ComposeProject) -> None:
    """Делает перетекание там, где клипы наложились друг на друга.

    Наложение — это и есть просьба о переходе: человек подвинул кусок на
    соседа, потому что хочет, чтобы один сменился другим, а не чтобы верхний
    просто закрыл нижний резкой границей. Поэтому в зоне пересечения верхний
    (тот, что начинается позже) проявляется, а нижний уходит — и картинка, и
    звук.

    Руками заданное затухание сильнее: если человек сам вытянул уголок
    длиннее, чем зона наложения, остаётся его значение.
    """
    for track in project.tracks:
        clips = sorted(track.clips, key=lambda clip: clip.start)
        for lower, upper in zip(clips, clips[1:]):
            overlap = (lower.start + lower.duration) - upper.start
            if overlap <= MIN_FADE:
                continue
            # Перехлёст не может быть длиннее самих клипов.
            span = min(overlap, lower.duration, upper.duration)
            upper.fade_in = max(upper.fade_in, span)
            lower.fade_out = max(lower.fade_out, span)


def track_audible(project: ComposeProject, track) -> bool:
    """Попадает ли дорожка в сборку: не выключена (M) и не заглушена чужим S.

    Соло действует среди дорожек своего вида: соло звука не прячет картинку.
    """
    if track.muted:
        return False
    soloed = any(item.solo for item in project.tracks if item.kind == track.kind)
    return track.solo or not soloed


def clips_at(project: ComposeProject, at: float, span: float) -> list[tuple[int, ComposeClip]]:
    """Клипы, попадающие в отрезок ``[at, at+span]``, снизу вверх по слоям.

    Возвращает вместе с номером дорожки: он задаёт порядок наложения. Верхняя
    дорожка на таймлайне — верхний слой в кадре, как в монтажных программах,
    поэтому нижние дорожки идут первыми. Внутри одной дорожки выше тот клип,
    который начинается позже.
    """
    found: list[tuple[int, ComposeClip]] = []
    for layer, track in enumerate(project.tracks):
        if not track_audible(project, track):
            continue
        # Эффекты дорожки идут после своих эффектов клипа. Стабилизатор
        # дорожке не положен: он готовит копию каждого ролика заранее.
        extra = [
            effect.model_copy(deep=True)
            for effect in track.effects
            if effect.on and effect.type != "stabilize"
        ]
        for clip in track.clips:
            if clip.start < at + span and clip.end > at:
                if extra:
                    clip = clip.model_copy(update={"effects": [*clip.effects, *extra]})
                # Уровень дорожки складываем с уровнем клипа здесь, а не
                # правим сам клип: тогда сборку можно звать сколько угодно раз
                # подряд, и громкость не будет умножаться сама на себя.
                if track.level != 1.0:
                    update = {
                        "volume": min(4.0, clip.volume * track.level),
                        "opacity": min(1.0, clip.opacity * track.level),
                    }
                    if clip.anim.get("opacity"):
                        # Ключи непрозрачности — тоже на уровень дорожки.
                        update["anim"] = {
                            **clip.anim,
                            "opacity": [
                                key.model_copy(update={"v": min(1.0, key.v * track.level)})
                                for key in clip.anim["opacity"]
                            ],
                        }
                    clip = clip.model_copy(update=update)
                found.append((layer, clip))
    found.sort(key=lambda item: (-item[0], item[1].start))
    return found


def _window(clip: ComposeClip, at: float, span: float) -> tuple[float, float, float]:
    """Что берём от клипа в этом окне: откуда читать, сколько и когда показать.

    У клипа «задом наперёд» кусок берётся с другого конца: начало окна — это
    конец отрезка файла. Прочитанный кусок потом разворачивает фильтр
    ``reverse`` — так и кадр под иглой, и кусок просмотра показывают ровно то
    место, что окажется в готовом файле.
    """
    # Сколько клипа уже прошло к началу окна. Всё, что про время таймлайна,
    # в секундах таймлайна; про файл — умножаем на скорость: ускоренный вдвое
    # клип за секунду таймлайна проходит две секунды файла.
    skip = max(0.0, at - clip.start)
    offset = max(0.0, clip.start - at)
    take = max(min(clip.duration - skip, span - offset), 0.0)
    speed = clip.speed if clip.kind in {"video", "audio"} else 1.0
    if clip.reverse:
        seek = clip.source_in + max(0.0, clip.duration - skip - take) * speed
    else:
        seek = clip.source_in + skip * speed
    return seek, take, offset


def _still_seek(clip: ComposeClip, at: float, fps: float) -> float:
    """Откуда читать ролик ради одного кадра под иглой.

    В готовом файле кадр монтажа показывает последний кадр ролика, который
    успел начаться к этому моменту (``fps`` округляет время кадра до
    ближайшего кадра монтажа). Чтение с ``-ss`` же отдаёт первый кадр *после*
    момента — и на склейке окно просмотра показывало уже новую сцену, когда в
    файле была ещё прежняя. Поэтому ищем начало нужного кадра сами, по сетке
    кадров ролика.
    """
    rate = clip.source_fps
    skip = max(0.0, at - clip.start)
    limit = clip.source_in + (skip + 0.5 / max(fps, 1)) * clip.speed
    frame = max(0, math.ceil(limit * rate - 1e-6) - 1)
    # Не зажимаем снизу по clip.source_in: если source_in лежит на дробной секунде
    # (например 706/24 = 29.41666...), округление вверх до 29.4167 в `-ss` пропустит
    # кадр 706 и покажет следующий.
    return max(frame / rate - 0.25 / rate, 0.0)


def _fps_filter(fps: float, start_zero: bool = False) -> str:
    """Фильтр частоты кадров; с ``start_zero`` отбрасывает кадр запаса до ``t = 0``."""
    return f"fps={rate(fps)}:start_time=0" if start_zero else f"fps={rate(fps)}"


def fit_filter(width: int, height: int, fps: float, *, start_zero: bool = False) -> str:
    """Вписать чужой кадр в кадр проекта, добив поля чёрным.

    Именно вписать, а не обрезать: человек положил на дорожку свой файл и не
    ожидает, что программа отрежет ему полкадра. Вертикальное видео в
    горизонтальном проекте получит чёрные поля по бокам — так же, как это
    делают монтажные программы.

    Поля прозрачные, а не чёрные. Под нижним слоем и так лежит чёрный фон, так
    что на глаз разницы нет, зато на верхних слоях сквозь поля виден нижний:
    иначе логотип с прозрачностью, положенный поверх видео, закрывал бы его
    чёрными полосами по бокам.
    """
    return (
        f"scale={width}:{height}:force_original_aspect_ratio=decrease:flags=lanczos,"
        f"format=yuva420p,pad={width}:{height}:-1:-1:color=black@0,setsar=1,{_fps_filter(fps, start_zero)}"
    )


def _even(value: int) -> int:
    """Кодировщики не берут нечётные размеры кадра."""
    return max(2, value - value % 2)


def rate(fps: float) -> str:
    """Частота кадров для ffmpeg — точной дробью.

    Частоты «как в телевидении» — 23.976, 29.97, 59.94 — на самом деле
    24000/1001, 30000/1001, 60000/1001. Записанные десятичной дробью, они
    расходились бы с настоящими на тысячные, и за минуту набегал бы кадр.
    """
    whole = round(fps)
    if abs(fps - whole) < 1e-6:
        return str(whole)
    ntsc = round(fps * 1.001)
    if abs(fps - ntsc * 1000 / 1001) < 1e-3:
        return f"{ntsc * 1000}/1001"
    return f"{fps:.6f}"


def _place_in_time(offset: float) -> str:
    """Сдвиг клипа на его место в куске — `setpts` с округлением до кадра.

    Смещение раньше писалось с точностью до тысячной (6.033 вместо 6.0333…),
    а ffmpeg переводит его в номер кадра, отбрасывая дробную часть: выходило
    180 вместо 181. Клип вставал на кадр раньше и на последнем кадре куска
    уже кончался — заливка на стыке кусков пропадала на кадр. Пишем точно и
    округляем сами.
    """
    return f"PTS-STARTPTS+round({offset:.6f}/TB)"


def _frames_span(take: float, fps: float) -> str:
    """`-t` для входа без файла (заливка, надпись, повтор картинки).

    `-t` оставляет только кадры, целиком уложившиеся в срок, и при округлении
    длины вниз терялся последний кадр. Срок — середина кадра после нужного
    числа кадров: их выходит ровно столько, сколько длится клип в куске.
    """
    frames = max(1, round(take * fps))
    return f"{(frames + 0.5) / fps:.6f}"


def _frames_trim(offset: float, take: float, fps: float) -> str:
    """Слой клипа — ровно до кадра, на котором клип кончается.

    `fps` в конце цепочки клипа на последнем кадре входа выпускал ещё один:
    клип стоял на экране на кадр дольше. На стыке двух надписей кадр шли обе
    разом, а заливка под второй (обычный цвет, без этой беды) уже сменилась.
    Кадры считаем от места клипа в куске — так же, как ставит его `setpts`:
    конец одного клипа и начало следующего попадают на один и тот же кадр.
    """
    frames = round((offset + take) * fps) - round(offset * fps)
    return f"trim=end_frame={max(1, frames)},"


def _even_near(value: float) -> int:
    """То же, но к ближайшему чётному, а не всегда вниз.

    Округление вниз само по себе сдвигало клип: середина стоит там, где её
    поставили, а ширина отнималась только с одной стороны — и край уезжал
    вправо на полпикселя. На сетке из одинаковых картинок это видно сразу:
    ряд выглядит неровным.
    """
    return max(2, int(round(value / 2)) * 2)


def zoom_filter(clip: ComposeClip, width: int, height: int) -> str:
    """Приближение внутри кадра: увеличиваем и обрезаем по краям."""
    if clip.zoom <= 1.0:
        return ""
    big_w = max(2, int(width * clip.zoom) // 2 * 2)
    big_h = max(2, int(height * clip.zoom) // 2 * 2)
    return f",scale={big_w}:{big_h}:flags=lanczos,crop={width}:{height}"


#: Показатели места и размера клипа в кадре.
PLACE_FIELDS = ("x", "y", "size", "sizeY")


def animated(clip: ComposeClip) -> bool:
    """Меняются ли место или размер клипа по ключам."""
    return clip.kind in {"video", "image", "color"} and anim.animated(clip, *PLACE_FIELDS)


def _rotate_fill_filter(clip: ComposeClip, width: int, height: int, skip: float) -> str:
    """Поворот заливки по своей оси (статичный или по ключам) с прозрачными полями."""
    if clip.kind != "color":
        return ""
    if not anim.animated(clip, "angle") and abs(clip.angle) <= 1e-4:
        return ""
    pad = ",format=rgba,pad=iw+2:ih+2:1:1:color=black@0"
    if anim.animated(clip, "angle"):
        moment = f"(t+{skip:.4f})"
        a_expr = f"({anim.expression(clip, 'angle', moment)})*PI/180"
        if anim.animated(clip, "size", "sizeY"):
            max_w = max([clip.size, *(k.v for k in clip.anim.get("size", []))])
            base_h = clip.size_y if clip.size_y > 0 else clip.size
            max_h = max([base_h, *(k.v for k in clip.anim.get("sizeY", []))])
            diag = _even(int(math.ceil(math.hypot(width * max_w, height * max_h))) + 6)
            return f"{pad},rotate='{a_expr}':ow={diag}:oh={diag}:c=black@0:bilinear=1"
        return f"{pad},rotate='{a_expr}':ow='hypot(iw,ih)':oh='hypot(iw,ih)':c=black@0:bilinear=1"
    rad = math.radians(clip.angle)
    return f"{pad},rotate={rad:.6f}:ow='rotw({rad:.6f})':oh='roth({rad:.6f})':c=black@0:bilinear=1"


def animated_place_filter(
    clip: ComposeClip, width: int, height: int, fps: float, skip: float, *, start_zero: bool = False
) -> str:
    """Размер по ключам, кадр за кадром.

    ``t`` внутри цепочки клипа отсчитывается от начала прочитанного куска, а
    ключи — от начала клипа; ``skip`` — сколько клипа прошло до куска.
    """
    moment = f"(t+{skip:.4f})"
    size = anim.expression(clip, "size", moment)
    tall = anim.expression(clip, "sizeY", moment)
    if clip.kind == "color":
        rot = _rotate_fill_filter(clip, width, height, skip)
        if clip.fill_image:
            # Картинка заливки нарисована под размер без ключей — вместе с
            # запасом под тень растягиваем её в той же пропорции.
            base_w = max(clip.size, 1e-3)
            base_h = max(clip.size_y if clip.size_y > 0 else clip.size, 1e-3)
            return (
                f"format=rgba,scale=w='max(2,round(iw*({size})/{base_w:.5f}))'"
                f":h='max(2,round(ih*({tall})/{base_h:.5f}))':eval=frame{rot},setsar=1,fps={rate(fps)}"
            )
        # У сплошного цвета формы нет — он занимает место целиком.
        return (
            f"format=rgba,scale=w='max(2,round({width}*({size})))':h='max(2,round({height}*({tall})))'"
            f":eval=frame{rot},setsar=1,fps={rate(fps)}"
        )
    return (
        f"format=gbrap,scale=w='max(2,round({width}*({size})))':h='max(2,round({height}*({tall})))'"
        f":force_original_aspect_ratio=decrease:eval=frame:flags=bicubic,setsar=1,{_fps_filter(fps, start_zero)}"
    )


def is_placed(clip: ComposeClip) -> bool:
    """Двигали ли клип по кадру или меняли его размер."""
    if animated(clip):
        return True
    if clip.kind == "text":
        # У надписи двигается сам текст внутри слоя, а слой всегда во весь
        # кадр: иначе буквы пришлось бы масштабировать вместе с ним.
        return False
    if clip.kind == "color" and (abs(clip.angle) > 1e-4 or anim.animated(clip, "angle")):
        return True
    if is_decorated_fill(clip):
        # Украшенная заливка — готовая картинка своего размера. Вписывать её
        # в кадр с полями нельзя: рамка и тень оказались бы не на месте.
        return True
    return (
        abs(clip.size - 1.0) > 1e-6
        or clip.size_y > 0
        or abs(clip.x - 0.5) > 1e-6
        or abs(clip.y - 0.5) > 1e-6
    )


def clip_box(clip: ComposeClip, width: int, height: int) -> tuple[int, int]:
    """Прямоугольник, отведённый клипу, в пикселях кадра.

    Это именно место под клип, а не сам клип: картинка вписывается внутрь,
    сохраняя свою форму, поэтому вертикальное видео займёт только середину
    прямоугольника. Считать высоту по форме файла нельзя — у вертикального
    ролика такое «место» вылезало за кадр в несколько раз, и размер прыгал.
    """
    tall = clip.size_y if clip.size_y > 0 else clip.size
    if clip.kind in {"color", "effect"}:
        # Заливке чётность не нужна: она сплошная и сводится в yuv444p.
        # С чётной стороной её край в кадре поменьше (окно просмотра,
        # черновик 360p) уезжал на пиксель от того, что в готовом файле.
        return max(1, round(width * clip.size)), max(1, round(height * tall))
    return _even_near(width * clip.size), _even_near(height * tall)


def place_filter(
    clip: ComposeClip, width: int, height: int, fps: float, skip: float = 0.0, *, start_zero: bool = False
) -> str:
    """Во весь кадр или своим размером в своём месте.

    Нетронутый клип вписывается в кадр как обычно — с чёрными полями, если
    форма не совпала. Переставленному или изменённому поля не нужны и вредны:
    чёрная рамка вокруг накрыла бы то, что лежит под ним, а ради этого
    «картинку в картинке» и делают. Размер считается от кадра: 0.5 — вчетверо
    меньше, 2 — вдвое крупнее кадра, лишнее уйдёт за края.

    Приближение у переставленного клипа отрезает края у **исходника**, до
    подгонки размера, — иначе картинку растянуло бы.
    """
    if clip.kind == "text":
        # Слой уже размером с кадр — подгонять нечего, остаётся написать.
        # Готовая картинка надписи — сразу в RGB с прозрачностью (gbrap), в
        # котором слои и сводятся (`overlay=format=gbrp`), и до размножения
        # кадров: перевод делается один раз на картинку, размноженные кадры —
        # ссылки на неё. Прежде слой уходил в yuva420p после размножения, и
        # каждый из 60 кадров в секунду переводился дважды — туда и обратно в
        # RGB у наложения. Кусок с субтитрами собирается в 1.5–1.9 раза
        # быстрее, картинка та же (PSNR 59 дБ). Только у надписей: у роликов
        # и заливок пометки цвета разные, и там такая замена сдвигала цвет.
        if clip.text_image.endswith(".mkv"):
            # Кадр на состояние: размножаем по частоте монтажа и вырезаем
            # кусок, начиная с ``skip`` секунды надписи.
            return (
                f"format=gbrap,fps={rate(fps)},trim=start={skip:.4f},setpts=PTS-STARTPTS,"
                "setsar=1"
            )
        if clip.text_image:
            return f"format=gbrap,setsar=1,fps={rate(fps)}"
        if abs(clip.angle) > 1e-4 or anim.animated(clip, "angle"):
            moment = f"(t+{skip:.4f})"
            x_expr = anim.expression(clip, "x", moment) if anim.animated(clip, "x") else f"{clip.x:.5f}"
            y_expr = anim.expression(clip, "y", moment) if anim.animated(clip, "y") else f"{clip.y:.5f}"
            a_expr = (
                f"({anim.expression(clip, 'angle', moment)})*PI/180"
                if anim.animated(clip, "angle")
                else f"{math.radians(clip.angle):.6f}"
            )
            centered_anim = {k: v for k, v in clip.anim.items() if k not in ("x", "y", "angle")}
            centered = clip.model_copy(update={"x": 0.5, "y": 0.5, "angle": 0.0, "anim": centered_anim})
            inner = (
                text_layers(centered, width, height, skip).removesuffix(",format=yuva420p")
                if text_layered(centered)
                else text_filter(centered, width, height, skip)
            )
            size_s = _even(int(math.ceil(math.hypot(width, height))) + 4)
            pad_x = round((size_s - width) / 2.0)
            pad_y = round((size_s - height) / 2.0)
            rtag = "trot" + hashlib.sha1(clip.id.encode("utf-8")).hexdigest()[:8]
            return (
                f"split=2[{rtag}bg][{rtag}fg];"
                f"[{rtag}fg]{inner},format=rgba,pad={size_s}:{size_s}:{pad_x}:{pad_y}:color=black@0,"
                f"rotate='{a_expr}':c=black@0:bilinear=1[{rtag}rot];"
                f"[{rtag}bg][{rtag}rot]overlay=x='round({width}*({x_expr})-{size_s / 2:.1f})'"
                f":y='round({height}*({y_expr})-{size_s / 2:.1f})':eval=frame:format=auto,"
                f"setsar=1,fps={rate(fps)}"
            )
        if text_layered(clip):
            return f"{text_layers(clip, width, height, skip)},setsar=1,fps={rate(fps)}"
        return f"{text_filter(clip, width, height, skip)},setsar=1,fps={rate(fps)}"

    if not is_placed(clip):
        return fit_filter(width, height, fps, start_zero=start_zero) + zoom_filter(clip, width, height)

    if clip.kind == "color" and clip.fill_image:
        return f"format=rgba{_rotate_fill_filter(clip, width, height, skip)},setsar=1,fps={rate(fps)}"

    box_w, box_h = clip_box(clip, width, height)
    parts: list[str] = []
    if clip.zoom > 1.0:
        parts.append(f"crop=iw/{clip.zoom:.3f}:ih/{clip.zoom:.3f}")
    # Заливка занимает прямоугольник целиком: у сплошного цвета формы нет, и
    # вписывать его с полями бессмысленно. Картинка и ролик форму сохраняют —
    # растянутое лицо человек точно не заказывал.
    fit = "" if clip.kind == "color" else ":force_original_aspect_ratio=decrease"
    parts.append(f"scale={box_w}:{box_h}{fit}:flags=lanczos" + _rotate_fill_filter(clip, width, height, skip))
    parts.append("setsar=1")
    parts.append(_fps_filter(fps, start_zero))
    return ",".join(parts)


#: Сколько держим файлы с надписями, прежде чем убрать за собой.
_TEXT_AGE = 6 * 3600


def _escaped(path: str) -> str:
    """Путь внутри значения фильтра ffmpeg.

    Двоеточие разделяет настройки фильтра, поэтому в «C:/Windows» его надо
    закрыть — причём **дважды**: строку разбирают в два захода, и одиночный
    обратный слэш съедается на первом. С одним ffmpeg отвечает «No option
    name near '/Windows/...'». Слэши заодно разворачиваем в прямые: их
    понимают обе стороны.
    """
    return path.replace(BACKSLASH, "/").replace(":", BACKSLASH * 2 + ":")


def _colour(value: str, alpha: float = 1.0) -> str:
    """Цвет для ffmpeg: решётку он не понимает, прозрачность пишется через @."""
    clean = value.lstrip("#")
    if alpha >= 1.0:
        return f"0x{clean}"
    return f"0x{clean}@{max(0.0, alpha):.3f}"


def text_file(text: str) -> Path:
    """Кладёт надпись в файл и отдаёт путь к нему.

    Текст передаём файлом, а не прямо в команду: в надписи бывают двоеточия,
    кавычки, проценты и переводы строк — всё то, что ffmpeg разбирает как
    разметку, и экранировать это вручную значит однажды ошибиться. Имя файла
    считаем по самому тексту, поэтому одна и та же надпись не плодит копий.
    """
    folder = paths.data_dir() / "text"
    folder.mkdir(parents=True, exist_ok=True)
    # Перевод строки — только один знак. Записанный обычным способом, текст на
    # Windows получал на каждый перевод пару знаков «возврат каретки + перевод
    # строки», и ffmpeg засчитывал оба: между строками надписи в готовом
    # файле вставала пустая строка. Пишем байты сами.
    clean = text.replace(CARRIAGE_RETURN + LINE_FEED, LINE_FEED).replace(CARRIAGE_RETURN, LINE_FEED)
    stamp = hashlib.sha1(clean.encode("utf-8")).hexdigest()[:16]
    # Приставка в имени — чтобы не взять из кэша файл, записанный по-старому.
    target = folder / f"lf-{stamp}.txt"
    if target.exists():
        # Надпись снова нужна — она свежая. Без этого файл, записанный давно,
        # тут же стирался чисткой ниже как старый, и сборка падала на «Cannot
        # read file» — у надписи, которую просто долго не меняли.
        with contextlib.suppress(OSError):
            os.utime(target)
    else:
        target.write_bytes(clean.encode("utf-8"))
    # Заодно подчищаем надписи, которые больше никому не нужны.
    _sweep(folder, target, _TEXT_AGE)
    return target


#: Когда последний раз чистили каждую папку: путь — время.
_swept: dict[Path, float] = {}


def _sweep(folder: Path, keep: Path, age: float) -> None:
    """Убирает из папки файлы старше ``age`` секунд — не чаще раза в час.

    Прежде папку перебирали на каждый записанный файл. В папке текстов
    надписей у автора было больше трёх тысяч файлов, а на кусок просмотра
    с субтитрами «слово за словом» их пишется сотни: перебор занимал
    секунды и всё это время держал сервер — кусок в 12 секунд собирался
    15, при том что процессор почти не работал.
    """
    now = time.time()
    if now - _swept.get(folder, 0.0) < 3600:
        return
    _swept[folder] = now
    edge = now - age
    for stale in folder.iterdir():
        if stale == keep:
            continue
        with contextlib.suppress(OSError):
            if stale.stat().st_mtime < edge:
                stale.unlink()


def _shadow_on(clip: ComposeClip) -> bool:
    return clip.shadow_on and clip.shadow_alpha > 0 and (
        abs(clip.shadow_x) > 1e-6 or abs(clip.shadow_y) > 1e-6 or clip.shadow_blur > 1e-6
    )


def text_layered(clip: ComposeClip) -> bool:
    """Надпись собирается из слоёв: скруглённая подложка или размытая тень.

    Сам `drawtext` углы подложки не скругляет и тень не размывает. Поэтому
    подложка и тень рисуются отдельными слоями того же текста, и у каждого
    размывается только прозрачность: у подложки потом обрезается по
    половине — углы скругляются, прямые края остаются на месте, у тени
    остаётся размытой. Без этих настроек — один проход, как раньше.
    """
    return (
        (clip.box and (clip.box_radius > 1e-6 or abs(clip.box_shift) > 1e-4))
        or (_shadow_on(clip) and clip.shadow_blur > 1e-6)
        or bool(clip.highlight_marks)
    )


def _rgb(colour: str) -> tuple[int, int, int]:
    clean = colour.lstrip("#")
    return int(clean[0:2], 16), int(clean[2:4], 16), int(clean[4:6], 16)


def text_layers(clip: ComposeClip, width: int, height: int, skip: float = 0.0) -> str:
    """Надпись слоями: подложка, тень, буквы — снизу вверх (`text_layered`)."""
    tag = "tx" + hashlib.sha1(clip.id.encode("utf-8")).hexdigest()[:8]
    branches: list[tuple[str, str]] = []
    if clip.box:
        if clip.box_radius > 1e-6:
            # Скругление: размытая прозрачность, обрезанная по половине, даёт
            # скруглённый угол с радиусом около сигма / 0.537. Цвет ставим
            # ровным по всему слою, чтобы край не темнел от размытия. `lut`
            # и у gbrap называет компоненты R, G, B, A, а не по порядку
            # плоскостей: по порядку плоскостей фиолетовая подложка выходила
            # зелёной.
            # Подложка облегает сами буквы: высота — от верха заглавных первой
            # строки (около 0.72 кегля) до низа последней, плюс отступы. По
            # ней ограничиваем радиус, как это делает окно.
            lines = max(1, clip.text.count("\n") + 1)
            where = fonts.path_for(clip.font, clip.bold, clip.italic)
            step = fonts.line_height(where) if where else 1.15
            tall = (0.72 + (lines - 1) * step) * clip.font_size * height + 2 * clip.box_pad * height
            radius = min(clip.box_radius * height, tall / 2)
            red, green, blue = _rgb(clip.box_color)
            sigma = max(0.5, 0.537 * radius)
            # Край — не обрезка «да/нет» по половине, а плавный спуск шириной
            # в пиксель: у размытой прозрачности на краю наклон около
            # 1 / (2.5 сигмы) на пиксель, и умножение на 2.5 сигмы растягивает
            # его ровно на пиксель. Резкая обрезка давала ступеньки, и край
            # подложки «рассыпался» даже в 1080p. Считаем в 16 битах: в 8
            # битах размытие на большом радиусе даёт всего пару уровней на
            # пиксель, и край гулял. `steps=4` — гауссово размытие точнее
            # обычного приближения.
            steep = 2.5 * sigma
            share = max(0.0, min(1.0, clip.box_alpha))
            branches.append((
                "box",
                f"{text_filter(clip, width, height, skip, role='box')},format=gbrap16le,"
                f"lut=c0={red * 257}:c1={green * 257}:c2={blue * 257},"
                f"gblur=sigma={sigma:.2f}:steps=4:planes=8,"
                f"lut=c3='clip((val-32767.5)*{steep:.3f}+32767.5,0,65535)*{share:.4f}',"
                f"format=gbrap",
            ))
        else:
            branches.append(("box", text_filter(clip, width, height, skip, role="box")))
    if _shadow_on(clip):
        if clip.shadow_blur > 1e-6:
            red, green, blue = _rgb(clip.shadow_color)
            branches.append((
                "shadow",
                f"{text_filter(clip, width, height, skip, role='shadow')},format=gbrap,"
                f"lut=c0={red}:c1={green}:c2={blue},"
                f"gblur=sigma={max(0.3, clip.shadow_blur * height):.2f}:planes=8,"
                f"lut=c3='val*{clip.shadow_alpha:.3f}'",
            ))
        else:
            branches.append(("shadow", text_filter(clip, width, height, skip, role="shadow")))
    if clip.highlight_marks:
        # Выделенные слова (`highlight_rects`): подложки под буквами, сами
        # буквы — без выделенных кусков, поверх — те же буквы цветом
        # выделения, только в своих полосах. Буквы одни и те же, поэтому
        # перекрашенное слово стоит ровно там, где стояло.
        cuts, boxes = highlight_rects(clip, width, height)
        for number, (look, rects) in enumerate(boxes.items()):
            branches.append((f"hb{number}", _highlight_boxes(look, rects)))
        clear = "".join(
            f",drawbox=x={x0}:y={y0}:w={x1 - x0}:h={y1 - y0}:color=black@0:t=fill:replace=1"
            for rects in cuts.values()
            for x0, y0, x1, y1 in rects
        )
        branches.append(("text", text_filter(clip, width, height, skip, role="text") + clear))
        for number, (colour, rects) in enumerate(cuts.items()):
            outside = "".join(
                f",drawbox=x={x0}:y={y0}:w={x1 - x0}:h={y1 - y0}:color=black@0:t=fill:replace=1"
                for x0, y0, x1, y1 in _outside(rects, width, height)
            )
            branches.append((
                f"hc{number}",
                text_filter(clip, width, height, skip, role="text", colour=colour) + outside,
            ))
    else:
        branches.append(("text", text_filter(clip, width, height, skip, role="text")))

    names = [f"[{tag}{role}]" for role, _ in branches]
    graph = [f"split={len(branches)}" + "".join(f"[{tag}in{index}]" for index in range(len(branches)))]
    for index, ((role, chain), name) in enumerate(zip(branches, names)):
        graph.append(f"[{tag}in{index}]{chain}{name}")
    current = names[0]
    for index, name in enumerate(names[1:], start=1):
        nxt = f"[{tag}m{index}]"
        graph.append(f"{current}{name}overlay=format=auto{nxt}")
        current = nxt
    # Последний слой — без метки: дальше цепочка продолжается как обычно.
    graph[-1] = graph[-1][: -len(current)]
    return ";".join(graph) + ",format=yuva420p"


def text_filter(
    clip: ComposeClip,
    width: int,
    height: int,
    skip: float = 0.0,
    role: str = "all",
    colour: str | None = None,
) -> str:
    """Фильтр, рисующий надпись клипа на прозрачном слое.

    Размеры считаем от высоты кадра, а не в пикселях: тот же монтаж,
    переведённый с 720p на 1080p, должен выглядеть так же, а не втрое мельче.
    ``colour`` — другой цвет букв: так рисуются выделенные слова.
    """
    # Слой надписи начинается с начала прочитанного куска, ``skip`` — сколько
    # клипа прошло до него: от этого считаются ключи.
    moment = f"(t+{skip:.4f})"
    where = fonts.path_for(clip.font, clip.bold, clip.italic)
    # Прямых кавычек в фигурных шрифтах часто нет — рисуем парные.
    text = fonts.fit_glyphs(clip.text, fonts.glyph_swaps(where)) if where else clip.text
    parts = [f"textfile={_escaped(str(text_file(text)))}"]
    if where:
        parts.append(f"fontfile={_escaped(where)}")
    if anim.animated(clip, "fontSize"):
        # Размер по ключам — формулой от времени: drawtext пересчитывает её
        # на каждом кадре. Надпись растёт от своей середины.
        size = f"max(1,{height}*({anim.expression(clip, 'fontSize', moment)}))"
        parts.append(f"fontsize='{size}'")
    else:
        size = str(max(1, round(height * clip.font_size)))
        parts.append(f"fontsize={size}")
    # Слои надписи (`text_layers`): у подложки буквы прозрачные, у тени —
    # цвета тени, у самих букв нет ни тени, ни подложки.
    if role == "box":
        parts.append("fontcolor=black@0")
    elif role == "shadow":
        parts.append(f"fontcolor={_colour(clip.shadow_color, 1.0 if clip.shadow_blur > 1e-6 else clip.shadow_alpha)}")
    else:
        parts.append(f"fontcolor={_colour(colour or clip.text_color)}")

    # Строки между собой равняются по середине: у субтитров в две строки
    # разной длины это единственный вид, который не выглядит случайным.
    if clip.align != "left":
        parts.append(f"text_align={'C' if clip.align == 'center' else 'R'}")
    # Строки идут на ту высоту, что записана в самом шрифте, — без добавок.
    # Окно берёт её из того же файла (`fonts.line_height`), поэтому надпись в
    # окне и в готовом файле разбита на строки одинаково.

    # Обводка и тень: без них светлый текст пропадает на светлом кадре.
    if clip.stroke_on and clip.stroke > 0:
        parts.append(f"borderw={max(1, round(height * clip.stroke))}")
        if role == "box":
            parts.append("bordercolor=black@0")
        elif role == "shadow":
            # Тень букв с обводкой — тень всего контура.
            parts.append(f"bordercolor={_colour(clip.shadow_color, 1.0 if clip.shadow_blur > 1e-6 else clip.shadow_alpha)}")
        else:
            parts.append(f"bordercolor={_colour(clip.stroke_color)}")
    if (
        role == "all"
        and clip.shadow_on
        and clip.shadow_alpha > 0
        and (abs(clip.shadow_x) > 1e-6 or abs(clip.shadow_y) > 1e-6)
    ):
        parts.append(f"shadowx={round(height * clip.shadow_x)}")
        parts.append(f"shadowy={round(height * clip.shadow_y)}")
        parts.append(f"shadowcolor={_colour(clip.shadow_color, clip.shadow_alpha)}")
    if clip.box and role in {"all", "box"}:
        parts.append("box=1")
        # Подложку под скругление рисуем непрозрачной: прозрачность ей
        # вернут уже после скругления.
        alpha = 1.0 if role == "box" and clip.box_radius > 1e-6 else clip.box_alpha
        parts.append(f"boxcolor={_colour(clip.box_color, alpha)}")
        parts.append(f"boxborderw={max(0, round(height * clip.box_pad))}")

    # Куда встанет надпись. x и y клипа — это её середина в долях кадра, так
    # же как у картинок: человек двигает текст той же рамкой.
    # По ключам место меняется формулой от времени.
    middle_x = f"w*({anim.expression(clip, 'x', moment)})"
    middle_y = f"h*({anim.expression(clip, 'y', moment)})"
    if role == "shadow":
        # Тень — та же надпись, сдвинутая на сдвиг тени.
        middle_x += f"+{height * clip.shadow_x:.2f}"
        middle_y += f"+{height * clip.shadow_y:.2f}"
    if role == "box" and abs(clip.box_shift) > 1e-4:
        # Подложка — вокруг самих букв, а не их ячеек (`_ink_shift`).
        middle_x += f"+({clip.box_shift:.5f})*{size}"
    # Блок текста всегда центрируется по clip.x; clip.align задаёт только
    # выравнивание строк внутри блока (`text_align`).
    parts.append(f"x='{middle_x}-text_w/2'")
    parts.append(f"y='{middle_y}-text_h/2'")
    return "drawtext=" + ":".join(parts)


def has_rich_text(clip: ComposeClip) -> bool:
    """В надписи есть куски со своим размером/цветом или разноразмерные выделения."""
    return bool(clip.text_spans) or any(abs(item.size - 1.0) > 1e-4 for item in clip.highlights)


async def _rich_text_chain(clip: ComposeClip, width: int, height: int) -> str:
    """Фильтр надписи с произвольными цветами и размерами кусков (включая пустые строки).

    Размеры задаются в долях высоты кадра (``TextSpan.font_size``). Для каждой
    строки её высота зависит только от максимального размера букв в этой строке
    (или размера символа перевода строки для пустых строк), поэтому уменьшение
    размера на пустой строке реально сжимает интервал между строками.
    """
    where = fonts.path_for(clip.font, clip.bold, clip.italic)
    raw = clip.text.replace(CARRIAGE_RETURN + LINE_FEED, LINE_FEED).replace(CARRIAGE_RETURN, LINE_FEED)
    text = fonts.fit_glyphs(raw, fonts.glyph_swaps(where)) if where else raw
    if not where or not text.strip():
        return text_filter(clip, width, height)

    char_colours = [clip.text_color] * len(text)
    char_sizes = [clip.font_size] * len(text)
    char_fonts = [clip.font] * len(text)
    char_boxes: list[int | None] = [None] * len(text)
    for span in clip.text_spans:
        a = max(0, span.start)
        b = min(len(text), span.end)
        for pos in range(a, b):
            if span.color:
                char_colours[pos] = span.color
            if span.font_size > 1e-6:
                char_sizes[pos] = span.font_size
            if span.font:
                char_fonts[pos] = span.font
    for idx, item in enumerate(clip.highlights):
        a = max(0, item.start)
        b = min(len(text), item.end)
        for pos in range(a, b):
            if item.color:
                char_colours[pos] = item.color
            if abs(item.size - 1.0) > 1e-4:
                char_sizes[pos] = char_sizes[pos] * item.size
        if item.box:
            ta, tb = _trimmed(text, a, b)
            for pos in range(ta, tb):
                char_boxes[pos] = idx

    font_paths: dict[str, str] = {clip.font: where}
    for fname in set(char_fonts):
        if fname not in font_paths:
            font_paths[fname] = (fonts.path_for(fname, clip.bold, clip.italic) if fname else where) or where

    lines = text.split(LINE_FEED)
    line_runs: list[list[tuple[int, int, str, str, float, int | None, str]]] = []
    line_max_info: list[tuple[float, str]] = []
    pieces_by_font: dict[str, list[str]] = {}
    seen_pieces: dict[str, set[str]] = {}
    unique_words: list[str] = []
    seen_words: set[str] = set()
    offset = 0
    for line in lines:
        runs: list[tuple[int, int, str, str, float, int | None, str]] = []
        if line:
            tall_idx = max(range(len(line)), key=lambda idx: char_sizes[offset + idx])
            line_max = char_sizes[offset + tall_idx]
            line_where = font_paths[char_fonts[offset + tall_idx]]
            run_start = 0
            cur_key = (
                char_colours[offset],
                round(char_sizes[offset], 6),
                char_boxes[offset],
                char_fonts[offset],
            )
            for i in range(1, len(line) + 1):
                nxt_key = (
                    (
                        char_colours[offset + i],
                        round(char_sizes[offset + i], 6),
                        char_boxes[offset + i],
                        char_fonts[offset + i],
                    )
                    if i < len(line)
                    else None
                )
                if nxt_key != cur_key:
                    col, sz_frac, b_idx, fname = cur_key
                    run_where = font_paths[fname]
                    piece = fonts.fit_glyphs(line[run_start:i], fonts.glyph_swaps(run_where))
                    runs.append((run_start, i, piece, col, sz_frac, b_idx, run_where))
                    bucket = seen_pieces.setdefault(run_where, set())
                    if piece not in bucket:
                        bucket.add(piece)
                        pieces_by_font.setdefault(run_where, []).append(piece)
                    if b_idx is not None and piece.strip() and piece not in seen_words:
                        seen_words.add(piece)
                        unique_words.append(piece)
                    if nxt_key is not None:
                        run_start = i
                        cur_key = nxt_key
        else:
            nl_idx = offset if offset < len(text) else max(0, offset - 1)
            line_max = char_sizes[nl_idx] if text else clip.font_size
            line_where = font_paths[char_fonts[nl_idx]] if text else where
        line_runs.append(runs)
        line_max_info.append((max(1e-4, line_max), line_where))
        offset += len(line) + 1

    async def _empty_list() -> list:
        return []

    font_batches = list(pieces_by_font.items())
    results = await asyncio.gather(
        _glyph_band(where, text),
        _ink_edges(where, unique_words) if unique_words else _empty_list(),
        *(_advances(fw, plist) for fw, plist in font_batches),
    )
    band, edges = results[0], results[1]
    adv_lists = results[2:]
    if band is None or edges is None or any(w is None for w in adv_lists):
        return text_filter(clip, width, height)
    adv_map: dict[tuple[str, str], float] = {}
    for (fw, plist), wlist in zip(font_batches, adv_lists):
        assert wlist is not None
        for p, w in zip(plist, wlist):
            adv_map[(fw, p)] = w
    ink_map = dict(zip(unique_words, edges))

    base_px = max(1.0, height * clip.font_size)
    line_steps: list[float] = []
    line_widths: list[float] = []
    for runs, (max_frac, line_where) in zip(line_runs, line_max_info):
        step = fonts.line_height(line_where)
        line_steps.append(max(1.0, height * max_frac) * step)
        line_widths.append(
            sum(adv_map.get((rw, piece), 0.0) * max(4.0, height * sz_frac) for _, _, piece, _, sz_frac, _, rw in runs)
        )

    total_h = sum(line_steps)
    max_lw = max(line_widths, default=0.0)
    center_x = clip.x * width
    center_y = clip.y * height
    cur_y = center_y - total_h / 2.0

    placed_runs: list[tuple[int, float, float, float, int, str, str, float, int | None, str]] = []
    block_xs: list[float] = []
    block_ys: list[float] = []
    line_boxes: dict[tuple[int, int], list[tuple[float, float, int, str, float]]] = {}

    for line_no, (runs, lw, lh, (max_frac, line_where)) in enumerate(zip(line_runs, line_widths, line_steps, line_max_info)):
        tallest_px = max(1.0, height * max_frac)
        line_step = fonts.line_height(line_where)
        baseline_r = fonts.baseline_ratio(line_where)
        baseline_y = cur_y + tallest_px * baseline_r
        cur_y += lh
        cursor_x = (
            center_x - max_lw / 2.0
            if clip.align == "left"
            else center_x + max_lw / 2.0 - lw
            if clip.align == "right"
            else center_x - lw / 2.0
        )
        for _, _, piece, col, sz_frac, b_idx, run_where in runs:
            px_r = max(4, round(height * sz_frac))
            run_w = adv_map.get((run_where, piece), 0.0) * max(4.0, height * sz_frac)
            if piece.strip():
                placed_runs.append((line_no, cursor_x, cursor_x + run_w, baseline_y, px_r, piece, col, sz_frac, b_idx, run_where))
                block_xs.extend((cursor_x, cursor_x + run_w))
                block_ys.extend((baseline_y - px_r * 0.75, baseline_y + px_r * max(0.15, line_step - baseline_r)))
                if b_idx is not None:
                    line_boxes.setdefault((line_no, b_idx), []).append((cursor_x, run_w, px_r, piece, baseline_y))
            cursor_x += run_w

    if not placed_runs:
        return text_filter(clip, width, height)

    box_rects_by_look: dict[tuple, list[tuple[int, int, int, int]]] = {}
    for (_, b_idx), entries in line_boxes.items():
        if b_idx >= len(clip.highlights):
            continue
        item = clip.highlights[b_idx]
        first_x, _, first_px, first_piece, base_y = entries[0]
        last_x, last_w, last_px, last_piece, _ = entries[-1]
        max_px = float(max(px for _, _, px, _, _ in entries))
        ink_l = ink_map.get(first_piece, (0.0, 0.0))[0] * first_px
        ink_r = ink_map.get(last_piece, (last_w / max(1, last_px), last_w / max(1, last_px)))[1] * last_px
        x0_px = first_x + ink_l - item.box_pad * max_px
        x1_px = last_x + ink_r + item.box_pad * max_px
        middle_px = base_y - max_px * 0.36
        gx0, gx1, gy0, gy1 = plate_geometry(
            item.box_shape, x0_px / max_px, x1_px / max_px, middle_px / max_px, band, item.box_pad,
        )
        rx0 = max(0, min(width, round(gx0 * max_px)))
        rx1 = max(0, min(width, round(gx1 * max_px)))
        ry0 = max(0, min(height, round(gy0 * max_px)))
        ry1 = max(0, min(height, round(gy1 * max_px)))
        if rx1 <= rx0 or ry1 <= ry0:
            continue
        half = min((ry1 - ry0) / 2, (rx1 - rx0) / 2)
        radius = half if item.box_shape in ("pill", "underline") else min(item.box_radius * max_px, half)
        look = (item.box_color, round(item.box_alpha, 3), round(radius, 1), item.box_shape, round(max_px))
        box_rects_by_look.setdefault(look, []).append((rx0, ry0, rx1, ry1))

    border = max(1, round(height * clip.stroke)) if (clip.stroke_on and clip.stroke > 0) else 0
    stroke_col = _colour(clip.stroke_color) if border else ""

    def _draw_nodes(shadow_mode: bool = False) -> str:
        nodes: list[str] = []
        dx = height * clip.shadow_x if shadow_mode else 0.0
        dy = height * clip.shadow_y if shadow_mode else 0.0
        sh_col = (
            _colour(clip.shadow_color, 1.0 if clip.shadow_blur > 1e-6 else clip.shadow_alpha)
            if shadow_mode
            else ""
        )
        for _, rx, _, baseline_y, px_r, piece, col, _, _, run_where in placed_runs:
            parts = [
                f"textfile={_escaped(str(text_file(piece)))}",
                f"fontfile={_escaped(run_where)}",
                f"fontsize={px_r}",
                f"fontcolor={sh_col if shadow_mode else _colour(col)}",
            ]
            if border:
                parts.append(f"borderw={border}")
                parts.append(f"bordercolor={sh_col if shadow_mode else stroke_col}")
            parts.append(f"x={rx + dx:.2f}")
            parts.append(f"y='{baseline_y + dy:.2f}-ascent'")
            nodes.append("drawtext=" + ":".join(parts))
        return ",".join(nodes)

    branches: list[tuple[str, str]] = []
    if clip.box:
        pad_px = round(height * clip.box_pad)
        bx0 = max(0, min(width, round(min(block_xs) - pad_px)))
        bx1 = max(0, min(width, round(max(block_xs) + pad_px)))
        by0 = max(0, min(height, round(min(block_ys) - pad_px)))
        by1 = max(0, min(height, round(max(block_ys) + pad_px)))
        if bx1 > bx0 and by1 > by0:
            half = min((by1 - by0) / 2, (bx1 - bx0) / 2)
            radius = min(clip.box_radius * height, half)
            look = (clip.box_color, round(clip.box_alpha, 3), round(radius, 1), "rect", max(1, round(base_px)))
            branches.append(("box", _highlight_boxes(look, [(bx0, by0, bx1, by1)])))

    for number, (look, rects) in enumerate(box_rects_by_look.items()):
        branches.append((f"hb{number}", _highlight_boxes(look, rects)))

    if _shadow_on(clip):
        sh_chain = _draw_nodes(shadow_mode=True)
        if clip.shadow_blur > 1e-6:
            red, green, blue = _rgb(clip.shadow_color)
            sh_chain = (
                f"{sh_chain},format=gbrap,"
                f"lut=c0={red}:c1={green}:c2={blue},"
                f"gblur=sigma={max(0.3, clip.shadow_blur * height):.2f}:planes=8,"
                f"lut=c3='val*{clip.shadow_alpha:.3f}'"
            )
        branches.append(("shadow", sh_chain))

    text_chain = _draw_nodes(shadow_mode=False)
    if not branches:
        return text_chain
    branches.append(("text", text_chain))

    tag = "rt" + hashlib.sha1(clip.id.encode("utf-8")).hexdigest()[:8]
    names = [f"[{tag}{role}]" for role, _ in branches]
    graph = [f"split={len(branches)}" + "".join(f"[{tag}in{index}]" for index in range(len(branches)))]
    for index, ((_, chain), name) in enumerate(zip(branches, names)):
        graph.append(f"[{tag}in{index}]{chain}{name}")
    current = names[0]
    for index, name in enumerate(names[1:], start=1):
        nxt = f"[{tag}m{index}]"
        graph.append(f"{current}{name}overlay=format=auto{nxt}")
        current = nxt
    graph[-1] = graph[-1][: -len(current)]
    return ";".join(graph)


def is_decorated_fill(clip: ComposeClip) -> bool:
    """Заливка со скруглением, рамкой или тенью — её рисуем картинкой."""
    if clip.kind != "color":
        return False
    shadow = clip.shadow_on and clip.shadow_alpha > 0 and (
        abs(clip.shadow_x) > 1e-6 or abs(clip.shadow_y) > 1e-6 or clip.shadow_blur > 1e-6
    )
    return clip.radius > 0 or (clip.stroke_on and clip.stroke > 0) or shadow


def _box_alpha(left: float, top: float, width: float, height: float, radius: float, alpha: float) -> str:
    """Выражение `geq` для прозрачности скруглённого прямоугольника.

    Считается расстояние от точки до края прямоугольника со скруглёнными
    углами: внутри оно меньше нуля, снаружи больше. Полпикселя по краю дают
    мягкую границу — без неё скругление выходило ступеньками.
    """
    cx = left + width / 2
    cy = top + height / 2
    hx = max(width / 2 - radius, 0.0)
    hy = max(height / 2 - radius, 0.0)
    qx = f"(abs(X+0.5-{cx:.3f})-{hx:.3f})"
    qy = f"(abs(Y+0.5-{cy:.3f})-{hy:.3f})"
    distance = f"(hypot(max({qx},0),max({qy},0))+min(max({qx},{qy}),0)-{radius:.3f})"
    return f"{255 * alpha:.3f}*clip(0.5-{distance},0,1)"


def _layer(colour: str, size: tuple[int, int], expression: str) -> list[str]:
    """Вход ffmpeg: слой одного цвета, прозрачный вне фигуры."""
    width, height = size
    return [
        "-f", "lavfi", "-i",
        f"color=c={_colour(colour)}:s={width}x{height}:d=0.04,format=rgba,"
        f"geq=r='r(X,Y)':g='g(X,Y)':b='b(X,Y)':a='{expression}'",
    ]


def fill_margin(clip: ComposeClip, height: int) -> int:
    """Сколько места нужно вокруг заливки под тень, в пикселях."""
    # Рамка теперь снаружи заливки — под неё тоже нужен запас.
    border = clip.stroke * height if clip.stroke_on and clip.stroke > 0 else 0.0
    reach = border
    if clip.shadow_on and clip.shadow_alpha > 0:
        # Размытая тень расползается примерно на три сигмы.
        blur = 3 * clip.shadow_blur * height
        reach = max(reach, max(abs(clip.shadow_x), abs(clip.shadow_y)) * height + border + blur)
    return int(math.ceil(reach))


async def _render_fill(clip: ComposeClip, width: int, height: int) -> Path:
    """Рисует заливку картинкой: скругление, рамка, тень.

    Сплошной цвет ffmpeg отдаёт сам, а вот скруглить углы, обвести и уронить
    тень он не умеет — это рисуется попиксельно (`geq`). Попиксельный счёт
    медленный, поэтому делается один раз на одну форму и лежит в кэше: при
    сборке длинного монтажа заливка повторяет готовую картинку, а не считает
    каждый кадр заново.
    """
    box_w, box_h = clip_box(clip, width, height) if is_placed(clip) else (width, height)
    margin = fill_margin(clip, height)
    canvas = (box_w + 2 * margin, box_h + 2 * margin)
    radius = min(clip.radius * height, min(box_w, box_h) / 2)
    border = clip.stroke * height if clip.stroke_on and clip.stroke > 0 else 0.0

    # Рамка повторяет форму заливки: внешний угол — её скругление плюс
    # толщина, поэтому рамка везде одной толщины. Своё скругление у рамки
    # было и ломало фигуру: у «пилюли» бока рамки выходили прямее, у
    # прямоугольника рамка круглилась отдельно, а толщина по сторонам
    # расходилась.
    outer = radius + border if radius > 0 else 0.0
    blur = clip.shadow_blur * height if clip.shadow_on else 0.0
    stamp = "|".join(
        str(item)
        for item in (
            "v3", canvas, box_w, box_h, margin, round(radius, 2), round(border, 2), round(outer, 2),
            clip.color, clip.stroke_color, clip.shadow_on, round(clip.shadow_x * height, 2),
            round(clip.shadow_y * height, 2), clip.shadow_color, clip.shadow_alpha, round(blur, 2),
        )
    )
    folder = paths.data_dir() / "fills"
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / f"{hashlib.sha1(stamp.encode()).hexdigest()[:20]}.png"
    if target.exists():
        # Снова нужна — свежая: иначе чистка по возрасту стёрла бы её посреди работы.
        with contextlib.suppress(OSError):
            os.utime(target)
        return target

    inputs: list[str] = [
        "-f", "lavfi", "-i", f"color=c=black@0:s={canvas[0]}x{canvas[1]}:d=0.04,format=rgba",
    ]
    # Рамка — снаружи заливки: заливка остаётся своего размера, а рамка
    # обводит её по внешнему краю. Тень — от всей фигуры вместе с рамкой.
    shadow_layer = 0
    if clip.shadow_on and clip.shadow_alpha > 0:
        inputs += _layer(
            clip.shadow_color,
            canvas,
            _box_alpha(
                margin - border + clip.shadow_x * height, margin - border + clip.shadow_y * height,
                box_w + 2 * border, box_h + 2 * border, outer if border else radius, clip.shadow_alpha,
            ),
        )
        shadow_layer = len(inputs) // 4 - 1
    if border:
        inputs += _layer(
            clip.stroke_color,
            canvas,
            _box_alpha(margin - border, margin - border, box_w + 2 * border, box_h + 2 * border, outer, 1.0),
        )
    inputs += _layer(clip.color, canvas, _box_alpha(margin, margin, box_w, box_h, radius, 1.0))

    layers = len(inputs) // 4
    graph = []
    current = "[0:v]"
    if shadow_layer and blur > 0.3:
        # Размытая тень: размываем её слой до наложения.
        graph.append(f"[{shadow_layer}:v]gblur=sigma={blur:.2f}[blurred]")
    for index in range(1, layers):
        nxt = f"[l{index}]"
        source = "[blurred]" if index == shadow_layer and blur > 0.3 else f"[{index}:v]"
        graph.append(f"{current}{source}overlay=format=auto{nxt}")
        current = nxt
    args = [
        binaries.ffmpeg(), "-y", "-v", "error", *inputs,
        "-filter_complex", ";".join(graph), "-map", current,
        "-frames:v", "1", str(target),
    ]
    process = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.PIPE,
        creationflags=binaries.CREATE_NO_WINDOW,
        env=binaries.subprocess_env(),
    )
    _, err = await process.communicate()
    if process.returncode != 0 or not target.exists():
        target.unlink(missing_ok=True)
        detail = err.decode("utf-8", "replace").strip().splitlines()
        raise RuntimeError("Не удалось нарисовать заливку: " + (detail[-1] if detail else "?"))

    # Старые формы подчищаем: каждое движение ползунка даёт новую картинку.
    _sweep(folder, target, _TEXT_AGE)
    return target


async def _render_mask(clip: ComposeClip) -> Path:
    """Картинка формы маски — из кэша по форме (``effects.shape_render``)."""
    (width, height), expression, blur = effects.shape_render(clip)
    key = hashlib.sha1(f"{width}x{height}|{expression}|{blur:.2f}".encode("utf-8")).hexdigest()[:20]
    folder = paths.data_dir() / "masks"
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / f"s-{key}.png"
    if target.exists():
        # Снова нужна — свежая: иначе чистка по возрасту стёрла бы её посреди работы.
        with contextlib.suppress(OSError):
            os.utime(target)
        return target
    partial = target.with_suffix(".part.png")
    chain = f"geq=lum='{expression}'"
    if blur > 0.3:
        chain += f",gblur=sigma={blur:.2f}"
    process = await asyncio.create_subprocess_exec(
        binaries.ffmpeg(), "-hide_banner", "-loglevel", "error", "-y",
        "-f", "lavfi", "-i", f"color=c=black:s={width}x{height}:d=1,format=gray",
        "-vf", chain, "-frames:v", "1", str(partial),
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.PIPE,
        creationflags=binaries.CREATE_NO_WINDOW,
        env=binaries.subprocess_env(),
    )
    _, err = await process.communicate()
    if process.returncode != 0 or not partial.exists():
        raise RuntimeError("Не удалось нарисовать маску: " + err.decode("utf-8", "replace").strip()[:300])
    partial.replace(target)
    return target


async def _render_delogo_sequence(clip: ComposeClip, effect: ClipEffect, fps: float) -> Path:
    """Анимированная многоугольная маска ретуши — роликом без потерь на весь клип."""
    size = effects.sequence_size(clip)
    frames = max(1, int(math.ceil(clip.duration * fps)) + 1)
    prefix = f"fx.{effect.id}."
    stamp = "|".join([
        "delogo-seq-v1",
        json.dumps(effect.params, sort_keys=True),
        json.dumps(
            {field: [key.model_dump() for key in keys] for field, keys in sorted(clip.anim.items())
             if field.startswith(prefix)}
        ),
        f"{size}|{frames}|{rate(fps)}",
    ])
    folder = paths.data_dir() / "masks"
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / f"dq-{hashlib.sha1(stamp.encode('utf-8')).hexdigest()[:20]}.mkv"
    if target.exists():
        with contextlib.suppress(OSError):
            os.utime(target)
        return target
    partial = target.with_suffix(f".{os.getpid()}.part.mkv")
    process = await asyncio.create_subprocess_exec(
        binaries.ffmpeg(), "-hide_banner", "-loglevel", "error", "-y",
        "-f", "rawvideo", "-pix_fmt", "gray", "-s", f"{size[0]}x{size[1]}", "-r", rate(fps),
        "-i", "-", "-c:v", "ffv1", str(partial),
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.PIPE,
        creationflags=binaries.CREATE_NO_WINDOW,
        env=binaries.subprocess_env(),
    )
    assert process.stdin is not None
    for index in range(frames):
        frame = await asyncio.to_thread(effects.delogo_sequence_frame, clip, effect, index / fps, size)
        process.stdin.write(frame)
        await process.stdin.drain()
    process.stdin.close()
    _, err = await process.communicate()
    if process.returncode != 0 or not partial.exists():
        raise RuntimeError("Не удалось нарисовать маску ретуши: " + err.decode("utf-8", "replace").strip()[:300])
    partial.replace(target)
    return target


async def _render_mask_sequence(clip: ComposeClip, fps: float) -> Path:
    """Маска своей формы с меняющимися точками — роликом на весь клип.

    Кадры рисует программа (``effects.sequence_frame``) и отдаёт ffmpeg
    сырыми байтами; он складывает их в маленький ролик без потерь. Лежит в
    кэше по форме, ключам и длине клипа: пока их не трогали, второй раз не
    рисуется.
    """
    size = effects.sequence_size(clip)
    frames = max(1, int(math.ceil(clip.duration * fps)) + 1)
    assert clip.mask is not None
    stamp = "|".join([
        clip.mask.model_dump_json(),
        json.dumps({field: [key.model_dump() for key in keys] for field, keys in sorted(clip.anim.items())
                    if field.startswith("mask.")}),
        f"{size}|{frames}|{rate(fps)}",
    ])
    folder = paths.data_dir() / "masks"
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / f"q-{hashlib.sha1(stamp.encode('utf-8')).hexdigest()[:20]}.mkv"
    if target.exists():
        # Снова нужна — свежая: иначе чистка по возрасту стёрла бы её посреди работы.
        with contextlib.suppress(OSError):
            os.utime(target)
        return target
    partial = target.with_suffix(".part.mkv")
    process = await asyncio.create_subprocess_exec(
        binaries.ffmpeg(), "-hide_banner", "-loglevel", "error", "-y",
        "-f", "rawvideo", "-pix_fmt", "gray", "-s", f"{size[0]}x{size[1]}", "-r", rate(fps),
        "-i", "-", "-c:v", "ffv1", str(partial),
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.PIPE,
        creationflags=binaries.CREATE_NO_WINDOW,
        env=binaries.subprocess_env(),
    )
    assert process.stdin is not None
    for index in range(frames):
        # Рисование — в отдельном потоке: на длинном клипе это секунды, а
        # сервер тем временем должен отвечать.
        frame = await asyncio.to_thread(effects.sequence_frame, clip, index / fps, size)
        process.stdin.write(frame)
        await process.stdin.drain()
    process.stdin.close()
    _, err = await process.communicate()
    if process.returncode != 0 or not partial.exists():
        raise RuntimeError("Не удалось нарисовать маску: " + err.decode("utf-8", "replace").strip()[:300])
    partial.replace(target)
    return target


async def _render_delogo_sequence(clip: ComposeClip, effect: ClipEffect, fps: float) -> Path:
    """Анимированная многоугольная маска ретуши — роликом без потерь на весь клип."""
    size = effects.sequence_size(clip)
    frames = max(1, int(math.ceil(clip.duration * fps)) + 1)
    prefix = f"fx.{effect.id}."
    stamp = "|".join([
        "delogo-seq-v1",
        json.dumps(effect.params, sort_keys=True),
        json.dumps(
            {field: [key.model_dump() for key in keys] for field, keys in sorted(clip.anim.items())
             if field.startswith(prefix)}
        ),
        f"{size}|{frames}|{rate(fps)}",
    ])
    folder = paths.data_dir() / "masks"
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / f"dq-{hashlib.sha1(stamp.encode('utf-8')).hexdigest()[:20]}.mkv"
    if target.exists():
        with contextlib.suppress(OSError):
            os.utime(target)
        return target
    partial = target.with_suffix(f".{os.getpid()}.part.mkv")
    process = await asyncio.create_subprocess_exec(
        binaries.ffmpeg(), "-hide_banner", "-loglevel", "error", "-y",
        "-f", "rawvideo", "-pix_fmt", "gray", "-s", f"{size[0]}x{size[1]}", "-r", rate(fps),
        "-i", "-", "-c:v", "ffv1", str(partial),
        stdin=asyncio.subprocess.PIPE,
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.PIPE,
        creationflags=binaries.CREATE_NO_WINDOW,
        env=binaries.subprocess_env(),
    )
    assert process.stdin is not None
    for index in range(frames):
        frame = await asyncio.to_thread(effects.delogo_sequence_frame, clip, effect, index / fps, size)
        process.stdin.write(frame)
        await process.stdin.drain()
    process.stdin.close()
    _, err = await process.communicate()
    if process.returncode != 0 or not partial.exists():
        raise RuntimeError("Не удалось нарисовать маску ретуши: " + err.decode("utf-8", "replace").strip()[:300])
    partial.replace(target)
    return target


_ink_shifts: dict[tuple[str, str], float] = {}

#: Размер букв для замера: крупно, чтобы ошибка в пиксель не значила ничего.
_INK_SIZE = 200


def _bbox_x(log: str) -> tuple[int, int] | None:
    """Левый и правый край из вывода фильтра `bbox`."""
    found = re.findall(r"x1:(-?\d+) x2:(-?\d+)", log)
    return (int(found[-1][0]), int(found[-1][1])) if found else None


async def _ink_shift(clip: ComposeClip) -> float:
    """На сколько сдвинуть подложку вбок, чтобы она легла вокруг букв.

    `drawtext` кладёт подложку по ячейкам букв — от начала первой до конца
    последней. У фигурных шрифтов буквы из ячеек выступают: у Pribambas
    «Т» уходит за свою ячейку влево и не доходит до её правого края, и
    подложка выходила с зазором 4 точки слева и 12 справа. Поэтому один раз
    рисуем надпись крупно и меряем фильтром `bbox`, где ячейки и где сами
    буквы, — и сдвигаем подложку на разницу их середин. Ответ — в долях
    размера букв, запоминается на текст и файл шрифта.
    """
    where = fonts.path_for(clip.font, clip.bold, clip.italic)
    text = fonts.fit_glyphs(clip.text, fonts.glyph_swaps(where)) if where else clip.text
    if not where or not text.strip():
        return 0.0
    key = (where, text, clip.align)
    if key in _ink_shifts:
        return _ink_shifts[key]
    lines = text.split(LINE_FEED)
    width = min(16000, max(len(line) for line in lines) * _INK_SIZE * 2 + 4 * _INK_SIZE)
    height = len(lines) * _INK_SIZE * 2 + 2 * _INK_SIZE
    align = "" if clip.align == "left" else f":text_align={'C' if clip.align == 'center' else 'R'}"
    common = (
        f"drawtext=textfile={_escaped(str(text_file(text)))}:fontfile={_escaped(where)}"
        f":fontsize={_INK_SIZE}{align}:x={2 * _INK_SIZE}:y={_INK_SIZE}"
    )
    edges: list[tuple[int, int]] = []
    for extra in (":fontcolor=white", ":fontcolor=black@0:box=1:boxcolor=white:boxborderw=0"):
        process = await asyncio.create_subprocess_exec(
            binaries.ffmpeg(), "-v", "info", "-f", "lavfi", "-i",
            f"color=c=black:s={width}x{height}:d=0.04",
            "-vf", f"{common}{extra},bbox=min_val=40", "-frames:v", "1", "-f", "null", "-",
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.PIPE,
            creationflags=binaries.CREATE_NO_WINDOW,
            env=binaries.subprocess_env(),
        )
        _, err = await process.communicate()
        found = _bbox_x(err.decode("utf-8", "replace"))
        if process.returncode != 0 or not found:
            return 0.0
        edges.append(found)
    (ink_left, ink_right), (cell_left, cell_right) = edges
    shift = ((ink_left + ink_right) - (cell_left + cell_right)) / 2 / _INK_SIZE
    _ink_shifts[key] = shift
    return shift


#: Размер букв для замеров выделения: точности в сотую долю буквы хватает.
_MEASURE_SIZE = 100
_highlight_cache: dict[str, list[HighlightMark]] = {}


#: Сколько кусков строки меряет один запуск ffmpeg (`_advances`).
_ADVANCE_BATCH = 8


async def _advances(where: str, pieces: list[str]) -> list[float] | None:
    """Ширина каждого куска строки в долях размера букв — так, как её кладёт
    `drawtext`, со всеми сближениями букв.

    Куски меряются пачками по `_ADVANCE_BATCH`, пачки — разом. Холст растёт
    и от длины самого длинного куска, и от их числа: у субтитра в 40 кусков
    он выходил 8000 × 12000 точек, и замер одного субтитра «слово за словом»
    занимал секунду — больше, чем вся остальная подготовка куска просмотра.
    Пачками — 0.15–0.2 с, ширины те же до точки.
    """
    if len(pieces) > _ADVANCE_BATCH:
        parts = await asyncio.gather(*(
            _advances_batch(where, pieces[start:start + _ADVANCE_BATCH])
            for start in range(0, len(pieces), _ADVANCE_BATCH)
        ))
        if any(part is None for part in parts):
            return None
        return [width for part in parts for width in part]  # type: ignore[union-attr]
    return await _advances_batch(where, pieces)


async def _advances_batch(where: str, pieces: list[str]) -> list[float] | None:
    """Ширины кусков строки одним запуском ffmpeg (см. `_advances`).

    Один запуск на все куски: каждый рисуется своей строкой холста с
    подложкой (`box`), подложка начинается там, где начинается строка, и
    кончается там, где кончилась бы следующая буква. Сверху и снизу подложка
    раздута, чтобы попасть в неё одной строкой точек при любом тексте:
    холст потом сжимается до одной точки на кусок.
    """
    size = _MEASURE_SIZE
    row = 3 * size
    width = min(16000, max(len(piece) for piece in pieces) * size * 2 + size)
    chain = [f"color=c=black:s={width}x{row * len(pieces)}:d=0.04"]
    for number, piece in enumerate(pieces):
        if not piece:
            continue
        chain.append(
            f"drawtext=textfile={_escaped(str(text_file(piece)))}:fontfile={_escaped(where)}"
            f":fontsize={size}:x=0:y={number * row + size}:fontcolor=black@0"
            f":box=1:boxcolor=white:boxborderw={size}|0|{size}|0"
        )
    chain.append(f"scale={width}:{len(pieces)}:flags=neighbor,format=gray")
    process = await asyncio.create_subprocess_exec(
        binaries.ffmpeg(), "-v", "error", "-f", "lavfi", "-i", ",".join(chain),
        "-frames:v", "1", "-f", "rawvideo", "-",
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        creationflags=binaries.CREATE_NO_WINDOW,
        env=binaries.subprocess_env(),
    )
    out, _ = await process.communicate()
    if process.returncode != 0 or len(out) < width * len(pieces):
        return None
    widths: list[float] = []
    for number, piece in enumerate(pieces):
        line = out[number * width : (number + 1) * width]
        lit = [index for index, value in enumerate(line) if value > 127]
        widths.append((lit[-1] + 1) / size if piece and lit else 0.0)
    return widths


async def _ink_edges(where: str, pieces: list[str]) -> list[tuple[float, float]] | None:
    """Где у каждого куска начинаются и кончаются сами буквы — в долях размера
    букв от начала куска.

    Подложка по ячейкам букв выходит кривой: у «?» справа большой пустой
    запас, у «С» буква начинается раньше своей ячейки. Поэтому подложка
    слова встаёт по самим буквам. Куски рисуются строками одного холста, и
    по каждой полосе ищутся крайние закрашенные точки.
    """
    size = _MEASURE_SIZE
    row = 3 * size
    width = min(16000, max(len(piece) for piece in pieces) * size * 2 + 2 * size)
    chain = [f"color=c=black:s={width}x{row * len(pieces)}:d=0.04"]
    for number, piece in enumerate(pieces):
        chain.append(
            f"drawtext=textfile={_escaped(str(text_file(piece)))}:fontfile={_escaped(where)}"
            f":fontsize={size}:x={size}:y={number * row + size}:fontcolor=white"
        )
    chain.append("format=gray")
    process = await asyncio.create_subprocess_exec(
        binaries.ffmpeg(), "-v", "error", "-f", "lavfi", "-i", ",".join(chain),
        "-frames:v", "1", "-f", "rawvideo", "-",
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        creationflags=binaries.CREATE_NO_WINDOW,
        env=binaries.subprocess_env(),
    )
    out, _ = await process.communicate()
    if process.returncode != 0 or len(out) < width * row * len(pieces):
        return None
    # Закрашенным считаем то же, что фильтр `bbox` у подложки надписи (40).
    lit = bytes(1 if value > 40 else 0 for value in range(256))
    edges: list[tuple[float, float]] = []
    for number in range(len(pieces)):
        left, right = width, -1
        for line in range(number * row, (number + 1) * row):
            scan = out[line * width : (line + 1) * width].translate(lit)
            first = scan.find(1)
            if first >= 0:
                left = min(left, first)
                right = max(right, scan.rfind(1))
        if right < 0:
            edges.append((0.0, 0.0))
        else:
            edges.append(((left - size) / size, (right + 1 - size) / size))
    return edges


async def _glyph_band(where: str, text: str) -> float | None:
    """Высота букв одной строки в долях размера букв — так, как её видит
    `drawtext` (от верха самой высокой буквы до низа самой низкой)."""
    size = _MEASURE_SIZE
    lines = text.split(LINE_FEED)
    width = min(16000, max(len(line) for line in lines) * size * 2 + size)
    height = (len(lines) + 2) * size * 2
    process = await asyncio.create_subprocess_exec(
        binaries.ffmpeg(), "-v", "info", "-f", "lavfi", "-i",
        f"color=c=black:s={width}x{height}:d=0.04",
        "-vf",
        f"drawtext=textfile={_escaped(str(text_file(text)))}:fontfile={_escaped(where)}"
        f":fontsize={size}:x=0:y={size}:fontcolor=black@0:box=1:boxcolor=white:boxborderw=0,"
        "bbox=min_val=40",
        "-frames:v", "1", "-f", "null", "-",
        stdout=asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.PIPE,
        creationflags=binaries.CREATE_NO_WINDOW,
        env=binaries.subprocess_env(),
    )
    _, err = await process.communicate()
    found = re.findall(r"y1:(-?\d+) y2:(-?\d+)", err.decode("utf-8", "replace"))
    if process.returncode != 0 or not found:
        return None
    top, bottom = int(found[-1][0]), int(found[-1][1])
    step = fonts.line_height(where)
    return max(0.1, (bottom - top + 1) / size - (len(lines) - 1) * step)


def _trimmed(line: str, start: int, end: int) -> tuple[int, int]:
    """Кусок строки без пробелов по краям: выделяют слово, а не пробел за ним."""
    while start < end and line[start].isspace():
        start += 1
    while end > start and line[end - 1].isspace():
        end -= 1
    return start, end


async def _highlight_marks(clip: ComposeClip) -> list[HighlightMark]:
    """Где лежат выделенные слова надписи — в долях размера букв от её точки.

    Ширины кусков строк меряет сам `drawtext` (`_advances`), поэтому
    выделение встаёт ровно по его буквам. Строки идут с шагом из файла
    шрифта, середина надписи — посередине букв (как ставит `text_filter`),
    значит, середина строки i — на (i − (n − 1) / 2) шагов от неё.
    Полоса перекраски по бокам доходит до середины пробела: на стыке со
    словом рядом не режется ни одна буква. Окно считает то же
    (`lib/highlights.ts`).
    """
    where = fonts.path_for(clip.font, clip.bold, clip.italic)
    text = fonts.fit_glyphs(clip.text, fonts.glyph_swaps(where)) if where else clip.text
    text = text.replace(CARRIAGE_RETURN + LINE_FEED, LINE_FEED).replace(CARRIAGE_RETURN, LINE_FEED)
    if not where or not text.strip() or not clip.highlights:
        return []
    key = json.dumps(
        [where, text, clip.align, [item.model_dump() for item in clip.highlights]], sort_keys=True
    )
    if key in _highlight_cache:
        return _highlight_cache[key]

    lines = text.split(LINE_FEED)
    starts = [0]
    for line in lines[:-1]:
        starts.append(starts[-1] + len(line) + 1)
    # Какие ширины понадобятся: полная ширина каждой строки (чтобы знать ширину
    # блока) и начало строки до каждой границы выделения и соседних знаков.
    wanted: set[tuple[int, int]] = {(number, len(line)) for number, line in enumerate(lines)}
    pieces_of: list[list[tuple[int, int, int]]] = []
    for item in clip.highlights:
        found: list[tuple[int, int, int]] = []
        for number, (line, first) in enumerate(zip(lines, starts)):
            a, b = _trimmed(line, max(item.start, first) - first, min(item.end, first + len(line)) - first)
            if a >= b:
                continue
            found.append((number, a, b))
            for spot in (a - 1, a, b, b + 1, len(line)):
                if 0 <= spot <= len(line):
                    wanted.add((number, spot))
        pieces_of.append(found)
    order = sorted(wanted)
    words = sorted({
        lines[number][a:b]
        for item, found in zip(clip.highlights, pieces_of)
        if item.box
        for number, a, b in found
    })

    async def no_words() -> list[tuple[float, float]]:
        return []

    # Три замера независимы — разом, а не по очереди.
    widths, band, edges = await asyncio.gather(
        _advances(where, [lines[number][:spot] for number, spot in order]),
        _glyph_band(where, text),
        _ink_edges(where, words) if words else no_words(),
    )
    if widths is None or band is None or edges is None:
        return []
    advance = dict(zip(order, widths))
    ink = dict(zip(words, edges))
    step = fonts.line_height(where)
    count = len(lines)
    far = 1000.0
    wide = max((advance[(number, len(line))] for number, line in enumerate(lines)), default=0.0)

    marks: list[HighlightMark] = []
    for index, (item, found) in enumerate(zip(clip.highlights, pieces_of)):
        for number, a, b in found:
            line = lines[number]
            full = advance[(number, len(line))]
            # Начало строки относительно середины блока надписи (блок [-wide/2..+wide/2]).
            left = -wide / 2 if clip.align == "left" else wide / 2 - full if clip.align == "right" else -full / 2
            middle = (number - (count - 1) / 2) * step
            if item.color:
                if a == 0:
                    x0 = -far
                elif line[a - 1].isspace():
                    x0 = left + (advance[(number, a - 1)] + advance[(number, a)]) / 2
                else:
                    x0 = left + advance[(number, a)]
                if b == len(line):
                    x1 = far
                elif line[b].isspace():
                    x1 = left + (advance[(number, b)] + advance[(number, b + 1)]) / 2
                else:
                    x1 = left + advance[(number, b)]
                marks.append(HighlightMark(
                    kind="cut", index=index, x0=x0, x1=x1,
                    y0=-far if number == 0 else middle - step / 2,
                    y1=far if number == count - 1 else middle + step / 2,
                ))
            if item.box:
                # По бокам — по самим буквам слова, а не по их ячейкам.
                pad = item.box_pad
                ink_left, ink_right = ink[line[a:b]]
                x0, x1, y0, y1 = plate_geometry(
                    item.box_shape,
                    left + advance[(number, a)] + ink_left - pad,
                    left + advance[(number, a)] + ink_right + pad,
                    middle, band, pad,
                )
                marks.append(HighlightMark(kind="box", index=index, x0=x0, x1=x1, y0=y0, y1=y1))
    _highlight_cache[key] = marks
    return marks


#: Наклон и поворот подложки «с наклоном» и поворот овала, в градусах. Окно
#: рисует то же самое (`lib/highlights.ts`, `PLATE_SLANT`).
SLANT_SKEW = -10.0
SLANT_TURN = -3.0
OVAL_TURN = -4.0
#: Толщина линии овала, в долях размера букв.
OVAL_LINE = 0.08


def plate_geometry(
    shape: str, x0: float, x1: float, middle: float, band: float, pad: float
) -> tuple[float, float, float, float]:
    """Прямоугольник подложки по форме — в долях размера букв от точки надписи.

    ``x0``/``x1`` — края букв слова с отступом, ``middle`` — середина букв
    строки, ``band`` — их высота. У овала это рамка самой линии (по её
    середине), у наклонной подложки — до наклона: наклон и поворот кладёт
    рисование. Окно считает то же (`plateGeometry`).
    """
    y0, y1 = middle - band / 2 - pad, middle + band / 2 + pad
    if shape == "pill":
        # Круглые бока не должны срезать крайние буквы.
        grow = (y1 - y0) * 0.25
        return x0 - grow, x1 + grow, y0, y1
    if shape == "slant":
        grow = abs(math.tan(math.radians(SLANT_SKEW))) * (y1 - y0) / 2 * 0.7 + 0.02
        return x0 - grow, x1 + grow, y0, y1
    if shape == "marker":
        return x0, x1, middle, y1
    if shape == "underline":
        top = middle + band / 2 + 0.06
        return x0 + pad, x1 - pad, top, top + 0.1
    if shape == "oval":
        half_w, half_h = (x1 - x0) / 2 * 1.1 + 0.12, (y1 - y0) / 2 * 1.35
        centre_x = (x0 + x1) / 2
        return centre_x - half_w, centre_x + half_w, middle - half_h, middle + half_h
    return x0, x1, y0, y1


def highlight_rects(
    clip: ComposeClip, width: int, height: int
) -> tuple[dict[str, list[tuple[int, int, int, int]]], dict[tuple, list[tuple[int, int, int, int]]]]:
    """Выделения в точках кадра: полосы перекраски по цветам и подложки по виду.

    У подложки вид — цвет, прозрачность и скругление в точках: одинаковые
    рисуются одним слоем.
    """
    size = max(1, round(height * clip.font_size))
    anchor_x, anchor_y = clip.x * width, clip.y * height
    cuts: dict[str, list[tuple[int, int, int, int]]] = {}
    boxes: dict[tuple, list[tuple[int, int, int, int]]] = {}
    for mark in clip.highlight_marks:
        if mark.index >= len(clip.highlights):
            continue
        item = clip.highlights[mark.index]
        x0 = max(0, min(width, round(anchor_x + mark.x0 * size)))
        x1 = max(0, min(width, round(anchor_x + mark.x1 * size)))
        y0 = max(0, min(height, round(anchor_y + mark.y0 * size)))
        y1 = max(0, min(height, round(anchor_y + mark.y1 * size)))
        if x1 <= x0 or y1 <= y0:
            continue
        if mark.kind == "cut":
            cuts.setdefault(item.color, []).append((x0, y0, x1, y1))
        else:
            half = min((y1 - y0) / 2, (x1 - x0) / 2)
            radius = half if item.box_shape in ("pill", "underline") else min(item.box_radius * size, half)
            look = (item.box_color, round(item.box_alpha, 3), round(radius, 1), item.box_shape, size)
            boxes.setdefault(look, []).append((x0, y0, x1, y1))
    return cuts, boxes


def _outside(rects: list[tuple[int, int, int, int]], width: int, height: int) -> list[tuple[int, int, int, int]]:
    """Всё, что вне прямоугольников, — тоже прямоугольниками (полосами по высоте)."""
    edges = sorted({0, height} | {y for rect in rects for y in (rect[1], rect[3])})
    out: list[tuple[int, int, int, int]] = []
    for top, bottom in zip(edges, edges[1:]):
        if bottom <= top:
            continue
        x = 0
        for left, right in sorted((r[0], r[2]) for r in rects if r[1] <= top and r[3] >= bottom):
            if left > x:
                out.append((x, top, left, bottom))
            x = max(x, right)
        if x < width:
            out.append((x, top, width, bottom))
    return out


def _highlight_boxes(look: tuple, rects: list[tuple[int, int, int, int]]) -> str:
    """Подложки под выделенными словами — тем же способом, что у надписи.

    Рисуем в RGB, а не в YUV: `drawbox` в YUV кладёт цвет в телевизионный
    диапазон, и жёлтый выходил бледнее. Скругление — размытой прозрачностью
    с плавной обрезкой по половине, как у подложки надписи (`text_layers`).
    """
    colour, alpha, radius, shape, size = look
    if shape in ("slant", "oval"):
        return _drawn_plates(colour, alpha, radius, shape, size, rects)
    shapes = "".join(
        f",drawbox=x={x0}:y={y0}:w={x1 - x0}:h={y1 - y0}:color=white:t=fill:replace=1"
        for x0, y0, x1, y1 in rects
    )
    red, green, blue = _rgb(colour)
    if radius <= 0.5:
        return (
            f"format=rgba{shapes},format=gbrap,lut=c0={red}:c1={green}:c2={blue}:c3='val*{alpha:.4f}'"
        )
    sigma = max(0.5, 0.537 * radius)
    steep = 2.5 * sigma
    return (
        f"format=rgba{shapes},format=gbrap16le,"
        f"lut=c0={red * 257}:c1={green * 257}:c2={blue * 257},"
        f"gblur=sigma={sigma:.2f}:steps=4:planes=8,"
        f"lut=c3='clip((val-32767.5)*{steep:.3f}+32767.5,0,65535)*{alpha:.4f}',"
        "format=gbrap"
    )


def _drawn_plates(
    colour: str, alpha: float, radius: float, shape: str, size: int,
    rects: list[tuple[int, int, int, int]],
) -> str:
    """Наклонные подложки и овалы — формулой по каждой точке (`geq`).

    `drawbox` умеет только прямые прямоугольники. Здесь для каждой точки
    считается расстояние до края фигуры в её собственных осях (обратно
    наклону и повороту, как `transform: skewX() rotate()` в окне), и край
    сглажен на точку. Считается только внутри рамки фигуры: остальной кадр
    отсекается первым же сравнением, поэтому на кадре 1080×1920 это доли
    секунды, а картинка надписи рисуется один раз.
    """
    red, green, blue = _rgb(colour)
    parts = []
    for x0, y0, x1, y1 in rects:
        cx, cy = (x0 + x1) / 2, (y0 + y1) / 2
        hw, hh = (x1 - x0) / 2, (y1 - y0) / 2
        if shape == "slant":
            skew = math.tan(math.radians(SLANT_SKEW))
            turn = math.radians(SLANT_TURN)
            cos, sin = math.cos(turn), math.sin(turn)
            corner = min(radius, hw, hh)
            reach = (hw + abs(skew) * hh + hh) * 1.1 + 2
            # В оси фигуры: снять наклон, потом поворот.
            body = (
                f"st(2,ld(0)-{skew:.5f}*ld(1));"
                f"st(3,abs(ld(2)*{cos:.5f}+ld(1)*{sin:.5f})-{hw - corner:.2f});"
                f"st(4,abs(ld(1)*{cos:.5f}-ld(2)*{sin:.5f})-{hh - corner:.2f});"
                f"st(5,hypot(max(ld(3),0),max(ld(4),0))+min(max(ld(3),ld(4)),0)-{corner:.2f});"
                "clip(0.5-ld(5),0,1)"
            )
        else:
            turn = math.radians(OVAL_TURN)
            cos, sin = math.cos(turn), math.sin(turn)
            line = max(1.5, OVAL_LINE * size)
            reach = max(hw, hh) + line + 2
            # Расстояние до эллипса — по его уравнению, делённому на наклон
            # (градиент): линия выходит одной толщины по всему кругу.
            body = (
                f"st(2,ld(0)*{cos:.5f}+ld(1)*{sin:.5f});"
                f"st(3,ld(1)*{cos:.5f}-ld(0)*{sin:.5f});"
                f"st(4,hypot(ld(2)/{hw:.2f},ld(3)/{hh:.2f}));"
                f"st(5,(ld(4)-1)*ld(4)/max(hypot(ld(2)/{hw * hw:.2f},ld(3)/{hh * hh:.2f}),1e-6));"
                f"clip({line / 2 + 0.5:.2f}-abs(ld(5)),0,1)"
            )
        parts.append(
            f"if(between(X,{cx - reach:.1f},{cx + reach:.1f})*between(Y,{cy - reach:.1f},{cy + reach:.1f}),"
            f"st(0,X+0.5-{cx:.2f});st(1,Y+0.5-{cy:.2f});st(9,max(ld(9),{body})))"
        )
    formula = "st(9,0);" + ";".join(parts) + f";ld(9)*{255 * alpha:.2f}"
    return f"format=rgba,geq=r={red}:g={green}:b={blue}:a='{formula}'"


def timed_highlights(clip: ComposeClip) -> bool:
    """У надписи есть выделения, которые видны не всё время."""
    return any(item.shown_from is not None or item.shown_to is not None for item in clip.highlights)


def _shown(item, first: int, last: int, fps: float) -> bool:
    """Видно ли выделение с кадра ``first`` по кадр ``last`` надписи.

    Сравниваем кадрами, округлёнными так же, как границы отрезков: в секундах
    слово, у которого конец округлился вверх, выпадало из своего отрезка
    целиком и оставалось без подложки.
    """
    return (item.shown_from is None or round(item.shown_from * fps) <= first) and (
        item.shown_to is None or round(item.shown_to * fps) >= last
    )


#: Замки на рисуемые файлы надписей — по пути файла.
_file_locks: dict[Path, asyncio.Lock] = {}


def _lock_for(target: Path) -> asyncio.Lock:
    return _file_locks.setdefault(target, asyncio.Lock())


#: Сколько надписей рисовать разом: каждая — свой ffmpeg на одно ядро.
_text_gate = asyncio.Semaphore(max(2, (os.cpu_count() or 4) // 2))


async def _render_text_states(clip: ComposeClip, width: int, height: int, fps: float) -> Path:
    """Надпись с выделениями по времени — коротким прозрачным роликом.

    Каждое состояние (какие слова сейчас выделены) рисуется картинкой тем же
    способом, что и неподвижная надпись (`_render_text`), а картинки
    склеиваются по кадрам монтажа в ролик без сжатия с прозрачностью. Сборка
    читает его как обычный ролик с нужного места — так же быстро, как
    картинку, и слово переключается ровно на своём кадре.
    """
    total = max(1, round(clip.duration * fps))
    cuts = {0, total}
    for item in clip.highlights:
        for moment in (item.shown_from, item.shown_to):
            if moment is not None and 0 < round(moment * fps) < total:
                cuts.add(round(moment * fps))
    edges = sorted(cuts)
    # Где лежат слова, меряем один раз на всю надпись: место слова не
    # зависит от того, какие ещё слова подсвечены. Прежде мерили заново для
    # каждого состояния — три запуска ffmpeg на каждое слово, и кусок
    # просмотра с тремя субтитрами готовился 13 секунд.
    marks = await _highlight_marks(clip)

    pieces: list[ComposeClip] = []
    for number, (first, last) in enumerate(zip(edges, edges[1:])):
        state = clip.model_copy(deep=True)
        state.id = f"{clip.id}s{number}"
        shown_indices = [
            index for index, item in enumerate(clip.highlights) if _shown(item, first, last, fps)
        ]
        # Пересчитываем индексы меток под отфильтрованный список `state.highlights`:
        # иначе после 1-го слова `mark.index` оказывался >= len(state.highlights),
        # и все слова кроме первого оставались без подсветки.
        remap = {old_idx: new_idx for new_idx, old_idx in enumerate(shown_indices)}
        state.highlights = [clip.highlights[index] for index in shown_indices]
        state.highlight_marks = (
            []
            if has_rich_text(state)
            else [
                mark.model_copy(update={"index": remap[mark.index]})
                for mark in marks
                if mark.index in remap
            ]
        )
        pieces.append(state)
    images = [_text_target(state, width, height) for state in pieces]
    states: list[tuple[Path, int]] = [
        (image, last - first) for image, (first, last) in zip(images, zip(edges, edges[1:]))
    ]

    stamp = json.dumps(["v3", rate(fps), [(str(path), count) for path, count in states]])
    folder = paths.data_dir() / "texts"
    target = folder / f"{hashlib.sha1(stamp.encode('utf-8')).hexdigest()[:20]}.mkv"
    if target.exists():
        with contextlib.suppress(OSError):
            os.utime(target)
        return target
    # Один и тот же файл просили сразу двое (кадр под иглой и кусок
    # просмотра) — рисует один, второй ждёт и берёт готовое. Прежде
    # рисовали оба, вдвое дольше, и писали в один файл.
    async with _lock_for(target):
        if target.exists():
            return target
        await _render_texts(pieces, width, height)
        # По одному кадру на состояние, каждый — своей длины (ролик с
        # переменной частотой кадров), и последний ещё раз в самом конце:
        # до него сборка и тянет последнее состояние. Прежде каждое
        # состояние размножалось до 60 кадров в секунду, и склейка тратила
        # на надпись в десяток слов полторы секунды; теперь — сотые доли.
        listing = target.with_suffix(".txt")
        lines = ["ffconcat version 1.0"]
        for path, count in states:
            lines += [f"file '{path.as_posix()}'", f"duration {count / fps:.6f}"]
        lines.append(f"file '{states[-1][0].as_posix()}'")
        listing.write_text("\n".join(lines) + "\n", "utf-8")
        process = await asyncio.create_subprocess_exec(
            binaries.ffmpeg(), "-hide_banner", "-loglevel", "error", "-y",
            "-f", "concat", "-safe", "0", "-i", str(listing),
            "-fps_mode", "vfr", "-c:v", "ffv1", "-pix_fmt", "bgra",
            str(part := target.with_suffix(".part.mkv")),
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.PIPE,
            creationflags=binaries.CREATE_NO_WINDOW,
            env=binaries.subprocess_env(),
        )
        _, err = await process.communicate()
        listing.unlink(missing_ok=True)
        if process.returncode != 0 or not part.exists():
            part.unlink(missing_ok=True)
            detail = err.decode("utf-8", "replace").strip().splitlines()
            raise RuntimeError("Не удалось нарисовать надпись: " + (detail[0] if detail else "неизвестно"))
        # Под своим именем — только целиком: иначе запрос, проверивший
        # файл без замка, взял бы недописанный.
        part.replace(target)
        return target


def _image_size(path: str) -> tuple[int, int]:
    """Ширина и высота PNG — из его заголовка, без ffprobe."""
    with open(path, "rb") as handle:
        head = handle.read(24)
    return int.from_bytes(head[16:20], "big"), int.from_bytes(head[20:24], "big")


def text_still(clip: ComposeClip) -> bool:
    """Надпись не меняется по ходу клипа — её можно нарисовать один раз.

    Непрозрачность и затухания не в счёт: они ложатся на готовый слой.
    """
    return bool(clip.text.strip()) and not any(
        anim.animated(clip, field) for field in ("x", "y", "fontSize", "angle")
    )


#: Сколько хранить нарисованные надписи, которые давно не были нужны.
_TEXT_IMAGE_AGE = 7 * 24 * 3600


def _text_target(clip: ComposeClip, width: int, height: int) -> Path:
    """Где лежит (или ляжет) картинка неподвижной надписи — по её виду и размеру кадра."""
    looks = clip.model_dump(
        exclude={
            "id", "name", "start", "duration", "source_in", "opacity", "fade_in", "fade_out",
            "fade_in_curve", "fade_out_curve", "anim", "group_id", "text_image", "muted", "volume",
        },
    )
    where = fonts.path_for(clip.font, clip.bold, clip.italic)
    stamp = json.dumps(["v7", width, height, where, looks], sort_keys=True, default=str)
    folder = paths.data_dir() / "texts"
    folder.mkdir(parents=True, exist_ok=True)
    return folder / f"{hashlib.sha1(stamp.encode('utf-8')).hexdigest()[:20]}.png"


async def _text_width_px(clip: ComposeClip, height: int) -> float:
    """Максимальная ширина строки надписи в пикселях кадра (для центра поворота при left/right)."""
    where = fonts.path_for(clip.font, clip.bold, clip.italic)
    raw = clip.text.replace(CARRIAGE_RETURN + LINE_FEED, LINE_FEED).replace(CARRIAGE_RETURN, LINE_FEED)
    text = fonts.fit_glyphs(raw, fonts.glyph_swaps(where)) if where else raw
    if not where or not text.strip():
        return 0.0
    if has_rich_text(clip):
        char_sizes = [clip.font_size] * len(text)
        char_fonts = [clip.font] * len(text)
        for span in clip.text_spans:
            for pos in range(max(0, span.start), min(len(text), span.end)):
                if span.font_size > 1e-6:
                    char_sizes[pos] = span.font_size
                if span.font:
                    char_fonts[pos] = span.font
        for item in clip.highlights:
            if abs(item.size - 1.0) > 1e-4:
                for pos in range(max(0, item.start), min(len(text), item.end)):
                    char_sizes[pos] = char_sizes[pos] * item.size
        font_paths: dict[str, str] = {clip.font: where}
        for fname in set(char_fonts):
            if fname not in font_paths:
                font_paths[fname] = (fonts.path_for(fname, clip.bold, clip.italic) if fname else where) or where
        pieces_by_font: dict[str, list[str]] = {}
        seen: dict[str, set[str]] = {}
        line_runs: list[list[tuple[str, str, float]]] = []
        offset = 0
        for line in text.split(LINE_FEED):
            runs: list[tuple[str, str, float]] = []
            if line:
                start = 0
                cur = (round(char_sizes[offset], 6), char_fonts[offset])
                for i in range(1, len(line) + 1):
                    nxt = (round(char_sizes[offset + i], 6), char_fonts[offset + i]) if i < len(line) else None
                    if nxt != cur:
                        sz_val, fname = cur
                        rw = font_paths[fname]
                        piece = fonts.fit_glyphs(line[start:i], fonts.glyph_swaps(rw))
                        runs.append((rw, piece, sz_val))
                        bucket = seen.setdefault(rw, set())
                        if piece not in bucket:
                            bucket.add(piece)
                            pieces_by_font.setdefault(rw, []).append(piece)
                        if nxt is not None:
                            start = i
                            cur = nxt
            line_runs.append(runs)
            offset += len(line) + 1
        batches = list(pieces_by_font.items())
        adv_lists = await asyncio.gather(*(_advances(fw, plist) for fw, plist in batches)) if batches else []
        if any(w is None for w in adv_lists):
            return 0.0
        adv: dict[tuple[str, str], float] = {}
        for (fw, plist), wlist in zip(batches, adv_lists):
            assert wlist is not None
            for p, w in zip(plist, wlist):
                adv[(fw, p)] = w
        return max(
            (sum(adv.get((rw, p), 0.0) * max(4.0, height * sz) for rw, p, sz in runs) for runs in line_runs),
            default=0.0,
        )
    lines = [line for line in text.split(LINE_FEED) if line]
    if not lines:
        return 0.0
    widths = await _advances(where, lines)
    if widths is None:
        return 0.0
    px = max(4.0, height * clip.font_size)
    return max(w * px for w in widths)


async def _text_chain_for(clip: ComposeClip, width: int, height: int) -> str:
    """Фильтр неподвижной надписи (с поддержкой поворота ``clip.angle`` вокруг её середины)."""
    async def _unrotated(item: ComposeClip) -> str:
        if has_rich_text(item):
            return await _rich_text_chain(item, width, height)
        if text_layered(item):
            return text_layers(item, width, height).removesuffix(",format=yuva420p")
        return text_filter(item, width, height)

    if abs(clip.angle) <= 1e-4:
        return await _unrotated(clip)

    px = clip.x * width
    py = clip.y * height
    draw_x = 0.5

    centered = clip.model_copy(update={"x": draw_x, "y": 0.5, "angle": 0.0})
    inner = await _unrotated(centered)
    size_s = _even(int(math.ceil(math.hypot(width, height))) + 4)
    pad_x = round((size_s - width) / 2.0)
    pad_y = round((size_s - height) / 2.0)
    rad = math.radians(clip.angle)
    rtag = "trot" + hashlib.sha1(clip.id.encode("utf-8")).hexdigest()[:8]
    return (
        f"split=2[{rtag}bg][{rtag}fg];"
        f"[{rtag}fg]{inner},format=rgba,pad={size_s}:{size_s}:{pad_x}:{pad_y}:color=black@0,"
        f"rotate={rad:.6f}:c=black@0:bilinear=1[{rtag}rot];"
        f"[{rtag}bg][{rtag}rot]overlay=x={round(px - size_s / 2.0)}:y={round(py - size_s / 2.0)}:format=auto"
    )


#: Сколько картинок надписей рисовать одним запуском ffmpeg.
_TEXT_BATCH = 16


async def _render_texts(clips: list[ComposeClip], width: int, height: int) -> None:
    """Несколько неподвижных надписей — одним запуском ffmpeg на пачку.

    Состояние подсветки «слово за словом» — отдельная картинка, и у надписи
    в десяток слов их десяток. Нарисовать одну — сотые доли секунды, а
    запустить ради неё ffmpeg — десятая: кусок просмотра с пятью субтитрами
    тратил на запуски почти всё время. Одним запуском с несколькими
    выходами — то же самое в разы быстрее. Метки внутри графа у каждой
    надписи свои (по её ``id``), поэтому ``id`` у состояний разные.
    """
    unique: dict[Path, ComposeClip] = {}
    for clip in clips:
        unique.setdefault(_text_target(clip, width, height), clip)
    todo = [(target, clip) for target, clip in unique.items() if not target.exists()]

    async def batch(part: list[tuple[Path, ComposeClip]]) -> None:
        graph = [
            f"color=c=black@0:s={width}x{height}:d=0.04,format=yuva420p,split={len(part)}"
            + "".join(f"[i{number}]" for number in range(len(part)))
        ]
        outputs: list[str] = []
        written: list[tuple[Path, Path]] = []
        chains = await asyncio.gather(*(_text_chain_for(clip, width, height) for _, clip in part))
        for number, ((target, clip), chain) in enumerate(zip(part, chains)):
            graph.append(f"[i{number}]{chain},format=rgba[o{number}]")
            # Своё временное имя: тот же файл мог рисовать и соседний запрос.
            part_file = target.with_name(f"{target.stem}.{uuid.uuid4().hex[:6]}.part.png")
            written.append((part_file, target))
            outputs += ["-map", f"[o{number}]", "-frames:v", "1", str(part_file)]
        async with _text_gate:
            process = await asyncio.create_subprocess_exec(
                binaries.ffmpeg(), "-hide_banner", "-loglevel", "error", "-y",
                "-filter_complex", ";".join(graph), *outputs,
                stdout=asyncio.subprocess.DEVNULL,
                stderr=asyncio.subprocess.PIPE,
                creationflags=binaries.CREATE_NO_WINDOW,
                env=binaries.subprocess_env(),
            )
            _, err = await process.communicate()
        if process.returncode != 0 or not all(part_file.exists() for part_file, _ in written):
            for part_file, _ in written:
                part_file.unlink(missing_ok=True)
            detail = err.decode("utf-8", "replace").strip().splitlines()
            raise RuntimeError("Не удалось нарисовать надпись: " + (detail[0] if detail else "неизвестно"))
        for part_file, target in written:
            part_file.replace(target)

    await asyncio.gather(*(
        batch(todo[start:start + _TEXT_BATCH]) for start in range(0, len(todo), _TEXT_BATCH)
    ))


async def _render_text(clip: ComposeClip, width: int, height: int) -> Path:
    """Рисует неподвижную надпись картинкой во весь кадр — один раз.

    Скруглённая подложка и размытая тень — это размытие всего кадра в 16
    битах, и раньше оно считалось заново на каждом кадре: кусок просмотра с
    одной такой надписью собирался 4.7 с вместо 1.6. Нарисованная картинка
    лежит в кэше по виду надписи и размеру кадра и при сборке просто
    повторяется, как заливка.
    """
    target = _text_target(clip, width, height)
    folder = target.parent
    if target.exists():
        with contextlib.suppress(OSError):
            os.utime(target)
        return target
    # Один и тот же файл просили сразу двое (кадр под иглой и кусок
    # просмотра) — рисует один, второй ждёт и берёт готовое. Прежде
    # рисовали оба, вдвое дольше, и писали в один файл.
    async with _lock_for(target):
        if target.exists():
            return target
        chain = await _text_chain_for(clip, width, height)
        process = await asyncio.create_subprocess_exec(
            binaries.ffmpeg(), "-hide_banner", "-loglevel", "error", "-y",
            "-f", "lavfi", "-i", f"color=c=black@0:s={width}x{height}:d=0.04,format=yuva420p",
            "-filter_complex", f"[0:v]{chain},format=rgba[o]", "-map", "[o]",
            "-frames:v", "1", str(part := target.with_suffix(".part.png")),
            stdout=asyncio.subprocess.DEVNULL,
            stderr=asyncio.subprocess.PIPE,
            creationflags=binaries.CREATE_NO_WINDOW,
            env=binaries.subprocess_env(),
        )
        _, err = await process.communicate()
        if process.returncode != 0 or not part.exists():
            part.unlink(missing_ok=True)
            detail = err.decode("utf-8", "replace").strip().splitlines()
            raise RuntimeError("Не удалось нарисовать надпись: " + (detail[0] if detail else "неизвестно"))
        part.replace(target)
        _sweep(folder, target, _TEXT_IMAGE_AGE)
        return target


async def prepare_fills(
    project: ComposeProject,
    width: int | None = None,
    height: int | None = None,
    *,
    at: float = 0.0,
    span: float | None = None,
) -> None:
    """Готовит картинки заливок со скруглением, рамкой и тенью, надписи и маски.

    Отдельным шагом и асинхронно: рисует их ffmpeg, и ждать его внутри
    `build_segment`, который зовут прямо из обработчиков, значило бы подвесить
    весь сервер. Размер — тот же, что потом возьмёт сборка. ``at``/``span`` —
    какой отрезок собирается: кадру и куску просмотра не нужно рисовать то,
    чего в них нет.
    """
    frame_w = _even(width or project.width)
    frame_h = _even(height or project.height)
    # Клипы готовятся разом: у куска с несколькими субтитрами они ждали
    # друг друга по очереди.
    await asyncio.gather(*(
        _prepare_clip(project, clip, frame_w, frame_h, track.effects)
        for track in project.tracks
        for clip in track.clips
        if span is None or not (clip.end <= at or clip.start >= at + span)
    ))
    await _prepare_luts(project, at, span)


async def _prepare_luts(project: ComposeProject, at: float, span: float | None) -> None:
    """Таблицы цвета (LUT) — заранее и в отдельном потоке.

    Таблицу с силой эффекта считает Python (36 тысяч строк), и прежде это
    делалось прямо внутри сборки команды, в обработчике запроса: пока
    человек тянул ползунок силы, сервер на каждое значение замирал. Здесь
    таблицы готовятся вне общего потока, а сборка берёт готовые.
    """
    from . import luts

    wanted: set[tuple[str, str, float]] = set()
    for track in project.tracks:
        clips = [
            clip for clip in track.clips
            if span is None or not (clip.end <= at or clip.start >= at + span)
        ]
        if not clips:
            continue
        for effect in [*track.effects, *(effect for clip in clips for effect in clip.effects)]:
            if effect.type != "lut" or not effect.on:
                continue
            try:
                strength = float(effect.params.get("strength", 100)) / 100
            except (TypeError, ValueError):
                continue
            wanted.add((str(effect.params.get("look", "warm")), str(effect.params.get("file", "")), strength))
    for look, file, strength in wanted:
        with contextlib.suppress(ValueError, OSError):
            await asyncio.to_thread(luts.prepared, look, file, strength)


async def _prepare_clip(
    project: ComposeProject,
    clip: ComposeClip,
    frame_w: int,
    frame_h: int,
    track_effects: list[ClipEffect] = (),  # type: ignore[assignment]
) -> None:
    """Картинки одного клипа для `prepare_fills`."""
    if is_decorated_fill(clip):
        clip.fill_image = str(await _render_fill(clip, frame_w, frame_h))
    if clip.kind == "text" and clip.box:
        clip.box_shift = await _ink_shift(clip)
    if clip.kind == "text" and text_still(clip):
        # Выделение слов — только у неподвижной надписи: она рисуется
        # картинкой один раз, и полосы выделения стоят на месте.
        if timed_highlights(clip):
            clip.highlight_marks = []
            clip.text_image = str(await _render_text_states(clip, frame_w, frame_h, project.fps))
        else:
            clip.highlight_marks = [] if has_rich_text(clip) else await _highlight_marks(clip)
            clip.text_image = str(await _render_text(clip, frame_w, frame_h))
    elif clip.kind == "text":
        clip.highlight_marks = []
    # Маски — тоже картинки, рисуются здесь же и по той же причине.
    # У заливки нет файла — её «картинка» та, что ляжет в кадр: по
    # её размеру маска и считается.
    has_track_poly = any(
        e.on and e.type == "delogo" and effects.parse_delogo_points(e) is not None
        for e in track_effects
    )
    if clip.kind in {"color", "effect"} and (effects.has_mask(clip) or effects.has_polygon_delogo(clip) or has_track_poly):
        if clip.kind == "color" and clip.fill_image:
            clip.source_width, clip.source_height = _image_size(clip.fill_image)
        else:
            clip.source_width, clip.source_height = (
                clip_box(clip, frame_w, frame_h) if is_placed(clip) else (frame_w, frame_h)
            )
    if effects.has_mask(clip) and clip.source_width:
        if effects.points_animated(clip):
            clip.mask_image = str(await _render_mask_sequence(clip, project.fps))
        else:
            clip.mask_image = str(await _render_mask(clip))
    if clip.source_width:
        for ef in clip.effects:
            if effects.delogo_points_animated(clip, ef):
                clip.delogo_mask_images[ef.id] = str(await _render_delogo_sequence(clip, ef, project.fps))


def frame_alpha(clip: ComposeClip, moment: float) -> float:
    """Насколько клип виден в конкретное мгновение.

    Для одного кадра фильтр ``fade`` не годится: он разворачивается во
    времени, а окно кадра длится одну сороковую секунды — за неё затухание
    успевает подняться на проценты. Из-за этого верхний клип в зоне
    наложения был на кадре почти невидим, хотя в готовом файле проявлялся
    правильно. Поэтому для кадра считаем прозрачность прямо: где игла — такая
    и видимость.
    """
    return max(0.0, min(1.0, anim.value_at(clip, "opacity", moment - clip.start) * fade_gain(clip, moment)))


def fade_gain(clip: ComposeClip, moment: float) -> float:
    """Видимость от появления и ухода в мгновение ``moment``, с их формой."""
    gain = 1.0
    if clip.fade_in > 0:
        passed = moment - clip.start
        if passed < clip.fade_in:
            gain *= fades.gain_in(clip.fade_in_curve, passed / clip.fade_in)
    if clip.fade_out > 0:
        left = clip.end - moment
        if left < clip.fade_out:
            gain *= fades.gain_out(clip.fade_out_curve, left / clip.fade_out)
    return max(0.0, min(1.0, gain))


def video_fades(
    clip: ComposeClip,
    at: float,
    take: float,
    *,
    moment: float | None = None,
    fps: float = 25,
    tag: str = "o",
) -> str:
    """Появление и уход картинки; ``moment`` — для одиночного кадра."""
    if moment is not None:
        alpha = frame_alpha(clip, moment)
        if alpha >= 1.0:
            return ""
        return f",format=yuva420p,colorchannelmixer=aa={alpha:.4g}"
    return _video_fade_filters(clip, at, take, fps, tag)


def _opacity_filters(clip: ComposeClip, skip: float, take: float, fps: float, tag: str) -> list[str]:
    """Полупрозрачность клипа — тот же канал прозрачности, только постоянный."""
    if anim.animated(clip, "opacity"):
        # По ключам: формулу от времени colorchannelmixer не понимает, но
        # слушает команды — значение на каждый кадр шлёт sendcmd.
        lines = anim.commands(
            clip, "opacity", f"colorchannelmixer@{tag}", "aa",
            skip=skip, take=take, fps=fps,
            scale=lambda value: min(1.0, max(0.0, value)),
        )
        first = min(1.0, max(0.0, anim.value_at(clip, "opacity", skip)))
        return [f"sendcmd=f={effects.command_file(lines)},colorchannelmixer@{tag}=aa={first:.3f}"]
    if clip.opacity < 1.0:
        return [f"colorchannelmixer=aa={clip.opacity:.3g}"]
    return []


def _video_fade_filters(clip: ComposeClip, at: float, take: float, fps: float = 25, tag: str = "o") -> str:
    """Появление и уход картинки по краям клипа.

    Затухание делаем по прозрачности (``alpha=1``), а не в чёрный: под нижним
    слоем всё равно лежит чёрный фон, и результат тот же, зато на верхних
    дорожках сквозь уходящий клип будет виден нижний — так получается
    перетекание между клипами, без отдельного ``xfade``.
    """
    skip = max(0.0, at - clip.start)
    parts: list[str] = []

    # Кусок, начавшийся посреди появления или ухода, тоже идёт командами:
    # `fade` начал бы появление с нуля, а уход — со 100%, и на стыке кусков
    # клип мигал бы в чёрное или резко вспыхивал обратно.
    midway_in = 0 < skip < clip.fade_in - MIN_FADE
    starts_out = (clip.duration - skip) - clip.fade_out
    midway_out = clip.fade_out > MIN_FADE and starts_out < 0
    if fades.custom(clip.fade_in_curve) or fades.custom(clip.fade_out_curve) or midway_in or midway_out:
        # Форму, кроме линейной, `fade` не рисует: видимость вместе с
        # непрозрачностью шлём на каждый кадр командой, как ключи. Формулой
        # `geq` выходило вшестеро медленнее: она считается для каждой точки.
        rate = max(fps, 1)
        lines: list[tuple[float, str]] = []
        last = ""
        for index in range(max(1, int(math.ceil(take * rate)) + 1)):
            moment = index / rate
            local = skip + moment
            opacity = min(1.0, max(0.0, anim.value_at(clip, "opacity", local)))
            value = f"{opacity * fade_gain(clip, clip.start + local):.3f}"
            if value != last:
                lines.append((anim.command_time(moment, rate), f"colorchannelmixer@{tag} aa {value}"))
                last = value
        first = lines[0][1].rsplit(" ", 1)[-1]
        return (
            ",format=yuva420p,"
            f"sendcmd=f={effects.command_file(lines)},colorchannelmixer@{tag}=aa={first}"
        )

    if clip.fade_in - skip > MIN_FADE:
        parts.append(f"fade=t=in:st=0:d={clip.fade_in - skip:.3f}:alpha=1")

    if clip.fade_out > MIN_FADE:
        starts = (clip.duration - skip) - clip.fade_out
        if starts < take:
            parts.append(
                f"fade=t=out:st={max(starts, 0.0):.3f}"
                f":d={min(clip.fade_out, clip.duration):.3f}:alpha=1"
            )

    parts += _opacity_filters(clip, skip, take, fps, tag)

    if not parts:
        return ""
    # Прозрачности неоткуда взяться в обычном yuv420p — добавляем канал.
    return ",format=yuva420p," + ",".join(parts)


def pan_filter(pan: float) -> str:
    """Перевод звука влево или вправо.

    Не баланс, который просто глушит одну сторону: звук уходящей стороны
    переливается в другую. Так ролик, где звук только в левом ухе, выводится
    вправо, а с копией клипа на другой дорожке — в оба уха сразу. Моно
    сначала раскладывается на два одинаковых канала.
    """
    if abs(pan) < 1e-3:
        return ""
    share = min(abs(pan), 1.0)
    keep = f"{1 - share:.3f}"
    give = f"{share:.3f}"
    if pan > 0:
        route = f"c0={keep}*c0|c1=c1+{give}*c0"
    else:
        route = f"c0=c0+{give}*c1|c1={keep}*c1"
    return f"aformat=channel_layouts=stereo,pan=stereo|{route}"


def audio_filter(
    clip: ComposeClip, at: float, offset: float, take: float, *, seek_pad: float = 0.0
) -> str:
    """Цепочка фильтров для звука одного клипа.

    Порядок важен: сначала громкость, потом появление и уход, и только в конце
    сдвиг во времени. Иначе затухание считалось бы от начала всего монтажа, а
    не от начала клипа.

    Появление и уход отсчитываются от краёв **клипа**, а не запрошенного окна.
    Для готовой сборки окно и так начинается с нуля, и всё точно; в
    предпросмотре середины клипа форма кривой может немного отличаться — на
    то, каким получится файл, это не влияет.
    """
    parts: list[str] = []
    if seek_pad > 0:
        parts.extend((f"atrim=start={seek_pad:.6f}", "asetpts=PTS-STARTPTS"))
    parts.extend(("aresample=48000", "asetpts=N/SR/TB"))
    # Многоканальные дорожки (5.1/7.1 E-AC-3, AC-3, DTS) сводим в стерео до
    # эффектов, микширования и кодировщиков (иначе libopus падает на 5.1(side),
    # а amix мешает разные раскладки непредсказуемо).
    if clip.audio_channels > 2:
        parts.append("aformat=channel_layouts=stereo")
    # Эффекты звука и «задом наперёд» — первыми: громкость и затухания
    # относятся уже к тому, что получилось.
    extra = effects.audio_chain(clip)
    if extra:
        parts.append(extra.rstrip(","))
        parts.extend(("aresample=48000", "asetpts=N/SR/TB"))
    if abs(clip.volume - 1.0) > 1e-6:
        parts.append(f"volume={clip.volume:.3g}")
    pan = pan_filter(clip.pan)
    if pan:
        parts.append(pan)

    # Сколько клипа осталось за левым краем окна.
    skip = max(0.0, at - clip.start)
    midway_in = 0 < skip < clip.fade_in - MIN_FADE
    starts_out = (clip.duration - skip) - clip.fade_out
    midway_out = clip.fade_out > MIN_FADE and starts_out < 0

    if midway_in or midway_out:
        # Кусок начался посреди появления или ухода: сдвигаем временную метку
        # на позицию внутри клипа, чтобы `afade` продолжил кривую с того же
        # уровня громкости, а не сбрасывал её в 0% или 100% на стыке кусков.
        parts.append(f"asetpts=N/SR/TB+{skip:.6f}/TB")
        if clip.fade_in - skip > MIN_FADE:
            parts.append(
                f"afade=t=in:curve={fades.afade_curve(clip.fade_in_curve, 'in')}:st=0:d={clip.fade_in:.3f}"
            )
        if clip.fade_out > MIN_FADE and starts_out < take:
            fade_out_st = max(0.0, clip.duration - clip.fade_out)
            parts.append(
                f"afade=t=out:curve={fades.afade_curve(clip.fade_out_curve, 'out')}:st={fade_out_st:.3f}"
                f":d={min(clip.fade_out, clip.duration):.3f}"
            )
        parts.append("asetpts=N/SR/TB")
    else:
        if clip.fade_in - skip > MIN_FADE:
            parts.append(
                f"afade=t=in:curve={fades.afade_curve(clip.fade_in_curve, 'in')}:st=0:d={clip.fade_in - skip:.3f}"
            )

        if clip.fade_out > MIN_FADE:
            # Начало ухода в координатах читаемого куска.
            if starts_out < take:
                parts.append(
                    f"afade=t=out:curve={fades.afade_curve(clip.fade_out_curve, 'out')}:st={max(starts_out, 0.0):.3f}"
                    f":d={min(clip.fade_out, clip.duration):.3f}"
                )

    shift = round(offset * 1000)
    if shift:
        parts.append(f"adelay={shift}:all=1")
        parts.append("asetpts=N/SR/TB")
    return ",".join(parts)


#: Граф фильтров длиннее этого уходит из команды в файл. Командная строка
#: Windows — не больше 32 767 знаков на всё сразу, а у монтажа с полусотней
#: надписей и заливок граф весит под пятьдесят тысяч: сборка падала с
#: «Имя файла или его расширение имеет слишком большую длину» (WinError 206).
#: Короткий граф — кадр под иглой, кусок просмотра — остаётся в команде:
#: писать файл на каждое движение иглы незачем.
GRAPH_INLINE_LIMIT = 8000

#: Сколько хранить файлы графов: сборка, которая их читает, столько не идёт.
_GRAPH_KEEP = 2 * 24 * 3600


def _graph_args(chain: list[str]) -> list[str]:
    """``-filter_complex`` с графом в команде или, если он длинный, в файле."""
    graph = ";".join(chain)
    if len(graph) <= GRAPH_INLINE_LIMIT:
        return ["-filter_complex", graph]
    folder = paths.data_dir() / "commands"
    folder.mkdir(parents=True, exist_ok=True)
    target = folder / f"graph-{hashlib.sha1(graph.encode('utf-8')).hexdigest()[:20]}.txt"
    _sweep(folder, target, _GRAPH_KEEP)
    if target.exists():
        os.utime(target)
    else:
        target.write_bytes(graph.encode("utf-8"))
    # «-/имя» — значение параметра читается из файла (ffmpeg 7+); прежний
    # -filter_complex_script объявлен устаревшим.
    return ["-/filter_complex", str(target)]


def _effect_fade_filters(
    clip: ComposeClip,
    at: float,
    offset: float,
    take: float,
    fps: float,
    tag: str,
    *,
    has_mask: bool,
) -> str:
    """Появление, уход и непрозрачность корректирующего клипа с учётом сдвига ``offset``."""
    skip = max(0.0, at - clip.start)
    need = (
        clip.fade_in > MIN_FADE
        or clip.fade_out > MIN_FADE
        or clip.opacity < 1.0
        or anim.animated(clip, "opacity")
    )
    if not need:
        return ""
    midway_in = 0 < skip < clip.fade_in - MIN_FADE
    starts_out = offset + (clip.duration - skip) - clip.fade_out
    midway_out = clip.fade_out > MIN_FADE and starts_out < 0
    if (
        has_mask
        or anim.animated(clip, "opacity")
        or fades.custom(clip.fade_in_curve)
        or fades.custom(clip.fade_out_curve)
        or midway_in
        or midway_out
    ):
        rate_val = max(fps, 1.0)
        lines: list[tuple[float, str]] = []
        last = ""
        for idx in range(max(1, int(math.ceil(take * rate_val)) + 1)):
            tau = idx / rate_val
            local = skip + tau
            opacity = min(1.0, max(0.0, anim.value_at(clip, "opacity", local)))
            val = f"{opacity * fade_gain(clip, clip.start + local):.3f}"
            if val != last:
                lines.append((round(offset + anim.command_time(tau, rate_val), 4), f"colorchannelmixer@{tag} aa {val}"))
                last = val
        first = lines[0][1].rsplit(" ", 1)[-1]
        return f"sendcmd=f={effects.command_file(lines)},colorchannelmixer@{tag}=aa={first}"

    parts: list[str] = []
    if clip.fade_in > MIN_FADE:
        parts.append(f"fade=t=in:st={offset:.3f}:d={clip.fade_in:.3f}:alpha=1")
    if clip.fade_out > MIN_FADE and starts_out < offset + take:
        parts.append(f"fade=t=out:st={max(offset, starts_out):.3f}:d={min(clip.fade_out, clip.duration):.3f}:alpha=1")
    if clip.opacity < 1.0:
        parts.append(f"colorchannelmixer=aa={clip.opacity:.3g}")
    return ",".join(parts)


def build_segment(
    project: ComposeProject,
    output: Path,
    *,
    at: float = 0.0,
    span: float | None = None,
    width: int | None = None,
    height: int | None = None,
    still: bool = False,
    codec: list[str] | None = None,
    progress: bool = False,
    preview: bool = False,
    audio_only: bool = False,
    compare: bool = False,
) -> list[str]:
    """Команда ffmpeg для отрезка монтажа.

    ``still`` — нужен один кадр (окно просмотра), ``codec`` — чем кодировать;
    без него берётся быстрый черновой H.264. ``progress`` просит ffmpeg
    рассказывать, сколько уже сделано: без этого полоса готовности у задачи
    так и стоит на нуле до самого конца. Кадру и черновику он не нужен — их
    никто не ждёт с полосой.

    ``preview`` — собирается для окна программы (кадр, просмотр), а не файл:
    тогда видны подсказки вроде рамки вокруг убираемого водяного знака.

    ``audio_only`` — только звук: картинку не собираем вовсе (ни фона, ни
    слоёв), у роликов берём одну звуковую дорожку.
    """
    span = span if span is not None else max(project.duration - at, 0.0)
    if span <= 0:
        raise ValueError("На таймлайне пусто — нечего собирать")

    # Наложения превращаем в переходы: это касается и кадра под иглой, чтобы
    # человек видел ровно то, что получится в файле.
    apply_crossfades(project)

    width = _even(width or project.width)
    height = _even(height or project.height)
    fps = project.fps

    inputs: list[str] = []
    chain: list[str] = []
    video_labels: list[tuple[str, ComposeClip]] = []
    audio_labels: list[str] = []

    active_clips = clips_at(project, at, span)
    splitting = (
        compare
        and not still
        and not audio_only
        and any(
            (clip.kind == "effect" and effects.has_effect_layer_fx(clip))
            or any(ef.on and ef.type != "stabilize" for ef in clip.effects)
            for _, clip in active_clips
        )
    )

    # Чёрный фон на всю длину отрезка. Он же отвечает за пустые места, где ни
    # один клип не стоит: без него дырка на таймлайне обрывала бы сборку.
    if not audio_only:
        # Слои сводятся в RGB (gbrp): на полной сетке цвета ffmpeg не
        # сдвигает наложение на чётный пиксель, и каждый слой переводится в
        # RGB по своей пометке цвета. Прежде слои сводились в YUV: ролики
        # шли как есть (bt709), заливки и надписи — по старому стандарту
        # (bt601), а кусок наследовал пометку от первого ролика или не
        # получал никакой. Соседние куски просмотра браузер читал по-разному,
        # и заливка на стыке меняла оттенок. В конце — bt709 с явной пометкой.
        if splitting:
            chain.append(
                f"color=c=black:s={width}x{height}:r={rate(fps)}:d={span:.3f},format=gbrp,split=2[bg][bgr]"
            )
        else:
            chain.append(
                f"color=c=black:s={width}x{height}:r={rate(fps)}:d={span:.3f},format=gbrp[bg]"
            )

    index = 0
    #: Картинки масок: их входы идут после всех клипов.
    masks: list[tuple[str, float]] = []
    #: Данные корректирующих клипов: ``(take, offset, shape_placeholder)``.
    effect_meta: dict[int, tuple[float, float, str]] = {}
    raw_labels: list[tuple[str, ComposeClip]] = []
    for _, clip in active_clips:
        # Кадр под иглой — строго то, что попадает в этот же номер кадра при
        # обычной сборке (с тем же округлением границ клипа к сетке кадров, что
        # и `_place_in_time`). Так стык двух субтитров никогда не показывает оба
        # разом, а клип, начавшийся на доли кадра рядом с иглой, не пропадает.
        if still:
            frame_idx = round(at * fps)
            clip_f0 = round(clip.start * fps)
            clip_f1 = max(clip_f0 + 1, round(clip.end * fps))
            if not (clip_f0 <= frame_idx < clip_f1):
                continue
        seek, take, offset = _window(clip, at, span)
        if still:
            offset = 0.0
            take = max(take, 1.0 / max(fps, 1))
        if take <= 0:
            continue
        if clip.kind == "effect":
            if audio_only or not effects.has_effect_layer_fx(clip):
                continue
            shape = ""
            if effects.has_mask(clip) and clip.mask_image:
                masks.append((clip.mask_image, max(0.0, at - clip.start)))
                shape = f"@MASK{len(masks) - 1}@"
            effect_meta[len(video_labels)] = (take, offset, shape)
            video_labels.append(("", clip))
            continue
        sound = (
            not clip.muted
            and clip.volume > 0
            and (clip.kind == "audio" or (clip.kind == "video" and clip.has_audio))
        )
        # Кадру звук не нужен — и записать его в картинку нельзя.
        if still and clip.kind == "audio":
            continue
        # Только звук — клипы без звука не нужны вовсе.
        if audio_only and not sound:
            continue

        seek_pad = 0.0
        if clip.kind == "text" and clip.text_image.endswith(".mkv"):
            # Надпись с выделениями по времени — ролик по кадру на состояние
            # (`_render_text_states`). Перематывать его входом нельзя: кадр
            # состояния, начавшегося до куска, отбросился бы вместе с
            # перемоткой. Читаем с начала (кадров в нём единицы), а нужное
            # место вырезает `place_filter` — уже после размножения кадров.
            inputs += ["-t", _frames_span(seek + take, fps), "-i", clip.text_image]
        elif clip.kind == "text" and clip.text_image:
            # Неподвижную надпись нарисовали заранее — повторяем картинку.
            # С частотой кадров монтажа: по умолчанию картинка повторяется
            # 25 раз в секунду, и в монтаже на 30 её последний кадр
            # задерживался на лишний — на стыке две надписи стояли разом.
            inputs += ["-loop", "1", "-framerate", rate(fps), "-t", _frames_span(take, fps), "-i", clip.text_image]
        elif clip.kind == "text":
            # Надпись живёт на прозрачном слое размером с кадр: масштабировать
            # готовые буквы нельзя — они замылятся, поэтому рисуем их сразу в
            # том размере, в котором они попадут в файл.
            inputs += [
                "-f", "lavfi", "-t", _frames_span(take, fps),
                # Прозрачность задаём прямо во входе: добавленная позже, в
                # цепочке фильтров, она уже ничего не значит — слой к тому
                # времени непрозрачный, и надпись закрывает собой весь кадр.
                "-i", f"color=c=black@0:s={width}x{height}:r={rate(fps)},format=yuva420p",
            ]
        elif clip.kind == "color" and clip.fill_image:
            # Заливку со скруглением, рамкой и тенью нарисовали заранее —
            # здесь она обычная картинка, повторяемая весь клип.
            inputs += ["-loop", "1", "-framerate", rate(fps), "-t", _frames_span(take, fps), "-i", clip.fill_image]
        elif clip.kind == "color":
            # Заливку рисует сам ffmpeg — файла у такого клипа нет. Сразу в
            # нужном размере: масштабировать сплошной цвет незачем.
            box = clip_box(clip, width, height) if is_placed(clip) else (width, height)
            inputs += [
                "-f", "lavfi", "-t", _frames_span(take, fps),
                "-i", f"color=c={clip.color}:s={box[0]}x{box[1]}:r={rate(fps)}",
            ]
        elif clip.kind == "image":
            # Картинка — один кадр; без повтора она исчезнет сразу же.
            inputs += [*_repeat(clip.source), "-t", f"{take:.3f}", "-i", clip.source]
        else:
            # Стабилизированный ролик читаем из ровной копии: времена в ней те
            # же, что в исходнике, поэтому и обрезка, и разрез на месте.
            source = clip.stable_source or clip.source
            if still and not clip.reverse and clip.source_fps > 0:
                seek = _still_seek(clip, at, fps)
            if clip.kind == "video" and not still and not clip.reverse and seek > 1e-6:
                # `-ss` на дробной секунде (например 703/24 -> 29.2917 > 29.291667)
                # отбрасывает кадр, лежащий прямо на точке старта, а `PTS-STARTPTS`
                # затем сдвигает весь клип на кадр раньше относительно ретуши и
                # надписей. Читаем с запасом в кадр исходника, сдвигаем PTS на
                # точный `seek_pad` и отсекаем лишнее в `fps=...:start_time=0`.
                src_fps = clip.source_fps if clip.source_fps > 0 else fps
                pre = round(max(0.0, seek - (1.0 / max(src_fps, 1.0) + 0.005)), 6)
                seek_pad = seek - pre
                inputs += [
                    "-ss", f"{pre:.6f}",
                    "-t", f"{take * clip.speed + seek_pad + 0.001:.4f}",
                    "-i", source,
                ]
            else:
                # Из файла берём столько, сколько пройдёт за окно с этой скоростью.
                inputs += ["-ss", f"{seek:.4f}", "-t", f"{take * clip.speed:.3f}", "-i", source]

        if clip.kind != "audio" and not audio_only:
            def _build_visual(src_in: str, target_clip: ComposeClip, out_lbl: str, pfx: str) -> ComposeClip:
                fades_str = video_fades(
                    target_clip, at, take, moment=at if still else None, fps=fps, tag=f"op{pfx}"
                )
                pre_label = src_in
                shrink = ""
                if preview and target_clip.kind in {"video", "image"}:
                    factor = effects.preview_factor(target_clip, width, height)
                    if factor < 0.9:
                        target_clip = effects.scaled_for_preview(target_clip, factor)
                        shrink = f"scale={target_clip.source_width}:{target_clip.source_height}:flags=bilinear,"
                if target_clip.kind == "video" and abs(target_clip.sar - 1.0) > 1e-3 and not shrink:
                    shrink = f"scale={target_clip.source_width}:{target_clip.source_height},setsar=1,"
                if target_clip.kind == "video" and target_clip.untagged_hd and not target_clip.hdr:
                    shrink = "setparams=colorspace=bt709," + shrink
                if target_clip.kind == "video" and target_clip.hdr:
                    shrink += encode.TONEMAP + ","
                if seek_pad > 0:
                    shrink = f"setpts=PTS-round({seek_pad:.6f}/TB)," + shrink
                timing = effects.Timing(
                    skip=max(0.0, at - target_clip.start), take=take, fps=fps, tag=f"k{pfx}"
                )
                if target_clip.kind in {"video", "image", "color"} and effects.needs_graph(target_clip):
                    shape = ""
                    if effects.has_mask(target_clip) and target_clip.mask_image:
                        masks.append((target_clip.mask_image, max(0.0, at - target_clip.start)))
                        shape = f"@MASK{len(masks) - 1}@"
                    delogo_masks: dict[str, tuple[tuple[int, int, int, int] | None, str]] = {}
                    if effects.has_polygon_delogo(target_clip):
                        dw, dh = effects.mask_size(target_clip)
                        for ef in target_clip.effects:
                            if ef.on and ef.type == "delogo":
                                if effects.delogo_points_animated(target_clip, ef) and ef.id in target_clip.delogo_mask_images:
                                    masks.append((target_clip.delogo_mask_images[ef.id], max(0.0, at - target_clip.start)))
                                    delogo_masks[ef.id] = (None, f"@MASK{len(masks) - 1}@")
                                    continue
                                spec = effects.delogo_polygon_spec(ef, dw, dh)
                                if spec:
                                    d_box, d_path = spec
                                    masks.append((str(d_path), 0.0))
                                    delogo_masks[ef.id] = (d_box, f"@MASK{len(masks) - 1}@")
                    chain.append(effects.clip_graph(
                        target_clip, pre_label + shrink, f"[pre{pfx}]", f"k{pfx}",
                        shape=shape, preview=preview, timing=timing, delogo_masks=delogo_masks,
                        seek_pad=seek_pad,
                    ))
                    pre_label = f"[pre{pfx}]"
                    pre_chain = ""
                else:
                    pre_chain = shrink + effects.video_chain(target_clip, preview=preview, timing=timing, seek_pad=seek_pad)
                fill = effects.blurred_fill(target_clip) if target_clip.kind in {"video", "image"} else None
                if fill:
                    sigma, dim = fill
                    if is_placed(target_clip):
                        box_w, box_h = clip_box(target_clip, width, height)
                        left = f"round({width}*{target_clip.x:.5f}-{box_w / 2:.3f})"
                        top = f"round({height}*{target_clip.y:.5f}-{box_h / 2:.3f})"
                        spot = f"{left}+round(({box_w}-w)/2):{top}+round(({box_h}-h)/2)"
                    else:
                        spot = "(W-w)/2:(H-h)/2"
                    chain.append(
                        f"{pre_label}{pre_chain}split=2[fa{pfx}][fb{pfx}];"
                        f"[fa{pfx}]scale={width}:{height}:force_original_aspect_ratio=increase,"
                        f"crop={width}:{height},gblur=sigma={max(0.3, sigma * height / project.height):.2f},"
                        f"eq=brightness={-dim * 0.5:.3f},format=yuva420p[fbg{pfx}];"
                        f"[fb{pfx}]{place_filter(target_clip, width, height, fps, max(0.0, at - target_clip.start), start_zero=seek_pad > 0)}"
                        f"[ffg{pfx}];"
                        f"[fbg{pfx}][ffg{pfx}]overlay={spot}:format=auto,"
                        f"format=yuva420p,setsar=1,{_fps_filter(fps, seek_pad > 0)}{fades_str},"
                        f"{_frames_trim(offset, take, fps)}setpts={_place_in_time(offset)}{out_lbl}"
                    )
                else:
                    placement = (
                        animated_place_filter(target_clip, width, height, fps, max(0.0, at - target_clip.start), start_zero=seek_pad > 0)
                        if animated(target_clip)
                        else place_filter(target_clip, width, height, fps, max(0.0, at - target_clip.start), start_zero=seek_pad > 0)
                    )
                    chain.append(
                        f"{pre_label}{pre_chain}{placement}"
                        f"{fades_str},"
                        f"{_frames_trim(offset, take, fps)}setpts={_place_in_time(offset)}{out_lbl}"
                    )
                return target_clip

            clip_has_fx = any(ef.on and ef.type != "stabilize" for ef in clip.effects)
            if splitting and clip_has_fx:
                chain.append(f"[{index}:v]split=2[infx{index}][inrw{index}]")
                fx_clip = _build_visual(f"[infx{index}]", clip, f"[v{index}]", str(index))
                raw_src_clip = clip.model_copy(
                    update={"effects": [ef for ef in clip.effects if ef.type == "stabilize"]}
                )
                raw_clip = _build_visual(f"[inrw{index}]", raw_src_clip, f"[vr{index}]", f"r{index}")
                video_labels.append((f"[v{index}]", fx_clip))
                raw_labels.append((f"[vr{index}]", raw_clip))
            elif splitting:
                built_clip = _build_visual(f"[{index}:v]", clip, f"[vb{index}]", str(index))
                chain.append(f"[vb{index}]split=2[v{index}][vr{index}]")
                video_labels.append((f"[v{index}]", built_clip))
                raw_labels.append((f"[vr{index}]", built_clip))
            else:
                built_clip = _build_visual(f"[{index}:v]", clip, f"[v{index}]", str(index))
                video_labels.append((f"[v{index}]", built_clip))

        # Звук берём и у роликов: иначе два видео подряд оказались бы немыми.
        # Только если он там действительно есть — ffmpeg на пустую дорожку
        # отвечает «Stream specifier ':a' matches no streams» и падает.
        if sound and not still:
            audio_sel = f"[{index}:a:{clip.audio_track}]" if clip.audio_track > 0 else f"[{index}:a]"
            chain.append(
                audio_sel + audio_filter(clip, at, offset, take, seek_pad=seek_pad) + f"[a{index}]"
            )
            audio_labels.append(f"[a{index}]")
        index += 1

    # Слои снизу вверх. eof_action=pass — кончившийся клип просто перестаёт
    # показываться, а не обрывает всю картинку.
    layer = "[bg]"
    # Независимые подряд идущие корректирующие слои (не пересекающиеся разом
    # по времени и площади) делят один общий `split`, а не цепочку `split=2`→`overlay`:
    # в ffmpeg у цепочки из N `split`→`overlay` после видеовхода глубина запросов
    # кадров растёт как 2^N, и уже на 15–25 слоях (например, после OCR) сборка
    # куска просмотра вставала намертво.
    fx_batch: list[dict] = []

    def _flush_fx_batch() -> None:
        nonlocal layer
        if not fx_batch:
            return
        bg_label = f"[ebg{fx_batch[0]['number']}]"
        if len(fx_batch) == 1:
            chain.append(f"{layer}split=2{bg_label}[esrc{fx_batch[0]['number']}]")
        else:
            outs = bg_label + "".join(f"[esrc{item['number']}]" for item in fx_batch)
            chain.append(f"{layer}split={len(fx_batch) + 1}{outs}")
        for item in fx_batch:
            chain.extend(item["steps"])
        cur_bg = bg_label
        for item in fx_batch:
            chain.append(
                f"{cur_bg}{item['cur_p']}overlay=x={item['x0']}:y={item['y0']}"
                f":format=gbrp{item['enable_opt']}{item['nxt']}"
            )
            cur_bg = item["nxt"]
        layer = cur_bg
        fx_batch.clear()

    for number, (label, clip) in enumerate(video_labels):
        nxt = f"[s{number}]"
        if label == "" and clip.kind == "effect":
            if is_placed(clip):
                box_w, box_h = clip_box(clip, width, height)
                left = round(width * clip.x - box_w / 2)
                top = round(height * clip.y - box_h / 2)
                x0 = max(0, left)
                y0 = max(0, top)
                x1 = min(width, left + box_w)
                y1 = min(height, top + box_h)
                pw, ph = x1 - x0, y1 - y0
            else:
                x0, y0, pw, ph = 0, 0, width, height
            if pw < 2 or ph < 2:
                continue

            take_ef, offset_ef, shape_ef = effect_meta[number]
            scale_ratio = height / project.height if project.height else 1.0
            has_ef_mask = bool(effects.has_mask(clip) and shape_ef)
            if still:
                alpha = frame_alpha(clip, at)
                ef_fade = ""
                f0, f1 = 0, 0
                enable_opt = ""
                full_opaque = alpha >= 0.999
            else:
                alpha = 1.0
                ef_fade = _effect_fade_filters(
                    clip, at, offset_ef, take_ef, fps, f"efop{number}", has_mask=has_ef_mask,
                )
                f0 = round(offset_ef * fps)
                f1 = max(f0, round((offset_ef + take_ef) * fps) - 1)
                enable_opt = f":enable='between(n,{f0},{f1})'"
                full_opaque = not ef_fade

            # Быстрый путь для обычной прямоугольной ретуши: применяем delogo
            # прямо на потоке без split/crop/overlay.
            if not has_ef_mask and full_opaque and not effects.has_polygon_delogo(clip):
                inplace = effects.inplace_delogo_filters(
                    clip, x0, y0, pw, ph, width, height, scale_ratio=scale_ratio,
                )
                if inplace:
                    _flush_fx_batch()
                    chain.append(
                        f"{layer}" + ",".join(f"{flt}{enable_opt}" for flt in inplace) + nxt
                    )
                    layer = nxt
                    continue

            pad = effects.patch_padding(clip, scale_ratio) if (pw < width or ph < height) else 0
            px0 = max(0, x0 - pad)
            py0 = max(0, y0 - pad)
            px1 = min(width, x0 + pw + pad)
            py1 = min(height, y0 + ph + pad)
            cw, ch = px1 - px0, py1 - py0
            dx, dy = x0 - px0, y0 - py0

            timing_ef = effects.Timing(
                skip=max(0.0, at - clip.start), take=take_ef, fps=fps, tag=f"ef{number}", offset=offset_ef,
            )
            item_steps: list[str] = []
            if effects.has_polygon_delogo(clip):
                def _reg_mask(mask_path: Path) -> str:
                    masks.append((str(mask_path), 0.0))
                    return f"@MASK{len(masks) - 1}@"

                delogo_seq_masks: dict[str, str] = {}
                for ef in clip.effects:
                    if effects.delogo_points_animated(clip, ef) and ef.id in clip.delogo_mask_images:
                        masks.append((clip.delogo_mask_images[ef.id], max(0.0, at - clip.start)))
                        delogo_seq_masks[ef.id] = f"@MASK{len(masks) - 1}@"

                patch_steps = effects.effect_patch_graph(
                    clip, f"[esrc{number}]", f"[ep{number}]", f"efp{number}",
                    pw, ph, cw, ch, dx, dy, px0, py0, width, height,
                    preview=preview, timing=timing_ef, scale_ratio=scale_ratio,
                    register_mask=_reg_mask, delogo_seq_masks=delogo_seq_masks,
                )
                if not patch_steps:
                    continue
                item_steps.extend(patch_steps)
            else:
                fx_chain = effects.effect_patch_chain(
                    clip, pw, ph, cw, ch, dx, dy,
                    preview=preview, timing=timing_ef, scale_ratio=scale_ratio,
                )
                if not fx_chain:
                    continue

                p_steps: list[str] = []
                if cw < width or ch < height:
                    p_steps.append(f"crop={cw}:{ch}:{px0}:{py0}")
                p_steps.append(fx_chain)
                if cw != pw or ch != ph:
                    p_steps.append(f"crop={pw}:{ph}:{dx}:{dy}")
                p_steps.append("format=gbrap")
                item_steps.append(f"[esrc{number}]" + ",".join(p_steps) + f"[ep{number}]")
            cur_p = f"[ep{number}]"

            if has_ef_mask:
                item_steps.extend(
                    effects.patch_mask_filters(
                        clip, cur_p, f"[epm{number}]", f"em{number}", shape_ef, pw, ph, timing_ef,
                    )
                )
                cur_p = f"[epm{number}]"

            if still:
                if alpha < 0.999:
                    item_steps.append(f"{cur_p}colorchannelmixer=aa={alpha:.4g}[epo{number}]")
                    cur_p = f"[epo{number}]"
            elif ef_fade:
                item_steps.append(f"{cur_p}{ef_fade}[epo{number}]")
                cur_p = f"[epo{number}]"

            # Если новый слой пересекается и по кадрам, и по области с уже
            # лежащим в пакете, сбрасываем пакет — чтобы верхний эффект работал
            # уже поверх результата нижнего.
            conflicts = any(
                (still or (f0 <= prev["f1"] and prev["f0"] <= f1))
                and px0 < prev["x1"] and prev["x0"] < px1
                and py0 < prev["y1"] and prev["y0"] < py1
                for prev in fx_batch
            )
            if conflicts:
                _flush_fx_batch()

            fx_batch.append({
                "number": number,
                "steps": item_steps,
                "cur_p": cur_p,
                "x0": x0,
                "y0": y0,
                "x1": x0 + pw,
                "y1": y0 + ph,
                "f0": f0,
                "f1": f1,
                "enable_opt": enable_opt,
                "nxt": nxt,
            })
            continue

        _flush_fx_batch()

        # Переставленный клип ставим серединой туда, куда его поместили:
        # x и y — доли кадра, 0.5 это центр. Считаем от середины, а не от
        # свободного места, иначе клип крупнее кадра было бы некуда двигать.
        #
        # Место округляем до ближайшего пикселя — и край, и отступ картинки
        # внутри него, — каждый сам: так одинаковые клетки сетки получают
        # одинаковые шаги. Слои сводятся в yuv444p (см. фон), поэтому ffmpeg
        # ничего не сдвигает от себя.
        place = ""
        if animated(clip) and not effects.blurred_fill(clip):
            # Время фона — от начала отрезка; ключи — от начала клипа.
            moment = f"(t+{at - clip.start:.4f})"
            place = (
                f":x='round(W*({anim.expression(clip, 'x', moment)})-w/2)'"
                f":y='round(H*({anim.expression(clip, 'y', moment)})-h/2)':eval=frame"
            )
        elif is_placed(clip) and not effects.blurred_fill(clip):
            # С размытым фоном слой уже во весь кадр, клип в нём на месте.
            box_w, box_h = clip_box(clip, width, height)
            left = f"round(W*{clip.x:.5f}-{box_w / 2:.3f})"
            top = f"round(H*{clip.y:.5f}-{box_h / 2:.3f})"
            place = f":x={left}+round(({box_w}-w)/2):y={top}+round(({box_h}-h)/2)"
        chain.append(
            f"{layer}{label}overlay=eof_action=pass:shortest=0:format=gbrp{place}{nxt}"
        )
        layer = nxt

    _flush_fx_batch()

    if splitting:
        # Левая половина кадра — без эффектов, правая — с эффектами, в одном
        # видеопотоке без двойного декодирования.
        raw_layer = "[bgr]"
        for r_num, (r_label, r_clip) in enumerate(raw_labels):
            r_nxt = f"[sr{r_num}]"
            r_place = ""
            if animated(r_clip) and not effects.blurred_fill(r_clip):
                moment = f"(t+{at - r_clip.start:.4f})"
                r_place = (
                    f":x='round(W*({anim.expression(r_clip, 'x', moment)})-w/2)'"
                    f":y='round(H*({anim.expression(r_clip, 'y', moment)})-h/2)':eval=frame"
                )
            elif is_placed(r_clip) and not effects.blurred_fill(r_clip):
                box_w, box_h = clip_box(r_clip, width, height)
                left = f"round(W*{r_clip.x:.5f}-{box_w / 2:.3f})"
                top = f"round(H*{r_clip.y:.5f}-{box_h / 2:.3f})"
                r_place = f":x={left}+round(({box_w}-w)/2):y={top}+round(({box_h}-h)/2)"
            chain.append(
                f"{raw_layer}{r_label}overlay=eof_action=pass:shortest=0:format=gbrp{r_place}{r_nxt}"
            )
            raw_layer = r_nxt
        half = width // 2
        chain.append(f"{raw_layer}crop={half}:{height}:0:0[cmp_l]")
        chain.append(f"{layer}crop={width - half}:{height}:{half}:0[cmp_r]")
        chain.append("[cmp_l][cmp_r]hstack=inputs=2[cmp_out]")
        layer = "[cmp_out]"

    # Входы масок — после входов клипов и после сбора корректирующих слоёв.
    # Картинка маски повторяется весь отрезок: клип сам решает, сколько её взять.
    for number, (image, skip) in enumerate(masks):
        if image.endswith(".mkv"):
            inputs += ["-ss", f"{skip:.4f}", "-t", f"{span:.3f}", "-i", image]
        else:
            inputs += ["-loop", "1", "-framerate", rate(fps), "-t", f"{max(span, 1.0 / max(fps, 1)):.3f}", "-i", image]
        chain = [part.replace(f"@MASK{number}@", f"[{index + number}:v]") for part in chain]

    if audio_labels:
        mixed = (
            "".join(audio_labels)
            + f"amix=inputs={len(audio_labels)}:normalize=0:duration=longest"
        )
        # Громкость всего монтажа и выравнивание — уже после смешивания:
        # это про готовый файл целиком, а не про отдельные клипы. Порядок
        # тот же, что и при обычной обработке: громкость до выравнивания,
        # иначе loudnorm вернул бы её обратно и ползунок не делал бы ничего.
        if abs(project.master_volume - 1.0) > 1e-6:
            mixed += f",volume={project.master_volume:.3g}"
        if project.loudnorm:
            # loudnorm отдаёт 192 кГц — возвращаем к 48, как у всего монтажа.
            mixed += ",loudnorm=I=-16:TP=-1.5:LRA=11,aresample=48000"
        if audio_only:
            # Тишина в конце отрезка тоже часть файла: без добивки звук
            # кончился бы вместе с последним клипом.
            mixed += ",apad"
        # Время после сведения пересчитываем по числу отсчётов: у тишины от
        # adelay оно бывает пустым или уходит назад (особенно после -ss), из-за
        # чего aac отбрасывал всю дорожку куска и звук пропадал.
        mixed += ",asetpts=N/SR/TB"
        chain.append(mixed + "[aout]")

    args = [binaries.ffmpeg(), "-hide_banner", "-nostdin", "-loglevel", "error", "-y"]
    args += inputs
    if audio_only:
        if not audio_labels:
            raise ValueError("В монтаже нет звука — собирать нечего")
        args += [*_graph_args(chain), "-map", "[aout]", "-vn"]
        args += codec or ["-c:a", "aac", "-b:a", "192k"]
        args += ["-t", f"{span:.3f}"]
        if not preview and output.suffix.lower() in {".mp4", ".m4a", ".mov"}:
            args += ["-movflags", "+faststart"]
        if progress:
            args += ["-progress", "pipe:1", "-nostats"]
        args.append(str(output))
        return args
    if still:
        if output.suffix.lower() in {".jpg", ".jpeg"}:
            # Для JPEG явно переводим gbrp в BT.601 full-range: без этого ffmpeg
            # авто-конвертирует HD-кадр в yuv444p(bt709), а JFIF-декодеры браузера
            # всегда читают JPEG как BT.601 — цвет заметно уплывает.
            chain.append(
                f"{layer}scale=out_color_matrix=bt601:out_range=full:flags=accurate_rnd+full_chroma_int,"
                f"format=yuvj444p,setparams=colorspace=bt470bg:color_primaries=unknown:color_trc=unknown:range=pc[vout]"
            )
        else:
            # PNG отдаём напрямую в чистом RGB без тегов bt709 (cICP/gAMA):
            # так браузер рисует его в точности как sRGB без двойной гаммы и
            # без лишнего YUV-пересчёта — цвета один в один совпадают с видео.
            chain.append(
                f"{layer}format=rgb24,setparams=colorspace=gbr:color_primaries=unknown:color_trc=unknown:range=pc[vout]"
            )
        layer = "[vout]"
    else:
        # Сведённый кадр — обратно в обычный вид: его понимают все плееры.
        # Перевод и пометка — bt709, у всех кусков одинаковые; setparams
        # закрепляет теги в самом кадре, иначе ffmpeg сбрасывает primaries/trc
        # в unknown при записи H.264.
        chain.append(
            f"{layer}scale=out_color_matrix=bt709:out_range=tv:flags=accurate_rnd+full_chroma_int,"
            f"format=yuv420p,setparams=colorspace=bt709:color_primaries=bt709:color_trc=bt709:range=tv[vout]"
        )
        layer = "[vout]"
    args += [*_graph_args(chain), "-map", layer]
    if not still:
        args += COLOUR_TAGS

    if still:
        args += ["-frames:v", "1"]
        if codec:
            args += codec
        elif output.suffix.lower() in {".jpg", ".jpeg"}:
            args += ["-q:v", "2" if width >= 1600 else "3"]
        else:
            # Быстрый PNG без потерь: по скорости равен JPEG (~110 мс), но
            # полностью исключает сдвиг цветокоррекции между кадром и видео.
            args += ["-c:v", "png", "-compression_level", "1"]
        # Один кадр пишется картинкой, а image2 читает «%d» в имени как номер
        # кадра: снимок «готово на 100%d» ложился под чужим именем.
        args += ["-update", "1"]
    else:
        if audio_labels:
            args += ["-map", "[aout]"]
        args += codec or DRAFT_CODEC
        if audio_labels and not any(part == "-c:a" for part in (codec or [])):
            # Черновик всегда в два канала: у моно-источника вторая полоска
            # шкалы уровня оставалась бы пустой, и человек решил бы, что
            # правый канал потерялся.
            args += ["-c:a", "aac", "-b:a", "128k", "-ac", "2"]
        # Длину задаём явно: фон её знает, но клипы могут оказаться короче.
        args += ["-t", f"{span:.3f}"]
        if not preview and output.suffix.lower() in {".mp4", ".m4a", ".mov"}:
            # Оглавление MP4 в начало файла: мессенджеры и браузеры открывают
            # ролик сразу, не дожидаясь загрузки до последнего байта.
            args += ["-movflags", "+faststart"]

    if progress:
        args += ["-progress", "pipe:1", "-nostats"]
    args.append(str(output))
    return args


def build_frame(project: ComposeProject, output: Path, at: float, width: int) -> list[str]:
    """Команда для одного кадра под иглой."""
    # Чётные размеры — как у черновика просмотра, чтобы кадр и видео
    # совпадали по сетке пикселей до единицы.
    even_w = max(2, round(width / 2) * 2)
    even_h = max(2, round(even_w * project.height / project.width / 2) * 2)
    return build_segment(
        project, output, at=at, span=1.0 / max(project.fps, 1),
        width=even_w, height=even_h, still=True, preview=True,
    )


#: Картинки, которые ffmpeg читает «по одной» (image2): у них есть `-loop 1`.
_STILL_SUFFIXES = {".jpg", ".jpeg", ".png", ".webp", ".bmp", ".tif", ".tiff"}


def _repeat(source: str) -> list[str]:
    """Как повторять картинку весь клип.

    `-loop 1` есть только у чтения по одной картинке. AVIF и GIF ffmpeg
    открывает иначе — как ролик, — и на `-loop` отвечает «Option loop not
    found»: картинка не попадала ни в кадр, ни в сборку. Им нужен
    `-stream_loop -1` — повтор файла целиком; у движущегося GIF это заодно
    зацикливает анимацию.

    Движущиеся WebP и PNG тоже читаются как ролик, но `-stream_loop` на них
    зависает: вернуться к началу такой файл не умеет, и сборка не кончается
    никогда. Повторяет их сам разборщик файла (`-ignore_loop 0`) — столько
    раз, сколько записано в файле, у почти всех это «без конца». Проверено на
    avif, gif, webp и png, обычных и движущихся.
    """
    suffix = Path(source).suffix.lower()
    if suffix in {".webp", ".png", ".apng"} and probe_moves(source):
        return ["-ignore_loop", "0"]
    if suffix in _STILL_SUFFIXES:
        return ["-loop", "1"]
    return ["-stream_loop", "-1"]


async def prepare(
    project: ComposeProject,
    *,
    skip_missing: bool = False,
    lost: list[str] | None = None,
) -> ComposeProject:
    """Проверяет файлы монтажа и выясняет, у кого из них есть звук.

    Зовётся перед каждой сборкой. Проверка путей — та же, что у остальной
    программы: за пределы рабочих папок монтаж не выходит. Наличие звука
    нужно знать заранее — ffmpeg падает, если попросить дорожку, которой нет,
    а ответы ffprobe кэшируются, так что дважды один файл не читается.

    ``skip_missing`` — для просмотра: пропавший файл просто не рисуется, а
    остальной монтаж виден. Какие файлы пропущены, складывается в ``lost`` —
    окно по ним открывает список пропавших, даже если файл удалили прямо во
    время работы. Человек может отложить поиск файла и работать
    дальше; о пропаже ему уже сказало окно при открытии проекта. Готовый
    файл так не собирается: молча выкинуть кусок монтажа из результата нельзя.
    """
    missing: list[str] = []
    for track in project.tracks:
        kept = []
        for clip in track.clips:
            # Ключи, которые ничего не меняют, — обычные значения клипа.
            anim.settle(clip)
            # У сплошного фона, надписи и корректирующего клипа файла нет — и проверять нечего.
            if clip.kind in {"color", "text", "effect"}:
                clip.has_audio = False
                kept.append(clip)
                continue
            try:
                path = fsutil.safe_path(clip.source)
            except (PermissionError, FileNotFoundError, ValueError):
                missing.append(clip.source)
                continue
            clip.source = str(path)
            steady = effects.stabilizer(clip)
            if steady:
                # Для окна просмотра — что есть: берём только уже готовую копию,
                # не запуская тяжёлый обсчёт при каждом движении ползунка.
                # Готовому файлу ждать приходится: см. ``stabilize_all``.
                ready = stabilize.ready(str(path), steady, start=False)
                clip.stable_source = str(ready) if ready else ""
            # Размер файла нужен и маскам, и уменьшению для просмотра —
            # узнаём у всех роликов и картинок (ответ ffprobe в кэше).
            if clip.kind in {"video", "image"} and not clip.source_width:
                try:
                    info = await probe(path)
                    stream = info.video
                    if stream and stream.width and stream.height:
                        # Размер — как показывают: вытянутые точки уже
                        # растянуты (`sar`), иначе рамка и маски считались бы
                        # по сплюснутому кадру.
                        clip.sar = stream.sar
                        display = round(stream.width * stream.sar / 2) * 2
                        clip.source_width, clip.source_height = display, stream.height
                except (RuntimeError, OSError):
                    pass
            if clip.kind == "video":
                try:
                    info = await probe(path)
                    if not clip.source_fps:
                        clip.source_fps = (info.video.fps or 0.0) if info.video else 0.0
                    clip.hdr = info.hdr
                    stream = info.video
                    clip.untagged_hd = bool(
                        stream
                        and (stream.color_space or "unknown") == "unknown"
                        and ((stream.width or 0) >= 1280 or (stream.height or 0) >= 720)
                    )
                except (RuntimeError, OSError):
                    pass
            if clip.kind == "image":
                clip.has_audio = False
            else:
                try:
                    info = await probe(path)
                    if clip.has_audio is None:
                        clip.has_audio = info.has_audio
                    if clip.has_audio:
                        streams = info.audio_tracks
                        if streams:
                            if clip.audio_track >= len(streams):
                                clip.audio_track = 0
                            clip.audio_channels = streams[clip.audio_track].channels or 0
                        elif info.audio:
                            clip.audio_channels = info.audio.channels or 0
                except (RuntimeError, OSError):
                    if clip.has_audio is None:
                        clip.has_audio = False
            kept.append(clip)
        track.clips = kept

    if lost is not None:
        lost.extend(dict.fromkeys(missing))
    if missing and not skip_missing:
        # Полный путь, а не одно имя: по имени непонятно, где файл лежал и что
        # искать, а одинаковые имена бывают в разных папках.
        shown = sorted(set(missing))
        listed = "\n".join(shown[:5]) + (f"\n…и ещё {len(shown) - 5}" if len(shown) > 5 else "")
        raise FileNotFoundError(f"Файлы монтажа не найдены или лежат вне рабочих папок:\n{listed}")
    return project


async def stabilize_all(project: ComposeProject) -> None:
    """Дожидается ровных копий у всех стабилизированных роликов.

    Для готового файла и снимка кадра: собрать их по исходнику, пока копия
    ещё считается, значило бы молча выдать тряску, от которой просили
    избавиться.
    """
    for track in project.tracks:
        for clip in track.clips:
            steady = effects.stabilizer(clip)
            if steady and not clip.stable_source:
                clip.stable_source = str(await stabilize.wait(clip.source, steady))


def check_sources(sources: list[str]) -> dict[str, list[str]]:
    """Какие файлы монтажа пропали, а какие лежат вне рабочих папок.

    Пропавшие человек ищет сам — окно при открытии проекта. Найденные вне
    рабочих папок программа добавляет в них сама: файл на месте, и отбивать
    его ошибкой незачем (так же, как при перетаскивании на таймлайн).
    """
    missing: list[str] = []
    outside: list[str] = []
    for source in dict.fromkeys(sources):
        try:
            fsutil.safe_path(source)
        except PermissionError:
            if Path(source).is_file():
                outside.append(source)
            else:
                missing.append(source)
        except (FileNotFoundError, ValueError):
            missing.append(source)
    return {"missing": missing, "outside": outside}


def find_near(folder: str, sources: list[str]) -> dict[str, str]:
    """Ищет пропавшие файлы по имени в папке, где нашёлся один из них.

    Файлы проекта обычно переезжают вместе, и если один нашёлся в новой папке,
    остальные, скорее всего, лежат там же. Смотрим только саму папку: обход
    вглубь на большом диске занял бы секунды, а угадывал бы редко.
    """
    base = Path(folder)
    found: dict[str, str] = {}
    for source in sources:
        candidate = base / Path(source.replace("\\", "/")).name
        if candidate.is_file():
            found[source] = str(candidate)
    return found
