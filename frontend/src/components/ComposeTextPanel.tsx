import { AnimClock, PlaceFields } from './ComposeAnimUi'
import { shownAt } from '../composeAnim'
import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import {
  AlignCenter,
  AlignLeft,
  AlignRight,
  Bold,
  ChevronDown,
  AudioLines,
  Clock,
  Highlighter,
  MicVocal,
  Italic,
  Search,
  Square,
  Star,
  Trash2,
  Type,
  X,
} from 'lucide-react'
import { api } from '../lib/api'
import { fitGlyphs } from '../lib/glyphs'
import { MissingGlyphs } from './MissingGlyphs'
import { Dropdown, Spinner } from './ui'
import { timeBySpeech, useSpeech } from '../lib/speech'
import { applySpanPatch, selectionStyle } from '../lib/textSpans'
import {
  HIGHLIGHT_DEFAULTS,
  OVAL_LINE,
  PLATE_SHAPES,
  plateGeometry,
  plateTransform,
  rememberStyle,
  restyled,
  savedStyle,
  shownAt as shownHighlights,
  styleOf,
  trimmed,
  wordByWord,
  type HighlightStyle,
  type PlateShape,
  type TextHighlight,
} from '../lib/highlights'
import { useFace } from './ComposeTextOverlay'
import { ColorButton } from './ColorPicker'
import {
  EFFECT_PIXELS,
  TEXT_DEFAULTS,
  effectDefaults,
  useCompose,
  type ComposeClip,
} from '../composeStore'

/**
 * Настройки надписи — в правой колонке, пока надпись выделена.
 *
 * Отдельное окно закрывало собой экран просмотра, и подбирать цвет или тень,
 * не видя кадра, было нельзя. Здесь кадр всегда перед глазами. Текст пишут и
 * тут, в поле, и прямо в кадре — что удобнее: правка в одном месте тут же
 * видна в другом.
 *
 * Места в колонке немного, поэтому всё, что можно показать значком, показано
 * значком, а эффекты спрятаны за галочками: пока галочка снята, эффекта нет и
 * его настроек не видно, но они помнятся и вернутся такими же.
 *
 * Размеры человек задаёт в пикселях кадра проекта — это привычная мера. Внутри
 * они хранятся долями высоты кадра, чтобы проект, собранный в другом
 * разрешении, выглядел так же.
 */

export interface FontRow {
  name: string
  bold: boolean
  italic: boolean
}

const FAVORITES_KEY = 'sgh.fontFavorites'

/** Готовые размеры букв, в пикселях кадра проекта. Вписать можно любой. */
const SIZE_PRESETS = [8, 10, 12, 14, 16, 18, 20, 24, 28, 32, 36, 40, 48, 56, 64, 72]

/**
 * Пределы размера букв. Сверху ограничиваем не из вредности: буквы в пару
 * тысяч пикселей не помещаются в кадр целиком, от надписи остаётся кусок
 * одной буквы, а окно тратит силы на то, чего не видно.
 */
const SIZE_MIN = 2
const SIZE_MAX = 300

/** Высота поля для текста, до которой оно растёт само; дальше — прокрутка. */
const TEXT_MAX_HEIGHT = 168

function readFavorites(): string[] {
  try {
    const saved = JSON.parse(localStorage.getItem(FAVORITES_KEY) ?? '[]')
    return Array.isArray(saved) ? saved.filter((item) => typeof item === 'string') : []
  } catch {
    return []
  }
}

