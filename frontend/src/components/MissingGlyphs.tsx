import { useEffect, useState } from 'react'
import { api } from '../lib/api'

/**
 * Предупреждение под полем надписи: каких знаков в шрифте нет.
 *
 * На их месте в готовом кадре будет пусто, а окно рисует их из другого
 * шрифта — без предупреждения пропажа обнаружилась бы только в файле.
 * Знаки, у которых в том же шрифте есть замена (тире, «ё», кавычки),
 * сервер сюда не присылает: их окно меняет само при наборе. Спрашиваем с
 * задержкой, чтобы не дёргать сервер на каждую букву.
 */
export function MissingGlyphs({
  font,
  bold,
  italic,
  text,
}: {
  font: string
  bold: boolean
  italic: boolean
  text: string
}) {
  const [missing, setMissing] = useState('')

  useEffect(() => {
    if (!text.trim()) {
      setMissing('')
      return
    }
    let alive = true
    const timer = window.setTimeout(() => {
      api
        .fontMissing(font, bold, italic, text)
        .then((answer) => {
          if (alive) setMissing(answer.missing)
        })
        .catch(() => {
          // Не узнали — молчим: предупреждать о том, чего не знаем, нельзя.
          if (alive) setMissing('')
        })
    }, 300)
    return () => {
      alive = false
      window.clearTimeout(timer)
    }
  }, [font, bold, italic, text])

  if (!missing) return null
  return (
    <p className="select-text text-[11px] leading-snug text-warn">
      В шрифте нет знаков: <span className="font-semibold">{[...missing].join(' ')}</span> — в кадре
      на их месте будет пусто. Замените их или выберите другой шрифт.
    </p>
  )
}
