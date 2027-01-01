"""Проверки путей без загрузки моделей и запуска нейросетей."""

import asyncio
import sys
from pathlib import Path

import pytest
from fastapi import HTTPException

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "backend"))
from app import config
from app.core import ocr, speech
from app.routers import compose, settings


@pytest.fixture(autouse=True)
def isolated(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "_cache", None)
    monkeypatch.setattr(config, "ensure_dirs", lambda: None)
    monkeypatch.setattr(config, "config_file", lambda: tmp_path / "settings.json")
    monkeypatch.setattr(speech, "root", lambda: tmp_path / "whisper")
    monkeypatch.setattr(speech, "backend_ready", lambda item: True)
    monkeypatch.setattr(ocr, "cache_dir", lambda: tmp_path)


def bind(key, path):
    settings.bind_local_model(settings.LocalModel(id=key, path=str(path)))
    config._cache = None


@pytest.mark.parametrize("item", speech.MODELS, ids=lambda item: item.id)
def test_missing_speech(tmp_path, item):
    path = tmp_path if item.backend == "gigaam" else tmp_path / item.file
    files = speech.model_files(item, str(path))
    for file in files:
        file.touch()
    bind(item.id, path)
    assert speech.model() == item
    assert speech.local_path(item) == str(path)
    files[-1].rename(tmp_path / "moved")
    assert speech.ready()
    with pytest.raises(HTTPException) as error:
        asyncio.run(compose._transcript("clip.mp4"))
    assert error.value.detail == "файл(ы) модели транскрибирования не найдены"


def test_ocr_cache_and_unlink(tmp_path):
    detector = tmp_path / "PP-OCRv6_det_small.onnx"
    rec = tmp_path / "eslav_PP-OCRv5_rec_mobile.onnx"
    clip = tmp_path / "clip.mp4"
    for file in (detector, rec, clip):
        file.touch()
    bind("ocr", tmp_path)
    assert config.load().ocr_models == str(tmp_path)
    cached = ocr._cache_file(clip, "ru", 4, None, 0.55, True)
    cached.write_text("{}")
    rec.unlink()
    with pytest.raises(HTTPException) as error:
        asyncio.run(compose._start_ocr(clip, {}))
    assert error.value.detail == "файл(ы) модели распознавания текста в кадре не найдены"
    bind("ocr", "")
    assert detector.exists() and not config.load().ocr_models


def test_bad_path_keeps_binding(tmp_path):
    file = tmp_path / "original.bin"
    file.touch()
    bind("turbo", file)
    with pytest.raises(HTTPException):
        bind("turbo", tmp_path / "missing.bin")
    assert config.load().speech.local_paths["turbo"] == str(file)
    bind("turbo", "")
    assert file.exists()


def test_tiny_language_defaults_and_files():
    item = next(m for m in speech.MODELS if m.id == "tinyasr")
    assert set(speech.tiny_selection()) == {"en", "ru"}
    config.update({"speech": {"model": item.id, "tiny_languages": ["en", "uk", "de", "fr", "ru"]}})
    assert speech.tiny_weights(item, "auto")[0] == "ru"
    assert speech.tiny_weights(item, "uk")[1] == speech.tiny_weights(item, "en")[1]
    assert speech.tiny_weights(item, "de")[1] == speech.tiny_weights(item, "fr")[1]
    assert speech.tiny_weights(item, "de")[1].name == "fr-de.tzf.gz"


def test_tiny_shared_download_and_missing_file(tmp_path, monkeypatch):
    folder = speech.root() / "tinyasr"
    folder.mkdir(parents=True)
    for name in speech.TINY_RUNTIME:
        (folder / Path(name).name).touch()
    monkeypatch.setattr(speech, "TINY_RUNTIME", {})
    monkeypatch.setattr(speech.binaries, "require", lambda tool: tool)
    monkeypatch.setattr(speech, "valid_pack", lambda path, blob: path.is_file())
    downloads = []

    def download(url, target, progress, digest):
        downloads.append(url.rsplit("/", 1)[1])
        target.touch()

    monkeypatch.setattr(speech, "_download", download)
    config.update({"speech": {"model": "tinyasr"}})
    asyncio.run(speech.install("model", "tinyasr", lambda *_: None, ["en", "ru", "uk", "de", "fr"]))
    assert downloads == ["en-ru-uk.tzf.gz", "fr-de.tzf.gz"]
    (folder / "fr-de.tzf.gz").unlink()
    with pytest.raises(RuntimeError, match="не найдены"):
        speech.model(language="de")
    assert speech.model(language="en").id == "tinyasr"
    asyncio.run(speech.install("model", "tinyasr", lambda *_: None, ["ru"]))
    assert speech.tiny_selection() == ["ru"]
    assert len(downloads) == 2


