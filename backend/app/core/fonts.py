"""Шрифты, установленные в системе.

Текст на видео рисует ffmpeg, и ему нужен не «Arial», а путь к файлу шрифта.
Причём начертания — это разные файлы: `arial.ttf`, `arialbd.ttf` (жирный),
`ariali.ttf` (курсив), `arialbi.ttf` (жирный курсив). Поэтому список собираем
сами: семейство, а в нём — какие начертания есть и где они лежат.

Откуда берём: реестр Windows. Там у каждого шрифта человеческое имя вида
«Arial Bold Italic (TrueType)» — по нему и разбираем семейство с начертанием.
Читать сами файлы шрифтов ради имён не нужно.
"""

from __future__ import annotations

import os
import struct
import sys
from dataclasses import dataclass
from pathlib import Path

#: Ветка реестра со списком шрифтов — одна и та же для системных и своих.
_BRANCH = r"SOFTWARE\Microsoft\Windows NT\CurrentVersion\Fonts"

#: Файлы, которые ffmpeg не откроет: у растровых шрифтов нет контуров.
_USABLE = {".ttf", ".otf", ".ttc"}

#: Слова в имени, по которым узнаём начертание. Порядок важен: «Bold Italic»
#: должно разобраться раньше, чем просто «Bold». «Regular» — обычное
#: начертание: его тоже отрезаем, иначе шрифт «Pribambas-Regular» так и
#: назывался бы, а браузер знает его как «Pribambas».
_STYLES = (
    ("bold italic", True, True),
    ("bolditalic", True, True),
    ("italic bold", True, True),
    ("bold oblique", True, True),
    ("italic", False, True),
    ("oblique", False, True),
    ("bold", True, False),
    ("regular", False, False),
)


@dataclass
class Family:
    """Семейство шрифтов и его начертания."""

    name: str
    #: Пути к файлам: обычный, жирный, курсив, жирный курсив.
    regular: str = ""
    bold: str = ""
    italic: str = ""
    bold_italic: str = ""

    def pick(self, bold: bool, italic: bool) -> str:
        """Файл под нужное начертание, с откатом на то, что есть.

        Просить у ffmpeg жирный файл, которого нет, нельзя — он откажется
        рисовать вовсе. Лучше нарисовать обычным: человек увидит текст, пусть
        и не таким жирным, как хотел.
        """
        if bold and italic:
            return self.bold_italic or self.bold or self.italic or self.regular
        if bold:
            return self.bold or self.regular or self.bold_italic
        if italic:
            return self.italic or self.regular or self.bold_italic
        return self.regular or self.bold or self.italic or self.bold_italic

    def to_dict(self) -> dict[str, object]:
        return {
            "name": self.name,
            "bold": bool(self.bold or self.bold_italic),
            "italic": bool(self.italic or self.bold_italic),
        }


def _split_style(label: str) -> tuple[str, bool, bool]:
    """Разбирает «Arial Bold Italic» на семейство и начертание."""
    clean = label.split("(")[0].strip()
    low = clean.lower()
    for mark, bold, italic in _STYLES:
        # Начертание пишут и через пробел («Arial Bold»), и через дефис
        # («Pribambas-Regular») — так их называют сами файлы шрифтов.
        for joint in (" ", "-"):
            if low.endswith(joint + mark) or low.endswith(joint + mark.replace(" ", "")):
                cut = len(mark) + 1 if low.endswith(joint + mark) else len(mark.replace(" ", "")) + 1
                return clean[:-cut].strip(" -"), bold, italic
    # «Arial Black» и «Arial Narrow» — это отдельные семейства, а не начертания.
    return clean, False, False


def _font_dirs() -> list[Path]:
    dirs = [Path(os.environ.get("WINDIR", r"C:\Windows")) / "Fonts"]
    local = os.environ.get("LOCALAPPDATA")
    if local:
        dirs.append(Path(local) / "Microsoft" / "Windows" / "Fonts")
    return dirs


