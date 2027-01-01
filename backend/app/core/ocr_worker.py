"""Воркер локального OCR (RapidOCR) в отдельном процессе.

Запускается из ``backend/app/core/ocr.py`` с путём к установленным в
``data/ocr/packages`` пакетам, чтобы не нагружать основной процесс сервера
зависимостями и памятью ONNX Runtime и позволять мгновенную отмену задачи.
"""

from __future__ import annotations

import argparse
import difflib
import json
import os
import queue
import re
import subprocess
import sys
import threading
from collections import deque
from pathlib import Path

_HAS_ALNUM = re.compile(r"[0-9A-Za-zА-Яа-яЁё\u3040-\u30ff\u4e00-\u9fff\uac00-\ud7af]")
_HANDLE_INLINE_RE = re.compile(r"@[A-Za-z0-9_.]{3,}")


def _emit_progress(progress: float, message: str) -> None:
    payload = json.dumps(
        {"progress": round(max(0.0, min(1.0, progress)), 4), "message": message},
        ensure_ascii=False,
    )
    sys.stderr.write(f"ANVIL_OCR_PROGRESS {payload}\n")
    sys.stderr.flush()


def _norm(text: str) -> str:
    return " ".join(ch.lower() for ch in text.strip().split() if ch)


def _similarity(a: str, b: str) -> float:
    na, nb = _norm(a), _norm(b)
    if not na or not nb:
        return 0.0
    if na == nb:
        return 1.0
    return difflib.SequenceMatcher(None, na, nb).ratio()


def _build_engine_params(lang: str, models_dir: str, *, use_gpu: bool = True) -> tuple[dict, bool]:
    from rapidocr import LangRec, ModelType, OCRVersion

    params: dict = {
        "Global.model_root_dir": models_dir,
        "Global.use_cls": False,
        "Global.log_level": "warning",
        "Det.ocr_version": OCRVersion.PPOCRV6,
        "Det.model_type": ModelType.SMALL,
        "Det.lang_type": LangRec.CH,
        "Det.limit_type": "max",
        "Det.limit_side_len": 960,
        "Det.use_dilation": False,
        "Det.unclip_ratio": 1.5,
    }
    if lang in ("ru", "ru_only"):
        params.update({
            "Rec.ocr_version": OCRVersion.PPOCRV5,
            "Rec.model_type": ModelType.MOBILE,
            "Rec.lang_type": LangRec.ESLAV,
        })
    elif lang == "en":
        params.update({
            "Rec.ocr_version": OCRVersion.PPOCRV5,
            "Rec.model_type": ModelType.MOBILE,
            "Rec.lang_type": LangRec.EN,
        })
    elif lang == "ja":
        params.update({
            "Rec.ocr_version": OCRVersion.PPOCRV6,
            "Rec.model_type": ModelType.SMALL,
            "Rec.lang_type": LangRec.JAPAN,
        })
    elif lang == "ko":
        params.update({
            "Rec.ocr_version": OCRVersion.PPOCRV5,
            "Rec.model_type": ModelType.MOBILE,
            "Rec.lang_type": LangRec.KOREAN,
        })
    else:
        # auto / zh: многоязычная PP-OCRv6 (латиница + иероглифы)
        params.update({
            "Rec.ocr_version": OCRVersion.PPOCRV6,
            "Rec.model_type": ModelType.SMALL,
            "Rec.lang_type": LangRec.CH,
        })

    if _external:
        params["Det.model_path"], params["Rec.model_path"] = _external
    dml = False
    if use_gpu:
        try:
            import onnxruntime as ort

            if "DmlExecutionProvider" in ort.get_available_providers():
                # dml_ep_cfg не ставим: RapidOCR 3.10 отдаёт DictConfig вместо dict и роняет DML,
                # а без него берёт dict(cpu_ep_cfg), который работает с DmlExecutionProvider.
                params["EngineConfig.onnxruntime.use_dml"] = True
                dml = True
        except Exception:
            pass
    return params, dml