def test_tiny_failed_download_keeps_selection(monkeypatch):
    monkeypatch.setattr(speech, "TINY_RUNTIME", {})
    monkeypatch.setattr(speech.binaries, "require", lambda tool: tool)
    monkeypatch.setattr(speech, "_download", lambda url, target, *_: target.write_bytes(b"bad"))
    with pytest.raises(RuntimeError, match="проверки"):
        asyncio.run(speech.install("model", "tinyasr", lambda *_: None, ["de"]))
    assert set(speech.tiny_selection()) == {"en", "ru"}
    assert not list((speech.root() / "tinyasr").iterdir())


def test_manual_comparison_offsets_and_empty_candidate():
    piece = compose.SpeechPiece(source="test.wav", begin=5, end=12, start=20, speed=2)
    request = compose.CompareSpeech(pieces=[piece], words=True, language="ru",
                                    models=["tinyasr", "large-v3", "gigaam-v4"])
    primary = [{"word": "куски", "start": 6, "end": 7},
               {"word": "моделям", "start": 8, "end": 9}]
    other = [{"word": "к", "start": 6, "end": 6.1},
             {"word": "узко", "start": 6.1, "end": 7},
             {"word": "моделям", "start": 8.1, "end": 9}]
    rows = compose._comparison_rows(piece, [("TinyASR", primary), ("Whisper", other),
                                              ("GigaAM", [])], request)
    assert [r["start"] for r in rows] == [20.5, 21.5]
    assert [o["text"] for o in rows[0]["options"]] == ["куски", "к узко", ""]
    assert rows[0]["begin"] == 6 and rows[0]["until"] == 7
    assert rows[1]["text"] == "моделям"


def test_comparison_rejects_two_versions_of_same_engine():
    request = compose.CompareSpeech(pieces=[], language="ru", models=["turbo", "large-v3"])
    with pytest.raises(HTTPException) as exc:
        asyncio.run(compose.compare_speech(request))
    assert exc.value.status_code == 422


def test_boundary_drift_does_not_move_words_between_candidates():
    piece = compose.SpeechPiece(source="test.wav", begin=5, end=13, start=0.08)
    request = compose.CompareSpeech(pieces=[piece], words=True, language="ru",
                                    models=["tinyasr", "large-v3", "gigaam-v4"])

    def words(items):
        return [dict(word=text, start=start, end=end) for text, start, end in items]

    primary = words([("FL,", 8.64, 8.84), ("они", 9.12, 9.16), ("хороши", 9.44, 9.76)])
    early = words([("FL,", 8.5, 8.72), ("они", 8.92, 9.22), ("хороши", 9.22, 9.72)])
    late = words([("FL", 8.72, 8.96), ("—", 9.24, 9.28), ("они", 9.32, 9.36),
                  ("хороши", 9.52, 9.72)])
    results = [("TinyASR", primary), ("Whisper", early), ("GigaAM", late)]
    rows = compose._comparison_rows(piece, results, request)
    assert rows[0]["until"] == rows[1]["begin"]
    for row, expected in zip(rows, ["fl", "они", "хороши"]):
        assert [speech._norm(o["text"]) for o in row["options"]] == [expected] * 3


def test_pause_uses_sustained_quiet_and_keeps_continuous_speech():
    levels = [1000] * 200
    levels[100] = 0
    assert compose._pause(levels, 1, 0.16) == 1
    levels[90:95] = [5] * 5
    assert 0.91 <= compose._pause(levels, 1, 0.16) <= 0.93


def test_quieter_pause_after_short_word_must_not_steal_onset():
    levels = [12000] * 4200
    levels[3880:3883] = [400] * 3
    levels[3898:3905] = [0] * 7
    assert compose._pause(levels, 38.84, 0.25) == 38.81
    # Without a preceding pause keep the original word timestamp.
    assert compose._pause(levels, 38.84, 0.02) == 38.84
