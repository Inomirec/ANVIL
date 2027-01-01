"""Локальный OCR-движок (RapidOCR) с установкой по требованию в ``data/ocr/``.

Движок и ONNX-модели не включаются в базовую установку: пакеты ставятся
один раз в ``data/ocr/packages`` (``pip install --target``), а распознавание
крутится в отдельном воркер-процессе ``ocr_worker.py``. Это держит основной
процесс сервера лёгким и позволяет мгновенно отменять задачу и чисто удалять
папку ``data/ocr`` без блокировки DLL на Windows.
"""

from __future__ import annotations

import asyncio
import contextlib
import difflib
import hashlib
import json
import logging
import os
import random
import re
import shutil
import string
import subprocess
import sys
import time
from pathlib import Path
from typing import Any, Awaitable, Callable

import certifi

from .. import config, paths
from ..models import ComposeProject
from . import binaries, compose, fonts
from .probe import MediaInfo, probe

log = logging.getLogger(__name__)

LANGUAGES: tuple[tuple[str, str], ...] = (
    ("ru", "Русский + EN"),
    ("ru_only", "Русский"),
    ("en", "Английский"),
    ("zh", "Китайский + EN"),
    ("ja", "Японский"),
    ("ko", "Корейский"),
)

_VALID_LANGS = {code for code, _ in LANGUAGES} | {"auto"}

_HANDLE_RE = re.compile(
    r"(?:@[A-Za-z0-9_.]{3,}|t\.me/|vk\.com|tiktok|instagram|youtube|www\.|\.(?:com|ru|net)\b)",
    re.IGNORECASE,
)
_HANDLE_TOKEN_RE = re.compile(r"@[A-Za-z0-9_.]{3,}")

Report = Callable[[float, str], Awaitable[None] | None]

_install_lock = asyncio.Lock()
_installing = False
_lock = asyncio.Lock()
_running: dict[Path, asyncio.Future] = {}
_running_jobs: dict[Path, Any] = {}
_measure_cache: dict[tuple[str, str, int], tuple[int, int]] = {}


def ocr_dir() -> Path:
    return paths.data_dir() / "ocr"


def packages_dir() -> Path:
    return ocr_dir() / "packages"


def models_dir() -> Path:
    return ocr_dir() / "models"


def cache_dir() -> Path:
    return ocr_dir() / "cache"


def _ready_marker() -> Path:
    return packages_dir() / ".ready"


def _worker_script() -> Path:
    return Path(__file__).resolve().with_name("ocr_worker.py")


def _python_exe() -> str:
    """Подменяет оконный интерпретатор (pythonw.exe / ANVIL.exe) на соседний python.exe, чтобы читать stdout/stderr."""
    exe = Path(sys.executable)
    if exe.name.lower() != "python.exe":
        console = exe.with_name("python.exe")
        if console.is_file():
            return str(console)
    return str(exe)


def _dir_size(folder: Path) -> int:
    if not folder.exists():
        return 0
    total = 0
    for root_path, _, files in os.walk(folder):
        for name in files:
            with contextlib.suppress(OSError):
                total += (Path(root_path) / name).stat().st_size
    return total


def _has_directml() -> bool:
    pkg = packages_dir()
    if (pkg / "onnxruntime" / "capi" / "DirectML.dll").is_file():
        return True
    return any(pkg.glob("onnxruntime_directml-*.dist-info"))


MISSING_MODEL = "файл(ы) модели распознавания текста в кадре не найдены"
_REC = {
    "ru": "eslav_PP-OCRv5_rec_mobile.onnx",
    "ru_only": "eslav_PP-OCRv5_rec_mobile.onnx",
    "en": "en_PP-OCRv5_rec_mobile.onnx",
    "ko": "korean_PP-OCRv5_rec_mobile.onnx",
}


def local_files(folder: str, language: str = "") -> list[Path]:
    if not folder:
        return []
    root = Path(folder)
    detector = root / "PP-OCRv6_det_small.onnx"
    default = "PP-OCRv6_rec_small.onnx"
    names = [_REC.get(language, default)] if language else [default, *_REC.values()]
    for name in names:
        if detector.is_file() and (root / name).is_file():
            return [detector, root / name]
    raise RuntimeError(MISSING_MODEL)


def ready() -> bool:
    pkg = packages_dir()
    return (
        _ready_marker().is_file()
        and (pkg / "rapidocr").is_dir()
        and (pkg / "onnxruntime").is_dir()
    )


def status() -> dict[str, Any]:
    return {
        "ready": ready(),
        "localPath": config.load().ocr_models,
        "gpu": _has_directml(),
        "gpuCapable": sys.platform == "win32",
        "folder": str(ocr_dir()),
        "sizeBytes": _dir_size(ocr_dir()),
        "languages": [{"value": code, "label": label} for code, label in LANGUAGES],
        "installing": _installing,
    }


def _worker_env() -> dict[str, str]:
    env = binaries.subprocess_env()
    env["PYTHONUTF8"] = "1"
    env["SSL_CERT_FILE"] = certifi.where()
    return env


class OcrStalledError(RuntimeError):
    """Воркер OCR перестал подавать признаки жизни (например, DirectML повис на занятой видеокарте)."""


async def _run_sub(
    args: list[str],
    *,
    ctx: Any = None,
    on_line: Callable[[str], Awaitable[None] | None] | None = None,
    failure: str = "Ошибка OCR",
    stall_timeout: float | None = None,
) -> None:
    proc = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        creationflags=binaries.CREATE_NO_WINDOW,
        env=_worker_env(),
    )
    if ctx is not None:
        ctx.track(proc)
    tail: list[str] = []
    last_activity = [time.monotonic()]
    stalled = [False]

    async def _drain(stream: asyncio.StreamReader | None, parse_progress: bool) -> None:
        if stream is None:
            return
        async for raw in stream:
            line = raw.decode("utf-8", "replace").strip()
            if not line:
                continue
            if parse_progress and line.startswith("ANVIL_OCR_PROGRESS "):
                last_activity[0] = time.monotonic()
                if on_line is not None:
                    res = on_line(line)
                    if asyncio.iscoroutine(res):
                        await res
                continue
            tail.append(line)
            if len(tail) > 40:
                del tail[:-40]

    async def _watch() -> None:
        assert stall_timeout is not None
        while proc.returncode is None:
            await asyncio.sleep(2.0)
            if proc.returncode is not None:
                return
            if time.monotonic() - last_activity[0] >= stall_timeout:
                stalled[0] = True
                with contextlib.suppress(ProcessLookupError, OSError):
                    proc.kill()
                return

    watcher = asyncio.create_task(_watch()) if stall_timeout and stall_timeout > 0 else None
    try:
        await asyncio.gather(_drain(proc.stdout, False), _drain(proc.stderr, True))
        await proc.wait()
    finally:
        if watcher is not None:
            watcher.cancel()
            with contextlib.suppress(asyncio.CancelledError):
                await watcher
        if ctx is not None:
            ctx.untrack(proc)

    if stalled[0]:
        raise OcrStalledError(f"{failure}: нет прогресса более {int(stall_timeout or 0)} с")

    if proc.returncode != 0:
        useful = [ln for ln in tail if "error" in ln.lower() or "exception" in ln.lower()]
        raise RuntimeError(f"{failure}: {(useful or tail or ['неизвестная ошибка'])[-1]}")


