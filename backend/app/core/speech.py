"""Распознавание речи — whisper.cpp, который ставится по желанию.

Программа не носит нейросеть с собой: в настройках («Распознавание речи»)
человек ставит программу распознавания и нужные модели кнопками — они
скачиваются в папку программы (`bin\\whisper`), как ffmpeg и Deno. Список
моделей свой и проверенный: чужие файлы не того формата сюда не попадают.

Почему whisper.cpp, а не Faster-Whisper-XXL. Сборка для видеокарты NVIDIA
запускается на RTX 50 сразу (XXL 1.1.1 там падает в обычном режиме), а время
слов с DTW ровнее: сверено с началом голоса после пауз — DTW отстаёт на
0.14 с почти у всех слов (разброс 0.06…0.22), XXL — от −0.25 до +0.49.
Постоянное отставание вычитаем (`_DTW_LAG`).

Файл расшифровывается целиком один раз — обычной задачей очереди, с полосой
готовности — и кладётся в кэш по файлу, модели, языку и переводу: дальше
время слов, субтитры и поиск по нему мгновенны.
"""

from __future__ import annotations

import asyncio
import contextlib
import difflib
import hashlib
import json
import logging
import os
import re
import shutil
import sys
import tempfile
import zipfile
from dataclasses import dataclass
from pathlib import Path
from typing import Any, Awaitable, Callable

from .. import config, paths
from . import binaries

log = logging.getLogger(__name__)

#: Выпуск whisper.cpp, на котором всё проверено. Новый — только после проверки.
_RELEASE = "https://github.com/ggml-org/whisper.cpp/releases/download/b5454/"
_MODELS_URL = "https://huggingface.co/ggerganov/whisper.cpp/resolve/main/"


@dataclass(frozen=True)
class Engine:
    id: str
    label: str
    hint: str
    url: str
    size: int


@dataclass(frozen=True)
class Model:
    id: str
    label: str
    hint: str
    file: str
    size: int
    sha256: str
    #: Набор голов внимания для DTW — времени слов (`-dtw`).
    dtw: str
    backend: str = "whisper"
    quant: str | None = None


_GIGAAM_V4_URL = "https://huggingface.co/istupakov/gigaam-v4-onnx/resolve/main/"
_SILERO_URL = "https://huggingface.co/istupakov/silero-vad-onnx/resolve/main/"

_GIGAAM_FILES: dict[str, tuple[str, ...]] = {
    "gigaam-v4-int8": (
        "config.json",
        "v4_rnnt_e2e_vocab.txt",
        "v4_rnnt_e2e_decoder.int8.onnx",
        "v4_rnnt_e2e_joint.int8.onnx",
        "v4_rnnt_encoder.int8.onnx",
    ),
    "gigaam-v4": (
        "config.json",
        "v4_rnnt_e2e_vocab.txt",
        "v4_rnnt_e2e_decoder.onnx",
        "v4_rnnt_e2e_joint.onnx",
        "v4_rnnt_encoder.onnx",
    ),
}
_SILERO_FILES = ("config.json", "silero_vad.onnx")
_GIGAAM_RUNTIME_ESTIMATE = 118_000_000


ENGINES = (
    Engine(
        "cpu", "Для процессора", "Работает на любом компьютере. 5 минут речи — около двух с половиной минут.",
        _RELEASE + "whisper-bin-x64.zip", 8_928_640,
    ),
    Engine(
        "cuda", "Для видеокарты NVIDIA",
        "В разы быстрее: 5 минут речи — меньше минуты. Нужна видеокарта NVIDIA.",
        _RELEASE + "whisper-bin-win-cuda-12.4.0-x64.zip", 684_913_404,
    ),
)

TINY_BASE = "https://raw.githubusercontent.com/dkaraush/tinyasr/388ffb2eb7d3ba39d9c6b39272f2d6a47b1dc454/"
TINY_PACKS = json.loads(Path(__file__).with_name("tinyasr_languages.json").read_text("utf-8"))
TINY_LANGS = {code: (name, label) for name, pack in TINY_PACKS.items()
              for code, label in pack["languages"].items()}


def tiny_selection(codes: list[str] | None = None) -> list[str]:
    if codes is None:
        codes = config.load().speech.tiny_languages
    valid = list(dict.fromkeys(code for code in codes if code in TINY_LANGS))
    if "ru" in valid:
        valid.remove("ru")
        valid.insert(0, "ru")
    return valid or ["ru", "en"]


def tiny_weights(item: Model, language: str) -> tuple[str, Path]:
    enabled = tiny_selection()
    lang = language if language in enabled else enabled[0]
    name = TINY_LANGS[lang][0]
    path = local_path(item) if name == item.file else ""
    return lang, Path(path) if path else root() / "tinyasr" / name


def tiny_catalog() -> list[dict]:
    local = config.load().speech.local_paths.get("tinyasr")
    return [
        {"file": name, "size": pack["size"], "languages": pack["languages"],
         "installed": (Path(local) if local and name == TINY_LANGS["ru"][0]
                       else root() / "tinyasr" / name).is_file()}
        for name, pack in TINY_PACKS.items()
    ]


def valid_pack(path: Path, blob: str) -> bool:
    # Git blob ID из зафиксированной версии репозитория TinyASR.
    if not path.is_file():
        return False
    digest = hashlib.sha1(f"blob {path.stat().st_size}\0".encode())
    with path.open("rb") as stream:
        for chunk in iter(lambda: stream.read(1024 * 512), b""):
            digest.update(chunk)
    return digest.hexdigest() == blob


TINY_RUNTIME = {
    "web/tinyasr.wasm": "feaf674f85b66ff80243397f3c10f103d5eef92ffae277490601ea45af2eb0e7",
    "models/silero_vad.onnx.gz": "4f4fd094f7d05a852d037c5c190c91fd2c0b87047f4f788da63ad7322e7fbc13",
}

MODELS = (
    Model(
        "turbo-q5", "Whisper Large v3 Turbo (сжатая)",
        "Быстрая и лёгкая модель для всех языков: длинные фразы и английские названия.",
        "ggml-large-v3-turbo-q5_0.bin", 574_041_195,
        "394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2", "large.v3.turbo",
    ),
    Model(
        "turbo", "Whisper Large v3 Turbo (полная)",
        "Та же модель без сжатия: для всех языков, но весит почти втрое больше.",
        "ggml-large-v3-turbo.bin", 1_624_555_275,
        "1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69", "large.v3.turbo",
    ),
    Model(
        "large-v3", "Whisper Large v3",
        "Самая крупная и тяжёлая модель Whisper для всех языков.",
        "ggml-large-v3.bin", 3_095_033_483,
        "64d182b440b98d5203c4f9bd541544d84c605196c4f7b845dfa11fb23594d1e2", "large.v3",
    ),
    Model(
        "gigaam-v4-int8", "GigaAM v4 (сжатая · Сбер)",
        "Быстрая русская (+ англ.) модель на обычном процессоре: хорошо слышит тихие микрофоны и весит мало.",
        "gigaam-v4-e2e-rnnt", 249_500_000, "", "",
        backend="gigaam", quant="int8",
    ),
    Model(
        "gigaam-v4", "GigaAM v4 (полная · Сбер)",
        "Самая точная русская (+ англ.) модель Сбера на обычном процессоре: чуть точнее на редких терминах.",
        "gigaam-v4-e2e-rnnt", 947_000_000, "", "",
        backend="gigaam", quant=None,
    ),
    Model(
        "tinyasr", "TinyASR",
        "Компактная модель для процессора. Укажите язык речи перед запуском. Выберите языки в дополнительных настройках.",
        "en-ru-uk.tzf.gz", 33_400_935,
        "5215d4e6c90b9c119f1267862d83833ba5b6ea9c28c5df4ebefe4265e26f2f53", "", backend="tinyasr",
    ),
)