def _resolve(value: str) -> str:
    """Путь к файлу шрифта: в реестре бывает и одно имя, и полный путь."""
    candidate = Path(value)
    if candidate.is_absolute():
        return str(candidate) if candidate.is_file() else ""
    for folder in _font_dirs():
        found = folder / value
        if found.is_file():
            return str(found)
    return ""


def _read_branch(root: object) -> list[tuple[str, str]]:
    import winreg  # noqa: PLC0415 — модуль есть только на Windows

    try:
        key = winreg.OpenKey(root, _BRANCH)  # type: ignore[arg-type]
    except OSError:
        return []
    rows: list[tuple[str, str]] = []
    index = 0
    while True:
        try:
            label, value, _ = winreg.EnumValue(key, index)
        except OSError:
            break
        index += 1
        if isinstance(value, str):
            rows.append((label, value))
    return rows


_families: list[Family] | None = None


def families(refresh: bool = False) -> list[Family]:
    """Список семейств, отсортированный по имени.

    Читается один раз: шрифты в системе за время работы программы меняются
    редко, а обход реестра ради каждого текстового клипа не нужен.
    """
    global _families
    if _families is not None and not refresh:
        return _families

    found: dict[str, Family] = {}
    if sys.platform == "win32":
        import winreg  # noqa: PLC0415

        rows = _read_branch(winreg.HKEY_LOCAL_MACHINE) + _read_branch(winreg.HKEY_CURRENT_USER)
        for label, value in rows:
            # В одном файле может лежать несколько шрифтов («a.ttc») — реестр
            # перечисляет их через запятую в имени, берём первое.
            first = value.split(",")[0].strip()
            if Path(first).suffix.lower() not in _USABLE:
                continue
            path = _resolve(first)
            if not path:
                continue
            name, bold, italic = _split_style(label.split("&")[0])
            if not name:
                continue
            family = found.setdefault(name, Family(name=name))
            if bold and italic:
                family.bold_italic = family.bold_italic or path
            elif bold:
                family.bold = family.bold or path
            elif italic:
                family.italic = family.italic or path
            else:
                family.regular = family.regular or path

    _families = sorted(
        (item for item in found.values() if item.pick(False, False)),
        key=lambda item: item.name.lower(),
    )
    return _families


def path_for(name: str, bold: bool = False, italic: bool = False) -> str:
    """Файл шрифта под имя семейства и начертание.

    Неизвестное имя не повод отказываться рисовать: берём первое, что есть, —
    чаще всего это Arial. Иначе сборка падала бы из-за шрифта, которого нет на
    этом компьютере, хотя монтаж делали на другом.
    """
    for family in families():
        if family.name.lower() == name.lower():
            return family.pick(bold, italic)
    # Имя могли записать прежней версией — с начертанием в хвосте
    # («Pribambas-Regular»). Отрезаем его так же, как при чтении списка.
    short, _, _ = _split_style(name)
    for family in families():
        if family.name.lower() == short.lower():
            return family.pick(bold, italic)
    for fallback in ("Arial", "Segoe UI", "Tahoma"):
        for family in families():
            if family.name.lower() == fallback.lower():
                return family.pick(bold, italic)
    return families()[0].pick(bold, italic) if families() else ""


_line_heights: dict[str, float] = {}
_ascent_ratios: dict[str, float] = {}
_baseline_ratios: dict[str, float] = {}


