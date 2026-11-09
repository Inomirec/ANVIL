"""Разбор звука для монтажа: где паузы и насколько сдвинуты две записи.

Кнопок в окне у этого нет — им пользуется нейросеть, которая собирает
монтаж по инструкции `ДЛЯ-НЕЙРОСЕТИ.md`: режет запись по паузам и сводит
камеру с отдельным микрофоном.
"""

from __future__ import annotations

import asyncio
import math
import re
from array import array
from pathlib import Path

from . import binaries

_SILENCE_START = re.compile(r"silence_start:\s*(-?[\d.]+)")
_SILENCE_END = re.compile(r"silence_end:\s*(-?[\d.]+)")
_DURATION = re.compile(r"Duration:\s*(\d+):(\d+):([\d.]+)")

#: Огибающая для сведения — громкость кусками по 10 мс. Точнее не нужно:
#: кадр видео длится 17–40 мс, а считать сдвиг по самим отсчётам звука
#: в разы дольше.
_ENVELOPE_RATE = 100
#: Частота, с которой звук читается для огибающей: голосу и хлопкам её хватает.
_SAMPLE_RATE = 8000


async def _ffmpeg(args: list[str]) -> tuple[int, bytes, str]:
    process = await asyncio.create_subprocess_exec(
        binaries.ffmpeg(), "-hide_banner", "-nostdin", *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.PIPE,
        creationflags=binaries.BACKGROUND,
        env=binaries.subprocess_env(),
    )
    out, err = await process.communicate()
    return process.returncode or 0, out, err.decode("utf-8", "replace")


async def pauses(
    source: Path, *, noise_db: float = -35.0, min_silence: float = 0.4,
    pad: float = 0.12, track: int = 0, min_speech: float = 0.15,
) -> dict:
    """Паузы и куски речи записи.

    ``noise_db`` — что считать тишиной: тихая комната — ниже (-45), улица —
    выше (-30). ``pad`` — сколько тишины оставить у речи с обеих сторон:
    вырезанная впритык речь звучит рублено. Куски речи уже с этим запасом —
    их можно класть на таймлайн как есть. Звук короче ``min_speech`` между
    двумя паузами — щелчок или стук, а не слово: такие паузы сливаются.
    """
    code, _, err = await _ffmpeg([
        "-i", str(source), "-map", f"0:a:{track}",
        "-af", f"silencedetect=noise={noise_db}dB:d={min_silence}", "-f", "null", "-",
    ])
    if code != 0:
        tail = [line for line in err.strip().splitlines() if line.strip()][-1:]
        raise RuntimeError("Не удалось прочитать звук: " + (tail[0] if tail else "неизвестно"))
    found = _DURATION.search(err)
    total = (
        int(found.group(1)) * 3600 + int(found.group(2)) * 60 + float(found.group(3)) if found else 0.0
    )
    silences: list[dict] = []
    start: float | None = None
    for line in err.splitlines():
        if (hit := _SILENCE_START.search(line)) is not None:
            start = max(0.0, float(hit.group(1)))
        elif (hit := _SILENCE_END.search(line)) is not None and start is not None:
            silences.append({"start": round(start, 3), "end": round(float(hit.group(1)), 3)})
            start = None
    if start is not None:
        # Тишина до самого конца: ffmpeg не пишет её окончания.
        silences.append({"start": round(start, 3), "end": round(total, 3)})

    merged: list[dict] = []
    for gap in silences:
        if merged and gap["start"] - merged[-1]["end"] < min_speech:
            merged[-1]["end"] = gap["end"]
        else:
            merged.append(dict(gap))
    silences = merged

    speech: list[dict] = []
    cursor = 0.0
    for gap in silences:
        if gap["start"] > cursor:
            speech.append({"start": cursor, "end": gap["start"]})
        cursor = gap["end"]
    if total > cursor:
        speech.append({"start": cursor, "end": total})
    # Запас по краям, но не дальше середины соседней паузы: иначе соседние
    # куски налезали бы друг на друга.
    padded: list[dict] = []
    for index, item in enumerate(speech):
        before = speech[index - 1]["end"] if index else 0.0
        after = speech[index + 1]["start"] if index + 1 < len(speech) else total
        begin = max(item["start"] - pad, (before + item["start"]) / 2 if index else 0.0)
        end = min(item["end"] + pad, (item["end"] + after) / 2 if index + 1 < len(speech) else total)
        if end - begin > 0.05:
            padded.append({"start": round(begin, 3), "end": round(end, 3)})
    return {"duration": round(total, 3), "silences": silences, "speech": padded}


