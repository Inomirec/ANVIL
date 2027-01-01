"""Пользовательские настройки: загрузка, сохранение, значения по умолчанию."""

from __future__ import annotations

import json
import threading
from typing import Any, Literal

from pydantic import BaseModel, Field, field_validator

from .paths import config_file, default_workspace, ensure_dirs

_lock = threading.Lock()


class BinaryOverrides(BaseModel):
    """Ручные пути к бинарникам. Пусто = искать в PATH и в venv."""

    ffmpeg: str | None = None
    ffprobe: str | None = None
    yt_dlp: str | None = None
    gallery_dl: str | None = None
    deno: str | None = None


class DownloadSettings(BaseModel):
    #: Куда складывать скачанное (пусто = подпапка ``_downloads`` в рабочей папке).
    directory: str | None = None
    #: Шаблон имени файла в синтаксисе yt-dlp.
    filename_template: str = "%(title).150B [%(id)s].%(ext)s"
    #: Всегда приводить контейнер к MP4, чтобы браузерный плеер точно открыл файл.
    force_mp4: bool = True
    #: Ограничение высоты кадра при скачивании (0 = максимальное качество).
    max_height: int = 0
    #: Брать куки из браузера — нужно для приватных/возрастных видео и Instagram.
    cookies_from_browser: str | None = None
    #: Путь к файлу с куками, выгруженному расширением браузера. Если задан,
    #: используется вместо чтения браузера напрямую: так работает с любым
    #: браузером, а не только с Firefox.
    cookies_file: str | None = None
    #: Прокси в формате ``socks5://127.0.0.1:1080`` или ``http://...``.
    #: Адрес сохраняется всегда, а включается отдельным переключателем —
    #: чтобы не приходилось стирать и вбивать его заново.
    proxy: str | None = None
    proxy_enabled: bool = False
    #: Встраивать обложку и метаданные в аудиофайлы.
    embed_metadata: bool = True
    #: Скачивать плейлист целиком, если ссылка ведёт на него.
    download_playlists: bool = False
    #: Ограничение на число элементов плейлиста (0 = без ограничения).
    playlist_limit: int = 25


class ExportSettings(BaseModel):
    #: Имя подпапки для результатов обработки.
    output_folder: str = "Обработанное"
    #: Сколько видео кодировать одновременно.
    concurrency: int = Field(default=1, ge=1, le=8)
    #: Сколько видео кодировать одновременно на видеокарте. Отдельно от
    #: процессора: кодирует там видеокарта, а процессору остаётся только
    #: читать файл — и разом идёт больше (замер: 3 против 2 на процессоре).
    gpu_concurrency: int = Field(default=1, ge=1, le=8)
    #: Сколько картинок сжимать одновременно. Отдельно от видео: картинка
    #: маленькая, и на хорошем процессоре их идёт много, даже когда видео
    #: тянется по одному.
    image_concurrency: int = Field(default=1, ge=1, le=16)
    #: Приписка к имени обработанного файла. Пусто — по пресету: «_баланс»,
    #: «_avif» и т. п., как было всегда; заданная — одна на всё.
    file_suffix: str = Field(default="", max_length=40)

    @field_validator("file_suffix")
    @classmethod
    def _clean_suffix(cls, value: str) -> str:
        """Знаки, которых не бывает в именах файлов Windows, выбрасываем."""
        return "".join(ch for ch in value if ch not in '<>:"/\\|?*' and ord(ch) >= 32).rstrip(". ")


class SpeechSettings(BaseModel):
    """Распознавание речи (`core/speech.py`)."""

    #: Модель из списка `speech.MODELS`. Пусто — первая установленная.
    model: str = ""
    tiny_languages: list[str] = Field(default_factory=lambda: ["ru", "en"])
    local_paths: dict[str, str] = Field(default_factory=dict)


class Settings(BaseModel):
    """Полный конфиг приложения (файл ``config.json``)."""

    #: Рабочие папки, которые показываются в медиатеке.
    workspaces: list[str] = Field(default_factory=lambda: [str(default_workspace())])
    #: Активная рабочая папка.
    active_workspace: str | None = None
    theme: Literal["dark", "light"] = "dark"
    language: Literal["ru", "en"] = "ru"
    download: DownloadSettings = Field(default_factory=DownloadSettings)
    export: ExportSettings = Field(default_factory=ExportSettings)
    binaries: BinaryOverrides = Field(default_factory=BinaryOverrides)
    ocr_models: str = ""
    speech: SpeechSettings = Field(default_factory=SpeechSettings)
    #: Подсказки при наведении. Опытному человеку они только мешают.
    hints: bool = True

    def resolved_workspace(self) -> str:
        if self.active_workspace:
            return self.active_workspace
        if self.workspaces:
            return self.workspaces[0]
        return str(default_workspace())


_cache: Settings | None = None


#: Старые служебные имена папок и их нынешние замены. Умолчание поменяли, но
#: у тех, кто пользовался программой раньше, в настройках осталось прежнее
#: значение — и папка по-прежнему называлась ``_processed``.
_RENAMED_FOLDERS = {"_processed": "Обработанное", "_downloads": "Скачанное"}


def _migrate(settings: Settings) -> bool:
    """Подтягивает настройки старых версий. True, если что-то изменилось."""
    folder = settings.export.output_folder
    if folder in _RENAMED_FOLDERS:
        settings.export.output_folder = _RENAMED_FOLDERS[folder]
        return True
    return False


def load() -> Settings:
    """Читает конфиг с диска (с кэшированием в памяти)."""
    global _cache
    with _lock:
        if _cache is not None:
            return _cache
        ensure_dirs()
        path = config_file()
        if path.exists():
            try:
                raw: dict[str, Any] = json.loads(path.read_text("utf-8"))
                _cache = Settings.model_validate(raw)
            except (json.JSONDecodeError, ValueError):
                # Битый конфиг не должен мешать запуску: откатываемся к дефолтам,
                # но сохраняем сломанный файл рядом для разбора.
                path.replace(path.with_suffix(".json.broken"))
                _cache = Settings()
        else:
            _cache = Settings()
        if _migrate(_cache):
            _write(_cache)
        return _cache


def _write(settings: Settings) -> None:
    """Кладёт настройки на диск. Замок берёт вызывающий."""
    ensure_dirs()
    path = config_file()
    tmp = path.with_suffix(".json.tmp")
    tmp.write_text(
        json.dumps(settings.model_dump(mode="json"), ensure_ascii=False, indent=2),
        encoding="utf-8",
    )
    tmp.replace(path)


def save(settings: Settings) -> Settings:
    """Записывает конфиг на диск атомарно и обновляет кэш."""
    global _cache
    with _lock:
        _write(settings)
        _cache = settings
        return settings


def update(patch: dict[str, Any]) -> Settings:
    """Частичное обновление: сливает переданные поля с текущим конфигом."""
    current = load().model_dump(mode="json")
    merged = _deep_merge(current, patch)
    return save(Settings.model_validate(merged))


def _deep_merge(base: dict[str, Any], patch: dict[str, Any]) -> dict[str, Any]:
    result = dict(base)
    for key, value in patch.items():
        if isinstance(value, dict) and isinstance(result.get(key), dict):
            result[key] = _deep_merge(result[key], value)
        else:
            result[key] = value
    return result