#: Языки, которые предлагаем. Whisper знает их больше; этот список — чтобы
#: выбирать, а не вспоминать коды.
LANGUAGES = (
    ("auto", "Автоматически"), ("ru", "Русский"), ("en", "Английский"), ("ja", "Японский"),
    ("uk", "Украинский"), ("de", "Немецкий"), ("fr", "Французский"), ("es", "Испанский"),
    ("it", "Итальянский"), ("ko", "Корейский"), ("zh", "Китайский"),
)

#: Подсказка о стиле текста на языке речи. Whisper пишет так, как начат
#: текст: без подсказки он то и дело выдаёт сплошной поток строчных слов
#: без точек и запятых (проверено: минута русской речи — ни одного знака), а
#: на знаках держится деление на фразы. С подсказкой — знаки и заглавные.
#: Без языка («Автоматически») подсказки нет: чужой язык в ней сбивал бы
#: определение языка.
_STYLE_PROMPTS = {
    "ru": "Привет. Это обычная речь, с запятыми и точками.",
    "en": "Hello. This is ordinary speech, with commas and periods.",
    "ja": "こんにちは。これは普通の話し言葉です、句読点もあります。",
    "uk": "Привіт. Це звичайна мова, з комами та крапками.",
    "de": "Hallo. Das ist ganz normale Sprache, mit Kommas und Punkten.",
    "fr": "Bonjour. Ceci est un discours ordinaire, avec des virgules et des points.",
    "es": "Hola. Esto es habla normal, con comas y puntos.",
    "it": "Ciao. Questo è un discorso normale, con virgole e punti.",
    "ko": "안녕하세요. 이것은 평범한 말입니다, 쉼표와 마침표가 있습니다.",
    "zh": "你好。这是普通的说话，有逗号和句号。",
}

#: На сколько DTW отстаёт от начала голоса (см. начало файла).
_DTW_LAG = 0.12

#: Одна расшифровка за раз: две модели сразу не влезут в память видеокарты.
_lock = asyncio.Lock()
_install_lock = asyncio.Lock()
#: Расшифровки, которые уже идут, по файлу кэша: второй запрос ждёт первую.
_running: dict[Path, asyncio.Future] = {}

Report = Callable[[float, str], Awaitable[None] | None]


def root() -> Path:
    return paths._project_root() / "bin" / "whisper"


def _program(engine: str) -> Path:
    return root() / engine / "whisper-cli.exe"


def _model_path(model: Model) -> Path:
    if model.backend == "tinyasr":
        return root() / "tinyasr" / model.file
    return root() / "models" / model.file


def _gigaam_root() -> Path:
    return root() / "gigaam"


def _gigaam_packages() -> Path:
    return _gigaam_root() / "packages"


def _gigaam_silero() -> Path:
    return _gigaam_root() / "silero"


def _gigaam_model_dir(model: Model) -> Path:
    return _gigaam_root() / "models" / model.id


def _gigaam_worker() -> Path:
    return Path(__file__).resolve().with_name("gigaam_worker.py")


def _python_exe() -> str:
    exe = Path(sys.executable)
    if exe.name.lower() != "python.exe":
        console = exe.with_name("python.exe")
        if console.is_file():
            return str(console)
    return str(exe)


def _gigaam_runtime_ready() -> bool:
    pkg = _gigaam_packages()
    sil = _gigaam_silero()
    return (
        (pkg / ".ready").is_file()
        and (pkg / "onnx_asr").is_dir()
        and (pkg / "onnxruntime").is_dir()
        and all((sil / f).is_file() for f in _SILERO_FILES)
    )


def _load_runtimes() -> dict:
    # Only a local operator can supply Python executables. Never accept them from HTTP.
    try:
        return json.loads((paths.data_dir() / "local-asr.json").read_text("utf-8"))
    except (OSError, ValueError):
        return {}


_LOCAL_RUNTIMES = _load_runtimes()


def runtime(item: Model, path: str | None = None) -> dict | None:
    binding = _LOCAL_RUNTIMES.get(item.id)
    if binding and binding["path"] == (local_path(item) if path is None else path):
        return binding
    return None


def _model_installed(item: Model) -> bool:
    if item.backend == "tinyasr":
        return any(tiny_weights(item, code)[1].is_file() for code in tiny_selection())
    if item.backend == "gigaam":
        folder = _gigaam_model_dir(item)
        files = _GIGAAM_FILES.get(item.id, ())
        return bool(files) and all((folder / name).is_file() for name in files)
    return _model_path(item).is_file()


def tiny_ready() -> bool:
    return all((root() / "tinyasr" / Path(name).name).is_file() for name in TINY_RUNTIME)


def backend_ready(item: Model) -> bool:
    if entry := runtime(item):
        return Path(entry["python"]).is_file()
    if item.backend == "tinyasr":
        return tiny_ready()
    return _gigaam_runtime_ready() if item.backend == "gigaam" else (engine() is not None)


def nvidia() -> bool:
    """Есть ли видеокарта NVIDIA: её драйвер кладёт nvidia-smi в System32."""
    system = Path(os.environ.get("SystemRoot", r"C:\Windows")) / "System32" / "nvidia-smi.exe"
    return system.is_file() or shutil.which("nvidia-smi") is not None


def engine() -> Path | None:
    """Программа распознавания Whisper: для видеокарты, если стоит, иначе для процессора."""
    for kind in ("cuda", "cpu"):
        if _program(kind).is_file():
            return _program(kind)
    return None


MISSING_MODEL = "файл(ы) модели транскрибирования не найдены"


def local_path(item: Model) -> str:
    return config.load().speech.local_paths.get(item.id, "")


def model_files(item: Model, path: str) -> list[Path]:
    if runtime(item, path):
        if item.backend == "whisper":
            return [Path(path).with_name(name) for name in ("model.bin", "config.json", "tokenizer.json", "vocabulary.json")]
        return [Path(path) / name for name in ("model.safetensors", "config.json", "modeling_gigaam.py",
                "vad.safetensors", "vad_config.json", "e2e_tokenizer.model", "raw_tokenizer.model")]
    if item.backend == "gigaam":
        return [Path(path) / name for name in _GIGAAM_FILES[item.id]]
    return [Path(path)]


def check_local(item: Model, path: str) -> None:
    if not all(file.is_file() for file in model_files(item, path)):
        raise RuntimeError(MISSING_MODEL)


def available(item: Model, language: str) -> bool:
    if not backend_ready(item):
        return False
    if item.backend == "tinyasr":
        return language in tiny_selection() and tiny_weights(item, language)[1].is_file()
    if path := local_path(item):
        return all(file.is_file() for file in model_files(item, path))
    return _model_installed(item)


