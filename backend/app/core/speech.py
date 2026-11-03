"""Распознавание речи внешним Whisper — по желанию человека.

Программа не носит нейросеть с собой: она подключает Faster-Whisper-XXL
(отдельная программа, `faster-whisper-xxl.exe`, рядом с ней папка `_models`
с моделями), если он есть на компьютере. Нашёлся сам (его ставит Subtitle
Edit) или указан в настройках — у надписей появляется «Время по речи».

Звук ролика расшифровывается целиком один раз и кладётся в кэш по файлу и
модели: сдвинули надпись или поправили слово — заново сопоставляется готовый
текст, это мгновенно. Сопоставление слов надписи со словами речи — `align`.
"""

from __future__ import annotations

import asyncio
import difflib
import hashlib
import json
import logging
import os
import re
import shutil
import tempfile
from pathlib import Path
from typing import Any

from .. import config, paths
from . import binaries

log = logging.getLogger(__name__)

#: Где Faster-Whisper-XXL лежит у тех, кто ставил его через Subtitle Edit.
_KNOWN = (
    Path(os.environ.get("APPDATA", "")) / "Subtitle Edit" / "SpeechToText"
    / "Purfview-Faster-Whisper-XXL" / "faster-whisper-xxl.exe",
)

#: Как запускать на этом компьютере, по порядку проб. Видеокарты новее
#: сборки XXL (RTX 50) падают на обычном режиме с «CUBLAS_STATUS_NOT_SUPPORTED»,
#: а в float32 работают; без видеокарты остаётся процессор.
_MODES = ("", "float32", "cpu")

#: Приметы того, что не сладилось с видеокартой, — тогда пробуем следующий режим.
_GPU_TROUBLE = ("cublas", "cudnn", "cuda", "ctranslate2", "out of memory")

#: Одна расшифровка за раз: две модели сразу не влезут в память видеокарты.
_lock = asyncio.Lock()


def engine() -> Path | None:
    """Faster-Whisper-XXL: указанный в настройках или найденный сам."""
    chosen = config.load().speech.engine
    for candidate in ((Path(chosen),) if chosen else ()) + _KNOWN:
        if candidate.is_file():
            return candidate
    return None


def models(exe: Path | None = None) -> list[str]:
    """Модели рядом с программой: имена папок `faster-whisper-<имя>` в `_models`."""
    exe = exe or engine()
    if exe is None:
        return []
    folder = exe.parent / "_models"
    if not folder.is_dir():
        return []
    found = [
        item.name.removeprefix("faster-whisper-")
        for item in folder.iterdir()
        if item.is_dir() and (item / "model.bin").is_file()
    ]
    return sorted(found, key=_preference)


def _preference(name: str) -> tuple[int, str]:
    """Сначала turbo (быстрая и почти не хуже), потом самые крупные."""
    order = ("large-v3-turbo", "large-v3", "large-v2", "large", "medium", "small", "base", "tiny")
    for rank, prefix in enumerate(order):
        if name.startswith(prefix):
            return rank, name
    return len(order), name


def model() -> str | None:
    """Модель из настроек, если она есть, иначе первая подходящая."""
    have = models()
    chosen = config.load().speech.model
    if chosen in have:
        return chosen
    return have[0] if have else None


def status() -> dict[str, Any]:
    exe = engine()
    return {
        "engine": str(exe) if exe else None,
        "models": models(exe),
        "model": model(),
    }


def _cache_file(source: Path, name: str, language: str) -> Path:
    stat = source.stat()
    stamp = json.dumps(["v1", str(source.resolve()), stat.st_size, stat.st_mtime_ns, name, language])
    folder = paths.data_dir() / "speech"
    folder.mkdir(parents=True, exist_ok=True)
    return folder / f"{hashlib.sha1(stamp.encode('utf-8')).hexdigest()[:20]}.json"


async def words(source: str, language: str = "") -> list[dict[str, Any]]:
    """Слова речи файла со временем: ``[{"word", "start", "end"}]`` в секундах файла."""
    exe = engine()
    name = model()
    if exe is None or name is None:
        raise RuntimeError("Whisper не подключён: укажите его в настройках, в разделе «Распознавание речи».")
    path = Path(source)
    if not path.is_file():
        raise RuntimeError(f"Файл не найден: {source}")
    cached = _cache_file(path, name, language)
    if cached.exists():
        return json.loads(cached.read_text("utf-8"))
    async with _lock:
        if cached.exists():
            return json.loads(cached.read_text("utf-8"))
        result = await _transcribe(exe, name, path, language)
        cached.write_text(json.dumps(result, ensure_ascii=False), "utf-8")
        return result


