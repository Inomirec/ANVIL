"""Offline inference in an existing Faster-Whisper or GigaAM environment."""
import json
import os
import sys
import wave
from pathlib import Path

os.environ["HF_HUB_OFFLINE"] = "1"
os.environ["TRANSFORMERS_OFFLINE"] = "1"
os.environ["HF_HUB_DISABLE_TELEMETRY"] = "1"


def recognize(kind, folder, audio, language):
    if kind == "whisper":
        compat = Path(sys.prefix) / "Lib/site-packages/cudnn8_compat/nvidia/cudnn/bin"
        if os.name == "nt" and compat.is_dir():
            dll_dir = os.add_dll_directory(str(compat))
            os.environ["PATH"] = str(compat) + os.pathsep + os.environ["PATH"]
        from faster_whisper import WhisperModel

        model = WhisperModel(folder, device="auto", compute_type="default", local_files_only=True)
        segments, _ = model.transcribe(audio, language=None if language == "auto" else language,
                                       word_timestamps=True, beam_size=3)
        for seg in segments:
            for word in seg.words or []:
                yield word.word, word.start, word.end
    else:
        import torch
        from transformers import AutoModel

        device = "cuda" if torch.cuda.is_available() else "cpu"
        model = AutoModel.from_pretrained(folder, local_files_only=True, trust_remote_code=True).to(device).eval()
        with torch.inference_mode():
            result = model.transcribe_longform(audio, word_timestamps=True)
            for word in result["e2e"].words:
                yield word.text, word.start, word.end


if __name__ == "__main__":
    kind, folder, audio, language, output = sys.argv[1:]
    with wave.open(audio) as stream:
        duration = stream.getnframes() / stream.getframerate()
    words = []
    progress = 0
    for token, start, end in recognize(kind, folder, audio, language):
        if not token.strip():
            continue
        words.append({"word": token.strip(), "start": float(start), "end": float(end)})
        value = int(end * 100 / max(duration, 0.01))
        if value > progress:
            print(f"progress = {value}%", file=sys.stderr, flush=True)
            progress = value
    Path(output).write_text(json.dumps(words, ensure_ascii=False), encoding="utf-8")
