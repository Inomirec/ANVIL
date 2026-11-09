import { useState } from 'react'
import { ArrowLeftRight } from 'lucide-react'
import { Toggle } from './ui'

/**
 * Каким делать субтитр-фразу: предел в словах или знаках и длинные фразы в
 * две строки. Общий у монтажа и «Обработки» и запоминается: это привычка,
 * а не настройка конкретного ролика. Делит сервер (`speech.phrases`):
 * длинная фраза — поровну, без одинокого хвоста, две строки — нижняя не
 * короче верхней.
 */
export interface PhraseShape {
  unit: 'words' | 'chars'
  /** 0 — сам: по предложениям, паузам и двум строкам текста. */
  limit: number
  twoLines: boolean
  /** Своё число в последней кнопке — у слов и у знаков своё. */
  custom: { words: number; chars: number }
}

const KEY = 'sgh.speechShape'

/** Готовые пределы. Последнюю кнопку человек может переписать своим числом. */
const LIMITS = {
  words: [3, 6],
  chars: [20, 40],
}
const CUSTOM = { words: 12, chars: 80 }
/** Сколько можно вписать: больше — простыня. Нижний предел — один знак: бывают
 *  слова в две буквы («Ян»), и короче его фразу всё равно не сделать — слово
 *  не режется, сервер ставит его целиком. */
const RANGE = { words: [1, 40], chars: [1, 200] } as const

function load(): PhraseShape {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null')
    if (saved && (saved.unit === 'words' || saved.unit === 'chars')) {
      return {
        unit: saved.unit,
        limit: Number(saved.limit) || 0,
        twoLines: Boolean(saved.twoLines),
        custom: {
          words: Number(saved.custom?.words) || CUSTOM.words,
          chars: Number(saved.custom?.chars) || CUSTOM.chars,
        },
      }
    }
  } catch {
    // Без памяти — как по умолчанию.
  }
  return { unit: 'words', limit: 0, twoLines: false, custom: { ...CUSTOM } }
}

export function usePhraseShape(): [PhraseShape, (next: PhraseShape) => void] {
  const [shape, setShape] = useState(load)
  const change = (next: PhraseShape) => {
    setShape(next)
    try {
      localStorage.setItem(KEY, JSON.stringify(next))
    } catch {
      // Выбор проживёт до перезапуска.
    }
  }
  return [shape, change]
}

/** Поля запроса к серверу. */
export function shapeFields(shape: PhraseShape) {
  return { unit: shape.unit, limit: shape.limit, two_lines: shape.twoLines }
}

export function PhraseShapeFields({ shape, onChange }: { shape: PhraseShape; onChange: (next: PhraseShape) => void }) {
  const words = shape.unit === 'words'
  return (
    <div className="space-y-1.5">
      <div className="flex items-center gap-2">
        <span className="min-w-0 flex-1 text-[12px] text-ink-dim">Размер фразы</span>
        {/* Слова или знаки — переключателем, как «Битрейт ⇄ Качество». */}
        <button
          type="button"
          onClick={() => {
            const unit = words ? 'chars' : 'words'
            // Предел переводим в такой же по счёту из другой шкалы.
            const index = [...LIMITS[shape.unit], shape.custom[shape.unit]].indexOf(shape.limit)
            const next = [...LIMITS[unit], shape.custom[unit]]
            onChange({ ...shape, unit, limit: index < 0 ? 0 : next[index] })
          }}
          title={
            words
              ? 'Предел — в словах. Нажмите — задавать в знаках: честнее для коротких слов и японского'
              : 'Предел — в знаках. Нажмите — задавать в словах'
          }
          className="inline-flex items-center gap-1 rounded-md border border-line-soft px-1.5 py-0.5 text-[11.5px] text-ink-dim transition-colors hover:border-line hover:text-ink"
        >
          {words ? 'Слова' : 'Знаки'}
          <ArrowLeftRight size={11} className="text-ink-faint" />
        </button>
      </div>
      {/* Как Segmented, только последняя кнопка — со своим числом: его
          можно переписать прямо в ней. Пятой кнопке в узкой колонке места
          нет, поэтому своё число живёт в последней. */}
      <div className="grid grid-cols-4 gap-1 rounded-xl bg-surface-2 p-1">
        {[0, ...LIMITS[shape.unit]].map((value) => (
          <button
            key={value}
            type="button"
            onClick={() => onChange({ ...shape, limit: value })}
            title={
              value
                ? `Не больше ${value} ${words ? 'слов' : 'знаков'} в субтитре. Длинная фраза делится поровну: семь слов при шести — это 4 и 3, а не 6 и одно`
                : 'Как говорят: до конца предложения или паузы, не длиннее двух строк'
            }
            className={segment(shape.limit === value)}
          >
            {value ? `до ${value}` : 'Авто'}
          </button>
        ))}
        <CustomLimit shape={shape} onChange={onChange} />
      </div>
      <Toggle
        checked={shape.twoLines}
        onChange={(twoLines) => onChange({ ...shape, twoLines })}
        label="Длинные в две строки"
        hint="Фраза длиннее строки делится на две, и нижняя не короче верхней — субтитр стоит ровно и не выглядит оборванным."
      />
    </div>
  )
}

function segment(active: boolean): string {
  return `flex min-w-0 items-center justify-center gap-1 rounded-lg px-1 py-1.5 text-[12px] font-medium transition-colors ${
    active ? 'bg-surface-3 text-ink shadow-sm' : 'text-ink-faint hover:text-ink-dim'
  }`
}

/** Последняя кнопка: «до» и своё число, которое правят прямо в ней. */
function CustomLimit({ shape, onChange }: { shape: PhraseShape; onChange: (next: PhraseShape) => void }) {
  const unit = shape.unit
  const value = shape.custom[unit]
  const [draft, setDraft] = useState<string | null>(null)
  const active = shape.limit === value && ![0, ...LIMITS[unit]].includes(value)
  const [low, high] = RANGE[unit]
  const commit = (text: string) => {
    setDraft(null)
    const number = Math.round(Number(text))
    if (!Number.isFinite(number) || number <= 0) return
    const next = Math.min(high, Math.max(low, number))
    onChange({ ...shape, limit: next, custom: { ...shape.custom, [unit]: next } })
  }
  return (
    <div
      role="button"
      tabIndex={-1}
      onClick={() => onChange({ ...shape, limit: value })}
      title={`Своё число: нажмите на него и впишите — от ${low} до ${high} ${unit === 'words' ? 'слов' : 'знаков'}`}
      className={`${segment(active)} cursor-pointer`}
    >
      до
      <input
        type="text"
        inputMode="numeric"
        value={draft ?? String(value)}
        onFocus={(event) => {
          event.currentTarget.select()
          onChange({ ...shape, limit: value })
        }}
        onChange={(event) => setDraft(event.target.value.replace(/[^0-9]/g, '').slice(0, 3))}
        onBlur={(event) => commit(event.target.value)}
        onKeyDown={(event) => {
          if (event.key === 'Enter') event.currentTarget.blur()
          if (event.key === 'Escape') {
            setDraft(null)
            event.currentTarget.blur()
          }
        }}
        className="w-[3ch] min-w-0 rounded border-b border-dashed border-current bg-transparent p-0 text-center outline-none"
      />
    </div>
  )
}