def model(*, validate: bool = True, language: str = "") -> Model | None:
    """Модель из настроек, если она и её движок стоят, иначе первая готовая по списку."""
    chosen = config.load().speech.model
    for item in MODELS:
        if item.id == chosen and item.backend == "tinyasr" and (local_path(item) or tiny_ready()):
            if validate and not tiny_weights(item, language)[1].is_file():
                raise RuntimeError(MISSING_MODEL)
            if local_path(item) or _model_installed(item):
                return item if backend_ready(item) else None
        if item.id == chosen and (path := local_path(item)):
            if validate:
                check_local(item, path)
            return item if backend_ready(item) else None
    have = [item for item in MODELS if not local_path(item) and _model_installed(item) and backend_ready(item)]
    for item in have:
        if item.id == chosen:
            return item
    return have[0] if have else None


def ready() -> bool:
    return model(validate=False) is not None


def _path_size(path: Path) -> int:
    """Размер файла или суммарный размер файлов в папке (в байтах)."""
    try:
        if path.is_file():
            return path.stat().st_size
        if path.is_dir():
            return sum(p.stat().st_size for p in path.rglob("*") if p.is_file())
    except OSError:
        return 0
    return 0


def status() -> dict[str, Any]:
    settings = config.load().speech
    chosen = model(validate=False)
    working = engine()
    selected = settings.model if any(item.id == settings.model for item in MODELS) else (chosen or MODELS[0]).id
    gigaam_ok = _gigaam_runtime_ready()
    return {
        "ready": ready(),
        # Что выбрано в настройках, даже если ещё не скачано: рядом с выбором
        # тогда кнопка «Скачать». Не выбрано ничего или старый id — первая в списке.
        "chosen": selected,
        "engine": working.parent.name if working else None,
        "tinyReady": tiny_ready(),
        "tinyPacks": tiny_catalog(),
        "tinyLanguages": tiny_selection(),
        "gigaamReady": gigaam_ok,
        "gigaamRuntimeSize": (_path_size(_gigaam_packages()) + _path_size(_gigaam_silero())) if gigaam_ok else _GIGAAM_RUNTIME_ESTIMATE,
        "activeBackend": chosen.backend if chosen else None,
        "nvidia": nvidia(),
        "engines": [
            {"id": item.id, "label": item.label, "hint": item.hint, "size": item.size,
             "installed": _program(item.id).is_file(),
             "diskSize": _path_size(root() / item.id) if _program(item.id).is_file() else 0}
            for item in ENGINES
        ],
        "models": [
            {"id": item.id, "label": item.label, "hint": item.hint, "size": item.size,
             "runtimeLabel": (runtime(item) or {}).get("label"),
             "compareLanguages": [lang for lang in ("ru", "en") if available(item, lang)],
             "backend": item.backend, "localPath": local_path(item),
             "installed": _model_installed(item),
             "diskSize": (sum(p["size"] for p in tiny_catalog() if p["installed"]) if item.backend == "tinyasr" else
                          _path_size(_gigaam_model_dir(item)) if item.backend == "gigaam" else _path_size(_model_path(item)))
             if _model_installed(item) else 0}
            for item in MODELS
        ],
        "model": chosen.id if chosen else None,
        "languages": ([{"value": code, "label": TINY_LANGS[code][1]} for code in tiny_selection()]
                      if chosen and chosen.backend == "tinyasr" else
                      [{"value": code, "label": label} for code, label in LANGUAGES]),
        "folder": str(root()),
    }


# --- установка ---------------------------------------------------------------


def _download(url: str, target: Path, on_chunk: Callable[[int, int], None], sha256: str = "") -> None:
    """Скачивание с повтором: связь с GitHub иногда обрывается на первом же
    подключении («WinError 10060»), а вторая попытка проходит."""
    import urllib.error

    for attempt in range(3):
        try:
            _download_once(url, target, on_chunk, sha256)
            return
        except (urllib.error.URLError, TimeoutError, ConnectionError) as exc:
            if attempt == 2:
                raise RuntimeError(f"Не удалось скачать: {getattr(exc, 'reason', exc)}") from exc
            log.warning("Загрузка %s оборвалась (%s), пробую ещё раз", url, exc)


def _download_once(url: str, target: Path, on_chunk: Callable[[int, int], None], sha256: str) -> None:
    """Скачивание блокирующим кодом — в отдельном потоке; хэш сверяется по ходу."""
    import urllib.request

    from .certs import ssl_context

    digest = hashlib.sha256()
    request = urllib.request.Request(url, headers={"User-Agent": "ANVIL"})
    with urllib.request.urlopen(request, timeout=60, context=ssl_context()) as response:
        total = int(response.headers.get("Content-Length") or 0)
        done = 0
        with target.open("wb") as handle:
            while True:
                chunk = response.read(1024 * 512)
                if not chunk:
                    break
                handle.write(chunk)
                digest.update(chunk)
                done += len(chunk)
                on_chunk(done, total)
    # `read` не отличает обрыв от конца файла — сверяемся с длиной сами.
    if total and done != total:
        raise RuntimeError("Загрузка оборвалась — попробуйте ещё раз")
    if sha256 and digest.hexdigest() != sha256:
        raise RuntimeError("Файл скачался с ошибкой (не сходится контрольная сумма) — попробуйте ещё раз")


async def _install_gigaam_runtime(say: Callable[[float, str], Awaitable[None]]) -> None:
    """Ставит `onnx-asr` + `onnxruntime` и `silero` VAD в `bin/whisper/gigaam`."""
    import certifi

    pkg = _gigaam_packages()
    sil = _gigaam_silero()
    groot = _gigaam_root()
    groot.mkdir(parents=True, exist_ok=True)
    if not ((pkg / ".ready").is_file() and (pkg / "onnx_asr").is_dir() and (pkg / "onnxruntime").is_dir()):
        staging = groot / "packages.new"
        shutil.rmtree(staging, ignore_errors=True)
        staging.mkdir(parents=True, exist_ok=True)
        await say(0.03, "Устанавливаю ONNX-движок для GigaAM…")
        env = binaries.subprocess_env()
        env["PYTHONUTF8"] = "1"
        env["SSL_CERT_FILE"] = certifi.where()
        proc = await asyncio.create_subprocess_exec(
            _python_exe(), "-m", "pip", "install",
            "--target", str(staging),
            "--prefer-binary",
            "--no-warn-script-location",
            "--no-input",
            "onnx-asr", "onnxruntime",
            stdout=asyncio.subprocess.PIPE,
            stderr=asyncio.subprocess.PIPE,
            creationflags=binaries.CREATE_NO_WINDOW,
            env=env,
        )
        _, err = await proc.communicate()
        if proc.returncode != 0:
            shutil.rmtree(staging, ignore_errors=True)
            tail = err.decode("utf-8", "replace").strip().splitlines()
            raise RuntimeError(f"Не удалось поставить ONNX для GigaAM: {tail[-1] if tail else proc.returncode}")
        shutil.rmtree(pkg, ignore_errors=True)
        staging.replace(pkg)
        (pkg / ".ready").write_text("ok", encoding="utf-8")

    sil.mkdir(parents=True, exist_ok=True)
    loop = asyncio.get_running_loop()
    for fname in _SILERO_FILES:
        target = sil / fname
        if target.is_file():
            continue
        await say(0.20, "Скачиваю детектор речи Silero VAD…")
        part = target.with_suffix(".part")
        try:
            await loop.run_in_executor(None, _download, _SILERO_URL + fname, part, lambda _d, _t: None)
            part.replace(target)
        finally:
            part.unlink(missing_ok=True)


