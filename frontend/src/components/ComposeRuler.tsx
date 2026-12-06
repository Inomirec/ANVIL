/**
 * Полоска пользовательских меток (M / R) и линейка времени над дорожками монтажа.
 */
import type { TimelineMarker } from '../composeStore'
import { usePreviewReady } from '../hooks/useComposePlayer'
import { timecode } from '../lib/format'
import { frameCode } from '../lib/scenes'

/** Приглушённые цвета меток, чтобы не отвлекать внимание от клипов. */
export const POINT_MARKER_COLOR = '#b88d44'
export const RANGE_MARKER_COLOR = '#499469'

/** Отдельная полоска меток M (точечная) и R (отрезок) над линейкой времени. */
export function MarkerLane({
  markers,
  scale,
  onSeek,
  onMarkerDown,
  onMarkerContext,
}: {
  markers: TimelineMarker[]
  scale: number
  onSeek: (at: number) => void
  onMarkerDown: (event: React.MouseEvent, marker: TimelineMarker, part: 'point' | 'start' | 'end') => void
  onMarkerContext: (event: React.MouseEvent, marker: TimelineMarker) => void
}) {
  return (
    <div
      className="relative h-[18px] cursor-pointer overflow-hidden border-b border-line-soft bg-[#171717]"
      onMouseDown={(event) => {
        if (event.button !== 0 || event.target !== event.currentTarget) return
        const box = event.currentTarget.getBoundingClientRect()
        onSeek(Math.max(0, (event.clientX - box.left) / scale))
      }}
    >
      {markers.map((marker) => {
        if (marker.kind === 'point') {
          const left = marker.at * scale
          return (
            <div
              key={marker.id}
              onMouseDown={(event) => {
                if (event.button !== 0) return
                event.stopPropagation()
                onMarkerDown(event, marker, 'point')
              }}
              onContextMenu={(event) => {
                event.preventDefault()
                event.stopPropagation()
                onMarkerContext(event, marker)
              }}
              title={
                marker.label
                  ? `${marker.label} — потяните чтобы сдвинуть, клик или ПКМ чтобы изменить`
                  : 'Метка M — потяните чтобы сдвинуть, клик или ПКМ чтобы подписать'
              }
              className="group absolute top-0 flex h-full cursor-ew-resize items-center"
              style={{ left }}
            >
              {/* Тонкая ножка и маленький треугольный флажок (как в варианте 3) */}
              <div className="relative h-full w-px" style={{ backgroundColor: POINT_MARKER_COLOR }}>
                <svg
                  width="8"
                  height="9"
                  viewBox="0 0 8 9"
                  className="absolute left-px top-[2px] overflow-visible"
                >
                  <polygon points="0,0 8,4.5 0,9" fill={POINT_MARKER_COLOR} />
                </svg>
              </div>
              {marker.label && (
                <span className="pointer-events-none ml-2.5 select-none whitespace-nowrap text-[10.5px] leading-none text-[#c6c6c6]">
                  {marker.label}
                </span>
              )}
            </div>
          )
        }

        const start = marker.at
        const end = Math.max(start + 0.05, marker.end ?? start + 1)
        const x1 = start * scale
        const x2 = end * scale
        const spanPx = Math.max(2, x2 - x1)
        return (
          <div key={marker.id}>
            {/* Спокойная зелёная полоска между двумя флажками */}
            <div
              className="pointer-events-none absolute top-0 h-full"
              style={{
                left: x1,
                width: spanPx,
                backgroundColor: 'rgba(73, 148, 105, 0.14)',
                borderTop: '1px solid rgba(73, 148, 105, 0.72)',
              }}
            />
            {/* Подпись отрезка: без рамки и подложки, спокойный серый текст */}
            {marker.label && (
              <span
                className="pointer-events-none absolute top-[3px] select-none whitespace-nowrap text-[10.5px] leading-none text-[#c6c6c6]"
                style={{ left: x1 + 10 }}
              >
                {marker.label}
              </span>
            )}
            {/* Левый зелёный флажок */}
            <div
              onMouseDown={(event) => {
                if (event.button !== 0) return
                event.stopPropagation()
                onMarkerDown(event, marker, 'start')
              }}
              onContextMenu={(event) => {
                event.preventDefault()
                event.stopPropagation()
                onMarkerContext(event, marker)
              }}
              title={
                marker.label
                  ? `${marker.label} (начало) — потяните границу, клик или ПКМ чтобы изменить`
                  : 'Начало отрезка R — потяните, клик или ПКМ чтобы подписать'
              }
              className="absolute top-0 h-full w-2.5 cursor-ew-resize"
              style={{ left: x1 }}
            >
              <div className="h-full w-px" style={{ backgroundColor: RANGE_MARKER_COLOR }}>
                <svg width="8" height="9" viewBox="0 0 8 9" className="absolute left-px top-[2px]">
                  <polygon points="0,0 8,4.5 0,9" fill={RANGE_MARKER_COLOR} />
                </svg>
              </div>
            </div>
            {/* Правый зелёный флажок */}
            <div
              onMouseDown={(event) => {
                if (event.button !== 0) return
                event.stopPropagation()
                onMarkerDown(event, marker, 'end')
              }}
              onContextMenu={(event) => {
                event.preventDefault()
                event.stopPropagation()
                onMarkerContext(event, marker)
              }}
              title={
                marker.label
                  ? `${marker.label} (конец) — потяните границу, клик или ПКМ чтобы изменить`
                  : 'Конец отрезка R — потяните, клик или ПКМ чтобы подписать'
              }
              className="absolute top-0 h-full w-2.5 cursor-ew-resize"
              style={{ left: x2 - 9 }}
            >
              <div
                className="absolute right-0 top-0 h-full w-px"
                style={{ backgroundColor: RANGE_MARKER_COLOR }}
              >
                <svg width="8" height="9" viewBox="0 0 8 9" className="absolute right-px top-[2px]">
                  <polygon points="8,0 0,4.5 8,9" fill={RANGE_MARKER_COLOR} />
                </svg>
              </div>
            </div>
          </div>
        )
      })}
    </div>
  )
}

/** Линейка с делениями и треугольными метками отрезка сборки I/O. */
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
          className="pointer-events-none absolute top-0 h-full bg-accent/14"
          style={{
            left: from * scale,
            width: Math.max((to - from) * scale, 2),
            borderTop: '2px solid rgba(63, 193, 181, 0.55)',
          }}
        />
      )}
      {/* Оба края отрезка I/O — треугольниками, как в монтажных редакторах. */}
      {marked && (
        <>
          <div
            className="pointer-events-none absolute top-0 h-full w-px bg-accent-soft/80 text-accent-soft"
            style={{ left: from * scale }}
          >
            <svg width="8" height="8" viewBox="0 0 8 8" className="absolute left-0 top-0">
              <polygon points="0,0 8,0 0,8" fill="currentColor" />
            </svg>
          </div>
          <div
            className="pointer-events-none absolute top-0 h-full w-px bg-accent-soft/80 text-accent-soft"
            style={{ left: Math.max(0, to * scale - 1) }}
          >
            <svg width="8" height="8" viewBox="0 0 8 8" className="absolute right-0 top-0">
              <polygon points="0,0 8,0 8,8" fill="currentColor" />
            </svg>
          </div>
        </>
      )}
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
