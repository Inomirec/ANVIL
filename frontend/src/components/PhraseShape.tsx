import { useState } from 'react'
import { ArrowLeftRight } from 'lucide-react'
import { Segmented, Toggle } from './ui'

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
}

const KEY = 'sgh.speechShape'

const LIMITS = {
  words: [3, 6, 12],
  chars: [20, 40, 80],
}

function load(): PhraseShape {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null')
    if (saved && (saved.unit === 'words' || saved.unit === 'chars')) {
      return { unit: saved.unit, limit: Number(saved.limit) || 0, twoLines: Boolean(saved.twoLines) }
    }
  } catch {
    // Без памяти — как по умолчанию.
  }
  return { unit: 'words', limit: 0, twoLines: false }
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
            // Предел переводим в ближайший из другой шкалы.
            const index = LIMITS[shape.unit].indexOf(shape.limit)
            onChange({ ...shape, unit, limit: index < 0 ? 0 : LIMITS[unit][index] })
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
      <Segmented
        value={String(shape.limit)}
        onChange={(value) => onChange({ ...shape, limit: Number(value) })}
        options={[
          { value: '0', label: 'Авто', title: 'Как говорят: до конца предложения или паузы, не длиннее двух строк' },
          ...LIMITS[shape.unit].map((value) => ({
            value: String(value),
            label: `до ${value}`,
            title: `Не больше ${value} ${words ? 'слов' : 'знаков'} в субтитре. Длинная фраза делится поровну: семь слов при шести — это 4 и 3, а не 6 и одно`,
          })),
        ]}
      />
      <Toggle
        checked={shape.twoLines}
        onChange={(twoLines) => onChange({ ...shape, twoLines })}
        label="Длинные фразы в две строки"
        hint="Фраза длиннее строки делится на две, и нижняя не короче верхней — субтитр стоит ровно и не выглядит оборванным."
      />
    </div>
  )
}