async def install(kind: str, ident: str, report: Report, languages: list[str] | None = None) -> str:
    """Ставит программу распознавания (``engine``) или модель (``model``)."""
    loop = asyncio.get_running_loop()

    async def say(value: float, message: str) -> None:
        result = report(value, message)
        if asyncio.iscoroutine(result):
            await result

    def progress(share: float, label: str, base: float = 0.0, scale: float = 1.0) -> Callable[[int, int], None]:
        def on_chunk(done: int, total: int) -> None:
            if not total:
                return
            text = f"{label} · {done / 1048576:.0f} из {total / 1048576:.0f} МБ"
            value = base + scale * done / total * share
            loop.call_soon_threadsafe(lambda: asyncio.ensure_future(say(value, text)))
        return on_chunk

    if kind == "model" and any(m.id == ident and runtime(m) for m in MODELS):
        raise RuntimeError("Используется локальный движок")
    # Установка движка тоже берёт _install_lock.
    if kind == "model" and any(m.id == ident and m.backend == "whisper" for m in MODELS) and engine() is None:
        await install("engine", "cuda" if nvidia() else "cpu", lambda value, text: say(value * 0.5, text))
    async with _install_lock:
        if kind == "model":
            item = next((one for one in MODELS if one.id == ident), None)
            if item is None:
                raise RuntimeError("Такой модели нет в списке")
            if item.backend == "tinyasr":
                binaries.require("deno")
                folder = root() / "tinyasr"
                folder.mkdir(parents=True, exist_ok=True)
                files = dict(TINY_RUNTIME)
                path = local_path(item)
                selected = tiny_selection(languages)
                for code in selected:
                    pack = TINY_LANGS[code][0]
                    if path and pack == item.file:
                        check_local(item, path)
                    else:
                        files["models/" + pack] = item.sha256 if pack == item.file else ""
                for index, (name, digest) in enumerate(files.items()):
                    target = folder / Path(name).name
                    blob = TINY_PACKS.get(target.name, {}).get("blob")
                    if blob and await asyncio.to_thread(valid_pack, target, blob):
                        continue
                    if not blob and target.is_file() and hashlib.sha256(target.read_bytes()).hexdigest() == digest:
                        continue
                    part = target.with_suffix(target.suffix + ".part")
                    try:
                        await say(index / len(files), f"TinyASR · {target.name}")
                        cb = progress(1, target.name, index / len(files), 1 / len(files))
                        await asyncio.to_thread(_download, TINY_BASE + name, part, cb, digest)
                        if blob and not await asyncio.to_thread(valid_pack, part, blob):
                            raise RuntimeError(f"Ошибка проверки файла {target.name}")
                        part.replace(target)
                    finally:
                        part.unlink(missing_ok=True)
                config.update({"speech": {"tiny_languages": selected}})
                await say(1, "TinyASR установлен")
                return str(folder)
            if item.backend == "gigaam":
                need_rt = not _gigaam_runtime_ready()
                if need_rt:
                    await _install_gigaam_runtime(say)
                    base, scale = 0.25, 0.75
                else:
                    base, scale = 0.0, 1.0
                if path := local_path(item):
                    check_local(item, path)
                    return path
                folder = _gigaam_model_dir(item)
                folder.mkdir(parents=True, exist_ok=True)
                files = _GIGAAM_FILES[item.id]
                for idx, fname in enumerate(files):
                    target = folder / fname
                    if target.is_file():
                        continue
                    part = target.with_suffix(".part")
                    try:
                        is_big = "encoder" in fname
                        step_base = base + scale * (0.05 if is_big else idx / max(1, len(files)) * 0.05)
                        await say(step_base, f"Скачиваю {item.label}…")
                        cb = progress(0.99, item.label, step_base, (base + scale) - step_base) if is_big else (lambda _d, _t: None)
                        await loop.run_in_executor(None, _download, _GIGAAM_V4_URL + fname, part, cb)
                        part.replace(target)
                    finally:
                        part.unlink(missing_ok=True)
                await say(1.0, f"Готово · {item.label}")
                return str(folder)

            base, scale = 0.0, 1.0
            if path := local_path(item):
                check_local(item, path)
                return path
            target = _model_path(item)
            target.parent.mkdir(parents=True, exist_ok=True)
            part = target.with_suffix(".part")
            try:
                await say(base, "Подключение к серверу загрузок")
                await loop.run_in_executor(None, _download, _MODELS_URL + item.file, part,
                                           progress(0.99, f"Модель {item.label}", base, scale), item.sha256)
                part.replace(target)
            finally:
                part.unlink(missing_ok=True)
            await say(1.0, f"Готово · {item.label}")
            return str(target)

        item = next((one for one in ENGINES if one.id == ident), None)
        if item is None:
            raise RuntimeError("Такой программы нет в списке")
        folder = Path(tempfile.mkdtemp(prefix="anvil-whisper-"))
        try:
            archive = folder / "bundle.zip"
            await say(0.0, "Подключение к серверу загрузок")
            await loop.run_in_executor(None, _download, item.url, archive, progress(0.9, item.label))
            await say(0.92, "Распаковка")
            await loop.run_in_executor(None, _unpack, archive, root() / item.id)
        finally:
            shutil.rmtree(folder, ignore_errors=True)
        if not _program(item.id).is_file():
            raise RuntimeError("В архиве нет whisper-cli.exe — возможно, сборка изменилась")
        await say(1.0, f"Готово · {item.label}")
        return str(_program(item.id))


def _unpack(archive: Path, target: Path) -> None:
    """Из архива — только whisper-cli.exe и библиотеки: остальные программы не нужны."""
    staging = target.with_name(target.name + ".new")
    shutil.rmtree(staging, ignore_errors=True)
    staging.mkdir(parents=True)
    with zipfile.ZipFile(archive) as bundle:
        for entry in bundle.infolist():
            name = Path(entry.filename).name
            if name.lower() == "whisper-cli.exe" or name.lower().endswith(".dll"):
                with bundle.open(entry) as source, (staging / name).open("wb") as handle:
                    shutil.copyfileobj(source, handle)
    shutil.rmtree(target, ignore_errors=True)
    staging.replace(target)


def remove(kind: str, ident: str) -> None:
    if kind == "model":
        item = next((one for one in MODELS if one.id == ident), None)
        if item and local_path(item):
            raise RuntimeError("Сначала отвяжите локальную модель")
        if item and item.backend == "gigaam":
            shutil.rmtree(_gigaam_model_dir(item), ignore_errors=True)
        elif item and item.backend == "tinyasr":
            for name in TINY_PACKS:
                (root() / "tinyasr" / name).unlink(missing_ok=True)
        elif item:
            _model_path(item).unlink(missing_ok=True)
    elif any(one.id == ident for one in ENGINES):
        shutil.rmtree(root() / ident, ignore_errors=True)


# --- расшифровка --------------------------------------------------------------


def _cache_file(source: Path, item: Model, language: str, audio_track: int = 0) -> Path:
    stat = source.stat()
    # Последнее поле — бывший флаг перевода: оставлен, чтобы готовые
    # расшифровки не распознавались заново. Номер дорожки дописываем только
    # для ненулевой дорожки, чтобы не сбросить кэш первой.
    parts: list[Any] = [
        "cpp5", str(source.resolve()), stat.st_size, stat.st_mtime_ns, item.id, language, False,
    ]
    if audio_track > 0:
        parts.append(audio_track)
    if item.backend == "tinyasr":
        lang, weights = tiny_weights(item, language)
        if not weights.is_file():
            raise RuntimeError(MISSING_MODEL)
        parts.extend([lang, str(weights), weights.stat().st_mtime_ns])
    elif path := local_path(item):
        check_local(item, path)
        parts.append([(str(file), file.stat().st_mtime_ns) for file in model_files(item, path)])
    stamp = json.dumps(parts)
    folder = paths.data_dir() / "speech"
    folder.mkdir(parents=True, exist_ok=True)
    return folder / f"{hashlib.sha1(stamp.encode('utf-8')).hexdigest()[:20]}.json"


