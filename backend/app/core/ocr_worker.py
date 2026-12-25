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
    if lang == "ru":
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


def _init_engine(lang: str, models_dir: str, *, use_gpu: bool = True) -> tuple[object, str]:
    from rapidocr import RapidOCR

    params, dml = _build_engine_params(lang, models_dir, use_gpu=use_gpu)
    if dml:
        try:
            import numpy as np

            eng = RapidOCR(params=params)
            eng(np.zeros((64, 160, 3), dtype=np.uint8))
            return eng, "GPU"
        except Exception as exc:
            sys.stderr.write(f"ANVIL_OCR_WARN DirectML fallback to CPU: {exc}\n")
            sys.stderr.flush()
            params, _ = _build_engine_params(lang, models_dir, use_gpu=False)
    return RapidOCR(params=params), "CPU"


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
        alnum = _HAS_ALNUM.findall(text)
        if not alnum:
            continue
        if len(alnum) <= 2 and score < 0.82:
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
    """Различаются ли числа в двух надписях (например «Day 1:» и «Day 13:»)."""
    da = re.findall(r"\d+", a)
    db = re.findall(r"\d+", b)
    return bool(da) and bool(db) and da != db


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
                    cur_blocks = _detect_frame(engine, frame, args.min_score, sx, sy, ox, oy, W, H)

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

                if decimate and (need_appear or need_disappear):
                    win_lo = 0 if prev_sampled_idx == 0 else prev_sampled_idx
                    win_frames = _extract_window_ffmpeg(args.ffmpeg, args.source, win_lo, idx, fps, geom)
                    if win_frames:
                        for nb in sorted(need_appear, key=_refine_priority, reverse=True)[:8]:
                            nb["f0"] = _refine_appearance(
                                engine, win_frames, nb["box"], nb["text"], args.min_score, sx, sy, ox, oy
                            )
                        for pb in sorted(need_disappear, key=_refine_priority, reverse=True)[:8]:
                            last_f = _refine_disappearance(
                                engine, win_frames[:-1] if len(win_frames) > 1 else win_frames,
                                pb["box"], pb["text"], args.min_score, sx, sy, ox, oy
                            )
                            for kb in keyframes[-1]["blocks"]:
                                if kb["box"] == pb["box"] and kb["text"] == pb["text"]:
                                    kb["f1"] = max(kb.get("f1", keyframes[-1]["frame"]), last_f)
                                    break
                else:
                    for nb in sorted(need_appear, key=_refine_priority, reverse=True)[:8]:
                        nb["f0"] = _refine_appearance(
                            engine, ring_list, nb["box"], nb["text"], args.min_score, sx, sy, ox, oy
                        )
                    for pb in sorted(need_disappear, key=_refine_priority, reverse=True)[:8]:
                        last_f = _refine_disappearance(
                            engine, ring_list[:-1], pb["box"], pb["text"], args.min_score, sx, sy, ox, oy
                        )
                        for kb in keyframes[-1]["blocks"]:
                            if kb["box"] == pb["box"] and kb["text"] == pb["text"]:
                                kb["f1"] = max(kb.get("f1", keyframes[-1]["frame"]), last_f)
                                break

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


def main() -> int:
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
    args = parser.parse_args()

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