async def _envelope(source: Path, track: int, start: float, length: float) -> array:
    """Громкость звука кусками по 10 мс — отсчёты ``_ENVELOPE_RATE`` в секунду."""
    code, raw, err = await _ffmpeg([
        "-ss", f"{start:.3f}", "-t", f"{length:.3f}", "-i", str(source),
        "-map", f"0:a:{track}", "-ac", "1", "-ar", str(_SAMPLE_RATE), "-f", "s16le", "-",
    ])
    if code != 0 or not raw:
        tail = [line for line in err.strip().splitlines() if line.strip()][-1:]
        raise RuntimeError(f"Не удалось прочитать звук {source.name}: " + (tail[0] if tail else "в файле нет звука"))
    samples = array("h")
    samples.frombytes(raw[: len(raw) // 2 * 2])
    step = _SAMPLE_RATE // _ENVELOPE_RATE
    levels = array("d", (
        sum(abs(value) for value in samples[index:index + step]) / step
        for index in range(0, len(samples) - step + 1, step)
    ))
    # Сравниваем изменения громкости, а не саму громкость: у камеры и у
    # петлички уровень записи разный, а всплески — в одних и тех же местах.
    mean = sum(levels) / max(1, len(levels))
    return array("d", (value - mean for value in levels))


def _best_lag(reference: array, other: array, limit: int) -> tuple[int, float]:
    """Сдвиг (в отсчётах огибающей), при котором записи похожи сильнее всего,
    и насколько похожи (−1…1)."""
    best, best_score = 0, -2.0
    # Суммы квадратов нарастающим итогом: громкость любого куска — разностью,
    # без второго прохода по нему на каждый сдвиг.
    ref_squares = [0.0]
    for value in reference:
        ref_squares.append(ref_squares[-1] + value * value)
    other_squares = [0.0]
    for value in other:
        other_squares.append(other_squares[-1] + value * value)
    for lag in range(-limit, limit + 1):
        # lag > 0: в «другой» записи то же самое звучит позже на lag отсчётов.
        if lag >= 0:
            count = min(len(reference), len(other) - lag)
            if count <= 0:
                continue
            dot = sum(a * b for a, b in zip(reference[:count], other[lag:lag + count]))
            energy_ref = ref_squares[count]
            energy_other = other_squares[lag + count] - other_squares[lag]
        else:
            count = min(len(reference) + lag, len(other))
            if count <= 0:
                continue
            dot = sum(a * b for a, b in zip(reference[-lag:-lag + count], other[:count]))
            energy_ref = ref_squares[-lag + count] - ref_squares[-lag]
            energy_other = other_squares[count]
        score = dot / (math.sqrt(energy_ref * energy_other) or 1.0)
        if score > best_score:
            best, best_score = lag, score
    return best, best_score


async def offset(
    reference: Path, other: Path, *, max_offset: float = 20.0, window: float = 60.0,
    reference_track: int = 0, other_track: int = 0,
) -> dict:
    """Насколько вторая запись сдвинута относительно первой — по самому звуку.

    Положительное ``offset`` — во второй записи то же самое звучит позже на
    столько секунд: чтобы свести, её клип ставят на ``offset`` раньше (или
    берут из файла с ``sourceIn`` больше на ``offset``). ``score`` — насколько
    уверен ответ: ближе к 1 — звук один и тот же, ниже 0.3 — скорее нет, и
    сводить по нему не стоит.

    Сравниваются первые ``window`` секунд первой записи с куском второй, на
    ``max_offset`` длиннее в обе стороны.
    """
    ref = await _envelope(reference, reference_track, 0.0, window)
    oth = await _envelope(other, other_track, 0.0, window + max_offset)
    limit = int(max_offset * _ENVELOPE_RATE)
    lag, score = await asyncio.to_thread(_best_lag, ref, oth, limit)
    return {"offset": round(lag / _ENVELOPE_RATE, 3), "score": round(score, 3)}