async def transcript(source: str, language: str = "", *, selected: Model | None = None) -> dict[str, Any]:
    """Расшифровка файла: ``{"words": [...], "segments": [...]}``, секунды файла.

    Если её ещё нет — ставится задачей в очередь (там видна полоса
    готовности), а вызов ждёт, когда она закончится.
    """
    item = selected or model(language=language)
    if item is None:
        raise RuntimeError(
            "Распознавание речи не установлено: поставьте его в настройках, раздел «Нейросети»."
        )
    path = Path(source)
    if not path.is_file():
        raise RuntimeError(f"Файл не найден: {source}")
    language = "ru-en" if item.backend == "gigaam" else (language or "auto")
    target = _cache_file(path, item, language)
    if target.exists():
        return json.loads(target.read_text("utf-8"))
    waiting = _running.get(target)
    if waiting is None:
        waiting = asyncio.get_running_loop().create_future()
        _running[target] = waiting
        from . import pipeline

        pipeline.submit_transcription(path, item, language, target, waiting)
    return await asyncio.shield(waiting)


async def run_transcription(
    ctx: Any,
    source: Path,
    language: str,
    target: Path,
    waiting: asyncio.Future,
    audio_track: int = 0,
    selected: Model | None = None,
) -> dict[str, Any]:
    """Тело задачи очереди: звук отдельным файлом, whisper-cli, разбор, кэш."""
    try:
        async with _lock:
            result = await _transcribe(ctx, source, language, audio_track=audio_track, selected=selected)
        target.write_text(json.dumps(result, ensure_ascii=False), "utf-8")
        if not waiting.done():
            waiting.set_result(result)
        return result
    except BaseException as exc:
        if not waiting.done():
            waiting.set_exception(
                exc if isinstance(exc, Exception) else RuntimeError("Распознавание остановлено")
            )
        raise
    finally:
        _running.pop(target, None)


async def _transcribe_gigaam(ctx: Any, item: Model, sound: Path, out_json: Path) -> dict[str, Any]:
    """Запускает локальный ONNX-воркер GigaAM v4 на извлечённом 16 кГц WAV."""
    if not ((local_path(item) or _model_installed(item)) and _gigaam_runtime_ready()):
        raise RuntimeError("Модель GigaAM установлена не полностью — переустановите её в настройках")
    args = [
        _python_exe(),
        "-X", "utf8",
        str(_gigaam_worker()),
        "--packages", str(_gigaam_packages()),
        "--model-dir", str(local_path(item) or _gigaam_model_dir(item)),
        "--vad-dir", str(_gigaam_silero()),
        "--quant", "int8" if item.quant == "int8" else "fp32",
        "--audio", str(sound),
        "--output", str(out_json),
    ]
    ctx.progress(0.03, f"Распознаю речь · {item.label}")
    await _run(ctx, args, "Распознавание GigaAM не удалось", progress=True)
    return json.loads(out_json.read_text("utf-8"))


def _snap_to_voice_onset(sound: Path, words: list[dict[str, Any]]) -> None:
    """Подтягивает начало фраз к реальному появлению голоса в WAV-дорожке.

    Модели распознавания (Whisper DTW и GigaAM+Silero) порой отмечают начало
    фразы на 1–3 кадра позже первого слога. Вместо слепого сдвига всех слов
    влево проверяем реальную энергию звука (RMS по окнам 10 мс):
    - если прямо перед меткой тишина — метку НЕ трогаем (никогда не сдвигаем
      субтитр в тишину);
    - если голос уже звучит до метки — шагаем назад до границы речи (не более
      0.18 с и не залезая на предыдущее слово).
    """
    if not words or not sound.is_file():
        return
    import array
    import math
    import wave as _wave

    try:
        with _wave.open(str(sound), "rb") as wf:
            if wf.getsampwidth() != 2 or wf.getnchannels() != 1:
                return
            sr = wf.getframerate() or 16000
            raw = wf.readframes(wf.getnframes())
    except OSError:
        return

    samples = array.array("h")
    samples.frombytes(raw)
    if not samples:
        return

    bin_sec = 0.01  # 10 мс на шаг (~1/4 кадра при 24 fps)
    step = max(1, int(round(sr * bin_sec)))
    n_bins = len(samples) // step
    if n_bins < 4:
        return

    rms: list[float] = []
    for i in range(n_bins):
        base = i * step
        acc = 0.0
        for s in samples[base : base + step]:
            acc += s * s
        rms.append(math.sqrt(acc / step))

    # Уровень фонового шума: 15-й перцентиль энергии по дорожке.
    ordered = sorted(rms)
    noise_floor = max(120.0, ordered[int(len(ordered) * 0.15)])
    max_back_bins = int(round(0.18 / bin_sec))

    prev_end = 0.0
    for idx, word in enumerate(words):
        start = float(word.get("start", 0.0))
        end = float(word.get("end", start))
        is_phrase_start = idx == 0 or (start - prev_end) >= 0.15
        if is_phrase_start:
            b0 = min(n_bins - 1, max(0, int(start / bin_sec)))
            b1 = min(n_bins, max(b0 + 1, int(min(end, start + 0.35) / bin_sec)))
            phrase_peak = max(rms[b0:b1], default=0.0)
            thresh = max(noise_floor * 2.5, phrase_peak * 0.08)
            # Сдвигаем только если прямо перед меткой реально уже есть звук.
            if phrase_peak > noise_floor * 2.0 and b0 > 0 and rms[b0 - 1] >= thresh:
                min_bin = max(0, int(math.ceil(prev_end / bin_sec)), b0 - max_back_bins)
                cur = b0 - 1
                while cur > min_bin:
                    if rms[cur - 1] >= thresh:
                        cur -= 1
                    elif cur - 1 > min_bin and rms[cur - 2] >= thresh * 1.4:
                        # Короткий 10-мс провал внутри глухого согласного.
                        cur -= 2
                    else:
                        break
                snapped = round(max(prev_end, cur * bin_sec), 3)
                if snapped < start:
                    word["start"] = snapped
                    word["end"] = round(max(end, snapped), 3)
        prev_end = float(word.get("end", end))