async def _transcribe(exe: Path, name: str, source: Path, language: str) -> list[dict[str, Any]]:
    folder = Path(tempfile.mkdtemp(prefix="anvil-speech-"))
    try:
        # Звук отдельным файлом: у ролика может быть несколько дорожек и имя,
        # которое чужая программа прочтёт не так. Берём первую дорожку.
        sound = folder / "sound.wav"
        await _run([
            binaries.ffmpeg(), "-hide_banner", "-loglevel", "error", "-y", "-i", str(source),
            "-map", "0:a:0", "-ac", "1", "-ar", "16000", str(sound),
        ])
        settings = config.load()
        remembered = settings.speech.mode
        modes = ([remembered] if remembered in _MODES else []) + [m for m in _MODES if m != remembered]
        failure = ""
        for mode in modes:
            args = [
                str(exe), str(sound), "-m", name, "--word_timestamps", "True",
                "-f", "json", "-o", str(folder), "--beep_off",
                # Пачками: вчетверо быстрее (5 минут речи — 14 с вместо 53),
                # а время слов то же — у 90% слов расхождение до 0.03 с.
                "--batched",
            ]
            if language:
                args += ["-l", language]
            if mode == "cpu":
                args += ["-d", "cpu"]
            elif mode:
                args += ["-ct", mode]
            code, output = await _run(args, check=False)
            result = folder / "sound.json"
            if code == 0 and result.exists():
                if mode != remembered:
                    settings = config.load()
                    settings.speech.mode = mode
                    config.save(settings)
                return _read(result)
            failure = output
            log.warning("Whisper (%s) не справился: %s", mode or "обычный", output[-500:])
            if not any(mark in output.lower() for mark in _GPU_TROUBLE):
                break
        lines = [line for line in failure.strip().splitlines() if line.strip()]
        raise RuntimeError("Whisper не справился: " + (lines[-1] if lines else "неизвестная ошибка"))
    finally:
        shutil.rmtree(folder, ignore_errors=True)


async def _run(args: list[str], check: bool = True) -> tuple[int, str]:
    process = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.PIPE,
        stderr=asyncio.subprocess.STDOUT,
        creationflags=binaries.CREATE_NO_WINDOW,
        env=binaries.subprocess_env(),
    )
    out, _ = await process.communicate()
    text = out.decode("utf-8", "replace")
    if check and process.returncode != 0:
        lines = [line for line in text.strip().splitlines() if line.strip()]
        raise RuntimeError(lines[-1] if lines else "ffmpeg не смог достать звук")
    return process.returncode or 0, text


def _read(path: Path) -> list[dict[str, Any]]:
    data = json.loads(path.read_text("utf-8"))
    found = []
    for segment in data.get("segments", []):
        for item in segment.get("words") or []:
            text = str(item.get("word", "")).strip()
            if text:
                found.append({"word": text, "start": float(item["start"]), "end": float(item["end"])})
    return found


_WORD = re.compile(r"\S+")

#: Сколько секунд в среднем звучит буква — для слов, которых нет в речи по краям.
_PER_LETTER = 0.07


def _norm(text: str) -> str:
    """Слово для сравнения: без регистра, знаков и с «е» вместо «ё»."""
    return "".join(ch for ch in text.lower().replace("ё", "е") if ch.isalnum())


def caption_words(text: str) -> list[tuple[int, int]]:
    """Слова надписи номерами знаков — как `wordByWord` в окне: знаки без букв не слова."""
    return [
        (found.start(), found.end())
        for found in _WORD.finditer(text)
        if any(ch.isalnum() for ch in found.group())
    ]


def align(text: str, spoken: list[dict[str, Any]], begin: float, end: float) -> list[tuple[int, int, float]] | None:
    """Когда звучит каждое слово надписи — секунды файла.

    Берём слова речи около надписи (с запасом по краям), ищем общие слова
    надписи и речи по порядку (`SequenceMatcher`), а слова, которых в речи не
    нашлось (опечатка, другое написание), получают время между соседями
    по числу букв. Ничего не совпало — ``None``: надпись не про эту речь.
    """
    marks = caption_words(text)
    if not marks:
        return []
    near = [item for item in spoken if item["end"] > begin - 1.5 and item["start"] < end + 1.5]
    mine = [_norm(text[a:b]) for a, b in marks]
    theirs = [_norm(item["word"]) for item in near]
    matcher = difflib.SequenceMatcher(None, mine, theirs, autojunk=False)
    times: list[float | None] = [None] * len(marks)
    for block in matcher.get_matching_blocks():
        for step in range(block.size):
            times[block.a + step] = near[block.b + step]["start"]
    if all(moment is None for moment in times):
        return None
    # Пропуски — по буквам: между найденными соседями делим их промежуток,
    # до первого и после последнего — по обычной скорости речи.
    size = [b - a for a, b in marks]
    known = [index for index, moment in enumerate(times) if moment is not None]
    first, last = known[0], known[-1]
    for index in range(first - 1, -1, -1):
        times[index] = max(begin, times[index + 1] - size[index] * _PER_LETTER)  # type: ignore[operator]
    for index in range(last + 1, len(marks)):
        times[index] = min(end, times[index - 1] + size[index - 1] * _PER_LETTER)  # type: ignore[operator]
    for left, right in zip(known, known[1:]):
        if right - left < 2:
            continue
        span = times[right] - times[left]  # type: ignore[operator]
        letters = sum(size[left:right])
        passed = size[left]
        for index in range(left + 1, right):
            times[index] = times[left] + span * passed / max(1, letters)  # type: ignore[operator]
            passed += size[index]
    return [(a, b, float(moment)) for (a, b), moment in zip(marks, times)]  # type: ignore[arg-type]

