"""Внешний процесс распознавания речи моделью GigaAM v4 через `onnx-asr`.

Запускается из `core/speech.py` с изолированными пакетами из `bin/whisper/gigaam/packages`,
чтобы не тащить зависимости в основное окружение. Пишет результат JSON с полями
`{"words": [...], "segments": [...]}` в точности в том формате, которого ждёт `speech.py`.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import wave
from pathlib import Path
from typing import Any, Iterable


def segments_to_transcript(segments: Iterable[Any]) -> dict[str, Any]:
    """Преобразует сегменты `onnx-asr` с относительными таймстемпами в `words` и `segments`."""
    words: list[dict[str, Any]] = []
    out_segments: list[dict[str, Any]] = []

    for seg in segments:
        text = str(getattr(seg, "text", "") or "").strip()
        if not text:
            continue
        seg_start = max(0.0, float(getattr(seg, "start", 0.0) or 0.0))
        seg_end = max(seg_start, float(getattr(seg, "end", seg_start) or seg_start))
        out_segments.append({
            "start": round(seg_start, 3),
            "end": round(seg_end, 3),
            "text": text,
        })

        tokens = getattr(seg, "tokens", None) or []
        timestamps = getattr(seg, "timestamps", None) or []
        seg_words: list[dict[str, Any]] = []

        if tokens and len(tokens) == len(timestamps):
            for raw_tok, rel_t in zip(tokens, timestamps):
                piece = str(raw_tok or "")
                clean = piece.strip()
                if not clean:
                    continue
                abs_t = min(seg_end, max(seg_start, seg_start + float(rel_t or 0.0)))
                if piece.startswith(" ") or not seg_words:
                    seg_words.append({"word": clean, "start": abs_t, "end": seg_end})
                else:
                    seg_words[-1]["word"] += clean

        if not seg_words:
            parts = text.split()
            span = max(0.01 * len(parts), seg_end - seg_start)
            step = span / max(1, len(parts))
            for idx, part in enumerate(parts):
                w_start = seg_start + idx * step
                w_end = seg_start + (idx + 1) * step if idx + 1 < len(parts) else seg_end
                seg_words.append({"word": part, "start": w_start, "end": max(w_start, w_end)})
        else:
            for idx, item in enumerate(seg_words):
                if idx + 1 < len(seg_words):
                    item["end"] = max(item["start"], seg_words[idx + 1]["start"])
                else:
                    item["end"] = max(item["start"], seg_end)

        words.extend(seg_words)

    for before, after in zip(words, words[1:]):
        after["start"] = max(after["start"], before["start"])
        after["end"] = max(after["end"], after["start"])

    for item in words:
        item["start"] = round(float(item["start"]), 3)
        item["end"] = round(float(item["end"]), 3)

    return {"words": words, "segments": out_segments}


def _wav_duration(audio_path: Path) -> float:
    with wave.open(str(audio_path), "rb") as handle:
        rate = handle.getframerate() or 16000
        return handle.getnframes() / float(rate)


def _run(args: argparse.Namespace) -> None:
    os.environ["HF_HUB_DISABLE_XET"] = "1"
    os.environ["HF_HUB_ENABLE_HF_TRANSFER"] = "0"
    sys.path.insert(0, str(Path(args.packages).resolve()))

    import onnx_asr

    audio = Path(args.audio)
    total_sec = max(0.1, _wav_duration(audio))
    quant = "int8" if args.quant == "int8" else None

    vad = onnx_asr.load_vad(
        "silero",
        path=str(Path(args.vad_dir).resolve()),
        providers=["CPUExecutionProvider"],
    )
    model = onnx_asr.load_model(
        "gigaam-v4-e2e-rnnt",
        path=str(Path(args.model_dir).resolve()),
        quantization=quant,
        providers=["CPUExecutionProvider"],
    ).with_vad(vad).with_timestamps()

    collected: list[Any] = []
    print("ANVIL_GIGAAM_PROGRESS 0.0200", file=sys.stderr, flush=True)
    for seg in model.recognize(str(audio)):
        collected.append(seg)
        seg_end = float(getattr(seg, "end", 0.0) or 0.0)
        frac = max(0.02, min(0.98, seg_end / total_sec))
        print(f"ANVIL_GIGAAM_PROGRESS {frac:.4f}", file=sys.stderr, flush=True)

    transcript = segments_to_transcript(collected)
    # Silero VAD и RNNT-метки слегка запаздывают относительно начала звучания
    # речи (примерно 1–2 кадра): сдвигаем начало слова чуть раньше, не залезая
    # на предыдущее.
    prev_end = 0.0
    for item in transcript["words"]:
        shifted = round(max(prev_end, item["start"] - 0.05), 3)
        item["start"] = shifted
        item["end"] = round(max(item["end"], shifted), 3)
        prev_end = item["end"]
    Path(args.output).write_text(json.dumps(transcript, ensure_ascii=False), encoding="utf-8")
    print("ANVIL_GIGAAM_PROGRESS 1.0000", file=sys.stderr, flush=True)


def main() -> int:
    parser = argparse.ArgumentParser(description="ANVIL GigaAM v4 ASR worker")
    parser.add_argument("--packages", required=True)
    parser.add_argument("--model-dir", required=True)
    parser.add_argument("--vad-dir", required=True)
    parser.add_argument("--quant", default="int8", choices=["int8", "fp32"])
    parser.add_argument("--audio", required=True)
    parser.add_argument("--output", required=True)
    args = parser.parse_args()
    _run(args)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