async def _transcribe(
    ctx: Any, source: Path, language: str, *, audio_track: int = 0, selected: Model | None = None
) -> dict[str, Any]:
    item = selected or model(language=language)
    if item is None:
        raise RuntimeError("Распознавание речи не установлено")
    folder = Path(tempfile.mkdtemp(prefix="anvil-speech-"))
    try:
        ctx.progress(0.01, "Достаю звук")
        # Звук отдельным файлом 16 кГц: так его ждут и whisper, и GigaAM.
        # Берём выбранную дорожку (по умолчанию первую).
        tiny = item.backend == "tinyasr"
        sound = folder / ("sound.pcm" if tiny else "sound.wav")
        track_idx = max(0, int(audio_track))
        await _run(ctx, [
            binaries.ffmpeg(), "-hide_banner", "-loglevel", "error", "-y", "-i", str(source),
            "-map", f"0:a:{track_idx}", "-ac", "1", "-ar", "16000", *(["-f", "s16le"] if tiny else []), str(sound),
        ], "ffmpeg не смог достать звук")
        binding = runtime(item)
        if binding:
            path = local_path(item)
            check_local(item, path)
            folder_path = Path(path).parent if item.backend == "whisper" else Path(path)
            output = folder / "local.json"
            ctx.progress(0.03, binding["label"])
            await _run(ctx, [binding["python"], "-I", "-B", "-X", "utf8",
                             str(Path(__file__).with_name("local_asr_worker.py")), item.backend,
                             str(folder_path), str(sound), language, str(output)],
                       binding["label"], progress=True)
            words = json.loads(output.read_text("utf-8"))
            return {"words": words, "segments": phrases(words, False)}
        if tiny:
            tiny_dir = root() / "tinyasr"
            lang, weights = tiny_weights(item, language)
            if not weights.is_file() or not tiny_ready():
                raise RuntimeError(MISSING_MODEL)
            output = folder / "out.json"
            inputs = [tiny_dir / "tinyasr.wasm", tiny_dir / "silero_vad.onnx.gz", weights, sound]
            readable = ",".join(str(p).replace(",", ",,") for p in inputs)
            await _run(ctx, [
                binaries.require("deno"), "run", "--no-prompt", "--no-config", "--no-remote",
                f"--allow-read={readable}", f"--allow-write={output}",
                str(Path(__file__).with_name("tinyasr_worker.js")),
                *map(str, inputs[:3]), lang, str(sound), str(output),
            ], "Ошибка TinyASR", progress=True)
            return json.loads(output.read_text("utf-8"))
        if item.backend == "gigaam":
            result = await _transcribe_gigaam(ctx, item, sound, folder / "out.json")
            await asyncio.to_thread(_snap_to_voice_onset, sound, result.get("words", []))
            return result
        program = engine()
        if program is None:
            raise RuntimeError("Движок Whisper не установлен")
        import wave as _wave

        with _wave.open(str(sound), "rb") as _wf:
            _sr = _wf.getframerate() or 16000
            total_sec = max(0.1, _wf.getnframes() / float(_sr))

        args = [
            str(program), "-m", str(local_path(item) or _model_path(item)), "-f", str(sound), "-l", language,
            "-ojf", "-of", str(folder / "out"), "-pp",
            # DTW — точное время слов; со «вспышкой внимания» он не работает,
            # а без неё ещё и не теряются знаки препинания и заглавные буквы.
            "-dtw", item.dtw, "-nfa",
            "-t", str(max(1, min(16, (os.cpu_count() or 4) - 2))),
        ]
        # Короткая память о своём тексте (128 токенов вместо всего) и
        # подсказка о стиле в каждом окне: с полной памятью модель срывалась в
        # повтор (японские серии, скачки), без памяти — теряла знаки
        # препинания. Сверено на шести файлах (русский, японский; речь, песни,
        # скачки): петель нет, знаки на месте, текста не меньше.
        args += ["-mc", "128"]
        if language in _STYLE_PROMPTS:
            args += ["--carry-initial-prompt", "--prompt", _STYLE_PROMPTS[language]]
        ctx.progress(0.03, f"Загружаю модель · {item.label}")
        await _run(ctx, args, "Распознавание не удалось", progress=True, total_sec=total_sec)
        result = _read(folder / "out.json")
        if not _looped(result["segments"]):
            await asyncio.to_thread(_snap_to_voice_onset, sound, result.get("words", []))
            return result
        # Модель всё же сорвалась в повтор одной фразы по кругу. Заново — без
        # прошлого текста (`-mc 0`): петель так не бывает, но теряются знаки
        # препинания и заглавные, поэтому это запасной путь, а не обычный.
        log.warning("Распознавание %s зациклилось — повторяю без контекста", source.name)
        ctx.progress(0.03, "Модель зациклилась — распознаю заново")
        fallback = [arg for arg in args if arg != "--carry-initial-prompt"]
        index = fallback.index("-mc")
        fallback[index + 1] = "0"
        await _run(ctx, fallback, "Распознавание не удалось", progress=True, total_sec=total_sec)
        result = _read(folder / "out.json")
        await asyncio.to_thread(_snap_to_voice_onset, sound, result.get("words", []))
        return result
    finally:
        shutil.rmtree(folder, ignore_errors=True)


_PERCENT = re.compile(r"progress\s*=\s*(\d+)%")
_SEG_END = re.compile(r"-->\s*(\d{2}):(\d{2}):(\d{2})\.(\d{3})")
_GIGAAM_PROGRESS = re.compile(r"^ANVIL_GIGAAM_PROGRESS\s+([0-9.]+)")


def _looped(segments: list[dict[str, Any]]) -> bool:
    """Сорвалась ли модель в повтор: одна фраза трижды подряд или кусок из
    нескольких слов, повторённый внутри одной фразы трижды."""
    texts = [_norm_text(item["text"]) for item in segments]
    for first, second, third in zip(texts, texts[1:], texts[2:]):
        if first and first == second == third:
            return True
    for text in texts:
        # Японский и китайский — без пробелов: повтор ищем по знакам.
        if _cjk(text) and _REPEAT.search(text.replace(" ", "")):
            return True
        words = text.split()
        for size in range(2, 7):
            for start in range(0, len(words) - size * 3 + 1):
                piece = words[start:start + size]
                if words[start + size:start + 2 * size] == piece == words[start + 2 * size:start + 3 * size]:
                    return True
    return False


#: Кусок из четырёх и больше знаков три раза подряд.
_REPEAT = re.compile(r"(.{4,}?)\1\1")


def _norm_text(text: str) -> str:
    return " ".join(_norm(word) for word in text.split() if _norm(word))


async def _run(
    ctx: Any,
    args: list[str],
    failure: str,
    progress: bool = False,
    total_sec: float = 0.0,
) -> None:
    process = await asyncio.create_subprocess_exec(
        *args,
        stdout=asyncio.subprocess.PIPE if (progress and total_sec > 0) else asyncio.subprocess.DEVNULL,
        stderr=asyncio.subprocess.PIPE,
        creationflags=binaries.CREATE_NO_WINDOW,
        env=binaries.subprocess_env(),
    )
    ctx.track(process)
    tail: list[str] = []
    best_frac = [0.0]

    def _report_frac(frac: float) -> None:
        clamped = max(0.0, min(1.0, frac))
        if clamped > best_frac[0]:
            best_frac[0] = clamped
            ctx.progress(0.03 + 0.95 * clamped, f"Распознаю речь · {round(clamped * 100)}%")

    async def _read_stderr() -> None:
        assert process.stderr is not None
        async for raw in process.stderr:
            line = raw.decode("utf-8", "replace").strip()
            if not line:
                continue
            if progress:
                gmatch = _GIGAAM_PROGRESS.match(line)
                if gmatch:
                    with contextlib.suppress(ValueError):
                        _report_frac(float(gmatch.group(1)))
                    continue
                if "whisper_init_state:" in line and best_frac[0] < 0.02:
                    ctx.progress(0.05, "Модель загружена · распознаю речь…")
            tail[:] = (tail + [line])[-30:]
            found = _PERCENT.search(line) if progress else None
            if found:
                _report_frac(int(found.group(1)) / 100.0)

    async def _read_stdout() -> None:
        if process.stdout is None:
            return
        async for raw in process.stdout:
            line = raw.decode("utf-8", "replace").strip()
            if not line or total_sec <= 0:
                continue
            m = _SEG_END.search(line)
            if m:
                hh, mm, ss, ms = (int(v) for v in m.groups())
                sec = hh * 3600 + mm * 60 + ss + ms / 1000.0
                _report_frac(min(0.98, sec / total_sec))

    try:
        if process.stdout is not None:
            await asyncio.gather(_read_stderr(), _read_stdout())
        else:
            await _read_stderr()
        await process.wait()
    finally:
        ctx.untrack(process)
    if process.returncode != 0:
        useful = [line for line in tail if "error" in line.lower() or "failed" in line.lower()]
        raise RuntimeError(f"{failure}: {(useful or tail or ['неизвестная ошибка'])[-1]}")