def _hhea_metrics(path: str) -> tuple[float, float, float]:
    """Возвращает ``(line_height_ratio, ascent_in_line_ratio, css_baseline_ratio)`` из таблиц шрифта.

    ``css_baseline_ratio`` повторяет расчёт Windows/Chromium (DirectWrite):
    если в ``OS/2`` выключен флаг ``USE_TYPO_METRICS`` (бит 7 ``fsSelection``),
    берутся ``usWinAscent``/``usWinDescent``, иначе ``sTypoAscender``/``-sTypoDescender``
    (с откатом на ``hhea``). Положение базовой линии в строке:
    ``(line_height + A - D) / 2``.
    """
    ratio = 1.2
    asc_share = 0.8
    baseline_r = 0.95
    try:
        data = Path(path).read_bytes()
        base = struct.unpack(">I", data[12:16])[0] if data[:4] == b"ttcf" else 0
        count = struct.unpack(">H", data[base + 4 : base + 6])[0]
        tables: dict[bytes, int] = {}
        for index in range(count):
            entry = base + 12 + index * 16
            tables[data[entry : entry + 4]] = struct.unpack(">I", data[entry + 8 : entry + 12])[0]
        units = struct.unpack(">H", data[tables[b"head"] + 18 : tables[b"head"] + 20])[0]
        ascent, descent, gap = struct.unpack(">hhh", data[tables[b"hhea"] + 4 : tables[b"hhea"] + 10])
        span = ascent - descent
        if units > 0 and span > 0:
            total = span + gap
            ratio = total / units
            if total > 0:
                asc_share = ascent / total
            win_a = ascent / units
            win_d = -descent / units
            os2 = tables.get(b"OS/2")
            if os2 is not None and os2 + 78 <= len(data):
                fs_sel = struct.unpack_from(">H", data, os2 + 62)[0]
                if fs_sel & 0x80:
                    t_asc, t_desc = struct.unpack_from(">hh", data, os2 + 68)
                    if t_asc - t_desc > 0:
                        win_a = t_asc / units
                        win_d = -t_desc / units
                else:
                    w_asc, w_desc = struct.unpack_from(">HH", data, os2 + 74)
                    if w_asc + w_desc > 0:
                        win_a = w_asc / units
                        win_d = w_desc / units
            baseline_r = (ratio + win_a - win_d) / 2.0
    except (OSError, KeyError, struct.error, IndexError):
        pass
    return ratio, asc_share, baseline_r


def line_height(path: str) -> float:
    """Шаг между строками в долях размера букв — ровно как у ffmpeg."""
    if path not in _line_heights:
        _line_heights[path], _ascent_ratios[path], _baseline_ratios[path] = _hhea_metrics(path)
    return _line_heights[path]


def ascent_ratio(path: str) -> float:
    """Доля высоты строки, приходящаяся на ``ascent`` (от верха строки до базовой линии)."""
    if path not in _ascent_ratios:
        _line_heights[path], _ascent_ratios[path], _baseline_ratios[path] = _hhea_metrics(path)
    return _ascent_ratios[path]


def baseline_ratio(path: str) -> float:
    """Положение базовой линии в долях кегля от верха CSS-строки (как в окне просмотра)."""
    if path not in _baseline_ratios:
        _line_heights[path], _ascent_ratios[path], _baseline_ratios[path] = _hhea_metrics(path)
    return _baseline_ratios[path]


_cmaps: dict[str, frozenset[int]] = {}


def _codepoints(path: str) -> frozenset[int]:
    """Какие знаки есть в шрифте — по таблице `cmap` самого файла.

    Читаем подтаблицы формата 4 (основные знаки) и 12 (все остальные).
    Сломанный файл — пустое множество: тогда ничего и не подменяем.
    """
    if path in _cmaps:
        return _cmaps[path]
    found: set[int] = set()
    try:
        data = Path(path).read_bytes()
        base = struct.unpack(">I", data[12:16])[0] if data[:4] == b"ttcf" else 0
        count = struct.unpack(">H", data[base + 4 : base + 6])[0]
        cmap = 0
        for index in range(count):
            entry = base + 12 + index * 16
            if data[entry : entry + 4] == b"cmap":
                cmap = struct.unpack(">I", data[entry + 8 : entry + 12])[0]
        subtables = struct.unpack(">H", data[cmap + 2 : cmap + 4])[0]
        for index in range(subtables):
            platform, _, offset = struct.unpack(">HHI", data[cmap + 4 + index * 8 : cmap + 12 + index * 8])
            if platform not in (0, 3):
                continue
            at = cmap + offset
            kind = struct.unpack(">H", data[at : at + 2])[0]
            if kind == 4:
                pairs = struct.unpack(">H", data[at + 6 : at + 8])[0] // 2
                ends = at + 14
                starts = ends + pairs * 2 + 2
                for pair in range(pairs):
                    end = struct.unpack(">H", data[ends + pair * 2 : ends + pair * 2 + 2])[0]
                    start = struct.unpack(">H", data[starts + pair * 2 : starts + pair * 2 + 2])[0]
                    if start != 0xFFFF:
                        found.update(range(start, end + 1))
            elif kind == 12:
                groups = struct.unpack(">I", data[at + 12 : at + 16])[0]
                for group in range(groups):
                    start, end, _ = struct.unpack(">III", data[at + 16 + group * 12 : at + 28 + group * 12])
                    found.update(range(start, min(end, start + 0x10000) + 1))
    except (OSError, struct.error, IndexError):
        found = set()
    _cmaps[path] = frozenset(found)
    return _cmaps[path]


