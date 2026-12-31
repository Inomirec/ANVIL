import { useState } from 'react'
import { ArrowLeftRight, Minus, Plus } from 'lucide-react'
import { Toggle } from './ui'

/**
 * Каким делать субтитр: предел в словах или знаках (или «Авто») и длинные
 * фразы в две строки. Общий у монтажа и «Обработки» и запоминается.
 * Делит сервер (`speech.phrases`): длинная фраза — поровну, без одинокого
 * хвоста, две строки — нижняя не короче верхней.
 */
export interface PhraseShape {
  unit: 'words' | 'chars'
  /** 0 — сам: по предложениям, паузам и двум строкам текста. 1 слово — по одному слову. */
  limit: number
  twoLines: boolean
  /** Запомненное число слов и знаков, когда человек выходит из «Авто». */
  customWords: number
  customChars: number
}

const KEY = 'sgh.speechShape'
const RANGE = { words: [1, 40], chars: [1, 200] } as const

function load(): PhraseShape {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null')
    if (saved) {
      const unit: 'words' | 'chars' = saved.unit === 'chars' ? 'chars' : 'words'
      const customWords = Math.max(
        RANGE.words[0],
        Math.min(RANGE.words[1], Number(saved.customWords ?? saved.custom?.words) || 3),
      )
      const customChars = Math.max(
        RANGE.chars[0],
        Math.min(RANGE.chars[1], Number(saved.customChars ?? saved.custom?.chars) || 30),
      )
      const rawLimit = typeof saved.limit === 'number' ? saved.limit : 0
      return {
        unit,
        limit: Math.max(0, Math.min(RANGE[unit][1], rawLimit)),
        twoLines: Boolean(saved.twoLines),
        customWords,
        customChars,
      }
    }
  } catch {
    // Без памяти — как по умолчанию.
  }
  return { unit: 'words', limit: 0, twoLines: false, customWords: 3, customChars: 30 }
}

export function usePhraseShape(): [PhraseShape, (next: PhraseShape) => void] {
  const [shape, setShape] = useState<PhraseShape>(load)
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

/**
 * Настройка размера фразы субтитров:
 * «Слова ⇄ Знаки» с кнопкой «Авто» и счётчиком [ − N + ].
 */
export function PhraseShapeFields({
  shape,
  onChange,
}: {
  shape: PhraseShape
  onChange: (next: PhraseShape) => void
}) {
  const words = shape.unit === 'words'
  const [minLimit, maxLimit] = RANGE[shape.unit]
  const savedCustom = words ? shape.customWords : shape.customChars
  const isAuto = shape.limit === 0
  const currentCount = shape.limit > 0 ? shape.limit : savedCustom
  const [draft, setDraft] = useState<string | null>(null)

  const setLimit = (val: number) => {
    const clamped = Math.max(minLimit, Math.min(maxLimit, val))
    onChange({
      ...shape,
      limit: clamped,
      ...(words ? { customWords: clamped } : { customChars: clamped }),
    })
  }

  const step = (delta: number) => {
    if (isAuto) {
      setLimit(savedCustom)
    } else {
      setLimit(shape.limit + delta)
    }
  }

  const commit = (text: string) => {
    setDraft(null)
    const num = Math.round(Number(text))
    if (!Number.isFinite(num) || num <= 0) return
    setLimit(num)
  }

  const toggleUnit = () => {
    const nextUnit: 'words' | 'chars' = words ? 'chars' : 'words'
    const nextLimit = isAuto ? 0 : nextUnit === 'words' ? shape.customWords : shape.customChars
    setDraft(null)
    onChange({ ...shape, unit: nextUnit, limit: nextLimit })
  }

  const oneWord = words && shape.limit === 1

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-1.5">
        <button
          type="button"
          onClick={toggleUnit}
          title={
            words
              ? 'Предел — в словах. Нажмите — задавать в символах (удобнее для коротких слов и точной ширины)'
              : 'Предел — в символах. Нажмите — задавать в словах'
          }
          className="inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-md border border-line-soft px-1.5 py-0.5 text-[11.5px] text-ink-dim transition-colors hover:border-line hover:text-ink"
        >
          {words ? 'Слов' : 'Символов'}
          <ArrowLeftRight size={11} className="text-ink-faint" />
        </button>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => onChange({ ...shape, limit: 0 })}
            title="Автоматически: фразами до конца предложения или паузы"
            className={`whitespace-nowrap rounded-lg px-2 py-1 text-[12px] font-medium transition-colors ${
              isAuto
                ? 'bg-surface-3 text-ink shadow-sm'
                : 'text-ink-faint hover:bg-surface-3/60 hover:text-ink'
            }`}
          >
            Авто
          </button>
          <div
            className={`flex items-center rounded-lg border px-0.5 py-0.5 transition-colors ${
              !isAuto
                ? 'border-line bg-surface-3/60 text-ink'
                : 'border-line-soft bg-surface/40 text-ink-faint'
            }`}
          >
            <button
              type="button"
              disabled={!isAuto && shape.limit <= minLimit}
              onClick={() => step(-1)}
              title={words ? 'Меньше слов (минимум 1)' : 'Меньше символов (минимум 1)'}
              className="flex h-5 w-5 items-center justify-center rounded text-ink-dim hover:bg-surface-3 hover:text-ink disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent"
            >
              <Minus size={11} />
            </button>
            <input
              type="text"
              inputMode="numeric"
              value={draft ?? String(currentCount)}
              onFocus={(e) => {
                e.currentTarget.select()
                if (isAuto) setLimit(savedCustom)
              }}
              onChange={(e) => setDraft(e.target.value.replace(/[^0-9]/g, '').slice(0, 3))}
              onBlur={(e) => commit(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur()
                if (e.key === 'Escape') {
                  setDraft(null)
                  e.currentTarget.blur()
                }
              }}
              title={
                words
                  ? `Сколько слов в одном субтитре (от ${minLimit} до ${maxLimit}). Нажмите, чтобы ввести число`
                  : `Сколько символов в одном субтитре (от ${minLimit} до ${maxLimit}). Нажмите, чтобы ввести число`
              }
              className={`w-[3ch] bg-transparent text-center font-mono text-[12px] font-medium outline-none ${
                !isAuto ? 'text-ink' : 'text-ink-faint'
              }`}
            />
            <button
              type="button"
              disabled={!isAuto && shape.limit >= maxLimit}
              onClick={() => step(1)}
              title={words ? `Больше слов (до ${maxLimit})` : `Больше символов (до ${maxLimit})`}
              className="flex h-5 w-5 items-center justify-center rounded text-ink-dim hover:bg-surface-3 hover:text-ink disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent"
            >
              <Plus size={11} />
            </button>
          </div>
        </div>
      </div>
      {!oneWord && (
        <Toggle
          checked={shape.twoLines}
          onChange={(twoLines) => onChange({ ...shape, twoLines })}
          label="Длинные в две строки"
          hint="Фраза длиннее строки делится на две, и нижняя не короче верхней — субтитр стоит ровно и не выглядит оборванным."
        />
      )}
    </div>
  )
}