def _read(path: Path) -> dict[str, Any]:
    """Слова и отрезки из полного JSON whisper-cli.

    Слово — токены от того, что начинается с пробела, до следующего такого.
    Начало слова — DTW первого токена минус постоянное отставание; конец —
    конец последнего токена.
    """
    data = json.loads(path.read_text("utf-8"))
    words: list[dict[str, Any]] = []
    segments: list[dict[str, Any]] = []
    for segment in data.get("transcription", []):
        text = str(segment.get("text", "")).strip()
        if text:
            segments.append({
                "start": segment["offsets"]["from"] / 1000,
                "end": segment["offsets"]["to"] / 1000,
                "text": text,
            })
        for token in segment.get("tokens", []):
            piece = str(token.get("text", ""))
            if piece.startswith("[_") or not piece.strip():
                continue
            dtw = token.get("t_dtw", -1)
            start = max(0.0, dtw / 100 - _DTW_LAG) if dtw is not None and dtw >= 0 else token["offsets"]["from"] / 1000
            end = token["offsets"]["to"] / 1000
            # Новое слово — с пробела. В японском и китайском пробелов нет:
            # там слово — каждый кусок речи, иначе вся речь склеивалась в одно
            # «слово» и выходила одним субтитром на весь ролик.
            if piece.startswith(" ") or not words or _cjk(piece.strip()[:1]) or _cjk(words[-1]["word"][-1:]):
                words.append({"word": piece.strip(), "start": start, "end": max(end, start)})
            else:
                words[-1]["word"] += piece
                words[-1]["end"] = max(words[-1]["end"], end)
    # Начало не раньше начала предыдущего слова — DTW изредка путает порядок.
    for before, after in zip(words, words[1:]):
        after["start"] = max(after["start"], before["start"])
        after["end"] = max(after["end"], after["start"])
    return {"words": words, "segments": segments}


# --- что делаем с расшифровкой -----------------------------------------------


_WORD = re.compile(r"\S+")


def _cjk(text: str) -> bool:
    """Знак письма без пробелов между словами: японский, китайский, их знаки."""
    return any(
        "　" <= ch <= "ヿ" or "㐀" <= ch <= "鿿" or "＀" <= ch <= "￯"
        for ch in text
    )


def _join(parts: list[str]) -> str:
    """Слова — в строку: между японскими пробел не нужен."""
    out = ""
    for part in parts:
        if out and not (_cjk(out[-1]) or _cjk(part[:1])):
            out += " "
        out += part
    return out


def _width(text: str) -> int:
    """Ширина в «латинских» знаках: японский знак вдвое шире."""
    return sum(2 if _cjk(ch) else 1 for ch in text)

#: Сколько секунд в среднем звучит буква — для слов, которых нет в речи по краям.
_PER_LETTER = 0.07


def _norm(text: str) -> str:
    """Слово для сравнения: без регистра, знаков и с «е» вместо «ё»."""
    return "".join(ch for ch in text.lower().replace("ё", "е") if ch.isalnum())


def caption_words(text: str) -> list[tuple[int, int]]:
    """Слова надписи номерами знаков — как `wordByWord` в окне: знаки без букв не слова.

    Японский и китайский текст пробелами не делится — там «слово» — каждый
    знак: подсветка идёт по знакам, как в караоке.
    """
    marks = []
    for found in _WORD.finditer(text):
        piece = found.group()
        if not any(ch.isalnum() for ch in piece):
            continue
        if not _cjk(piece):
            marks.append((found.start(), found.end()))
            continue
        latin = None
        for index, ch in enumerate(piece, found.start()):
            if _cjk(ch) and ch.isalnum():
                if latin is not None:
                    marks.append((latin, index))
                    latin = None
                marks.append((index, index + 1))
            elif ch.isalnum():
                latin = index if latin is None else latin
            elif latin is not None:
                marks.append((latin, index))
                latin = None
        if latin is not None:
            marks.append((latin, found.end()))
    return marks