#: Знаки, которых в шрифте может не быть, и чем их заменить — по порядку,
#: первое, что в шрифте есть. Каждый вариант — пара «открывающий +
#: закрывающий»; у знаков без пары оба одинаковые. Замена всегда знак на
#: знак: окно меняет текст прямо при наборе, и курсор не должен съезжать.
_GLYPH_SWAPS = {
    '"': ("“”", "«»", "„“"),
    "'": ("‘’", "’’"),
    "«": ("““", '""'),
    "»": ("””", '""'),
    "“": ("««", '""'),
    "”": ("»»", '""'),
    "„": ("««", '""'),
    "‘": ("''",),
    "’": ("''",),
    "—": ("––", "--"),
    "–": ("--", "——"),
    "−": ("--", "––"),
    "‑": ("--",),
    "ё": ("ее",),
    "Ё": ("ЕЕ",),
    " ": ("  ",),
    "×": ("xx",),
    "•": ("··", "--"),
}


def glyph_swaps(path: str) -> dict[str, str]:
    """Каких знаков в шрифте нет и чем их заменить из того же шрифта.

    В фигурных шрифтах часто нет прямых кавычек, длинного тире, «ё». Окно
    подставляло недостающий знак из другого шрифта и показывало его, а
    ffmpeg на его месте не рисовал ничего. Чужой шрифт не подставляем: в
    своём оформлении он смотрится заплаткой, — берём похожий знак этого же
    шрифта. Ответ — пары «открывающий + закрывающий» (`_GLYPH_SWAPS`).
    """
    have = _codepoints(path)
    if not have:
        return {}
    swaps: dict[str, str] = {}
    for plain, options in _GLYPH_SWAPS.items():
        if ord(plain) in have:
            continue
        for pair in options:
            if all(ord(char) in have for char in pair):
                swaps[plain] = pair
                break
    return swaps


def missing_glyphs(path: str, text: str) -> str:
    """Знаки текста, которых в шрифте нет и заменить нечем, — по разу каждый.

    На их месте в готовом кадре будет пусто, а ffmpeg об этом молчит.
    Пробелы и переводы строк шрифту не нужны. Нечитаемый шрифт — пустой
    ответ: гадать, чего в нём нет, не будем.
    """
    have = _codepoints(path)
    if not have:
        return ""
    found: list[str] = []
    for char in fit_glyphs(text, glyph_swaps(path)):
        if char.isspace() or ord(char) in have or char in found:
            continue
        found.append(char)
    return "".join(found)


def fit_glyphs(text: str, swaps: dict[str, str]) -> str:
    """Знаки, которых нет в шрифте, — похожими из него же (`glyph_swaps`).

    У кавычек открывающая — в начале строки и после пробела или скобки,
    иначе закрывающая. То же правило у окна (`fitGlyphs`).
    """
    if not swaps:
        return text
    out: list[str] = []
    for index, char in enumerate(text):
        pair = swaps.get(char)
        if pair:
            before = text[index - 1] if index else " "
            char = pair[0] if before.isspace() or before in "([{\u00ab\u201c\u201e-\u2014" else pair[1]
        out.append(char)
    return "".join(out)
