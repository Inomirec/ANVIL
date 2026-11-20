import { useState } from 'react'
import { Minus, Plus } from 'lucide-react'
import { Toggle } from './ui'

/**
 * Каким делать субтитр: предел в словах (или «Авто») и длинные фразы в
 * две строки. Общий у монтажа и «Обработки» и запоминается.
 * Делит сервер (`speech.phrases`): длинная фраза — поровну, без одинокого
 * хвоста, две строки — нижняя не короче верхней.
 */
export interface PhraseShape {
  unit: 'words'
  /** 0 — сам: по предложениям, паузам и двум строкам текста. 1 — по одному слову. */
  limit: number
  twoLines: boolean
  /** Запомненное число слов (от 1 до 40), когда человек выходит из «Авто». */
  customWords: number
}

const KEY = 'sgh.speechShape'
const RANGE = [1, 40] as const

function load(): PhraseShape {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null')
    if (saved) {
      const limit = typeof saved.limit === 'number' ? saved.limit : 0
      const customWords = Number(saved.customWords ?? saved.custom?.words) || 3
      return {
        unit: 'words',
        limit: Math.max(0, Math.min(RANGE[1], limit)),
        twoLines: Boolean(saved.twoLines),
        customWords: Math.max(RANGE[0], Math.min(RANGE[1], customWords)),
      }
    }
  } catch {
    // Без памяти — как по умолчанию.
  }
  return { unit: 'words', limit: 0, twoLines: false, customWords: 3 }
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
  return { unit: 'words' as const, limit: shape.limit, two_lines: shape.twoLines }
}

/**
 * Настройка размера фразы субтитров:
 * «Слов в субтитрах» с кнопкой «Авто» и счётчиком [ − N + ] (минимум 1).
 */
export function PhraseShapeFields({
  shape,
  onChange,
}: {
  shape: PhraseShape
  onChange: (next: PhraseShape) => void
}) {
  const isAuto = shape.limit === 0
  const currentCount = shape.limit > 0 ? shape.limit : shape.customWords
  const [draft, setDraft] = useState<string | null>(null)

  const setLimit = (val: number) => {
    const clamped = Math.max(RANGE[0], Math.min(RANGE[1], val))
    onChange({ ...shape, limit: clamped, customWords: clamped })
  }

  const step = (delta: number) => {
    if (isAuto) {
      setLimit(shape.customWords)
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

  return (
    <div className="space-y-2">
      <div className="flex items-center justify-between gap-2">
        <span className="text-[12px] text-ink-dim">Слов в субтитрах</span>
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => onChange({ ...shape, limit: 0 })}
            title="Автоматически: фразами до конца предложения или паузы"
            className={`rounded-lg px-2.5 py-1 text-[12px] font-medium transition-colors ${
              isAuto
                ? 'bg-surface-3 text-ink shadow-sm'
                : 'text-ink-faint hover:bg-surface-2 hover:text-ink'
            }`}
          >
            Авто
          </button>
          <div
            className={`flex items-center rounded-lg border px-1 py-0.5 transition-colors ${
              !isAuto
                ? 'border-line-soft bg-surface-2 text-ink'
                : 'border-transparent bg-surface-2/60 text-ink-faint'
            }`}
          >
            <button
              type="button"
              disabled={!isAuto && shape.limit <= RANGE[0]}
              onClick={() => step(-1)}
              title="Меньше слов (минимум 1)"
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
                if (isAuto) setLimit(shape.customWords)
              }}
              onChange={(e) => setDraft(e.target.value.replace(/[^0-9]/g, '').slice(0, 2))}
              onBlur={(e) => commit(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') e.currentTarget.blur()
                if (e.key === 'Escape') {
                  setDraft(null)
                  e.currentTarget.blur()
                }
              }}
              title="Сколько слов в одном субтитре (от 1 до 40). Нажмите, чтобы ввести число"
              className={`w-[2.5ch] bg-transparent text-center font-mono text-[12px] font-medium outline-none ${
                !isAuto ? 'text-ink' : 'text-ink-faint'
              }`}
            />
            <button
              type="button"
              disabled={!isAuto && shape.limit >= RANGE[1]}
              onClick={() => step(1)}
              title="Больше слов (до 40)"
              className="flex h-5 w-5 items-center justify-center rounded text-ink-dim hover:bg-surface-3 hover:text-ink disabled:cursor-not-allowed disabled:opacity-30 disabled:hover:bg-transparent"
            >
              <Plus size={11} />
            </button>
          </div>
        </div>
      </div>
      {shape.limit !== 1 && (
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