def _by_letters(spoken: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """Японские слова речи — по знакам, время делится внутри слова поровну."""
    out = []
    for item in spoken:
        word = item["word"]
        if not _cjk(word):
            out.append(item)
            continue
        letters = [ch for ch in word if ch.isalnum()]
        span = max(0.0, item["end"] - item["start"])
        for index, ch in enumerate(letters):
            moment = item["start"] + span * index / max(1, len(letters))
            out.append({"word": ch, "start": moment, "end": moment + span / max(1, len(letters))})
    return out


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
    if _cjk(text):
        near = _by_letters(near)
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


#: Длина фразы субтитра в знаках: две строки по ~40 — так их читают.
PHRASE_CHARS = 80
#: Пауза, после которой начинается новая фраза.
PHRASE_GAP = 0.7
_SENTENCE_END = re.compile(r"[.!?…。！？]+[»\"')」』）]*$")


#: Ширина одной строки субтитра в «латинских» знаках — так её читают.
LINE_CHARS = 42
#: Знаки, после которых мысль можно разорвать.
_BREAKS = (",", ";", ":", "—", "、", "，", ".", "!", "?", "…", "。", "！", "？")


def _size(group: list[dict[str, Any]], unit: str) -> int:
    """Длина фразы: число слов или ширина в знаках."""
    if unit == "chars":
        return _width(_join([item["word"] for item in group]))
    return len(group)


def _split_even(group: list[dict[str, Any]], unit: str, limit: int) -> list[list[dict[str, Any]]]:
    """Делит фразу длиннее ``limit`` на равные части, а не «по пределу и хвост».

    Семь слов при пределе в шесть — это 4 + 3, а не 6 + 1: одинокое слово
    отдельным субтитром мелькает и читается хуже. Место разреза — там, где
    накопилась нужная доля фразы; если в слове рядом стоит запятая или
    точка, режем после неё — так не рвётся мысль.
    """
    size = _size(group, unit)
    if limit <= 0 or size <= limit or len(group) < 2:
        return [group]
    sizes = [_size(group[: index + 1], unit) for index in range(len(group))]

    def bad_cuts(pieces: list[list[dict[str, Any]]]) -> int:
        return sum(1 for piece in pieces[:-1] if not piece[-1]["word"].endswith(_BREAKS))

    # Не влезло поровну (длинное слово, сдвиг к запятой) — частей на одну больше.
    for parts in range(-(-size // limit), len(group) + 1):
        pieces = _cut_even(group, sizes, size, parts, unit, limit)
        if not all(_size(piece, unit) <= limit for piece in pieces):
            continue
        # На одну часть больше, зато все разрезы по запятым и без обрывков
        # в слово, — лучше: «с крючка, | он же хук, | он же побуждающее
        # событие» читается, а «с крючка, он | же хук» — нет.
        more = _cut_even(group, sizes, size, parts + 1, unit, limit)
        if (
            bad_cuts(pieces)
            and not bad_cuts(more)
            and all(_size(piece, unit) <= limit and len(piece) >= 2 for piece in more)
        ):
            return more
        return pieces
    return [group[index:index + 1] for index in range(len(group))]


def _cut_even(
    group: list[dict[str, Any]], sizes: list[int], size: int, parts: int, unit: str, limit: int
) -> list[list[dict[str, Any]]]:
    """Разрезы на ``parts`` примерно равных частей, по запятой, если она рядом."""
    cuts: list[int] = []
    for part in range(1, parts):
        target = size * part / parts
        lowest = (cuts[-1] + 1) if cuts else 1
        options = range(lowest, len(group) - (parts - part) + 1)
        if not options:
            break
        best = min(options, key=lambda cut: abs(sizes[cut - 1] - target))
        # Знак препинания в соседнем слове — режем по нему, если часть не
        # выйдет за предел.
        done = sizes[cuts[-1] - 1] if cuts else 0
        for near in (best - 1, best + 1):
            # Сдвиг допустим, только если и эта часть, и остаток на
            # оставшиеся части не выходят за предел.
            if (
                near in options
                and group[near - 1]["word"].endswith(_BREAKS)
                and not group[best - 1]["word"].endswith(_BREAKS)
                and sizes[near - 1] - done <= limit
                and size - sizes[near - 1] <= limit * (parts - part)
            ):
                best = near
                break
        cuts.append(best)
    edges = [0, *cuts, len(group)]
    return [group[start:end] for start, end in zip(edges, edges[1:]) if end > start]


def _lines(group: list[dict[str, Any]], two_lines: bool) -> str:
    """Текст фразы: длинная — в две строки, и нижняя не короче верхней.

    Нижняя строка длиннее или равна верхней — так субтитр стоит «пирамидой»
    и не кажется оборванным; в каждой строке не меньше двух слов. Из подходящих мест разреза берём самое ровное,
    а запятая в конце верхней строки перевешивает разницу в пару знаков.
    """
    text = _join([item["word"] for item in group])
    if not two_lines or _width(text) <= LINE_CHARS or len(group) < 4:
        return text
    best: tuple[float, int] | None = None
    # В верхней строке — не меньше двух слов: одинокое слово сверху
    # выглядит обрывком.
    for cut in range(2, len(group) - 1):
        top = _width(_join([item["word"] for item in group[:cut]]))
        bottom = _width(_join([item["word"] for item in group[cut:]]))
        if bottom < top:
            continue
        cost = bottom - top - (6 if group[cut - 1]["word"].endswith(_BREAKS) else 0)
        if best is None or cost < best[0]:
            best = (cost, cut)
    if best is None:
        return text
    cut = best[1]
    return _join([item["word"] for item in group[:cut]]) + "\n" + _join([item["word"] for item in group[cut:]])


def phrases(
    words: list[dict[str, Any]],
    by_words: bool = False,
    *,
    unit: str = "words",
    limit: int = 0,
    two_lines: bool = False,
    group_sizes: list[int] | None = None,
) -> list[dict[str, Any]]:
    """Фразы для субтитров из слов: ``[{"start", "end", "text"}]``.

    Фраза кончается на конце предложения, на паузе дольше `PHRASE_GAP` или
    когда набрала `PHRASE_CHARS` знаков — тогда режем после последней
    запятой, чтобы не рвать мысль посередине. ``by_words`` — по слову на
    субтитр.

    ``limit`` — предел фразы в словах или знаках (``unit``): длинная
    делится поровну (`_split_even`). ``two_lines`` — длинная фраза в две
    строки (`_lines`).
    """
    if by_words:
        if group_sizes is not None:
            group_sizes.extend([1] * len(words))
        return [
            {"start": item["start"], "end": max(item["end"], item["start"] + 0.1), "text": item["word"]}
            for item in words
        ]
    groups: list[list[dict[str, Any]]] = []
    current: list[dict[str, Any]] = []

    def close(upto: int) -> None:
        nonlocal current
        part, current = current[:upto], current[upto:]
        if part:
            groups.append(part)

    for item in words:
        if current and item["start"] - current[-1]["end"] > PHRASE_GAP:
            close(len(current))
        current.append(item)
        if _SENTENCE_END.search(item["word"]):
            close(len(current))
            continue
        if _width(_join([one["word"] for one in current])) > PHRASE_CHARS:
            commas = [
                index for index, one in enumerate(current[:-1])
                if one["word"].endswith((",", ";", ":", "—", "、", "，"))
            ]
            close((commas[-1] + 1) if commas and commas[-1] >= 2 else len(current) - 1)
    close(len(current))

    def text_of(group: list[dict[str, Any]]) -> str:
        return _join([item["word"] for item in group])

    # Обрывки в пару знаков — к соседней фразе: в песне тянут звук, и пауза
    # рвала слово пополам («困» / «っていない»). Субтитр из одного слога не
    # прочитать, а склеенный — длиннее на пару знаков.
    # Клеим к той соседней, что ближе по времени: «困» звучит вплотную к
    # «っていない», а от предыдущей фразы его отделяет вдох.
    index = 0
    while index < len(groups):
        group = groups[index]
        if _width(text_of(group)) >= 8 or len(groups) == 1:
            index += 1
            continue
        before = group[0]["start"] - groups[index - 1][-1]["end"] if index else float("inf")
        after = groups[index + 1][0]["start"] - group[-1]["end"] if index + 1 < len(groups) else float("inf")
        if min(before, after) >= 1.5:
            index += 1
            continue
        if after <= before:
            groups[index] = group + groups.pop(index + 1)
        else:
            groups[index - 1] = groups[index - 1] + group
            groups.pop(index)

    if limit > 0:
        groups = [part for group in groups for part in _split_even(group, unit, limit)]
    if group_sizes is not None:
        group_sizes.extend(map(len, groups))
    out = [
        {
            "start": group[0]["start"],
            "end": max(group[-1]["end"], group[0]["start"] + 0.3),
            "text": _lines(group, two_lines),
        }
        for group in groups
    ]
    # Субтитр держится до начала следующего, если пауза между ними короткая:
    # мигающая пустота между фразами читается хуже.
    # Налезать на следующий нельзя вовсе: два субтитра на одной дорожке
    # внахлёст монтаж понимает как переход, и в кадре стоят оба сразу.
    # Налезал продлённый до 0.3 с короткий («Да.») и тот, у кого конец
    # слова по звуку позже начала следующего.
    for before, after in zip(out, out[1:]):
        if before["end"] > after["start"] or after["start"] - before["end"] < 0.5:
            before["end"] = after["start"]
    return out

def srt(items: list[dict[str, Any]]) -> str:
    def stamp(seconds: float) -> str:
        total = max(0, round(seconds * 1000))
        hours, rest = divmod(total, 3_600_000)
        minutes, rest = divmod(rest, 60_000)
        secs, millis = divmod(rest, 1000)
        return f"{hours:02}:{minutes:02}:{secs:02},{millis:03}"

    return "\n".join(
        f"{number}\n{stamp(item['start'])} --> {stamp(item['end'])}\n{item['text']}\n"
        for number, item in enumerate(items, 1)
    )