/** Закрыть всплывающий список, если нажали мимо него. */
function useOutside(open: boolean, ref: React.RefObject<HTMLElement>, close: () => void) {
  useEffect(() => {
    if (!open) return
    const onDown = (event: MouseEvent) => {
      if (ref.current && !ref.current.contains(event.target as Node)) close()
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') close()
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [open, ref, close])
}

/**
 * Выбор шрифта: поиск и избранное.
 *
 * Шрифтов в системе сотни, и листать их подряд невозможно. Поиск сужает
 * список по мере набора, а звёздочка поднимает шрифт в самый верх — те пять,
 * которыми пользуются постоянно, всегда под рукой. Каждое имя написано своим
 * же шрифтом: выбирают глазами, а не по названию.
 */
export function FontPicker({
  value,
  fonts,
  onChange,
  up = false,
}: {
  value: string
  fonts: FontRow[] | null
  onChange: (name: string) => void
  /** Открывать список вверх — когда поле стоит у нижнего края окна. */
  up?: boolean
}) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [favorites, setFavorites] = useState<string[]>(readFavorites)
  const holder = useRef<HTMLDivElement>(null)
  useOutside(open, holder, () => setOpen(false))

  const toggleFavorite = (name: string) => {
    setFavorites((was) => {
      const next = was.includes(name) ? was.filter((item) => item !== name) : [...was, name]
      try {
        localStorage.setItem(FAVORITES_KEY, JSON.stringify(next))
      } catch {
        // Без памяти избранное проживёт до перезапуска — это не беда.
      }
      return next
    })
  }

  const rows = useMemo(() => {
    const needle = query.trim().toLowerCase()
    const found = (fonts ?? []).filter((item) => !needle || item.name.toLowerCase().includes(needle))
    const starred = found.filter((item) => favorites.includes(item.name))
    const rest = found.filter((item) => !favorites.includes(item.name))
    return { starred, rest }
  }, [fonts, query, favorites])

  const row = (item: FontRow) => (
    <li key={item.name} className="flex items-center">
      <button
        type="button"
        title={favorites.includes(item.name) ? 'Убрать из избранного' : 'В избранное — будет наверху списка'}
        onClick={() => toggleFavorite(item.name)}
        className="shrink-0 p-1.5 text-ink-faint hover:text-warn"
      >
        <Star size={13} className={favorites.includes(item.name) ? 'fill-warn text-warn' : ''} />
      </button>
      <button
        type="button"
        onClick={() => {
          onChange(item.name)
          setOpen(false)
        }}
        className={`min-w-0 flex-1 truncate rounded-md px-1.5 py-1 text-left text-[14px] hover:bg-surface-3 ${
          item.name === value ? 'text-accent-soft' : 'text-ink'
        }`}
        style={{ fontFamily: `"${item.name}", sans-serif` }}
      >
        {item.name}
      </button>
    </li>
  )

  return (
    <div ref={holder} className="relative">
      <button
        type="button"
        onClick={() => {
          setOpen((was) => !was)
          setQuery('')
        }}
        className="field flex w-full items-center gap-2 text-left"
        title="Шрифт"
      >
        <span className="min-w-0 flex-1 truncate text-[14px]" style={{ fontFamily: `"${value}", sans-serif` }}>
          {value}
        </span>
        <ChevronDown size={14} className="shrink-0 text-ink-faint" />
      </button>
      {open && (
        <div
          className={`absolute left-0 right-0 z-40 min-w-[240px] overflow-hidden rounded-xl border border-line bg-surface-2 shadow-xl ${
            up ? 'bottom-full mb-1' : 'top-full mt-1'
          }`}
        >
          <label className="flex items-center gap-2 border-b border-line-soft px-2.5 py-2">
            <Search size={13} className="shrink-0 text-ink-faint" />
            <input
              autoFocus
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Найти шрифт"
              className="min-w-0 flex-1 bg-transparent text-[12.5px] outline-none placeholder:text-ink-faint"
            />
          </label>
          <ul className="max-h-[300px] overflow-y-auto p-1">
            {!fonts && <li className="px-2 py-3 text-[12px] text-ink-faint">Читаю список шрифтов…</li>}
            {rows.starred.map(row)}
            {rows.starred.length > 0 && rows.rest.length > 0 && <li className="my-1 h-px bg-line-soft" />}
            {rows.rest.map(row)}
            {fonts && !rows.starred.length && !rows.rest.length && (
              <li className="px-2 py-3 text-[12px] text-ink-faint">Такого шрифта нет</li>
            )}
          </ul>
        </div>
      )}
    </div>
  )
}

/** Квадратная кнопка-значок: включено — подсвечена. */
export function IconToggle({
  active,
  title,
  disabled,
  onClick,
  className = '',
  children,
}: {
  active: boolean
  title: string
  disabled?: boolean
  onClick: () => void
  className?: string
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      title={title}
      disabled={disabled}
      onClick={onClick}
      className={`flex h-8 items-center justify-center rounded-lg border transition-colors disabled:opacity-30 ${
        className || 'w-8 shrink-0'
      } ${
        active ? 'border-accent bg-accent/20 text-accent-soft' : 'border-line-soft text-ink-dim hover:text-ink'
      }`}
    >
      {children}
    </button>
  )
}

/**
 * Цвет квадратиком: нажали — открылось своё окошко выбора цвета, с рабочей
 * пипеткой (`ColorPicker`).
 */
export function ColorSquare({
  value,
  title,
  onChange,
  compact = false,
}: {
  value: string
  title: string
  onChange: (value: string) => void
  compact?: boolean
}) {
  return (
    <ColorButton
      value={value}
      title={title}
      onChange={onChange}
      className={`flex shrink-0 items-center justify-center border border-line-soft hover:border-line ${
        compact ? 'h-6 w-6 rounded-md' : 'h-8 w-8 rounded-lg'
      }`}
    >
      <span
        className={`${compact ? 'h-4 w-4 rounded-[3px]' : 'h-5 w-5 rounded-[4px]'} ring-1 ring-black/40`}
        style={{ background: value }}
      />
    </ColorButton>
  )
}

/**
 * Ползунок с числом рядом. Ползунком подбирают на глаз, в поле вписывают
 * точное значение. Двойное нажатие по ползунку возвращает его на место: задеть
 * легко, а вспомнить, каким он был, — нет. Второе нажатие перехватываем ещё до
 * того, как ползунок прыгнет под курсор, иначе «вернуть» возвращало что попало.
 *
 * Поле держит набранное строкой и применяет по Enter или когда его оставили:
 * иначе на первой же цифре число подгонялось бы под пределы.
 */
export function SliderNumber({
  label,
  value,
  min,
  max,
  step = 1,
  unit,
  reset,
  onChange,
  stacked = false,
  marks,
  aside,
  readout,
  entryLimits,
  shown,
}: {
  /** Подпись; у подписанного сверху ползунка это может быть и кнопка. */
  label: React.ReactNode
  value: number
  min: number
  max: number
  step?: number
  unit: string
  /** Куда вернуть по двойному нажатию. */
  reset: number
  onChange: (value: number) => void
  /** Подпись строкой над ползунком — для длинных подписей. */
  stacked?: boolean
  /** Рекомендованные значения — подписи под шкалой, нажатие ставит значение. */
  /** ``hint`` — что даёт это значение, во всплывающей подсказке. */
  marks?: { value: number; label: string; hint?: string }[]
  /** Что стоит справа от подписи — например, часики ключей. */
  aside?: React.ReactNode
  /**
   * Вместо поля числа — готовая подпись значения: у шкалы, где само число
   * человеку ничего не говорит (качество сборки).
   */
  readout?: React.ReactNode
  /** Пределы набранного числа, если они шире шкалы. */
  entryLimits?: [number, number]
  /**
   * Какое число показывать в поле и как набранное перевести обратно — для
   * перевёрнутой шкалы (качество: вправо лучше, а число у кодека меньше).
   * Пределы `entryLimits` — в значениях шкалы.
   */
  shown?: { to: (value: number) => number; from: (number: number) => number }
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const apply = () => {
    if (draft === null) return
    const trimmed = draft.trim()
    if (trimmed !== '') {
      const typed = Number(trimmed.replace(',', '.'))
      const number = shown ? shown.from(typed) : typed
      const [low, high] = entryLimits ?? [min, max]
      if (Number.isFinite(number)) onChange(Math.min(high, Math.max(low, number)))
    }
    setDraft(null)
  }
  const range = (
    <input
        type="range"
        min={min}
        max={max}
        step={step}
        value={Math.min(max, Math.max(min, value))}
        title={readout ? 'Двойное нажатие вернёт обычное значение' : `Двойное нажатие вернёт ${reset} ${unit}`}
        onMouseDown={(event) => {
          if (event.detail < 2) return
          event.preventDefault()
          onChange(reset)
        }}
        onChange={(event) => onChange(Number(event.target.value))}
        className={marks?.length ? 'w-full' : 'min-w-0 flex-1'}
      />
  )
  // Подписи рекомендованных значений под шкалой. Эффект считается не сразу —
  // стабилизатор и вовсе минуты, — и искать хорошее значение наугад долго.
  // Метка стоит ровно под своим делением: поправка на ширину бегунка, иначе у
  // краёв шкалы она съезжала бы от него.
  // Метки стоят плотно, если соседние ближе чем на полшкалы: шкала в колонке
  // шириной в полторы сотни пикселей, и слова соседних подписей налезали
  // друг на друга. Тогда подписи идут лесенкой — соседи в разных рядах.
  // Подписи-буквы (S, M, L) не налезают и стоят в один ряд.
  const crowded = Boolean(
    marks?.some((mark) => mark.label.length > 2) &&
      marks?.some((mark, index) => index > 0 && (mark.value - marks[index - 1].value) / (max - min) < 0.6),
  )
  const scale = marks?.length ? (
    <div className="min-w-0 flex-1">
      {range}
      <div className={`relative ${crowded ? 'h-[30px]' : 'h-3.5'}`}>
        {marks.map((mark, index) => {
          const share = (mark.value - min) / (max - min)
          // Тесно — каждая вторая подпись уходит строкой ниже, на длинной
          // риске: шкала в колонке узкая, и слова налезали друг на друга.
          const lower = crowded && index % 2 === 1
          const near = Math.abs(value - mark.value) <= (max - min) * 0.02
          // У самых краёв подпись не по центру деления, а прижата внутрь:
          // иначе она выступала бы за шкалу.
          const edge = share < 0.12 ? 'start' : share > 0.88 ? 'end' : 'middle'
          return (
            <button
              // По номеру, а не по значению: при совпавших значениях
              // одинаковые ключи оставляли на шкале лишние подписи.
              key={index}
              type="button"
              onClick={() => onChange(mark.value)}
              title={(() => {
                const number = Math.round((shown ? shown.to(mark.value) : mark.value) * 10) / 10
                if (mark.hint) return readout ? mark.hint : `${mark.hint} — ${number}${unit ? ' ' + unit : ''}`
                return readout ? `Поставить «${mark.label}»` : `Поставить ${number}${unit ? ' ' + unit : ''}`
              })()}
              className={`absolute top-0 whitespace-nowrap text-[9.5px] leading-none transition-colors ${
                edge === 'middle' ? '-translate-x-1/2' : edge === 'end' ? '-translate-x-full' : ''
              } ${near ? 'text-accent-soft' : 'text-ink-faint hover:text-ink-dim'}`}
              style={{ left: `calc(${share * 100}% + ${(0.5 - share) * 12}px)` }}
            >
              <span
                className={`mb-0.5 block w-px bg-current ${lower ? 'h-[16px] opacity-50' : 'h-1'} ${
                  edge === 'middle' ? 'mx-auto' : edge === 'end' ? 'ml-auto' : ''
                }`}
              />
              {mark.label}
            </button>
          )
        })}
      </div>
    </div>
  ) : (
    range
  )
  // Поле числа. В строке с ползунком ему тесно: «кбит/с» не влезало, и
  // нельзя было понять, 700 там или 7000, — поэтому у подписанного сверху
  // ползунка число стоит в строке названия, где места хватает.
  const maxEntry = Math.max(Math.abs(entryLimits?.[0] ?? min), Math.abs(entryLimits?.[1] ?? max))
  const stackedWidth =
    maxEntry >= 10000
      ? 'w-[48px]'
      : maxEntry >= 1000
        ? 'w-[38px]'
        : unit.length >= 2
          ? 'w-[34px]'
          : 'w-[28px]'
  const entry = (
    <label
      className={`flex shrink-0 items-center rounded-md border border-line-soft bg-surface-2 ${
        stacked ? 'px-1.5' : 'w-[56px] px-1.5'
      }`}
    >
      <input
        value={draft ?? String(Math.round((shown ? shown.to(value) : value) * 10) / 10)}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={apply}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            apply()
            event.currentTarget.blur()
          } else if (event.key === 'Escape') {
            setDraft(null)
            event.currentTarget.blur()
          }
        }}
        className={`${
          stacked ? stackedWidth : 'w-full'
        } min-w-0 bg-transparent py-1 text-right font-mono text-[11.5px] tabular-nums outline-none`}
      />
      {unit && <span className="ml-1.5 whitespace-nowrap text-[10px] text-ink-faint">{unit}</span>}
    </label>
  )
  const row = (
    <div className={`flex gap-2 ${marks?.length ? 'items-start' : 'items-center'}`}>
      {!stacked && <span className="w-[66px] shrink-0 text-[11.5px] text-ink-dim">{label}</span>}
      {scale}
      {!stacked && entry}
    </div>
  )
  if (!stacked) return row
  return (
    <div className="space-y-1">
      <div className="flex items-center gap-1">
        <span className="block min-w-0 flex-1 whitespace-nowrap text-[11.5px] text-ink-dim">{label}</span>
        {readout ?? entry}
        {aside}
      </div>
      {row}
    </div>
  )
}

