/**
 * Линейка времени над дорожками монтажа.
 */
import { usePreviewReady } from '../hooks/useComposePlayer'
import { timecode } from '../lib/format'
import { frameCode } from '../lib/scenes'

/** Линейка с делениями и метками отрезка сборки. */
export function Ruler({
  span,
  scale,
  fps,
  renderIn,
  renderOut,
  duration,
  onSeek,
}: {
  span: number
  scale: number
  fps: number
  renderIn: number | null
  renderOut: number | null
  duration: number
  onSeek: (at: number) => void
}) {
  // На сильном приближении деления идут кадрами: 1, 2, 5, 10 кадров.
  const frame = 1 / fps
  const steps = [frame, 2 * frame, 5 * frame, 10 * frame, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600]
  const step = steps.find((value) => value * scale >= 70) ?? 900
  const inFrames = step < 1
  const marks: number[] = []
  for (let index = 0; index * step <= span; index++) marks.push(index * step)
  // Черта на каждом кадре — когда кадр шире нескольких пикселей. Рисуется
  // фоном, а не тысячей делений.
  const frameWidth = scale / fps

  const from = renderIn ?? 0
  const to = renderOut ?? duration
  const marked = renderIn !== null || renderOut !== null
  const ready = usePreviewReady((state) => state.ranges)

  return (
    <div
      className="relative h-6 cursor-pointer overflow-hidden border-b border-line-soft bg-surface"
      onMouseDown={(event) => {
        const box = event.currentTarget.getBoundingClientRect()
        onSeek(Math.max(0, (event.clientX - box.left) / scale))
      }}
    >
      {marked && (
        <div
          className="pointer-events-none absolute top-0 h-full bg-accent/20 ring-1 ring-inset ring-accent/50"
          style={{ left: from * scale, width: Math.max((to - from) * scale, 2) }}
        />
      )}
      {/* Оба края отрезка — флажками, даже если поставлен только один:
          второй край тогда — начало или конец монтажа, и отрезок кончается
          там, а не «нигде». */}
      {marked &&
        [
          { at: from, side: 'in' as const },
          { at: to, side: 'out' as const },
        ].map((flag) => (
          <div
            key={flag.side}
            className="pointer-events-none absolute top-0 h-full w-0.5 bg-accent-soft"
            style={{ left: flag.at * scale - (flag.side === 'out' ? 2 : 0) }}
          >
            <div
              className={`absolute top-0 h-0 w-0 border-y-[4px] border-y-transparent ${
                flag.side === 'in' ? 'left-0.5 border-l-[6px] border-l-accent-soft' : 'right-0.5 border-r-[6px] border-r-accent-soft'
              }`}
            />
          </div>
        ))}
      {frameWidth >= 5 && (
        <div
          className="pointer-events-none absolute bottom-0 left-0 h-1.5"
          style={{
            width: span * scale,
            backgroundImage: `repeating-linear-gradient(to right, rgba(255,255,255,0.22) 0 1px, transparent 1px ${frameWidth}px)`,
          }}
        />
      )}
      {/* Собранные для просмотра куски — тонкой полоской по верху линейки
          (по низу она закрывала подписи времени):
          здесь просмотр пойдёт без ожидания. Правка монтажа её сбрасывает. */}
      {ready.map((range) => (
        <div
          key={range.at}
          className="pointer-events-none absolute top-0 h-[2px] bg-ok/80"
          style={{ left: range.at * scale, width: Math.max(range.span * scale, 1) }}
          title="Собрано для просмотра — сыграет без ожидания"
        />
      ))}
      {/* Деление сверху, подпись под ним — чуть приподнята, чтобы не
          налезать на первую дорожку. */}
      {marks.map((at) => (
        <div key={at} className="absolute top-0 h-full" style={{ left: at * scale }}>
          <div className="h-2 w-px bg-line" />
          <span className="ml-1 block -translate-y-[3px] whitespace-nowrap font-mono text-[9.5px] tabular-nums text-ink-faint">
            {inFrames ? frameCode(at, fps) : timecode(at)}
          </span>
        </div>
      ))}
    </div>
  )
}

// --- содержимое клипов ----------------------------------------------------
//
// Ленты кадров и звуковые волны берём у тех же адресов, что и медиатека, и
// держим в памяти: один файл на таймлайне встречается несколько раз (разрезали
// ролик — стало три клипа), и запрашивать одно и то же по разу на клип незачем.