def _install_soft_space_decoder(eng, lang: str) -> None:
    """Восстанавливает пробелы между словами, которые CTC argmax потерял на широких/обведённых шрифтах.

    Модель PP-OCRv5 для кириллицы/латиницы часто даёт вероятность пробела 5–45%
    на стыке слов в широком жирном шрифте с толстой обводкой, но argmax выбирает
    blank (55–95%) и склеивает слова в «Isthis» / «Itlooks». Перехватываем
    ``rec.session.infer_argmax`` и смотрим прямо в вероятности уже посчитанного
    тензора CTC без повторного запуска нейросети.
    """
    if lang == "ja":
        return
    import numpy as np

    rec = getattr(eng, "text_rec", None)
    if rec is None:
        return
    session = getattr(rec, "session", None)
    orig_pp = getattr(rec, "postprocess_op", None)
    if session is None or orig_pp is None or getattr(session, "_anvil_soft_space", False):
        return
    char_dict = getattr(orig_pp, "dict", None)
    chars = getattr(orig_pp, "character", None)
    if not isinstance(char_dict, dict) or " " not in char_dict or not chars:
        return
    space_idx = int(char_dict[" "])
    ascii_only = lang in ("zh", "auto")
    no_space_before = set("?!.,:;)]}»”'\"%°")
    no_space_after = set("([{«“")
    orig_infer_argmax = getattr(session, "infer_argmax", None)
    if orig_infer_argmax is None:
        return

    def _soft_infer_argmax(input_content):
        preds = session(input_content)
        if not isinstance(preds, np.ndarray) or preds.ndim != 3 or preds.shape[2] <= space_idx:
            return preds.argmax(axis=-1), preds.max(axis=-1)
        preds_idx = preds.argmax(axis=-1)
        preds_prob = preds.max(axis=-1)
        for b in range(preds.shape[0]):
            row_idx = preds_idx[b]
            dec = []
            prev = 0
            for t, idx in enumerate(row_idx):
                iv = int(idx)
                if iv != 0 and iv != prev:
                    ch = chars[iv] if iv < len(chars) else ""
                    dec.append([ch, t, t])
                elif iv != 0 and iv == prev and dec:
                    dec[-1][2] = t
                prev = iv
            if len(dec) < 2:
                continue
            dxs = [
                ((dec[i + 1][1] + dec[i + 1][2]) - (dec[i][1] + dec[i][2])) / 2.0
                for i in range(len(dec) - 1)
            ]
            med_dx = sorted(dxs)[len(dxs) // 2]
            has_native_space = any(d[0] == " " for d in dec)
            for i in range(len(dec) - 1):
                c1, s1, e1 = dec[i]
                c2, s2, e2 = dec[i + 1]
                if c1 == " " or c2 == " " or s2 <= e1 + 1:
                    continue
                if c2 in no_space_before or c1 in no_space_after:
                    continue
                if ascii_only and not (c1.isascii() and c2.isascii()):
                    continue
                seg = preds[b, e1 + 1 : s2, space_idx]
                if seg.size == 0:
                    continue
                sp_sum = float(seg.sum())
                # Если модель уже сама уверенно ставит пробелы на этом шрифте,
                # добавляем только явно пропущенные (высокая вероятность >= 12%).
                # На широких/жирных шрифтах без родных пробелов порог мягче.
                if has_native_space:
                    want_space = sp_sum >= 0.12
                else:
                    want_space = sp_sum >= 0.015 or (
                        med_dx >= 3.5 and dxs[i] >= med_dx * 1.45 and sp_sum >= 0.002
                    )
                if want_space:
                    t_sp = e1 + 1 + int(np.argmax(seg))
                    preds_idx[b, t_sp] = space_idx
                    preds_prob[b, t_sp] = max(0.85, float(preds_prob[b, t_sp]))
        return preds_idx, preds_prob

    session.infer_argmax = _soft_infer_argmax
    session._anvil_soft_space = True


def _init_engine(lang: str, models_dir: str, *, use_gpu: bool = True) -> tuple[object, str]:
    import numpy as np
    from rapidocr import RapidOCR

    params, dml = _build_engine_params(lang, models_dir, use_gpu=use_gpu)
    dummy = np.zeros((64, 160, 3), dtype=np.uint8)

    def _prime_rec(eng) -> None:
        # На пустом чёрном кадре det возвращает 0 боксов и не загружает text_rec;
        # принудительно прогреваем rec напрямую, чтобы обернуть postprocess_op.
        try:
            eng(dummy, use_det=False, use_cls=False, use_rec=True)
        finally:
            if hasattr(eng, "use_det"):
                eng.use_det = True
        _install_soft_space_decoder(eng, lang)

    if dml:
        try:
            eng = RapidOCR(params=params)
            eng(dummy)
            _prime_rec(eng)
            return eng, "GPU"
        except Exception as exc:
            sys.stderr.write(f"ANVIL_OCR_WARN DirectML fallback to CPU: {exc}\n")
            sys.stderr.flush()
            params, _ = _build_engine_params(lang, models_dir, use_gpu=False)
    eng = RapidOCR(params=params)
    _prime_rec(eng)
    return eng, "CPU"


def _build_engine(lang: str, models_dir: str, *, use_gpu: bool = True):
    eng, _ = _init_engine(lang, models_dir, use_gpu=use_gpu)
    return eng


def _warmup(langs: list[str], models_dir: str) -> None:
    import numpy as np

    dummy = np.zeros((64, 160, 3), dtype=np.uint8)
    total = max(1, len(langs))
    for i, lang in enumerate(langs):
        _emit_progress(i / total, f"Загрузка модели OCR ({lang})")
        eng = _build_engine(lang, models_dir)
        eng(dummy)
    _emit_progress(1.0, "Модели OCR готовы")


def _can_cluster_short(a: dict, b: dict) -> bool:
    """Не приклеивает 1–2-символьный шум (например, цифры) к нормальной строке."""
    na = len(_HAS_ALNUM.findall(a["text"]))
    nb = len(_HAS_ALNUM.findall(b["text"]))
    if na <= 2 and nb >= 6:
        short_it, main_it = a, b
    elif nb <= 2 and na >= 6:
        short_it, main_it = b, a
    else:
        return True
    sc = float(short_it.get("score", 0.0))
    if sc < 0.90:
        return False
    stripped = short_it["text"].strip()
    short_w = max(1, short_it["box"][2] - short_it["box"][0])
    main_w = max(1, main_it["box"][2] - main_it["box"][0])
    if stripped.isdigit() and short_w < 0.20 * main_w and sc < 0.95:
        return False
    return True


def _merge_horizontal(items: list[dict]) -> list[dict]:
    """Склеивает разорванную горизонтальную строку (слева направо) до группировки строк."""
    if len(items) < 2:
        return items
    rows: list[dict] = []
    for item in sorted(items, key=lambda it: (it["box"][0], it["box"][1])):
        bx0, by0, bx1, by1 = item["box"]
        bh = max(1, by1 - by0)
        btxt = item["text"].strip()
        merged = False
        for row in rows:
            ax0, ay0, ax1, ay1 = row["box"]
            ah = max(1, ay1 - ay0)
            if _HANDLE_INLINE_RE.search(row["text"]) or _HANDLE_INLINE_RE.search(btxt):
                continue
            v_overlap = min(ay1, by1) - max(ay0, by0)
            if v_overlap / min(ah, bh) < 0.60:
                continue
            if not (0.65 <= ah / bh <= 1.55):
                continue
            gap = bx0 - ax1
            if not (-0.35 * min(ah, bh) <= gap <= 1.6 * max(ah, bh)):
                continue
            row["box"] = [min(ax0, bx0), min(ay0, by0), max(ax1, bx1), max(ay1, by1)]
            row["text"] = f"{row['text'].strip()} {btxt}".strip()
            row.setdefault("_scores", [row["score"]]).append(item["score"])
            row["score"] = sum(row["_scores"]) / len(row["_scores"])
            merged = True
            break
        if not merged:
            rows.append({**item, "text": btxt})
    for row in rows:
        row.pop("_scores", None)
    return rows


def _cluster_lines(items: list[dict], frame_w: int) -> list[dict]:
    """Склеивает соседние строки одного субтитра, не сливая разные зоны кадра."""
    if not items:
        return []
    ordered = sorted(_merge_horizontal(items), key=lambda it: (it["box"][1], it["box"][0]))
    clusters: list[list[dict]] = []
    for item in ordered:
        x0, y0, x1, y1 = item["box"]
        h = max(1, y1 - y0)
        cx = (x0 + x1) / 2
        placed = False
        for cluster in clusters:
            last = cluster[-1]
            lx0, ly0, lx1, ly1 = last["box"]
            lh = max(1, ly1 - ly0)
            avg_h = (h + lh) / 2
            lcx = (lx0 + lx1) / 2
            v_gap = y0 - ly1
            if v_gap > 0.85 * avg_h or v_gap < -0.35 * avg_h:
                continue
            ratio_h = h / lh
            if not (0.60 <= ratio_h <= 1.65):
                continue
            if _HANDLE_INLINE_RE.search(item["text"]) or _HANDLE_INLINE_RE.search(last["text"]):
                continue
            if not all(_can_cluster_short(item, member) for member in cluster):
                continue
            item_w = max(1, x1 - x0)
            last_w = max(1, lx1 - lx0)
            if (x0 > 0.72 * frame_w and item_w < 0.35 * last_w) or (
                lx0 > 0.72 * frame_w and last_w < 0.35 * item_w
            ):
                continue
            h_overlap = min(x1, lx1) - max(x0, lx0)
            if h_overlap > 0 or abs(cx - lcx) <= 0.15 * frame_w:
                cluster.append(item)
                placed = True
                break
        if not placed:
            clusters.append([item])

    blocks = []
    for cluster in clusters:
        cluster.sort(key=lambda it: (it["box"][1], it["box"][0]))
        bx0 = min(it["box"][0] for it in cluster)
        by0 = min(it["box"][1] for it in cluster)
        bx1 = max(it["box"][2] for it in cluster)
        by1 = max(it["box"][3] for it in cluster)
        text = "\n".join(it["text"].strip() for it in cluster if it["text"].strip())
        avg_score = sum(it["score"] for it in cluster) / len(cluster)
        blocks.append({
            "text": text,
            "box": [int(bx0), int(by0), int(bx1), int(by1)],
            "score": round(float(avg_score), 4),
            "lines": len(cluster),
        })
    return blocks


def _valid_box(text: str, box: list[int], score: float, orig_w: int, orig_h: int) -> bool:
    """Отбрасывает одиночные детекции с абсурдной геометрией фонового шума."""
    stripped = text.strip()
    if not stripped or "\n" in stripped:
        return True
    bw = max(1, box[2] - box[0])
    bh = max(1, box[3] - box[1])
    n_chars = max(1, len(stripped))
    alnum = _HAS_ALNUM.findall(stripped)
    # Крупные чёткие короткие надписи (вроде «UM», «NO», «POV», «А?!») с высокой
    # уверенностью OCR пропускаем, пока они не занимают пол-экрана как шум.
    if score >= 0.88 and len(alnum) >= 2 and (bw * bh) <= 0.45 * orig_w * orig_h and bh <= 0.48 * orig_h:
        return True
    if bh > 0.22 * orig_h and n_chars <= 4:
        return False
    if bh > 0.28 * orig_h and score < 0.92:
        return False
    if (bw / n_chars) > 0.14 * orig_w and n_chars <= 3:
        return False
    if (bw * bh) > 0.12 * orig_w * orig_h and n_chars <= 4:
        return False
    return True


_HAS_CYRILLIC = re.compile(r"[А-Яа-яЁё]")
# Латинские буквы без кириллических двойников (A, B, C, E, H, K, M, O, P, T, X, a, c, e, o, p, x, y, k
# часто путаются с кириллицей, поэтому «MHE 17!» в режиме «только русский» не отбрасываем).
_LATIN_UNIQUE = re.compile(r"[DFGIJLNQRSUVWZdfghijlmnqrsuvwz]")


def _detect_frame(
    engine,
    frame_bgr,
    min_score: float,
    sx: float,
    sy: float,
    ox: int,
    oy: int,
    orig_w: int,
    orig_h: int,
    lang: str = "ru",
) -> list[dict]:
    res = engine(frame_bgr, use_det=True, use_cls=False, use_rec=True)
    boxes = getattr(res, "boxes", None)
    txts = getattr(res, "txts", None)
    scores = getattr(res, "scores", None)
    if not res or boxes is None or txts is None or scores is None:
        return []
    raw_items = []
    for poly, txt, sc in zip(boxes, txts, scores):
        text = str(txt or "").strip()
        score = float(sc or 0.0)
        if not text or score < min_score:
            continue
        if lang == "ru_only" and not _HAS_CYRILLIC.search(text) and _LATIN_UNIQUE.search(text):
            continue
        alnum = _HAS_ALNUM.findall(text)
        if not alnum:
            continue
        has_sent_punct = ("?" in text) or ("!" in text) or (".." in text)
        if len(alnum) <= 2 and score < (0.62 if (len(alnum) == 2 and has_sent_punct) else 0.82):
            continue
        xs = [float(p[0]) for p in poly]
        ys = [float(p[1]) for p in poly]
        x0 = max(0, min(orig_w, round(ox + min(xs) * sx)))
        y0 = max(0, min(orig_h, round(oy + min(ys) * sy)))
        x1 = max(0, min(orig_w, round(ox + max(xs) * sx)))
        y1 = max(0, min(orig_h, round(oy + max(ys) * sy)))
        if (x1 - x0) < 8 or (y1 - y0) < 8:
            continue
        box = [x0, y0, x1, y1]
        if not _valid_box(text, box, score, orig_w, orig_h):
            continue
        raw_items.append({"text": text, "box": box, "score": score})
    return _cluster_lines(raw_items, orig_w)


def _digits_differ(a: str, b: str) -> bool:
    """Различаются ли числа в двух надписях (например «Day 1:» и «Day 13:»).

    На многострочных блоках с несколькими числами не рвём трек из-за одного
    дрогнувшего одиночного символа (вроде «9.» вместо «0.»), если основные
    многозначные числа и большая часть цифр совпадают.
    """
    da = re.findall(r"\d+", a)
    db = re.findall(r"\d+", b)
    if not da or not db or da == db:
        return False
    if len(da) <= 2 and len(db) <= 2:
        return True
    ma = {d for d in da if len(d) >= 2}
    mb = {d for d in db if len(d) >= 2}
    if ma and mb and ma != mb:
        return True
    return difflib.SequenceMatcher(None, da, db).ratio() < 0.70


def _crop_matches(
    engine,
    frame_bgr,
    orig_box: list[int],
    ref_text: str,
    min_score: float,
    sx: float,
    sy: float,
    ox: int,
    oy: int,
    *,
    for_refine: bool = False,
) -> bool:
    rh, rw = frame_bgr.shape[:2]
    pad = 16
    x0 = max(0, min(rw - 2, round((orig_box[0] - ox) / sx) - pad))
    y0 = max(0, min(rh - 2, round((orig_box[1] - oy) / sy) - pad))
    x1 = max(x0 + 2, min(rw, round((orig_box[2] - ox) / sx) + pad))
    y1 = max(y0 + 2, min(rh, round((orig_box[3] - oy) / sy) + pad))
    crop = frame_bgr[y0:y1, x0:x1]
    if crop.size == 0:
        return False
    res = None
    if "\n" not in ref_text:
        try:
            res = engine(crop, use_det=False, use_cls=False, use_rec=True)
        except Exception:
            res = None
        finally:
            if hasattr(engine, "use_det"):
                engine.use_det = True
    txts = getattr(res, "txts", None) if res else None
    if not res or not txts:
        res = engine(crop, use_det=True, use_cls=False, use_rec=True)
        txts = getattr(res, "txts", None) if res else None
    scores = getattr(res, "scores", None) if res else None
    if not res or not txts:
        return False
    short = len(_HAS_ALNUM.findall(ref_text)) <= 4
    if for_refine:
        thresh = max(0.32, min_score * (0.75 if short else 0.65))
        min_sim = 0.50 if short else 0.45
    else:
        thresh = min_score if short else min_score * 0.85
        min_sim = 0.60
    joined = " ".join(str(t) for t, sc in zip(txts, scores or []) if float(sc or 0.0) >= thresh)
    if _digits_differ(joined, ref_text):
        return False
    return _similarity(joined, ref_text) >= min_sim


def _iou(a: list[int], b: list[int]) -> float:
    ix0, iy0 = max(a[0], b[0]), max(a[1], b[1])
    ix1, iy1 = min(a[2], b[2]), min(a[3], b[3])
    if ix1 <= ix0 or iy1 <= iy0:
        return 0.0
    inter = (ix1 - ix0) * (iy1 - iy0)
    area = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / max(1, area)


def _same_block(a: dict, b: dict, orig_w: int, orig_h: int) -> bool:
    if _digits_differ(a["text"], b["text"]):
        return False
    sim = _similarity(a["text"], b["text"])
    na, nb = _norm(a["text"]), _norm(b["text"])
    sub = len(na) >= 4 and len(nb) >= 4 and (na in nb or nb in na)
    if sim < 0.72 and not sub:
        return False
    if _iou(a["box"], b["box"]) >= 0.15:
        return True
    acx, acy = (a["box"][0] + a["box"][2]) / 2, (a["box"][1] + a["box"][3]) / 2
    bcx, bcy = (b["box"][0] + b["box"][2]) / 2, (b["box"][1] + b["box"][3]) / 2
    return abs(acx - bcx) <= 0.15 * orig_w and abs(acy - bcy) <= 0.15 * orig_h


def _should_refine(blk: dict) -> bool:
    x0, y0, x1, y1 = blk["box"]
    if (x1 - x0) < 24 or (y1 - y0) < 14:
        return False
    return len(_HAS_ALNUM.findall(blk.get("text", ""))) > 1


def _refine_priority(blk: dict) -> float:
    x0, y0, x1, y1 = blk["box"]
    return float(blk.get("score", 0.0)) * max(1, (x1 - x0) * (y1 - y0))


def _same_spot(a: list[int], b: list[int]) -> bool:
    """Перекрываются ли два блока в одной и той же зоне экрана (смена субтитров в одном месте)."""
    ix0, iy0 = max(a[0], b[0]), max(a[1], b[1])
    ix1, iy1 = min(a[2], b[2]), min(a[3], b[3])
    if ix1 <= ix0 or iy1 <= iy0:
        return False
    min_w = max(1, min(a[2] - a[0], b[2] - b[0]))
    min_h = max(1, min(a[3] - a[1], b[3] - b[1]))
    return (iy1 - iy0) / min_h >= 0.45 and (ix1 - ix0) / min_w >= 0.25


def _crop_read_text(
    engine,
    frame_bgr,
    orig_box: list[int],
    multiline: bool,
    min_score: float,
    sx: float,
    sy: float,
    ox: int,
    oy: int,
) -> str:
    rh, rw = frame_bgr.shape[:2]
    pad = 16
    x0 = max(0, min(rw - 2, round((orig_box[0] - ox) / sx) - pad))
    y0 = max(0, min(rh - 2, round((orig_box[1] - oy) / sy) - pad))
    x1 = max(x0 + 2, min(rw, round((orig_box[2] - ox) / sx) + pad))
    y1 = max(y0 + 2, min(rh, round((orig_box[3] - oy) / sy) + pad))
    crop = frame_bgr[y0:y1, x0:x1]
    if crop.size == 0:
        return ""
    res = None
    if not multiline:
        try:
            res = engine(crop, use_det=False, use_cls=False, use_rec=True)
        except Exception:
            res = None
        finally:
            if hasattr(engine, "use_det"):
                engine.use_det = True
    txts = getattr(res, "txts", None) if res else None
    if not res or not txts:
        res = engine(crop, use_det=True, use_cls=False, use_rec=True)
        txts = getattr(res, "txts", None) if res else None
    scores = getattr(res, "scores", None) if res else None
    if not res or not txts:
        return ""
    thresh = max(0.30, min_score * 0.60)
    return " ".join(str(t) for t, sc in zip(txts, scores or []) if float(sc or 0.0) >= thresh)


def _refine_handoff(
    engine,
    ring: list[tuple[int, object]],
    prev_blk: dict,
    next_blk: dict,
    min_score: float,
    sx: float,
    sy: float,
    ox: int,
    oy: int,
) -> tuple[int, int]:
    """Ищет точную границу смены двух субтитров в одном и том же месте экрана.

    Вместо независимого уточнения (где короткий новый текст вроде «AI» или «too»
    находится внутри старого «or AI?» / «It looks» и даёт ложный нахлёст на 5–8 кадров)
    смотрим на объединённую рамку обоих блоков и находим один кадр переключения.
    """
    if len(ring) < 2:
        return ring[0][0], ring[-1][0]
    pb, nb = prev_blk["box"], next_blk["box"]
    u_box = [min(pb[0], nb[0]), min(pb[1], nb[1]), max(pb[2], nb[2]), max(pb[3], nb[3])]
    multiline = ("\n" in prev_blk["text"]) or ("\n" in next_blk["text"])
    prev_txt = prev_blk["text"]
    next_txt = next_blk["text"]
    cache: dict[int, tuple[float, float]] = {}

    def _scores_at(i: int) -> tuple[float, float]:
        if i not in cache:
            seen = _crop_read_text(engine, ring[i][1], u_box, multiline, min_score, sx, sy, ox, oy)
            sp = 0.0 if _digits_differ(seen, prev_txt) else _similarity(seen, prev_txt)
            sn = 0.0 if _digits_differ(seen, next_txt) else _similarity(seen, next_txt)
            cache[i] = (sp, sn)
        return cache[i]

    lo, hi = 1, len(ring) - 1
    cut_i = len(ring) - 1
    while lo <= hi:
        mid = (lo + hi) // 2
        sp, sn = _scores_at(mid)
        if sn >= 0.45 and sn > sp:
            cut_i = mid
            hi = mid - 1
        else:
            lo = mid + 1

    # Если между репликами были пустые кадры без текста — аккуратно поджимаем к ним,
    # не допуская пересечения prev_last >= next_first.
    prev_i = max(0, cut_i - 1)
    while prev_i > 0:
        sp, _ = _scores_at(prev_i)
        if sp >= 0.45:
            break
        prev_i -= 1
    next_i = cut_i
    while next_i < len(ring) - 1:
        _, sn = _scores_at(next_i)
        if sn >= 0.45:
            break
        next_i += 1
    return ring[prev_i][0], ring[next_i][0]


def _refine_appearance(
    engine,
    ring: list[tuple[int, object]],
    box: list[int],
    text: str,
    min_score: float,
    sx: float,
    sy: float,
    ox: int,
    oy: int,
) -> int:
    """Бинарный поиск первого кадра появления блока внутри кольцевого буфера."""
    lo, hi = 0, len(ring) - 1
    best = ring[-1][0]
    while lo <= hi:
        mid = (lo + hi) // 2
        f_idx, f_bgr = ring[mid]
        if _crop_matches(engine, f_bgr, box, text, min_score, sx, sy, ox, oy, for_refine=True):
            best = f_idx
            hi = mid - 1
        else:
            lo = mid + 1
    return best


def _refine_disappearance(
    engine,
    ring: list[tuple[int, object]],
    box: list[int],
    text: str,
    min_score: float,
    sx: float,
    sy: float,
    ox: int,
    oy: int,
) -> int:
    """Бинарный поиск последнего кадра исчезновения блока внутри кольцевого буфера."""
    lo, hi = 0, len(ring) - 1
    best = ring[0][0]
    while lo <= hi:
        mid = (lo + hi) // 2
        f_idx, f_bgr = ring[mid]
        if _crop_matches(engine, f_bgr, box, text, min_score, sx, sy, ox, oy, for_refine=True):
            best = f_idx
            lo = mid + 1
        else:
            hi = mid - 1
    return best


def _region_geometry(W: int, H: int, region: list[float] | None) -> dict:
    """Вычисляет параметры обрезки области и масштабирования до подачи в OCR."""
    rx0, ry0, rx1, ry1 = region if region and len(region) == 4 else [0.0, 0.0, 1.0, 1.0]
    ox = max(0, min(W - 2, int(W * rx0)))
    oy = max(0, min(H - 2, int(H * ry0)))
    cw = max(2, min(W - ox, int(W * rx1) - ox) // 2 * 2)
    ch = max(2, min(H - oy, int(H * ry1) - oy) // 2 * 2)

    if max(cw, ch) > 1280:
        ratio = 1280.0 / max(cw, ch)
        rw = max(2, int(cw * ratio) // 2 * 2)
        rh = max(2, int(ch * ratio) // 2 * 2)
    else:
        rw, rh = cw, ch
    sx, sy = cw / rw, ch / rh

    vf_parts = []
    if cw != W or ch != H or ox != 0 or oy != 0:
        vf_parts.append(f"crop={cw}:{ch}:{ox}:{oy}")
    if rw != cw or rh != ch:
        vf_parts.append(f"scale={rw}:{rh}")
    vf = ",".join(vf_parts) if vf_parts else "null"
    return {
        "ox": ox, "oy": oy, "cw": cw, "ch": ch,
        "rw": rw, "rh": rh, "sx": sx, "sy": sy,
        "vf": vf,
    }


def _extract_window_ffmpeg(
    ffmpeg: str, source: str, f_lo: int, f_hi: int, fps: float, geom: dict
) -> list[tuple[int, object]]:
    """Декодирует короткое окно кадров [f_lo..f_hi] тем же ffmpeg, что и монтаж.

    В отличие от `cv2.VideoCapture.set(CAP_PROP_POS_FRAMES)` (который на H.264/AV1
    с B-кадрами часто ошибается на 1–3 кадра), последовательное чтение через
    ffmpeg даёт точные номера кадров, совпадающие с таймлайном.
    """
    import numpy as np

    f_lo = max(0, int(f_lo))
    f_hi = max(f_lo, int(f_hi))
    count = f_hi - f_lo + 1
    start_t = max(0.0, (f_lo - 0.25) / max(fps, 1.0))
    rw, rh = geom["rw"], geom["rh"]
    vf_parts = []
    if geom["vf"] and geom["vf"] != "null":
        vf_parts.append(geom["vf"])
    cmd = [
        ffmpeg, "-v", "error", "-ss", f"{start_t:.6f}", "-i", source, "-an",
        *(["-vf", ",".join(vf_parts)] if vf_parts else []),
        "-frames:v", str(count), "-f", "rawvideo", "-pix_fmt", "bgr24", "-",
    ]
    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
    if res.returncode != 0 or not res.stdout:
        return []
    frame_bytes = rw * rh * 3
    got = len(res.stdout) // frame_bytes
    frames: list[tuple[int, object]] = []
    for k in range(min(got, count)):
        chunk = res.stdout[k * frame_bytes : (k + 1) * frame_bytes]
        frames.append((f_lo + k, np.frombuffer(chunk, np.uint8).reshape((rh, rw, 3)).copy()))
    return frames


def _scan_video(args) -> None:
    import cv2
    import numpy as np

    W, H, fps, duration = args.width, args.height, args.fps, args.duration
    region = [float(v) for v in args.region.split(",")] if args.region else None
    geom = _region_geometry(W, H, region)
    ox, oy = geom["ox"], geom["oy"]
    rw, rh, sx, sy, vf = geom["rw"], geom["rh"], geom["sx"], geom["sy"], geom["vf"]

    step = max(1, min(15, round(fps / max(0.2, args.sample_fps))))
    est_frames = max(1, round(duration * fps))
    decimate = step > 1 and (duration > 90 or not args.refine)

    _emit_progress(0.02, f"Запуск OCR ({args.lang})")
    engine, provider = _init_engine(args.lang, args.models, use_gpu=not args.cpu)
    _emit_progress(0.03, f"Движок OCR: {provider} ({args.lang})")

    if decimate:
        parts = [f"select=not(mod(n\\,{step}))"]
        if geom["cw"] != W or geom["ch"] != H or ox != 0 or oy != 0:
            parts.append(f"crop={geom['cw']}:{geom['ch']}:{ox}:{oy}")
        if rw != geom["cw"] or rh != geom["ch"]:
            parts.append(f"scale={rw}:{rh}")
        pipe_vf = ",".join(parts)
    else:
        pipe_vf = vf

    cmd = [
        args.ffmpeg, "-v", "error", "-i", args.source, "-an",
        "-vf", pipe_vf,
        *(["-fps_mode", "passthrough"] if decimate else []),
        "-f", "rawvideo", "-pix_fmt", "bgr24", "-",
    ]
    proc = subprocess.Popen(cmd, stdout=subprocess.PIPE)
    assert proc.stdout is not None

    frame_bytes = rw * rh * 3
    q: queue.Queue = queue.Queue(maxsize=4)

    def _reader() -> None:
        assert proc.stdout is not None
        try:
            while True:
                buf = proc.stdout.read(frame_bytes)
                if len(buf) < frame_bytes:
                    break
                q.put(np.frombuffer(buf, np.uint8).reshape((rh, rw, 3)).copy())
        finally:
            q.put(None)

    reader = threading.Thread(target=_reader, daemon=True)
    reader.start()

    ring: deque[tuple[int, np.ndarray]] = deque(maxlen=step + 1)
    prev_small = None
    prev_gray = None
    prev_blocks: list[dict] = []
    keyframes: list[dict] = []
    sample_idx = 0
    raw_idx = 0
    prev_sampled_idx = 0
    cap = None

    try:
        while True:
            frame = q.get()
            if frame is None:
                break
            idx = round(sample_idx * step) if decimate else raw_idx
            if not decimate:
                ring.append((idx, frame))

            if decimate or (idx % step == 0):
                gray = cv2.cvtColor(frame, cv2.COLOR_BGR2GRAY)
                sw = min(320, rw)
                sh = max(2, round(rh * sw / rw))
                small = cv2.resize(frame, (sw, sh), interpolation=cv2.INTER_AREA).astype(np.int16)

                reused = False
                if prev_small is not None and prev_gray is not None:
                    diff_small = np.max(np.abs(small - prev_small), axis=2)
                    mean_diff = float(np.mean(diff_small))
                    changed_px = int(np.sum(diff_small > 15))
                    if mean_diff < 1.8 and changed_px < 8:
                        box_max = 0
                        for pb in prev_blocks:
                            bx0 = max(0, min(rw - 1, round((pb["box"][0] - ox) / sx)))
                            by0 = max(0, min(rh - 1, round((pb["box"][1] - oy) / sy)))
                            bx1 = max(bx0 + 1, min(rw, round((pb["box"][2] - ox) / sx)))
                            by1 = max(by0 + 1, min(rh, round((pb["box"][3] - oy) / sy)))
                            diff_b = int(np.max(np.abs(gray[by0:by1, bx0:bx1].astype(np.int16) - prev_gray[by0:by1, bx0:bx1].astype(np.int16))))
                            if diff_b > box_max:
                                box_max = diff_b
                        if box_max < 12:
                            reused = True

                if reused:
                    cur_blocks = [dict(b) for b in prev_blocks]
                else:
                    cur_blocks = _detect_frame(engine, frame, args.min_score, sx, sy, ox, oy, W, H, args.lang)

                prev_small = small
                prev_gray = gray

                refined_blocks = []
                matched_prev = set()
                ring_list = list(ring) if not decimate else []
                need_appear = []

                for b in cur_blocks:
                    nb = dict(b)
                    prev_match = None
                    for pi, pb in enumerate(prev_blocks):
                        if pi not in matched_prev and _same_block(pb, b, W, H):
                            prev_match = pi
                            matched_prev.add(pi)
                            break
                    nb["f0"] = idx
                    nb["f1"] = idx
                    refined_blocks.append(nb)
                    if prev_match is None and args.refine and idx > prev_sampled_idx + 1 and _should_refine(nb):
                        if decimate or len(ring_list) > 2:
                            need_appear.append(nb)

                need_disappear = []
                if args.refine and idx > prev_sampled_idx + 1 and keyframes:
                    if decimate or len(ring_list) > 2:
                        need_disappear = [
                            pb for pi, pb in enumerate(prev_blocks)
                            if pi not in matched_prev and _should_refine(pb)
                        ]

                def _run_refine_window(win: list[tuple[int, object]]) -> None:
                    handled_prev: set[int] = set()
                    handled_next: set[int] = set()
                    # Сначала связываем пары «исчез → появился в том же месте» для точного стыка без нахлёста.
                    for ni, nb in enumerate(need_appear):
                        best_pi = -1
                        best_ov = 0.0
                        for pi, pb in enumerate(need_disappear):
                            if pi in handled_prev or not _same_spot(pb["box"], nb["box"]):
                                continue
                            ov = _iou(pb["box"], nb["box"]) + 0.01
                            if ov > best_ov:
                                best_ov = ov
                                best_pi = pi
                        if best_pi >= 0:
                            pb = need_disappear[best_pi]
                            handled_prev.add(best_pi)
                            handled_next.add(ni)
                            last_f, first_f = _refine_handoff(
                                engine, win, pb, nb, args.min_score, sx, sy, ox, oy
                            )
                            nb["f0"] = first_f
                            for kb in keyframes[-1]["blocks"]:
                                if kb["box"] == pb["box"] and kb["text"] == pb["text"]:
                                    kb["f1"] = max(kb.get("f1", keyframes[-1]["frame"]), last_f)
                                    break

                    rem_appear = [nb for ni, nb in enumerate(need_appear) if ni not in handled_next]
                    rem_disappear = [pb for pi, pb in enumerate(need_disappear) if pi not in handled_prev]
                    for nb in sorted(rem_appear, key=_refine_priority, reverse=True)[:8]:
                        nb["f0"] = _refine_appearance(
                            engine, win, nb["box"], nb["text"], args.min_score, sx, sy, ox, oy
                        )
                    dis_win = win[:-1] if len(win) > 1 else win
                    for pb in sorted(rem_disappear, key=_refine_priority, reverse=True)[:8]:
                        last_f = _refine_disappearance(
                            engine, dis_win, pb["box"], pb["text"], args.min_score, sx, sy, ox, oy
                        )
                        for kb in keyframes[-1]["blocks"]:
                            if kb["box"] == pb["box"] and kb["text"] == pb["text"]:
                                kb["f1"] = max(kb.get("f1", keyframes[-1]["frame"]), last_f)
                                break

                if decimate and (need_appear or need_disappear):
                    win_lo = 0 if prev_sampled_idx == 0 else prev_sampled_idx
                    win_frames = _extract_window_ffmpeg(args.ffmpeg, args.source, win_lo, idx, fps, geom)
                    if win_frames:
                        _run_refine_window(win_frames)
                elif not decimate and (need_appear or need_disappear) and len(ring_list) > 1:
                    _run_refine_window(ring_list)

                keyframes.append({"frame": idx, "blocks": refined_blocks})
                prev_blocks = refined_blocks
                prev_sampled_idx = idx

                pct = min(0.95, 0.05 + 0.90 * (idx / est_frames))
                _emit_progress(pct, f"Распознавание текста ({provider}) · кадр {idx}/{est_frames}")

                if decimate:
                    sample_idx += 1
            if not decimate:
                raw_idx += 1
    finally:
        if cap is not None:
            cap.release()
        if proc.stdout:
            proc.stdout.close()
        proc.wait()
        reader.join(timeout=2)

    if proc.returncode not in (0, None):
        raise RuntimeError(f"ffmpeg завершился с кодом {proc.returncode}")

    # Последний кадр видео: продлеваем только подтверждённые или длинные блоки
    total_frames = max(est_frames if decimate else raw_idx, 1)
    if keyframes and keyframes[-1]["frame"] < total_frames - 1:
        for kb in keyframes[-1]["blocks"]:
            alnum_cnt = len(_HAS_ALNUM.findall(kb.get("text", "")))
            if alnum_cnt <= 2 and kb.get("f0", keyframes[-1]["frame"]) >= keyframes[-1]["frame"]:
                continue
            kb["f1"] = max(kb.get("f1", keyframes[-1]["frame"]), total_frames - 1)

    payload = {
        "totalFrames": total_frames,
        "step": step,
        "keyframes": keyframes,
    }
    Path(args.out).write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
    _emit_progress(0.97, "Обработка результатов OCR")


_external: list[str] | None = None


def main() -> int:
    global _external
    parser = argparse.ArgumentParser()
    parser.add_argument("--packages", required=True)
    parser.add_argument("--models", required=True)
    parser.add_argument("--lang", default="auto")
    parser.add_argument("--warmup", action="store_true")
    parser.add_argument("--ffmpeg", default="ffmpeg")
    parser.add_argument("--source", default="")
    parser.add_argument("--out", default="")
    parser.add_argument("--width", type=int, default=1920)
    parser.add_argument("--height", type=int, default=1080)
    parser.add_argument("--fps", type=float, default=30.0)
    parser.add_argument("--duration", type=float, default=1.0)
    parser.add_argument("--sample-fps", type=float, default=4.0)
    parser.add_argument("--region", default="")
    parser.add_argument("--min-score", type=float, default=0.55)
    parser.add_argument("--refine", action="store_true")
    parser.add_argument("--cpu", action="store_true")
    parser.add_argument("--external", nargs=2)
    args = parser.parse_args()
    _external = args.external

    sys.path.insert(0, args.packages)
    os.makedirs(args.models, exist_ok=True)

    if args.warmup:
        langs = [item.strip() for item in args.lang.split(",") if item.strip()] or ["auto"]
        _warmup(langs, args.models)
        return 0

    if not args.source or not args.out:
        raise SystemExit("--source и --out обязательны при сканировании")
    _scan_video(args)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