async def install(
    report: Report | None = None,
    languages: list[str] | None = None,
    *,
    reinstall: bool = False,
    ctx: Any = None,
) -> str:
    """Ставит RapidOCR + ONNX Runtime (на Windows с DirectML для GPU) в ``data/ocr/packages``."""
    global _installing

    langs = [lang for lang in (languages or ["ru", "en"]) if lang in _VALID_LANGS] or ["ru"]

    async def say(value: float, message: str) -> None:
        if report is not None:
            res = report(value, message)
            if asyncio.iscoroutine(res):
                await res

    async with _install_lock:
        if ready() and not languages and not reinstall:
            await say(1.0, "OCR уже установлен")
            return str(packages_dir())

        _installing = True
        try:
            root = ocr_dir()
            pkg = packages_dir()
            mdl = models_dir()
            staging = root / "packages.new"
            root.mkdir(parents=True, exist_ok=True)
            mdl.mkdir(parents=True, exist_ok=True)

            if not ready() or reinstall:
                shutil.rmtree(staging, ignore_errors=True)
                staging.mkdir(parents=True, exist_ok=True)
                _ready_marker().unlink(missing_ok=True)
                want_dml = sys.platform == "win32"
                await say(
                    0.05,
                    "Установка RapidOCR и ускорения GPU (DirectML)..." if want_dml else "Установка пакетов RapidOCR и ONNX Runtime...",
                )
                py = _python_exe()
                base_pip = [
                    py, "-m", "pip", "install",
                    "--target", str(staging),
                    "--prefer-binary",
                    "--no-warn-script-location",
                    "--no-input",
                ]
                installed_ok = False
                if want_dml:
                    try:
                        await _run_sub(
                            base_pip + ["rapidocr", "onnxruntime-directml", "opencv-python-headless"],
                            ctx=ctx,
                            failure="Не удалось установить RapidOCR (DirectML)",
                        )
                        installed_ok = True
                    except Exception:
                        shutil.rmtree(staging, ignore_errors=True)
                        staging.mkdir(parents=True, exist_ok=True)
                if not installed_ok:
                    try:
                        await _run_sub(
                            base_pip + ["rapidocr", "onnxruntime", "opencv-python-headless"],
                            ctx=ctx,
                            failure="Не удалось установить RapidOCR",
                        )
                    except Exception:
                        shutil.rmtree(staging, ignore_errors=True)
                        raise
                if pkg.exists():
                    shutil.rmtree(pkg, ignore_errors=True)
                staging.replace(pkg)

            if folder := config.load().ocr_models:
                local_files(folder)
                _ready_marker().write_text("ok\n", encoding="utf-8")
                await say(1.0, "Движок OCR установлен")
                return str(pkg)

            await say(0.60, "Загрузка моделей распознавания текста...")

            async def _on_prog(line: str) -> None:
                try:
                    payload = json.loads(line[len("ANVIL_OCR_PROGRESS "):])
                    p = float(payload.get("progress", 0.0))
                    msg = str(payload.get("message", "Загрузка моделей OCR..."))
                    await say(0.60 + 0.38 * p, msg)
                except (ValueError, TypeError):
                    pass

            warmup_args = [
                _python_exe(), "-X", "utf8", str(_worker_script()),
                "--packages", str(pkg),
                "--models", str(mdl),
                "--warmup",
                "--lang", ",".join(langs),
            ]
            await _run_sub(
                warmup_args, ctx=ctx, on_line=_on_prog, failure="Не удалось загрузить модели OCR"
            )
            _ready_marker().write_text("ok\n", encoding="utf-8")
            await say(1.0, "Готово · OCR установлен")
            return str(pkg)
        finally:
            _installing = False


def remove() -> None:
    """Удаляет пакеты, модели и кэш OCR из ``data/ocr``."""
    if config.load().ocr_models:
        raise RuntimeError("Сначала отвяжите локальную модель OCR")
    for folder in (packages_dir(), models_dir(), cache_dir(), ocr_dir() / "packages.new"):
        shutil.rmtree(folder, ignore_errors=True)
    with contextlib.suppress(OSError):
        ocr_dir().rmdir()


# --- чистая постобработка (без зависимостей от ONNX/ffmpeg) -----------------

def _norm(text: str) -> str:
    return " ".join(part.lower() for part in text.strip().split() if part)


def _text_similarity(a: str, b: str) -> float:
    na, nb = _norm(a), _norm(b)
    if not na or not nb:
        return 0.0
    if na == nb:
        return 1.0
    return difflib.SequenceMatcher(None, na, nb).ratio()


def _box_iou(a: list[int], b: list[int]) -> float:
    ix0, iy0 = max(a[0], b[0]), max(a[1], b[1])
    ix1, iy1 = min(a[2], b[2]), min(a[3], b[3])
    if ix1 <= ix0 or iy1 <= iy0:
        return 0.0
    inter = (ix1 - ix0) * (iy1 - iy0)
    area = (a[2] - a[0]) * (a[3] - a[1]) + (b[2] - b[0]) * (b[3] - b[1]) - inter
    return inter / max(1, area)


def _boxes_close(a: list[int], b: list[int], W: int, H: int) -> bool:
    if _box_iou(a, b) >= 0.15:
        return True
    acx, acy = (a[0] + a[2]) / 2, (a[1] + a[3]) / 2
    bcx, bcy = (b[0] + b[2]) / 2, (b[1] + b[3]) / 2
    return abs(acx - bcx) <= 0.15 * W and abs(acy - bcy) <= 0.15 * H


def _digits_differ(a: str, b: str) -> bool:
    """Различаются ли числа в двух надписях (например «Day 1:» и «Day 13:»)."""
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


def _texts_match(a: str, b: str, threshold: float = 0.72) -> bool:
    if _digits_differ(a, b):
        return False
    if _text_similarity(a, b) >= threshold:
        return True
    na, nb = _norm(a), _norm(b)
    return len(na) >= 4 and len(nb) >= 4 and (na in nb or nb in na)


def _alpha_norm(text: str) -> str:
    return " ".join(
        "".join(ch for ch in _norm(text) if ch.isalnum() or ch.isspace()).split()
    )


def _fragment_in_text(frag: str, full: str) -> bool:
    """Проверяет, является ли текст ``frag`` частью строки ``full`` (без пунктуации)."""
    nf, na = _alpha_norm(frag), _alpha_norm(full)
    if not nf or not na:
        return False
    if nf in na:
        return True
    wf, wa = nf.split(), na.split()
    if len(wa) <= len(wf):
        return difflib.SequenceMatcher(None, nf, na).ratio() >= 0.75
    span = max(1, len(wf))
    for k in {span, max(1, span - 1), min(len(wa), span + 1)}:
        for start in range(0, len(wa) - k + 1):
            window = " ".join(wa[start : start + k])
            if difflib.SequenceMatcher(None, nf, window).ratio() >= 0.75:
                return True
    return False


def _same_spot_boxes(a: list[int], b: list[int]) -> bool:
    """Перекрываются ли две надписи в одном и том же месте экрана."""
    ix0, iy0 = max(a[0], b[0]), max(a[1], b[1])
    ix1, iy1 = min(a[2], b[2]), min(a[3], b[3])
    if ix1 <= ix0 or iy1 <= iy0:
        return False
    min_w = max(1, min(a[2] - a[0], b[2] - b[0]))
    min_h = max(1, min(a[3] - a[1], b[3] - b[1]))
    return (iy1 - iy0) / min_h >= 0.45 and (ix1 - ix0) / min_w >= 0.25


def _resolve_same_spot_overlaps(events: list[dict[str, Any]], fps: float) -> list[dict[str, Any]]:
    """Убирает ложные нахлёсты последовательных субтитров в одном и том же месте экрана.

    Если две реплики ни разу не встречались на одном и том же кадре, но их уточнённые
    хвосты налезли друг на друга в одной точке кадра, режем стык ровно пополам —
    чтобы субтитры ложились на одну дорожку, а не плодили лишние слои.
    """
    if len(events) < 2:
        return events
    ordered = sorted(events, key=lambda e: (e["f0"], e["f1"], e["box"][1]))
    for i in range(len(ordered)):
        a = ordered[i]
        a_frames: set[int] = a.get("_obs_frames") or set()
        for j in range(i + 1, len(ordered)):
            b = ordered[j]
            if b["f0"] > a["f1"]:
                break
            if not _same_spot_boxes(a["box"], b["box"]):
                continue
            b_frames: set[int] = b.get("_obs_frames") or set()
            if a_frames and b_frames and (a_frames & b_frames):
                # Реально присутствовали одновременно на одном кадре — не трогаем.
                continue
            if a_frames and b_frames and max(a_frames) < min(b_frames):
                cut = (max(a_frames) + min(b_frames) + 1) // 2
                cut = max(b["f0"], min(a["f1"] + 1, cut))
            else:
                cut = (b["f0"] + a["f1"] + 1) // 2
            a["f1"] = max(a["f0"], cut - 1)
            a["end"] = round((a["f1"] + 1) / fps, 4)
            b["f0"] = min(b["f1"], max(a["f1"] + 1, cut))
            b["start"] = round(b["f0"] / fps, 4)
    return ordered