/** Галочка, за которой прячутся настройки эффекта. */
export function EffectSection({
  label,
  on,
  onToggle,
  aside,
  children,
}: {
  label: string
  on: boolean
  onToggle: (value: boolean) => void
  aside?: React.ReactNode
  children: React.ReactNode
}) {
  return (
    <div className="space-y-2.5 border-t border-line-soft pt-3">
      <div className="flex items-center justify-between gap-2">
        <label className="flex cursor-pointer items-center gap-2 text-[12.5px] font-medium">
          <input
            type="checkbox"
            checked={on}
            onChange={(event) => onToggle(event.target.checked)}
            className="h-3.5 w-3.5 accent-[var(--color-accent)]"
          />
          {label}
        </label>
        {on && aside}
      </div>
      {on && <div className="space-y-2.5 pl-1">{children}</div>}
    </div>
  )
}

/** Размер букв: число и выпадающий список готовых. */
export function SizeField({
  pixels,
  onChange,
  max = SIZE_MAX,
  unitTitle = 'в пикселях кадра',
}: {
  pixels: number
  onChange: (value: number) => void
  /** Верхний предел: у картинки в тысячи точек буквы бывают крупнее кадра. */
  max?: number
  unitTitle?: string
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const [open, setOpen] = useState(false)
  const holder = useRef<HTMLDivElement>(null)
  useOutside(open, holder, () => setOpen(false))
  const apply = () => {
    if (draft === null) return
    const number = Number(draft.replace(',', '.'))
    if (Number.isFinite(number) && number > 0) onChange(Math.min(max, Math.max(SIZE_MIN, number)))
    setDraft(null)
  }
  return (
    <div ref={holder} className="relative flex w-[84px] shrink-0 items-center rounded-lg border border-line-soft bg-surface-2">
      <input
        value={draft ?? String(pixels)}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={apply}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            apply()
            event.currentTarget.blur()
          } else if (event.key === 'Escape') {
            setDraft(null)
            event.currentTarget.blur()
          }
        }}
        title={`Размер букв, ${unitTitle}: от ${SIZE_MIN} до ${max}`}
        className="h-8 w-full min-w-0 bg-transparent pl-2 font-mono text-[12.5px] tabular-nums outline-none"
      />
      <button
        type="button"
        title="Готовые размеры"
        onClick={() => setOpen((was) => !was)}
        className="flex h-8 w-6 shrink-0 items-center justify-center text-ink-faint hover:text-ink"
      >
        <ChevronDown size={13} />
      </button>
      {open && (
        <ul className="absolute right-0 top-full z-40 mt-1 max-h-[260px] w-[84px] overflow-y-auto rounded-xl border border-line bg-surface-2 p-1 shadow-xl">
          {SIZE_PRESETS.map((size) => (
            <li key={size}>
              <button
                type="button"
                onClick={() => {
                  onChange(size)
                  setOpen(false)
                }}
                className={`w-full rounded-md px-2 py-1 text-left font-mono text-[12px] tabular-nums hover:bg-surface-3 ${
                  size === pixels ? 'text-accent-soft' : 'text-ink'
                }`}
              >
                {size}
              </button>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}

/**
 * Поле для текста: маленькое, растёт вместе с текстом и упирается в предел —
 * дальше обычная прокрутка, чтобы длинная надпись не заняла всю колонку.
 */
function TextBox({
  value,
  swaps,
  onChange,
  onPick,
  onSelectRange,
}: {
  value: string
  /** Знаки, которых нет в шрифте, и их замены (`fitGlyphs`). */
  swaps?: Record<string, string>
  onChange: (value: string) => void
  /** Что выделено мышью в поле — для «Выделить слово». */
  onPick?: (range: [number, number]) => void
  /** Выделение для прямого цвета и размера букв (включая пустые строки). */
  onSelectRange?: (range: [number, number] | null) => void
}) {
  const area = useRef<HTMLTextAreaElement>(null)
  // Высоту подгоняем до отрисовки, иначе поле на миг мигало бы прежней.
  useLayoutEffect(() => {
    const node = area.current
    if (!node) return
    node.style.height = 'auto'
    node.style.height = `${Math.min(node.scrollHeight + 2, TEXT_MAX_HEIGHT)}px`
  }, [value])
  const reportSelection = (node: HTMLTextAreaElement) => {
    if (document.activeElement !== node) return
    const start = node.selectionStart
    const end = node.selectionEnd
    onPick?.([start, end])
    onSelectRange?.(end > start ? [start, end] : null)
  }
  return (
    <textarea
      ref={area}
      rows={1}
      value={value}
      onChange={(event) => {
        const node = event.target
        const fitted = fitGlyphs(node.value, swaps)
        if (fitted !== node.value) {
          // Замена знак на знак — курсор ставим туда же, где он был.
          const [start, end] = [node.selectionStart, node.selectionEnd]
          node.value = fitted
          node.setSelectionRange(start, end)
        }
        onChange(fitted)
      }}
      onFocus={() => useCompose.getState().mark()}
      onSelect={(event) => reportSelection(event.currentTarget)}
      onKeyUp={(event) => reportSelection(event.currentTarget)}
      onMouseUp={(event) => reportSelection(event.currentTarget)}
      placeholder="Что написать"
      className="field block w-full resize-none overflow-y-auto leading-snug"
      style={{ maxHeight: TEXT_MAX_HEIGHT }}
    />
  )
}

/** Секунды внутри надписи: число с двумя знаками, двойное нажатие — по игле. */
function TimeBox({
  value,
  title,
  onChange,
  onPlayhead,
}: {
  value: number
  title: string
  onChange: (value: number) => void
  onPlayhead: () => void
}) {
  const [draft, setDraft] = useState<string | null>(null)
  const done = () => {
    if (draft === null) return
    const number = Number(draft.replace(',', '.'))
    if (Number.isFinite(number) && number >= 0) onChange(Math.round(number * 100) / 100)
    setDraft(null)
  }
  return (
    <input
      value={draft ?? value.toFixed(2)}
      title={title}
      onChange={(event) => setDraft(event.target.value)}
      onBlur={done}
      onKeyDown={(event) => {
        if (event.key === 'Enter') (event.target as HTMLInputElement).blur()
      }}
      onDoubleClick={onPlayhead}
      className="field h-5 w-12 rounded-md px-1 text-center font-mono text-[11px]"
    />
  )
}

/** Маленькая кнопка строки списка слов: без рамки, чтобы строки были низкими. */
function RowButton({
  active = false,
  title,
  onClick,
  children,
}: {
  active?: boolean
  title: string
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      title={title}
      onClick={onClick}
      className={`flex h-5 w-5 shrink-0 items-center justify-center rounded transition-colors ${
        active ? 'text-accent-soft hover:bg-surface-3' : 'text-ink-faint hover:bg-surface-3 hover:text-ink'
      }`}
    >
      {children}
    </button>
  )
}

/**
 * Образец подложки: слово на тёмной плашке, подложка той формы и того
 * цвета, что выйдут в кадре, — чтобы выбирать по виду, а не по названию.
 * Геометрия та же, что у надписи (`plateGeometry`), в масштабе образца.
 */
let sampleWidth = 0

/** Ширина слова образца — мерим один раз тем же шрифтом, что у окна. */
function sampleWord(size: number): number {
  if (!sampleWidth) {
    const ruler = document.createElement('canvas').getContext('2d')
    if (!ruler) return size * 3.2
    ruler.font = `700 ${size}px ${getComputedStyle(document.body).fontFamily}`
    sampleWidth = ruler.measureText('Слово').width
  }
  return sampleWidth
}

function PlateSample({ shape, colour, letters }: { shape: PlateShape; colour: string; letters: string }) {
  const size = 15
  const band = size * 0.72
  const pad = size * 0.12
  const word = sampleWord(size)
  const rect = plateGeometry(shape, 0, word + 2 * pad, 0, band, pad, size)
  const line = shape === 'oval' ? Math.max(1.2, OVAL_LINE * size) : 0
  const half = Math.min(rect.height / 2, rect.width / 2)
  return (
    <span className="relative flex h-9 w-[92px] shrink-0 items-center justify-center overflow-hidden rounded-md bg-[#1b1b1b]">
      <span className="relative" style={{ width: word + 2 * pad, height: band }}>
        <span
          className="absolute"
          style={{
            left: rect.left - line / 2,
            top: rect.top + band / 2 - line / 2,
            width: rect.width + line,
            height: rect.height + line,
            background: line ? undefined : colour,
            border: line ? `${line}px solid ${colour}` : undefined,
            borderRadius: line
              ? '50%'
              : shape === 'pill' || shape === 'underline'
                ? half
                : Math.min(0.15 * size, half),
            transform: plateTransform(shape),
          }}
        />
        <span
          className="absolute inset-0 flex items-center justify-center font-bold"
          style={{
            fontSize: size,
            lineHeight: 1,
            color: letters,
            // Обводка, как у субтитров: жёлтые буквы на жёлтой подложке иначе пропадают.
            WebkitTextStroke: '1.5px #000',
            paintOrder: 'stroke fill',
          }}
        >
          Слово
        </span>
      </span>
    </span>
  )
}

/**
 * Выделенные слова: своим цветом букв или подложкой (`lib/highlights.ts`).
 *
 * Вид — один на все выделения надписи: цвет букв и подложку настраивают
 * один раз, а не у каждого слова. Последний выбранный вид запоминается и
 * достаётся следующей надписи. Слово выделяют мышью в поле текста и
 * нажимают «Выделить»; «Слово за словом» раскладывает все слова сразу по
 * времени (по числу букв). «Убрать все» снимает все выделения разом.
 *
 * Слова — плотный список строк одной высоты: время стоит в той же строке,
 * поэтому при сужении колонки строки не прыгают, а длинное слово
 * обрезается. Слово, видное под иглой, подсвечено; нажатие по слову ставит
 * иглу на его начало — так подгоняют время под речь.
 */
function HighlightList({ clip, picked }: { clip: ComposeClip; picked: [number, number] | null }) {
  const updateClip = useCompose((state) => state.updateClip)
  const mark = useCompose((state) => state.mark)
  const playhead = useCompose((state) => state.playhead)
  const setPlayhead = useCompose((state) => state.setPlayhead)
  const speech = useSpeech()
  const text = clip.text ?? ''
  const list = clip.highlights ?? []
  const range = picked ? trimmed(text, picked[0], picked[1]) : null
  const ready = Boolean(range && range[1] > range[0])
  const moving = ['x', 'y', 'fontSize'].some((field) => (clip.anim?.[field]?.length ?? 0) > 1)
  // Где игла внутри надписи — для «от иглы» и «до иглы».
  const local = Math.round(Math.min(clip.duration, Math.max(0, playhead - clip.start)) * 100) / 100
  const inside = playhead >= clip.start && playhead < clip.start + clip.duration
  const visible = new Set(inside ? shownHighlights(list, playhead - clip.start) : [])
  const style = list.length ? styleOf(list[0]) : savedStyle()

  const save = (next: TextHighlight[]) => {
    mark()
    updateClip(clip.id, { highlights: next })
  }
  const change = (index: number, patch: Partial<TextHighlight>) =>
    save(list.map((item, spot) => (spot === index ? { ...item, ...patch } : item)))
  const restyle = (patch: Partial<HighlightStyle>) => {
    const next = { ...style, ...patch }
    rememberStyle(next)
    save(restyled(list, next))
  }

  return (
    <div className="space-y-1.5">
      {/* Кнопки — значками, как остальные в панели: словами они не
          помещались в узкую колонку. Что делает каждая — в подсказке. */}
      <div className="flex items-center gap-1.5">
        <span className="min-w-0 flex-1 truncate text-[12.5px] font-medium">Выделение слов</span>
        <IconToggle
          active={false}
          disabled={!ready}
          title={
            ready
              ? 'Выделить: выбранное в поле — своим цветом или подложкой'
              : 'Выделить: сначала выделите слово мышью в поле текста'
          }
          onClick={() => {
            if (!range) return
            const [start, end] = range
            if (list.some((item) => item.start === start && item.end === end)) return
            save([...list, { ...style, start, end }])
          }}
        >
          <Highlighter size={14} />
        </IconToggle>
        <IconToggle
          active={false}
          disabled={!text.trim()}
          title="Слово за словом: подсветить слова по очереди на всю длину надписи. Время делится по числу букв — это черновик, подгоните его под речь"
          onClick={() => {
            mark()
            updateClip(clip.id, { highlights: wordByWord(text, clip.duration, style), speechTimed: false })
          }}
        >
          <MicVocal size={14} />
        </IconToggle>
        {/* Время по голосу — только когда Whisper подключён: без него
            кнопка ничего бы не умела. */}
        {speech.status?.ready && (
          <IconToggle
            active={false}
            disabled={!text.trim() || speech.busy}
            title={
              speech.busy
                ? 'Распознаю речь… Первый раз ролик расшифровывается целиком, дальше — мгновенно'
                : 'Время по речи: подсветить слова по очереди ровно тогда, когда их произносят'
            }
            onClick={() => void timeBySpeech([clip.id])}
          >
            {speech.busy ? <Spinner size={14} /> : <AudioLines size={14} />}
          </IconToggle>
        )}
        {list.length > 0 && (
          <IconToggle active={false} title="Убрать все выделения" onClick={() => save([])}>
            <Trash2 size={14} />
          </IconToggle>
        )}
      </div>
      {list.length > 0 && (
        <div className="overflow-hidden rounded-lg border border-line-soft">
          {/* Вид всех выделений — шапкой списка. */}
          <div className="flex flex-wrap items-center gap-1 border-b border-line-soft bg-surface-2/60 px-1.5 py-1">
            <IconToggle
              active={Boolean(style.color)}
              title="Цвет букв выделенных слов"
              onClick={() => restyle({ color: style.color ? '' : savedStyle().color || HIGHLIGHT_DEFAULTS.color })}
            >
              <Type size={14} />
            </IconToggle>
            {style.color && <ColorSquare value={style.color} title="Цвет букв" onChange={(value) => restyle({ color: value })} />}
            <IconToggle active={style.box} title="Подложка под выделенными словами" onClick={() => restyle({ box: !style.box })}>
              <Square size={14} />
            </IconToggle>
            {style.box && (
              <ColorSquare value={style.boxColor} title="Цвет подложки" onChange={(value) => restyle({ boxColor: value })} />
            )}
            {style.box && (
              <Dropdown
                value={style.boxShape ?? 'rect'}
                title="Форма подложки"
                options={PLATE_SHAPES.map((item) => ({
                  ...item,
                  preview: (
                    <PlateSample shape={item.value} colour={style.boxColor} letters={style.color || clip.textColor || '#ffffff'} />
                  ),
                }))}
                onChange={(value) => restyle({ boxShape: value })}
                className="flex h-8 shrink-0 items-center overflow-hidden rounded-lg border border-line-soft hover:border-line [&>span]:h-full [&>span]:rounded-none"
              >
                <PlateSample
                  shape={style.boxShape ?? 'rect'}
                  colour={style.boxColor}
                  letters={style.color || clip.textColor || '#ffffff'}
                />
              </Dropdown>
            )}
          </div>
          <div className="max-h-56 overflow-y-auto py-0.5">
            {list.map((item, index) => {
              const timed = item.shownFrom != null || item.shownTo != null
              const word = text.slice(item.start, item.end) || '—'
              return (
                <div
                  key={`${item.start}-${item.end}-${index}`}
                  className="flex h-6 items-center gap-1 px-1.5 hover:bg-surface-3/50"
                >
                  <button
                    type="button"
                    title={`${word} — поставить иглу на начало выделения`}
                    onClick={() => setPlayhead(clip.start + (item.shownFrom ?? 0))}
                    className={`min-w-0 flex-1 truncate text-left text-[12px] ${
                      visible.has(item) ? 'text-accent-soft' : 'text-ink'
                    }`}
                  >
                    {word}
                  </button>
                  {timed && (
                    <>
                      <TimeBox
                        value={item.shownFrom ?? 0}
                        title="С какой секунды надписи видно выделение. Двойное нажатие — поставить по игле"
                        onChange={(value) => change(index, { shownFrom: value })}
                        onPlayhead={() => change(index, { shownFrom: local })}
                      />
                      <span className="text-[11px] text-ink-faint">–</span>
                      <TimeBox
                        value={item.shownTo ?? clip.duration}
                        title="До какой секунды надписи видно выделение. Двойное нажатие — поставить по игле"
                        onChange={(value) => change(index, { shownTo: value })}
                        onPlayhead={() => change(index, { shownTo: local })}
                      />
                    </>
                  )}
                  <RowButton
                    active={timed}
                    title={timed ? 'Видно всё время' : 'Выделение видно не всё время, а с секунды по секунду'}
                    onClick={() =>
                      change(
                        index,
                        timed
                          ? { shownFrom: null, shownTo: null }
                          : { shownFrom: local, shownTo: Math.min(clip.duration, Math.round((local + 1) * 100) / 100) },
                      )
                    }
                  >
                    <Clock size={12} />
                  </RowButton>
                  <RowButton title="Убрать выделение" onClick={() => save(list.filter((_, spot) => spot !== index))}>
                    <X size={12} />
                  </RowButton>
                </div>
              )
            })}
          </div>
        </div>
      )}
      {list.length > 0 && moving && (
        <p className="text-[11px] leading-snug text-warn">
          Надпись движется по ключам — выделение у неё не рисуется. Уберите ключи положения и размера.
        </p>
      )}
    </div>
  )
}

export function ComposeTextPanel({ clip }: { clip: ComposeClip }) {
  const updateClip = useCompose((state) => state.updateClip)
  const height = useCompose((state) => state.height)
  const playhead = useCompose((state) => state.playhead)
  const applyValues = useCompose((state) => state.applyValues)
  const mark = useCompose((state) => state.mark)
  const [fonts, setFonts] = useState<FontRow[] | null>(null)

  useEffect(() => {
    let alive = true
    api
      .fonts()
      .then((data) => {
        if (alive) setFonts(data.fonts)
      })
      .catch(() => {
        // Без списка шрифтов надпись всё равно нарисуется — тем шрифтом, что
        // найдётся, — поэтому молча оставляем пустой список.
        if (alive) setFonts([])
      })
    return () => {
      alive = false
    }
  }, [])

  const v = { ...TEXT_DEFAULTS, ...clip }
  const put = (patch: Partial<ComposeClip>) => updateClip(clip.id, patch)
  // Пиксели кадра проекта ⇄ доли высоты кадра.
  const px = (share: number) => Math.round(share * height * 10) / 10
  const fraction = (pixels: number) => pixels / height
  const family = fonts?.find((item) => item.name === v.font)
  const face = useFace(v.font, v.bold, v.italic)
  const stock = effectDefaults(height)
  const [picked, setPicked] = useState<[number, number] | null>(null)
  const textSelection = useCompose((state) => state.textSelection)
  const setTextSelection = useCompose((state) => state.setTextSelection)
  const activeSel =
    textSelection &&
    textSelection.clipId === clip.id &&
    textSelection.end > textSelection.start &&
    textSelection.start < v.text.length
      ? ([textSelection.start, Math.min(v.text.length, textSelection.end)] as [number, number])
      : null
  const baseStyle = { color: v.textColor, fontSize: v.fontSize, font: v.font }
  const selStyle = activeSel ? selectionStyle(v.text, v.textSpans ?? [], activeSel, baseStyle) : null

  return (
    <div className="space-y-3.5">
      <h3 className="text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-faint">Надпись</h3>

      {/* Положение числами, с часиками: надпись можно вести по кадру. */}
      <PlaceFields clip={clip} size={false} />

      <TextBox
        value={v.text}
        swaps={face?.swaps}
        onChange={(text) => put({ text, name: text.split('\n')[0] || 'Текст' })}
        onPick={setPicked}
        onSelectRange={(range) => setTextSelection(range ? { clipId: clip.id, start: range[0], end: range[1] } : null)}
      />
      {(v.textSpans?.length ?? 0) > 0 && (
        <div className="flex justify-end text-[11px]">
          <button
            type="button"
            title="Вернуть всем кускам общий цвет, шрифт и размер надписи"
            onClick={() => {
              mark()
              put({ textSpans: [] })
            }}
            className="text-ink-faint hover:text-ink"
          >
            Сбросить стили
          </button>
        </div>
      )}
      <MissingGlyphs font={v.font} bold={v.bold} italic={v.italic} text={v.text} />

      <div className="flex items-center gap-2">
        <div className="min-w-0 flex-1">
          <FontPicker
            value={selStyle ? selStyle.font : v.font}
            fonts={fonts}
            onChange={(name) => {
              mark()
              if (activeSel) {
                if (activeSel[0] === 0 && activeSel[1] >= v.text.length) {
                  const rest = (v.textSpans ?? [])
                    .map(({ font: _fn, ...other }) => other)
                    .filter((s) => Boolean(s.color || s.fontSize))
                  put({ font: name, textSpans: rest })
                } else {
                  put({ textSpans: applySpanPatch(v.text, v.textSpans ?? [], activeSel, { font: name }, baseStyle) })
                }
              } else {
                put({ font: name })
              }
            }}
          />
        </div>
        {/* Размер букв: если в тексте выделен кусок — меняет только его (включая пустые строки). */}
        <SizeField
          pixels={Math.round((selStyle ? selStyle.fontSize : shownAt(v, playhead).fontSize!) * height)}
          unitTitle={activeSel ? 'выделенного участка в пикселях' : 'в пикселях кадра'}
          onChange={(value) => {
            mark()
            const frac = fraction(value)
            if (activeSel) {
              if (activeSel[0] === 0 && activeSel[1] >= v.text.length) {
                const rest = (v.textSpans ?? [])
                  .map(({ fontSize: _f, ...other }) => other)
                  .filter((s) => Boolean(s.color || s.font))
                put({ fontSize: frac, textSpans: rest })
              } else {
                put({ textSpans: applySpanPatch(v.text, v.textSpans ?? [], activeSel, { fontSize: frac }, baseStyle) })
              }
            } else {
              applyValues(clip.id, { fontSize: frac })
            }
          }}
        />
        {!activeSel && <AnimClock clip={clip} group="fontSize" />}
      </div>

      {/* Цвет, начертание и выравнивание — одной строкой значков. */}
      <div className="flex items-center gap-1.5">
        <ColorSquare
          value={selStyle ? selStyle.color : v.textColor}
          title={activeSel ? 'Цвет выделенного текста' : 'Цвет букв'}
          onChange={(value) => {
            if (activeSel) {
              if (activeSel[0] === 0 && activeSel[1] >= v.text.length) {
                const rest = (v.textSpans ?? [])
                  .map(({ color: _c, ...other }) => other)
                  .filter((s) => Boolean(s.fontSize || s.font))
                put({ textColor: value, textSpans: rest })
              } else {
                put({ textSpans: applySpanPatch(v.text, v.textSpans ?? [], activeSel, { color: value }, baseStyle) })
              }
            } else {
              put({ textColor: value })
            }
          }}
        />
        <span className="mx-0.5 h-5 w-px bg-line-soft" />
        <IconToggle
          active={v.bold}
          disabled={Boolean(family && !family.bold)}
          title={family && !family.bold ? 'У этого шрифта нет жирного начертания' : 'Жирный'}
          onClick={() => put({ bold: !v.bold })}
        >
          <Bold size={14} />
        </IconToggle>
        <IconToggle
          active={v.italic}
          disabled={Boolean(family && !family.italic)}
          title={family && !family.italic ? 'У этого шрифта нет курсива' : 'Курсив'}
          onClick={() => put({ italic: !v.italic })}
        >
          <Italic size={14} />
        </IconToggle>
        <span className="mx-0.5 h-5 w-px bg-line-soft" />
        <IconToggle active={v.align === 'left'} title="По левому краю" onClick={() => put({ align: 'left' })}>
          <AlignLeft size={14} />
        </IconToggle>
        <IconToggle active={v.align === 'center'} title="По центру" onClick={() => put({ align: 'center' })}>
          <AlignCenter size={14} />
        </IconToggle>
        <IconToggle active={v.align === 'right'} title="По правому краю" onClick={() => put({ align: 'right' })}>
          <AlignRight size={14} />
        </IconToggle>
      </div>

      <EffectSection
        label="Обводка"
        on={v.strokeOn}
        onToggle={(value) =>
          // Включили, а толщины нет (надпись из прежней версии) — даём
          // обычную, чтобы эффект было видно сразу.
          put(value && !(v.stroke > 0) ? { strokeOn: true, stroke: stock.stroke } : { strokeOn: value })
        }
        aside={<ColorSquare compact value={v.strokeColor} title="Цвет обводки" onChange={(value) => put({ strokeColor: value })} />}
      >
        <SliderNumber
          label="Толщина"
          value={px(v.stroke)}
          min={0.5}
          max={16}
          step={0.5}
          unit="px"
          // Набрать можно и толще шкалы — для крупных букв.
          entryLimits={[0.5, 40]}
          reset={EFFECT_PIXELS.stroke}
          onChange={(value) => put({ stroke: fraction(value) })}
        />
      </EffectSection>

      <EffectSection
        label="Тень"
        on={v.shadowOn}
        onToggle={(value) =>
          // Тень на нулях не видна вовсе — включая её, ставим обычный сдвиг.
          put(
            value && !v.shadowX && !v.shadowY
              ? { shadowOn: true, shadowX: stock.shadowX, shadowY: stock.shadowY, shadowAlpha: stock.shadowAlpha }
              : { shadowOn: value },
          )
        }
        aside={<ColorSquare compact value={v.shadowColor} title="Цвет тени" onChange={(value) => put({ shadowColor: value })} />}
      >
        <div className="space-y-2">
          <SliderNumber
            label="Вправо"
            value={px(v.shadowX)}
            min={-10}
            max={10}
            step={0.5}
            unit="px"
            reset={EFFECT_PIXELS.shadowX}
            onChange={(value) => put({ shadowX: fraction(value) })}
          />
          <SliderNumber
            label="Вниз"
            value={px(v.shadowY)}
            min={-10}
            max={10}
            step={0.5}
            unit="px"
            reset={EFFECT_PIXELS.shadowY}
            onChange={(value) => put({ shadowY: fraction(value) })}
          />
          <SliderNumber
            label="Видимость"
            value={Math.round(v.shadowAlpha * 100)}
            min={0}
            max={100}
            unit="%"
            reset={75}
            onChange={(value) => put({ shadowAlpha: value / 100 })}
          />
          <SliderNumber
            label="Размытие"
            value={px(v.shadowBlur)}
            min={0}
            max={30}
            step={0.5}
            unit="px"
            reset={0}
            onChange={(value) => put({ shadowBlur: fraction(value) })}
          />
        </div>
      </EffectSection>

      <EffectSection
        label="Подложка"
        on={v.box}
        onToggle={(value) => put({ box: value })}
        aside={<ColorSquare compact value={v.boxColor} title="Цвет подложки" onChange={(value) => put({ boxColor: value })} />}
      >
        <div className="space-y-2">
          <SliderNumber
            label="Видимость"
            value={Math.round(v.boxAlpha * 100)}
            min={0}
            max={100}
            unit="%"
            reset={50}
            onChange={(value) => put({ boxAlpha: value / 100 })}
          />
          <SliderNumber
            label="Отступ"
            value={px(v.boxPad)}
            min={0}
            max={40}
            unit="px"
            entryLimits={[0, 200]}
            reset={EFFECT_PIXELS.boxPad}
            onChange={(value) => put({ boxPad: fraction(value) })}
          />
          <SliderNumber
            label="Скругление"
            value={px(v.boxRadius)}
            min={0}
            max={60}
            unit="px"
            reset={0}
            onChange={(value) => put({ boxRadius: fraction(value) })}
          />
        </div>
      </EffectSection>

      {/* Выделение слов — последним: сначала задают шрифт и вид надписи,
          а подсветку слов и её время — уже поверх готового вида. */}
      <div className="border-t border-line-soft pt-3">
        <HighlightList clip={clip} picked={picked} />
      </div>
    </div>
  )
}