def _drop_nested_duplicates(events: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Отбрасывает короткие дубли-осколки, целиком вложенные во времени и пространстве в основную реплику."""
    if len(events) < 2:
        return events
    order = sorted(
        range(len(events)),
        key=lambda idx: (
            -len(_alpha_norm(events[idx]["text"])),
            -(events[idx]["end"] - events[idx]["start"]),
            idx,
        ),
    )
    dropped: set[int] = set()
    for pos, ia in enumerate(order):
        if ia in dropped:
            continue
        a = events[ia]
        ax0, ay0, ax1, ay1 = a["box"]
        exp_a = [ax0 - 8, ay0 - 8, ax1 + 8, ay1 + 8]
        for ib in order[pos + 1 :]:
            if ib in dropped:
                continue
            b = events[ib]
            b_dur = max(1e-6, b["end"] - b["start"])
            t_ov = min(a["end"], b["end"]) - max(a["start"], b["start"])
            if t_ov / b_dur < 0.60:
                continue
            bx0, by0, bx1, by1 = b["box"]
            ix0, iy0 = max(exp_a[0], bx0), max(exp_a[1], by0)
            ix1, iy1 = min(exp_a[2], bx1), min(exp_a[3], by1)
            if ix1 <= ix0 or iy1 <= iy0:
                continue
            inter = (ix1 - ix0) * (iy1 - iy0)
            b_area = max(1, (bx1 - bx0) * (by1 - by0))
            if inter / b_area < 0.65:
                continue
            if _fragment_in_text(b["text"], a["text"]):
                dropped.add(ib)
    return [ev for idx, ev in enumerate(events) if idx not in dropped]


def _consensus_event(obs: list[dict[str, Any]], f0: int, f1: int, fps: float) -> dict[str, Any]:
    groups: dict[str, list[dict[str, Any]]] = {}
    for item in obs:
        key = _norm(item["text"])
        groups.setdefault(key, []).append(item)

    best_key = max(
        groups,
        key=lambda k: (
            len(groups[k])
            * (sum(it["score"] for it in groups[k]) / len(groups[k]))
            * (1.0 + 0.02 * min(len(k), 60))
        ),
    )
    best_group = groups[best_key]
    best_sample = max(best_group, key=lambda it: (it["score"], len(it["text"])))
    consensus_text = best_sample["text"].strip()

    matched_obs = [it for it in obs if _text_similarity(it["text"], consensus_text) >= 0.72] or obs
    box_obs = matched_obs
    if len(matched_obs) >= 4:
        med_h = _median([float(max(1, it["box"][3] - it["box"][1])) for it in matched_obs])
        med_w = _median([float(max(1, it["box"][2] - it["box"][0])) for it in matched_obs])
        filtered = [
            it
            for it in matched_obs
            if (it["box"][3] - it["box"][1]) <= med_h * 1.25
            and (it["box"][2] - it["box"][0]) <= med_w * 1.25
        ]
        if filtered:
            box_obs = filtered
    bx0 = min(it["box"][0] for it in box_obs)
    by0 = min(it["box"][1] for it in box_obs)
    bx1 = max(it["box"][2] for it in box_obs)
    by1 = max(it["box"][3] for it in box_obs)

    mid_target = (f0 + f1) / 2
    mid_item = min(matched_obs, key=lambda it: abs(it["frame"] - mid_target))
    avg_score = sum(it["score"] for it in matched_obs) / len(matched_obs)
    lines = max(1, consensus_text.count("\n") + 1, int(best_sample.get("lines") or 1))

    return {
        "start": round(f0 / fps, 4),
        "end": round((f1 + 1) / fps, 4),
        "f0": int(f0),
        "f1": int(f1),
        "mid_f": int(mid_item["frame"]),
        "lines": int(lines),
        "box": [int(bx0), int(by0), int(bx1), int(by1)],
        "text": consensus_text,
        "score": round(float(avg_score), 4),
        "_obs": len(obs),
    }


def _valid_box(text: str, box: list[int], score: float, W: int, H: int) -> bool:
    """Отбрасывает одиночные детекции с абсурдной геометрией фонового шума."""
    stripped = text.strip()
    if not stripped or "\n" in stripped or W <= 0 or H <= 0:
        return True
    bw = max(1, box[2] - box[0])
    bh = max(1, box[3] - box[1])
    n_chars = max(1, len(stripped))
    if bh > 0.22 * H and n_chars <= 4:
        return False
    if bh > 0.28 * H and score < 0.92:
        return False
    if (bw / n_chars) > 0.14 * W and n_chars <= 3:
        return False
    if (bw * bh) > 0.12 * W * H and n_chars <= 4:
        return False
    return True


def _split_track_changes(
    tr: dict[str, Any],
    fps: float,
    min_duration: float,
) -> list[dict[str, Any]]:
    """Делит трек, если в одной длинной надписи устойчиво сменились слова/концовка.

    Например, «Bro, let's start a Minecraft server / Day one:» → «... / Day two:»
    имеет сходство >90%, но до точки разрыва идёт стабильная серия кадров с текстом A,
    а после — стабильная серия с текстом B. Разовый шум OCR на 1 кадре не делит трек.
    """
    obs = sorted(tr["obs"], key=lambda it: int(it["frame"]))
    if len(obs) < 4:
        return [tr]
    canons = [_alpha_norm(it["text"]) for it in obs]
    if len(set(canons)) < 2:
        return [tr]

    def _dominant(slice_canons: list[str], slice_obs: list[dict[str, Any]]) -> tuple[str, float, float]:
        counts: dict[str, int] = {}
        for c in slice_canons:
            counts[c] = counts.get(c, 0) + 1
        dom, cnt = max(counts.items(), key=lambda kv: kv[1])
        scores = [it["score"] for it, c in zip(slice_obs, slice_canons) if c == dom]
        avg_sc = sum(scores) / max(1, len(scores))
        return dom, cnt / len(slice_canons), avg_sc

    best_idx = -1
    best_quality = 0.0
    for idx in range(2, len(obs) - 1):
        l_dom, l_share, l_sc = _dominant(canons[:idx], obs[:idx])
        r_dom, r_share, r_sc = _dominant(canons[idx:], obs[idx:])
        if not l_dom or not r_dom or l_dom == r_dom:
            continue
        if l_share < 0.75 or r_share < 0.75 or l_sc < 0.85 or r_sc < 0.85:
            continue
        # Не делим, если одна половина — просто обрезанный кусок другой
        if min(len(l_dom), len(r_dom)) < 0.70 * max(len(l_dom), len(r_dom)):
            continue
        # Доминирующий текст одной стороны не должен повторяться в другой
        if canons[idx:].count(l_dom) / (len(obs) - idx) > 0.15:
            continue
        if canons[:idx].count(r_dom) / idx > 0.15:
            continue
        l_f0 = tr["f0"]
        l_f1 = max(int(obs[idx - 1].get("f1", obs[idx - 1]["frame"])), int(obs[idx - 1]["frame"]))
        r_f0 = min(int(obs[idx].get("f0", obs[idx]["frame"])), int(obs[idx]["frame"]))
        r_f1 = tr["f1"]
        if (l_f1 - l_f0 + 1) / fps < min_duration or (r_f1 - r_f0 + 1) / fps < min_duration:
            continue
        quality = l_share + r_share
        if quality > best_quality:
            best_quality = quality
            best_idx = idx

    if best_idx < 0:
        return [tr]

    left_obs = obs[:best_idx]
    right_obs = obs[best_idx:]
    mid_f = (int(left_obs[-1]["frame"]) + int(right_obs[0]["frame"])) // 2
    left_f1 = min(int(right_obs[0]["frame"]) - 1, max(int(left_obs[-1]["frame"]), mid_f))
    right_f0 = max(left_f1 + 1, int(left_obs[-1]["frame"]) + 1)
    left_tr = {
        "f0": tr["f0"],
        "f1": max(tr["f0"], left_f1),
        "last_box": left_obs[-1]["box"],
        "last_text": left_obs[-1]["text"],
        "obs": left_obs,
    }
    right_tr = {
        "f0": min(tr["f1"], right_f0),
        "f1": tr["f1"],
        "last_box": right_obs[-1]["box"],
        "last_text": right_obs[-1]["text"],
        "obs": right_obs,
    }
    return _split_track_changes(left_tr, fps, min_duration) + _split_track_changes(right_tr, fps, min_duration)


def merge_frame_tracks(
    frame_blocks: list[dict[str, Any]],
    fps: float,
    W: int,
    H: int,
    max_gap_sec: float = 0.45,
    min_duration: float = 0.18,
) -> list[dict[str, Any]]:
    """Трекает и склеивает распознанные блоки по кадрам в единые реплики."""
    fps = max(1.0, float(fps))
    max_gap_frames = max(1, round(max_gap_sec * fps))

    tracks: list[dict[str, Any]] = []
    for entry in sorted(frame_blocks, key=lambda item: int(item["frame"])):
        f_idx = int(entry["frame"])
        for blk in entry.get("blocks", []):
            text = str(blk.get("text", "")).strip()
            box = [int(v) for v in blk["box"]]
            score_val = float(blk.get("score", 0.0))
            if not text or not _valid_box(text, box, score_val, W, H):
                continue
            b_f0 = int(blk.get("f0", f_idx))
            b_f1 = int(blk.get("f1", f_idx))
            obs_item = {
                "frame": f_idx,
                "text": text,
                "box": box,
                "score": float(blk.get("score", 0.0)),
                "lines": int(blk.get("lines") or max(1, text.count("\n") + 1)),
            }

            best_track = None
            best_score = -1.0
            for tr in tracks:
                if b_f0 - tr["f1"] > max_gap_frames:
                    continue
                if not _boxes_close(tr["last_box"], box, W, H):
                    continue
                sim = _text_similarity(tr["last_text"], text)
                if not _texts_match(tr["last_text"], text, 0.72):
                    continue
                score = sim + _box_iou(tr["last_box"], box)
                if score > best_score:
                    best_score = score
                    best_track = tr

            if best_track is not None:
                best_track["f0"] = min(best_track["f0"], b_f0)
                best_track["f1"] = max(best_track["f1"], b_f1)
                old_norm = _norm(best_track["last_text"])
                new_norm = _norm(text)
                old_w = max(1, best_track["last_box"][2] - best_track["last_box"][0])
                new_w = max(1, box[2] - box[0])
                is_sub_frag = (
                    bool(old_norm)
                    and len(new_norm) < 0.75 * len(old_norm)
                    and new_w < 0.75 * old_w
                )
                if not is_sub_frag:
                    best_track["last_box"] = box
                    best_track["last_text"] = text
                best_track["obs"].append(obs_item)
            else:
                tracks.append({
                    "f0": b_f0,
                    "f1": b_f1,
                    "last_box": box,
                    "last_text": text,
                    "obs": [obs_item],
                })

    # Второй проход: склеиваем соседние закрытые события при кратком мигании/смене сцены
    tracks.sort(key=lambda tr: tr["f0"])
    merged: list[dict[str, Any]] = []
    for tr in tracks:
        joined = False
        for prev in reversed(merged):
            if tr["f0"] - prev["f1"] > max_gap_frames:
                continue
            if not _boxes_close(prev["last_box"], tr["obs"][0]["box"], W, H):
                continue
            if _texts_match(prev["last_text"], tr["obs"][0]["text"], 0.80):
                prev["f1"] = max(prev["f1"], tr["f1"])
                prev["last_box"] = tr["last_box"]
                prev["last_text"] = tr["last_text"]
                prev["obs"].extend(tr["obs"])
                joined = True
                break
        if not joined:
            merged.append(tr)

    split_tracks: list[dict[str, Any]] = []
    for tr in merged:
        split_tracks.extend(_split_track_changes(tr, fps, min_duration))

    events = []
    for tr in split_tracks:
        ev = _consensus_event(tr["obs"], tr["f0"], tr["f1"], fps)
        dur = ev["end"] - ev["start"]
        obs_cnt = int(ev.get("_obs") or len(tr["obs"]))
        alnum_cnt = sum(1 for ch in _norm(ev["text"]) if ch.isalnum())
        has_sent_punct = ("?" in ev["text"]) or ("!" in ev["text"]) or (".." in ev["text"])
        if obs_cnt <= 1 and alnum_cnt <= 2 and not (has_sent_punct and dur >= min_duration and ev["score"] >= 0.62):
            continue
        if obs_cnt <= 1 and alnum_cnt <= 4 and ev["score"] < (0.62 if (has_sent_punct and dur >= min_duration) else 0.88):
            continue
        if alnum_cnt <= 1 and (obs_cnt <= 2 or dur < 0.45):
            continue
        if obs_cnt <= 2 and alnum_cnt <= 4 and ev["score"] < (0.62 if has_sent_punct else 0.85):
            continue
        if ev["score"] < (0.62 if has_sent_punct else 0.70):
            continue
        if dur < min_duration and (alnum_cnt <= 2 or (ev["score"] < 0.88 and obs_cnt <= 1)):
            continue
        ev.pop("_obs", None)
        ev["_obs_frames"] = {int(it["frame"]) for it in tr["obs"]}
        events.append(ev)

    events = _drop_nested_duplicates(events)
    events = _resolve_same_spot_overlaps(events, fps)
    for ev in events:
        ev.pop("_obs_frames", None)
    events.sort(key=lambda e: (e["f0"], e["box"][1], e["box"][0]))
    for idx, ev in enumerate(events):
        ev["i"] = idx
    return events


def detect_watermarks(
    events: list[dict[str, Any]],
    duration: float,
    W: int,
    H: int,
) -> list[dict[str, Any]]:
    """Помечает повторяющийся служебный текст (статичные, плавающие вотермарки и ники)."""
    if not events:
        return []
    duration = max(0.1, float(duration))

    groups: list[list[dict[str, Any]]] = []
    group_norms: list[str] = []
    for ev in events:
        ev_copy = dict(ev)
        ev_copy["watermark"] = False
        ev_copy["watermarkReason"] = ""
        n_txt = _norm(ev_copy.get("text", ""))
        placed = False
        for idx, gn in enumerate(group_norms):
            if n_txt == gn or (
                len(n_txt) <= 40 and len(gn) <= 40 and difflib.SequenceMatcher(None, n_txt, gn).ratio() >= 0.85
            ):
                groups[idx].append(ev_copy)
                placed = True
                break
        if not placed:
            group_norms.append(n_txt)
            groups.append([ev_copy])

    out: list[dict[str, Any]] = []
    for grp, norm_txt in zip(groups, group_norms):
        total_dur = sum(max(0.0, e["end"] - e["start"]) for e in grp)
        cxs = [(e["box"][0] + e["box"][2]) / 2 for e in grp]
        cys = [(e["box"][1] + e["box"][3]) / 2 for e in grp]
        spread_x = max(cxs) - min(cxs)
        spread_y = max(cys) - min(cys)
        sample_txt = max((e.get("text", "") for e in grp), key=len)
        avg_bw = sum(e["box"][2] - e["box"][0] for e in grp) / len(grp)
        avg_cx = sum(cxs) / len(cxs)
        max_lines = max(
            int(e.get("lines") or (e.get("text", "").count("\n") + 1)) for e in grp
        )
        words = norm_txt.split()
        # Многострочный текст, фраза из 4+ слов или крупная центрированная шапка
        # (≥50% ширины кадра) — это заголовок/мем-подпись, а не статичная вотермарка.
        is_caption_like = (
            max_lines >= 2
            or len(words) >= 4
            or (avg_bw >= 0.50 * W and abs(avg_cx / max(1, W) - 0.5) <= 0.15)
        )

        reason = ""
        if _HANDLE_RE.search(sample_txt) and (total_dur >= 0.25 * duration or len(grp) >= 2):
            reason = "handle"
        elif not is_caption_like and len(norm_txt) <= 32 and total_dur >= max(4.0, 0.45 * duration):
            reason = "static"
        elif not is_caption_like and len(norm_txt) <= 35 and len(grp) >= 3 and (
            spread_x > 0.12 * W or spread_y > 0.12 * H or total_dur >= 0.30 * duration
        ):
            reason = "floating"

        for e in grp:
            if reason:
                e["watermark"] = True
                e["watermarkReason"] = reason
            out.append(e)

    _detach_glued_watermarks(out, W, H)
    out.sort(key=lambda e: e["i"])
    return out


def _detach_glued_watermarks(events: list[dict[str, Any]], W: int, H: int) -> None:
    """Отклеивает прилипшие в правом углу @handle-вотермарки от строк субтитров."""
    right_wms: list[tuple[list[int], list[str]]] = []
    for e in events:
        if not e.get("watermark"):
            continue
        box = e.get("box") or [0, 0, 0, 0]
        if len(box) != 4 or box[0] < int(0.60 * W):
            continue
        txt = e.get("text", "")
        tokens = _HANDLE_TOKEN_RE.findall(txt)
        if e.get("watermarkReason") != "handle" and not tokens:
            continue
        variants: list[str] = []
        for tok in tokens:
            variants.append(tok)
            core = tok.lstrip("@")
            # Полный ник без @ и длинные хвосты (>=5 символов), которые часто остаются при наложении на конец фразы
            for i in range(0, max(0, len(core) - 4)):
                variants.append(core[i:])
        if not variants and txt.strip():
            variants.append(txt.strip())
        if variants:
            variants.sort(key=len, reverse=True)
            right_wms.append((box, variants))

    for e in events:
        if e.get("watermark"):
            continue
        txt = e.get("text", "")
        box = list(e.get("box") or [0, 0, 0, 0])
        if len(box) != 4:
            continue

        # 1) Срезаем явно попавшие в конец строки @handle
        cleaned_lines = [re.sub(r"\s*@[A-Za-z0-9_.]{3,}\s*$", "", ln).rstrip() for ln in txt.splitlines()]
        new_txt = "\n".join(ln for ln in cleaned_lines if ln)
        trimmed = new_txt != txt

        # 2) Проверяем, не наползла ли строка на известную угловую вотермарку справа
        for wm_box, variants in right_wms:
            v_over = min(box[3], wm_box[3]) - max(box[1], wm_box[1])
            if v_over < -round(0.02 * H) or box[2] <= wm_box[0]:
                continue
            matched_tail = False
            lines = new_txt.splitlines()
            for idx, ln in enumerate(lines):
                low = ln.lower()
                for var in variants:
                    vlow = var.lower()
                    if low.endswith(vlow) and len(ln) > len(var):
                        lines[idx] = ln[: len(ln) - len(var)].rstrip()
                        matched_tail = True
                        break
            if matched_tail:
                new_txt = "\n".join(ln for ln in lines if ln)
                trimmed = True

            # Если бокс субтитра захватил правую вотермарку (текстом или касанием дилатации), обрезаем правый край
            reaches_wm_end = box[2] >= wm_box[2] - round(0.03 * W)
            if matched_tail or trimmed or (reaches_wm_end and box[0] < round(0.45 * W)):
                sym_right = (W - box[0]) if box[0] < round(0.5 * W) else (wm_box[0] + round(0.03 * W))
                limit = max(box[0] + 20, max(wm_box[0] + round(0.03 * W), sym_right) if box[0] < round(0.5 * W) else sym_right)
                box[2] = min(box[2], limit)

        if new_txt != txt:
            e["text"] = new_txt
            if not new_txt.strip():
                e["watermark"] = True
                e["watermarkReason"] = "handle"
                continue
            e["lines"] = max(1, new_txt.count("\n") + 1)
        e["box"] = box


# --- замер текста без numpy и сборка черновика .sghproj --------------------

def _measure_text_ffmpeg(font_path: str, text: str, px: int) -> tuple[int, int]:
    """Точный замер ширины и высоты надписи через ffmpeg drawtext + bbox."""
    px = max(1, int(px))
    key = (font_path, text, px)
    if key in _measure_cache:
        return _measure_cache[key]

    lines = text.splitlines() or [text]
    est_w = max(8, round(max((len(ln) for ln in lines), default=1) * px * 0.60))
    est_h = max(8, round(px * (1.0 + 1.25 * (len(lines) - 1))))

    if not font_path or not Path(font_path).is_file():
        _measure_cache[key] = (est_w, est_h)
        return est_w, est_h

    cw = min(4400, max(800, est_w + px * 4))
    ch = min(2000, max(160, (len(lines) + 2) * px * 2))
    text_file = compose.text_file(text)
    vf = (
        f"drawtext=textfile={compose._escaped(str(text_file))}"
        f":fontfile={compose._escaped(font_path)}"
        f":fontsize={px}:x=40:y=40:text_align=C:fontcolor=white,bbox=min_val=40"
    )
    try:
        r = subprocess.run(
            [
                binaries.ffmpeg(), "-v", "info", "-f", "lavfi",
                "-i", f"color=c=black:s={cw}x{ch}:d=0.04",
                "-vf", vf, "-frames:v", "1", "-f", "null", "-",
            ],
            capture_output=True,
            creationflags=binaries.CREATE_NO_WINDOW,
            env=binaries.subprocess_env(),
            timeout=15,
        )
        found = re.findall(
            r"x1:(-?\d+)\s+x2:(-?\d+)\s+y1:(-?\d+)\s+y2:(-?\d+)",
            r.stderr.decode("utf-8", "replace"),
        )
        if r.returncode == 0 and found:
            x1, x2, y1, y2 = (int(v) for v in found[-1])
            res = (max(1, x2 - x1 + 1), max(1, y2 - y1 + 1))
            _measure_cache[key] = res
            return res
    except (OSError, subprocess.SubprocessError, ValueError):
        pass

    _measure_cache[key] = (est_w, est_h)
    return est_w, est_h


def _uid() -> str:
    return "c" + "".join(random.choice(string.ascii_lowercase + string.digits) for _ in range(9))


def _base_clip(**kw: Any) -> dict[str, Any]:
    clip: dict[str, Any] = {
        "source": "", "sourceIn": 0, "sourceDuration": 0, "hasAudio": False, "volume": 1,
        "fadeIn": 0, "fadeOut": 0, "muted": True, "opacity": 1, "zoom": 1, "size": 1, "sizeY": 0,
        "ratio": 0, "x": 0.5, "y": 0.5, "effects": [], "anim": {}, "id": _uid(),
    }
    clip.update(kw)
    return clip


def _lane_name(base: str, idx: int) -> str:
    return base if idx == 0 else f"{base} {idx + 1}"


def _median(values: list[float]) -> float:
    s = sorted(values)
    n = len(s)
    mid = n // 2
    return s[mid] if n % 2 else (s[mid - 1] + s[mid]) / 2


def _stabilize_draft_boxes(events: list[dict[str, Any]], W: int, H: int) -> list[dict[str, Any]]:
    """Выравнивает вертикальные границы и центр субтитров внутри одной экранной полосы.

    Убирает дрожание высоты плашек и скачки базовой линии текста между соседними
    словами в одном и том же месте кадра, сохраняя отдельные верхние/боковые подписи.
    """
    if len(events) < 2 or H <= 0:
        return events
    out = [dict(ev, box=list(ev["box"])) for ev in events]
    clusters: list[list[int]] = []
    for idx, ev in enumerate(out):
        x0, y0, x1, y1 = ev["box"]
        cy = (y0 + y1) / 2.0
        bh = max(1.0, float(y1 - y0))
        lines = max(1, int(ev.get("lines") or 1))
        placed = False
        for cl in clusters:
            ref = out[cl[0]]
            if max(1, int(ref.get("lines") or 1)) != lines:
                continue
            cys = [(out[i]["box"][1] + out[i]["box"][3]) / 2.0 for i in cl]
            bhs = [max(1.0, float(out[i]["box"][3] - out[i]["box"][1])) for i in cl]
            med_cy = _median(cys)
            med_bh = _median(bhs)
            if abs(cy - med_cy) <= max(0.035 * H, 0.55 * med_bh) and 0.55 <= bh / med_bh <= 1.75:
                cl.append(idx)
                placed = True
                break
        if not placed:
            clusters.append([idx])

    for cl in clusters:
        if len(cl) < 2:
            continue
        bhs = [max(1.0, float(out[i]["box"][3] - out[i]["box"][1])) for i in cl]
        med_bh = _median(bhs)
        normal = [i for i in cl if (out[i]["box"][3] - out[i]["box"][1]) <= med_bh * 1.38] or cl
        band_y0 = min(out[i]["box"][1] for i in normal)
        band_y1 = max(out[i]["box"][3] for i in normal)
        if band_y1 - band_y0 > med_bh * 1.35:
            med_cy = _median([(out[i]["box"][1] + out[i]["box"][3]) / 2.0 for i in normal])
            half = med_bh * 0.675
            band_y0 = max(0, round(med_cy - half))
            band_y1 = min(H, round(med_cy + half))
        for i in cl:
            x0, y0, x1, y1 = out[i]["box"]
            if (y1 - y0) <= med_bh * 1.38:
                out[i]["box"] = [x0, int(band_y0), x1, int(band_y1)]
    return out


def build_draft_project(
    source: Path,
    info: MediaInfo | dict[str, Any],
    events: list[dict[str, Any]],
    options: dict[str, Any] | None = None,
) -> dict[str, Any]:
    """Собирает готовый черновик ``.sghproj`` из распознанных OCR-событий."""
    opts = dict(options or {})
    if isinstance(info, MediaInfo):
        video_stream = next((s for s in info.streams if s.kind == "video"), None)
        has_audio = any(s.kind == "audio" for s in info.streams)
        W = int((video_stream.width if video_stream and video_stream.width else 1920))
        H = int((video_stream.height if video_stream and video_stream.height else 1080))
        fps = float((video_stream.fps if video_stream and video_stream.fps else 30.0))
        dur = float(info.duration or 0.0)
    else:
        W = int(info.get("W") or info.get("width") or 1920)
        H = int(info.get("H") or info.get("height") or 1080)
        fps = float(info.get("fps") or 30.0)
        dur = float(info.get("duration") or 0.0)
        has_audio = bool(info.get("audio", True))

    W -= W % 2
    H -= H % 2
    k = min(W, H) / 1080.0

    ignore_wm = bool(opts.get("ignore_watermarks", True))
    active = [e for e in events if not (ignore_wm and e.get("watermark"))]

    font_name = str(opts.get("font") or "Pribambas")
    bold = bool(opts.get("bold", False))
    text_color = str(opts.get("text_color") or "#ffffff")
    plate_color = str(opts.get("plate_color") or "#000000")
    cover_mode = str(opts.get("cover_mode") or "solid").lower()
    if cover_mode not in {"solid", "retouch", "blur", "none"}:
        cover_mode = "solid"
    min_1080 = float(opts.get("font_px_min_1080", 26))
    max_1080_opt = opts.get("font_px_max_1080")
    max_1080 = float(max_1080_opt) if max_1080_opt is not None else None
    req_font_1080 = opts.get("font_px_1080")
    base_pad_x = float(opts.get("plate_pad_x_1080", 28))
    base_pad_y = float(opts.get("plate_pad_y_1080", 22))
    base_cover = float(opts.get("plate_cover_1080", 14))
    gap_limit = int(opts.get("bridge_gap_frames", 2))
    signature = opts.get("signature")

    font_path = fonts.path_for(font_name, bold, False)

    # Автоподбор шрифта без искусственного потолка 60 px (ограничен только здравой долей кадра)
    ref_1080 = float(req_font_1080 if req_font_1080 is not None else 60.0)
    font_px = max(1, round(ref_1080 * k))
    pad_x, pad_y, cover = base_pad_x * k, base_pad_y * k, base_cover * k
    ref_px = max(1, round(60.0 * k))
    _, ref_h = _measure_text_ffmpeg(font_path, "АБВГД", ref_px)
    min_px = max(8, round(min_1080 * k))
    max_px = round(max_1080 * k) if max_1080 is not None else max(min_px, round(H * 0.45))

    def _px_for_height(glyph_h: float) -> int:
        target_h = max(14 * k, glyph_h * 0.88)
        est = round(ref_px * (target_h / max(1, ref_h)))
        return max(min_px, min(max_px, est))

    med_h = 0.0
    if req_font_1080 is None and active:
        h_all, h_single = [], []
        for ev in active:
            bx0, by0, bx1, by1 = ev["box"]
            bh = by1 - by0
            n_orig = max(1, int(ev.get("lines") or 1))
            if bh > 0:
                h_line = bh / (1.0 + 1.25 * (n_orig - 1))
                h_all.append(h_line)
                if n_orig == 1:
                    h_single.append(h_line)
        if h_all:
            med_h = _median(h_single if len(h_single) >= 3 else h_all)
            font_px = _px_for_height(med_h)
            ratio = font_px / max(1.0, 60.0 * k)
            pad_x = max(8 * k, base_pad_x * k * ratio)
            pad_y = max(6 * k, base_pad_y * k * ratio)
            cover = max(5 * k, base_cover * k * ratio)

    # Сборка клипов и раскладка по дорожкам
    active = _stabilize_draft_boxes(active, W, H)
    lanes: list[tuple[int, list[dict[str, Any]], list[dict[str, Any]]]] = []
    for ev in sorted(active, key=lambda e: (e.get("f0", round(e["start"] * fps)), e.get("i", 0))):
        f0 = int(ev.get("f0", round(ev["start"] * fps)))
        f1 = max(f0, int(ev.get("f1", round(ev["end"] * fps) - 1)))
        text = str(ev.get("text") or "").strip() or "..."
        ex0, ey0, ex1, ey1 = ev["box"]
        l_px, l_pad_x, l_pad_y, l_cover = font_px, pad_x, pad_y, cover
        if req_font_1080 is None and med_h > 0:
            bh = ey1 - ey0
            n_orig = max(1, int(ev.get("lines") or 1))
            if bh > 0:
                h_line = bh / (1.0 + 1.25 * (n_orig - 1))
                if h_line > med_h * 1.35 or h_line < med_h * 0.72:
                    l_px = _px_for_height(h_line)
                    l_ratio = l_px / max(1.0, 60.0 * k)
                    l_pad_x = max(8 * k, base_pad_x * k * l_ratio)
                    l_pad_y = max(6 * k, base_pad_y * k * l_ratio)
                    l_cover = max(5 * k, base_cover * k * l_ratio)
        rw, rh = _measure_text_ffmpeg(font_path, text, l_px)

        if cover_mode == "retouch":
            # Запас для ретуши пропорционален высоте строки: компактный на мелких
            # субтитрах и достаточный для толстой обводки/свечения на крупных.
            n_lines = max(1, int(ev.get("lines") or 1))
            lh = max(1.0, (ey1 - ey0) / (1.0 + 1.25 * (n_lines - 1)))
            rx = max(6.0 * k, min(15.0 * k, lh * 0.18))
            ry = max(5.0 * k, min(12.0 * k, lh * 0.16))
            ox0 = max(2.0, ex0 - rx)
            ox1 = min(W - 2.0, ex1 + rx)
            oy0 = max(2.0, ey0 - ry)
            oy1 = min(H - 2.0, ey1 + ry)
            x0, y0, x1, y1 = ox0, oy0, ox1, oy1
            tx = max(0.05, min(0.95, (ex0 + ex1) / 2 / W))
            ty = max(0.05, min(0.95, (ey0 + ey1) / 2 / H))
        elif cover_mode == "blur":
            bx = l_cover * 0.65
            by = l_cover * 0.5
            ox0 = max(2.0, ex0 - bx)
            ox1 = min(W - 2.0, ex1 + bx)
            oy0 = max(2.0, ey0 - by)
            oy1 = min(H - 2.0, ey1 + by)
            x0, y0, x1, y1 = ox0, oy0, ox1, oy1
            tx = max(0.05, min(0.95, (ex0 + ex1) / 2 / W))
            ty = max(0.05, min(0.95, (ey0 + ey1) / 2 / H))
        else:
            width = min(W - 16, max(ex1 - ex0 + 2 * l_cover, rw + 2 * l_pad_x))
            cx = (ex0 + ex1) / 2
            x0, x1 = cx - width / 2, cx + width / 2
            if x0 < 8:
                x0, x1 = 8.0, 8.0 + width
            if x1 > W - 8:
                x0, x1 = W - 8.0 - width, W - 8.0

            if ey1 < H * 0.5:
                y0 = max(4.0, ey0 - l_cover)
                y1 = min(H - 4.0, max(ey1 + l_cover * 1.2, y0 + rh + 2 * l_pad_y))
            else:
                y1 = min(H - 4.0, ey1 + l_cover * 1.2)
                y0 = max(4.0, min(ey0 - l_cover, y1 - (rh + 2 * l_pad_y)))
            tx = (x0 + x1) / 2 / W
            ty = (y0 + y1) / 2 / H

        start = f0 / fps
        clip_dur = (f1 - f0 + 1) / fps
        fc: dict[str, Any] | None = None
        if cover_mode == "solid":
            fc = _base_clip(
                name="Заливка", kind="color", color=plate_color,
                start=start, duration=clip_dur,
                size=(x1 - x0) / W, sizeY=(y1 - y0) / H,
                x=(x0 + x1) / 2 / W, y=(y0 + y1) / 2 / H,
                radius=0, strokeOn=False, strokeColor="#ffffff",
                shadowOn=False, shadowColor="#000000",
                stroke=0.0028, shadowX=0.0028, shadowY=0.0028, shadowAlpha=0.75, shadowBlur=0,
                boxPad=0.011,
            )
        elif cover_mode == "retouch":
            dl_left = round(max(0.0, min(99.0, x0 / W * 100)), 2)
            dl_top = round(max(0.0, min(99.0, y0 / H * 100)), 2)
            dl_w = round(max(1.0, min(100.0 - dl_left, (x1 - x0) / W * 100)), 2)
            dl_h = round(max(1.0, min(100.0 - dl_top, (y1 - y0) / H * 100)), 2)
            fc = _base_clip(
                name="Ретушь", kind="effect",
                start=start, duration=clip_dur,
                size=1, sizeY=0,
                x=0.5, y=0.5,
                effects=[{"id": "e" + _uid()[1:], "type": "delogo", "on": True,
                          "params": {"shape": "rect", "left": dl_left, "top": dl_top,
                                     "width": dl_w, "height": dl_h, "show": 1}}],
            )
        elif cover_mode == "blur":
            fc = _base_clip(
                name="Размытие", kind="effect",
                start=start, duration=clip_dur,
                size=max(0.01, (x1 - x0) / W), sizeY=max(0.01, (y1 - y0) / H),
                x=(x0 + x1) / 2 / W, y=(y0 + y1) / 2 / H,
                effects=[{"id": "e" + _uid()[1:], "type": "blur", "on": True,
                          "params": {"strength": 14}}],
            )
        need_stroke = cover_mode != "solid"
        stroke_w = round(max(0.003, min(0.007, (l_px / H) * 0.08)), 4)
        tc = _base_clip(
            name=text.replace("\n", " "), kind="text",
            start=start, duration=clip_dur,
            x=tx, y=ty,
            text=text, font=font_name, bold=bold, italic=False,
            fontSize=l_px / H, textColor=text_color,
            strokeOn=need_stroke, stroke=stroke_w if need_stroke else 0.0083, strokeColor="#000000",
            shadowOn=False, shadowX=0.009, shadowY=0.009,
            shadowColor="#000000", shadowAlpha=1, shadowBlur=0,
            box=False, boxColor="#000000", boxAlpha=1, boxPad=0.02, boxRadius=0,
            align="center", color="#000000", radius=0, opacity=1.0,
        )

        placed = False
        for i, (last_f1, l_fills, l_texts) in enumerate(lanes):
            if last_f1 < f0:
                if fc is not None:
                    l_fills.append(fc)
                l_texts.append(tc)
                lanes[i] = (f1, l_fills, l_texts)
                placed = True
                break
        if not placed:
            lanes.append((f1, [fc] if fc is not None else [], [tc]))

    if not lanes:
        lanes.append((-1, [], []))

    # Склейка микро-пауз в 1-2 кадра на каждой дорожке
    bridged = 0
    if gap_limit > 0:
        for _, l_fills, l_texts in lanes:
            if len(l_texts) < 2:
                continue
            for a in range(len(l_texts) - 1):
                b = a + 1
                sf_a = round(l_texts[a]["start"] * fps)
                ef_a = round((l_texts[a]["start"] + l_texts[a]["duration"]) * fps)
                sf_b = round(l_texts[b]["start"] * fps)
                ef_b = round((l_texts[b]["start"] + l_texts[b]["duration"]) * fps)
                if 0 < sf_b - ef_a <= gap_limit and abs(l_texts[a]["y"] - l_texts[b]["y"]) < 0.25:
                    nd_a = max(1 / fps, (sf_b - sf_a) / fps)
                    l_texts[a]["duration"] = nd_a
                    l_texts[b]["start"] = sf_b / fps
                    nd_b = max(1 / fps, (ef_b - sf_b) / fps)
                    l_texts[b]["duration"] = nd_b
                    if len(l_fills) == len(l_texts):
                        l_fills[a]["duration"] = nd_a
                        l_fills[b]["start"] = sf_b / fps
                        l_fills[b]["duration"] = nd_b
                    bridged += 1

    tracks: list[dict[str, Any]] = []
    if signature and isinstance(signature, dict) and signature.get("text"):
        sig_px = float(signature.get("font_px_1080", 18.75)) * k
        tracks.append({
            "id": _uid(), "kind": "video", "level": 1, "name": "Подпись",
            "clips": [_base_clip(
                name=str(signature["text"]), kind="text",
                start=0.0, duration=dur,
                x=float(signature.get("x", 0.004)), y=float(signature.get("y", 0.985)),
                text=str(signature["text"]),
                font=str(signature.get("font") or font_name),
                bold=bool(signature.get("bold", False)), italic=False,
                fontSize=sig_px / H, textColor=str(signature.get("text_color") or text_color),
                strokeOn=False, stroke=0.0083, strokeColor="#000000",
                shadowOn=False, shadowX=0.009, shadowY=0.009,
                shadowColor="#000000", shadowAlpha=1, shadowBlur=0,
                box=False, boxColor="#000000", boxAlpha=1, boxPad=0.02, boxRadius=0,
                align=str(signature.get("align") or "left"),
                color="#000000", radius=0, opacity=float(signature.get("opacity", 0.3)),
            )],
        })

    # Все текстовые дорожки — строго ВЫШЕ всех дорожек перекрытия (Заливка/Ретушь/Размытие)
    overlay_base = {"solid": "Заливка", "retouch": "Ретушь", "blur": "Размытие"}.get(cover_mode, "")
    for lane_idx in range(len(lanes) - 1, -1, -1):
        _, _, l_texts = lanes[lane_idx]
        tracks.append({"id": _uid(), "kind": "video", "level": 1, "name": _lane_name("Текст", lane_idx), "clips": l_texts})
    if overlay_base:
        for lane_idx in range(len(lanes) - 1, -1, -1):
            _, l_fills, _ = lanes[lane_idx]
            if l_fills:
                tracks.append({"id": _uid(), "kind": "video", "level": 1, "name": _lane_name(overlay_base, lane_idx), "clips": l_fills})

    group_id = _uid()
    src_str = str(source)
    tracks += [
        {
            "id": _uid(), "kind": "video", "level": 1, "name": "",
            "clips": [_base_clip(
                source=src_str, name=source.name, kind="video",
                start=0.0, duration=dur, sourceDuration=dur,
                hasAudio=has_audio, ratio=W / H, groupId=group_id, color="#000000",
            )],
        },
        {
            "id": _uid(), "kind": "audio", "level": 1, "name": "",
            "clips": [_base_clip(
                source=src_str, name=source.name, kind="audio",
                start=0.0, duration=dur, sourceDuration=dur,
                hasAudio=True, muted=False, ratio=W / H, groupId=group_id,
                color="#000000", speed=1, pan=0,
            )] if has_audio else [],
        },
    ]

    turned = H > W
    short = min(W, H)
    shapes = {16 / 9: "16:9", 4 / 3: "4:3", 3 / 2: "3:2", 1.0: "1:1"}
    ratio = max(W, H) / short
    named = next((v for r, v in shapes.items() if abs(r - ratio) < 0.01), None)

    project = {
        "format": "sigame-helper-compose",
        "version": 1,
        "width": W,
        "height": H,
        "fps": round(fps, 3),
        "quality": short,
        "shape": named or "16:9",
        "turned": turned,
        "custom": named is None,
        "tracks": tracks,
        "renderIn": None,
        "renderOut": None,
        "masterVolume": 1,
        "loudnorm": False,
    }
    ComposeProject.model_validate(project)
    return {
        "project": project,
        "fontPx": font_px,
        "lanes": len(lanes),
        "bridgedGaps": bridged,
    }


# --- кэш и запуск сканирования через очередь задач --------------------------

def map_scan_to_pieces(
    pieces: list[Any],
    scans: dict[str, dict[str, Any]],
    *,
    ignore_watermarks: bool = True,
) -> tuple[list[dict[str, Any]], int]:
    """Переводит события OCR исходников во время таймлайна монтажа по списку ``pieces``."""
    events: list[dict[str, Any]] = []
    watermarks = 0
    for piece in pieces:
        source = getattr(piece, "source", None) if not isinstance(piece, dict) else piece["source"]
        begin = float(getattr(piece, "begin", 0.0) if not isinstance(piece, dict) else piece["begin"])
        end = float(getattr(piece, "end", 0.0) if not isinstance(piece, dict) else piece["end"])
        start = float(getattr(piece, "start", 0.0) if not isinstance(piece, dict) else piece["start"])
        speed = float((getattr(piece, "speed", 1.0) if not isinstance(piece, dict) else piece.get("speed")) or 1.0)
        clip_id = str(getattr(piece, "clip_id", "") if not isinstance(piece, dict) else piece.get("clip_id", ""))
        scan = scans[str(source)]
        info = scan.get("info") or {}
        src_w = int(info.get("W") or 1920)
        src_h = int(info.get("H") or 1080)
        for ev in scan.get("events", []):
            if ev["end"] <= begin + 0.05 or ev["start"] >= end - 0.05:
                continue
            s0 = max(ev["start"], begin)
            s1 = min(ev["end"], end)
            tl_start = round(start + (s0 - begin) / speed, 3)
            tl_end = round(start + (s1 - begin) / speed, 3)
            if tl_end <= tl_start:
                continue
            is_wm = bool(ev.get("watermark"))
            if is_wm:
                watermarks += 1
                if ignore_watermarks:
                    continue
            events.append({
                "start": tl_start,
                "end": tl_end,
                "text": str(ev.get("text") or ""),
                "box": [int(v) for v in (ev.get("box") or [0, 0, src_w, src_h])],
                "lines": int(ev.get("lines") or 1),
                "score": float(ev.get("score") or 0.0),
                "watermark": is_wm,
                "watermarkReason": str(ev.get("watermarkReason") or ""),
                "srcWidth": src_w,
                "srcHeight": src_h,
                "clipId": clip_id,
            })
    events.sort(key=lambda item: (item["start"], item["box"][1]))
    return events, watermarks


def _cache_file(
    source: Path,
    language: str,
    sample_fps: float,
    region: list[float] | None,
    min_score: float,
    refine: bool,
) -> Path:
    stat = source.stat()
    key = json.dumps([
        "ocr12", str(source.resolve()), stat.st_size, stat.st_mtime_ns,
        language, round(float(sample_fps), 3),
        *[(str(p), p.stat().st_mtime_ns) for p in local_files(config.load().ocr_models, language)],
        [round(float(v), 4) for v in region] if region else None,
        round(float(min_score), 3), bool(refine),
    ], ensure_ascii=False)
    return cache_dir() / f"{hashlib.sha1(key.encode()).hexdigest()}.json"


def _probe_summary(info: MediaInfo) -> dict[str, Any]:
    vs = next((s for s in info.streams if s.kind == "video"), None)
    if vs is None or not vs.width or not vs.height:
        raise RuntimeError("В файле нет видеодорожки")
    return {
        "W": int(vs.width),
        "H": int(vs.height),
        "fps": float(vs.fps or 30.0),
        "duration": float(info.duration or 0.0),
        "audio": any(s.kind == "audio" for s in info.streams),
    }


async def run_scan(
    ctx: Any,
    source: Path,
    options: dict[str, Any],
    cache_target: Path,
    waiting: asyncio.Future,
) -> dict[str, Any]:
    """Выполняет установку (при необходимости) и OCR-сканирование внутри задачи очереди."""
    try:
        lang = str(options.get("language") or "ru")
        if lang not in _VALID_LANGS:
            lang = "ru"
        auto_install = bool(options.get("auto_install", True))
        sample_fps = float(options.get("sample_fps", 4.0))
        region = options.get("region")
        min_score = float(options.get("min_score", 0.55))
        refine = bool(options.get("refine", True))

        external = local_files(config.load().ocr_models, lang)
        base_progress = 0.0
        if not ready():
            if not auto_install:
                raise RuntimeError("OCR не установлен: установите его перед сканированием")

            async def _inst_report(v: float, msg: str) -> None:
                ctx.progress(0.35 * v, msg)

            install_langs = ["ru", lang] if lang != "ru" else ["ru"]
            await install(_inst_report, install_langs, ctx=ctx)
            base_progress = 0.35

        info = await probe(source)
        summary = _probe_summary(info)

        cache_dir().mkdir(parents=True, exist_ok=True)
        raw_out = cache_target.with_suffix(".raw.json")
        args = [
            _python_exe(), "-X", "utf8", str(_worker_script()),
            "--packages", str(packages_dir()),
            "--models", str(models_dir()),
            *(["--external", *map(str, external)] if external else []),
            "--ffmpeg", binaries.ffmpeg(),
            "--source", str(source),
            "--out", str(raw_out),
            "--lang", lang,
            "--width", str(summary["W"]),
            "--height", str(summary["H"]),
            "--fps", f"{summary['fps']:.6f}",
            "--duration", f"{summary['duration']:.6f}",
            "--sample-fps", f"{sample_fps:.3f}",
            "--min-score", f"{min_score:.3f}",
        ]
        if region:
            args += ["--region", ",".join(str(float(v)) for v in region)]
        if refine:
            args.append("--refine")

        async def _scan_prog(line: str) -> None:
            try:
                payload = json.loads(line[len("ANVIL_OCR_PROGRESS "):])
                p = float(payload.get("progress", 0.0))
                msg = str(payload.get("message", "Распознаю текст..."))
                ctx.progress(base_progress + (1.0 - base_progress) * p, msg)
            except (ValueError, TypeError):
                pass

        device = str(options.get("device") or "auto").lower()
        want_cpu = device == "cpu"
        use_gpu_fallback = (not want_cpu) and (device != "gpu") and _has_directml()

        async with _lock:
            if want_cpu:
                await _run_sub(
                    args + ["--cpu"],
                    ctx=ctx,
                    on_line=_scan_prog,
                    failure="Ошибка распознавания текста (CPU)",
                    stall_timeout=180.0,
                )
            elif use_gpu_fallback:
                try:
                    await _run_sub(
                        args,
                        ctx=ctx,
                        on_line=_scan_prog,
                        failure="Ошибка распознавания текста",
                        stall_timeout=45.0,
                    )
                except OcrStalledError:
                    raw_out.unlink(missing_ok=True)
                    log.warning(
                        "OCR на GPU не отвечал более 45 с — переключаем на CPU (%s)",
                        source.name,
                    )
                    ctx.progress(
                        base_progress + 0.01,
                        "Видеокарта занята — переходим на процессор (CPU)...",
                    )
                    await _run_sub(
                        args + ["--cpu"],
                        ctx=ctx,
                        on_line=_scan_prog,
                        failure="Ошибка распознавания текста (CPU)",
                        stall_timeout=180.0,
                    )
            else:
                await _run_sub(
                    args,
                    ctx=ctx,
                    on_line=_scan_prog,
                    failure="Ошибка распознавания текста",
                    stall_timeout=180.0,
                )

        try:
            raw_data = json.loads(raw_out.read_text("utf-8"))
        finally:
            raw_out.unlink(missing_ok=True)

        events = merge_frame_tracks(
            raw_data.get("keyframes", []),
            summary["fps"],
            summary["W"],
            summary["H"],
        )
        marked = detect_watermarks(events, summary["duration"], summary["W"], summary["H"])
        watermarks = [e for e in marked if e.get("watermark")]
        result = {
            "cached": False,
            "info": summary,
            "events": marked,
            "watermarks": watermarks,
        }
        tmp = cache_target.with_suffix(".part")
        tmp.write_text(json.dumps({**result, "cached": True}, ensure_ascii=False), encoding="utf-8")
        tmp.replace(cache_target)

        ctx.progress(1.0, f"Готово · найдено реплик: {len(marked) - len(watermarks)}")
        if not waiting.done():
            waiting.set_result(result)
        return result
    except BaseException as exc:
        if not waiting.done():
            waiting.set_exception(
                exc if isinstance(exc, Exception) else RuntimeError("Сканирование текста остановлено")
            )
        raise
    finally:
        if _running.get(cache_target) is waiting:
            _running.pop(cache_target, None)
            _running_jobs.pop(cache_target, None)


async def start_scan(
    source: Path,
    options: dict[str, Any],
    *,
    force: bool = False,
) -> tuple[dict[str, Any] | None, Any, asyncio.Future | None]:
    """Возвращает (cached_result, job, waiting_future) для /api/compose/ocr/scan."""
    lang = str(options.get("language") or "ru")
    if lang not in _VALID_LANGS:
        lang = "ru"
    sample_fps = float(options.get("sample_fps", 4.0))
    region = options.get("region")
    min_score = float(options.get("min_score", 0.55))
    refine = bool(options.get("refine", True))

    target = _cache_file(source, lang, sample_fps, region, min_score, refine)
    if not force and target.is_file():
        try:
            data = json.loads(target.read_text("utf-8"))
            data["cached"] = True
            return data, None, None
        except (OSError, ValueError):
            pass

    from . import pipeline

    waiting = _running.get(target)
    if waiting is None:
        waiting = asyncio.get_running_loop().create_future()
        _running[target] = waiting
        job = pipeline.submit_ocr_scan(source, options, target, waiting)
        _running_jobs[target] = job
    else:
        job = _running_jobs.get(target)
    return None, job, waiting
