/**
 * Полоска пользовательских меток (M / R) и линейка времени над дорожками монтажа.
 */
import { useEffect, useRef, useState } from 'react'
import type { TimelineMarker } from '../composeStore'
import { usePreviewReady } from '../hooks/useComposePlayer'
import { timecode } from '../lib/format'
import { frameCode } from '../lib/scenes'

/** Приятные приглушённые цвета меток (в стиле Vegas). */
export const POINT_MARKER_COLOR = '#cc844b'
export const RANGE_MARKER_COLOR = '#529660'

function flagWidth(num: number): number {
  if (num >= 100) return 24
  if (num >= 10) return 20
  return 17
}

function PointFlag({
  num,
  selected,
  width,
}: {
  num: number
  selected: boolean
  width: number
}) {
  const h = 19
  const boxH = 14
  const points = `0.5,0.5 ${width - 0.5},0.5 ${width - 0.5},${boxH} 5,${boxH} 0.5,${h - 0.5}`
  return (
    <svg width={width} height={h} viewBox={`0 0 ${width} ${h}`} className="block overflow-visible">
      <polygon
        points={points}
        fill={selected ? 'var(--color-surface)' : POINT_MARKER_COLOR}
        stroke={POINT_MARKER_COLOR}
        strokeWidth={selected ? 1.5 : 0}
        strokeLinejoin="miter"
      />
      <text
        x={width / 2}
        y={10.5}
        textAnchor="middle"
        fontSize="10"
        fontWeight="600"
        fill={selected ? '#e5e5e5' : '#ffffff'}
        style={{ fontFamily: 'inherit', userSelect: 'none' }}
      >
        {num}
      </text>
    </svg>
  )
}

function RangeFlag({
  num,
  side,
  collapsed,
  selected,
  width,
}: {
  num: number
  side: 'left' | 'right'
  collapsed: boolean
  selected: boolean
  width: number
}) {
  const h = 19
  const boxH = 14
  // Обычный отрезок: флажки стоят ВНУТРИ границ [x1..x2] и смотрят внутрь области
  // (остриё левого на x1 слева, остриё правого на x2 справа).
  // Сомкнутый отрезок (7 | 7): флажки по бокам от центральной точки и сходятся к ней.
  const pointLeft = collapsed ? side === 'right' : side === 'left'
  const points = pointLeft
    ? `0.5,0.5 ${width - 0.5},0.5 ${width - 0.5},${boxH} 5,${boxH} 0.5,${h - 0.5}`
    : `0.5,0.5 ${width - 0.5},0.5 ${width - 0.5},${h - 0.5} ${width - 5},${boxH} 0.5,${boxH}`
  return (
    <svg width={width} height={h} viewBox={`0 0 ${width} ${h}`} className="block overflow-visible">
      <polygon
        points={points}
        fill={selected ? 'var(--color-surface)' : RANGE_MARKER_COLOR}
        stroke={RANGE_MARKER_COLOR}
        strokeWidth={selected ? 1.5 : 0}
        strokeLinejoin="miter"
      />
      <text
        x={width / 2}
        y={10.5}
        textAnchor="middle"
        fontSize="10"
        fontWeight="600"
        fill={selected ? '#e5e5e5' : '#ffffff'}
        style={{ fontFamily: 'inherit', userSelect: 'none' }}
      >
        {num}
      </text>
    </svg>
  )
}

function InlineMarkerInput({
  value,
  left,
  onSave,
  onCancel,
}: {
  value: string
  left: number
  onSave: (next: string) => void
  onCancel: () => void
}) {
  const [draft, setDraft] = useState(value)
  const ref = useRef<HTMLInputElement>(null)
  const doneRef = useRef(false)

  useEffect(() => {
    const input = ref.current
    if (input) {
      input.focus()
      input.select()
    }
  }, [])

  const finish = (commit: boolean) => {
    if (doneRef.current) return
    doneRef.current = true
    if (commit) onSave(draft.trim())
    else onCancel()
  }

  return (
    <input
      ref={ref}
      value={draft}
      placeholder="Название…"
      onChange={(event) => setDraft(event.target.value)}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={(event) => event.stopPropagation()}
      onDoubleClick={(event) => event.stopPropagation()}
      onBlur={() => finish(true)}
      onKeyDown={(event) => {
        event.stopPropagation()
        if (event.key === 'Enter') finish(true)
        if (event.key === 'Escape') finish(false)
      }}
      style={{ left }}
      className="absolute top-[2px] z-30 h-[16px] w-36 rounded-sm border border-accent/70 bg-surface-2 px-1 text-[11px] font-normal leading-none text-ink outline-none"
    />
  )
}

/** Отдельная полоска меток M (точечная) и R (отрезок) над линейкой времени. */
export function MarkerLane({
  markers,
  scale,
  selectedId,
  editingId,
  onSeek,
  onMarkerDown,
  onMarkerDoubleClick,
  onMarkerContext,
  onCommitRename,
  onCancelRename,
}: {
  markers: TimelineMarker[]
  scale: number
  selectedId: string | null
  editingId: string | null
  onSeek: (at: number) => void
  onMarkerDown: (event: React.MouseEvent, marker: TimelineMarker, part: 'point' | 'start' | 'end') => void
  onMarkerDoubleClick: (marker: TimelineMarker) => void
  onMarkerContext: (event: React.MouseEvent, marker: TimelineMarker) => void
  onCommitRename: (id: string, nextLabel: string) => void
  onCancelRename: () => void
}) {
  // Номера считаются отдельно для точечных меток и для отрезков.
  let pNum = 0
  let rNum = 0
  const meta = markers.map((marker) => {
    const num = marker.kind === 'point' ? ++pNum : ++rNum
    const w = flagWidth(num)
    const x1 = marker.at * scale
    const end = marker.kind === 'range' ? Math.max(marker.at, marker.end ?? marker.at) : marker.at
    const x2 = end * scale
    const spanPx = Math.max(0, x2 - x1)
    const flagsCollapsed = marker.kind === 'range' && spanPx < 2 * w
    const mid = (x1 + x2) / 2
    const leftBoxX =
      marker.kind === 'range'
        ? flagsCollapsed
          ? Math.min(x1, mid - w - 0.5)
          : x1
        : x1
    const rightBoxX =
      marker.kind === 'range'
        ? flagsCollapsed
          ? Math.max(x2 - w, mid + 0.5)
          : x2 - w
        : x1
    // Подпись маркера области всегда живёт строго внутри между левым и правым
    // флажками (при сильном отдалении аккуратно обрезается или скрывается, но
    // никогда не вылезает наружу за правый флажок).
    const labelInside = marker.kind === 'range' && !flagsCollapsed
    const labelX = marker.kind === 'point' ? x1 + w + 4 : leftBoxX + w + 5
    return { marker, num, w, x1, x2, spanPx, flagsCollapsed, leftBoxX, rightBoxX, labelInside, labelX }
  })

  // Препятствия по X, чтобы обрезать наезжающие подписи соседних меток.
  const obstacles: number[] = []
  for (const item of meta) {
    if (item.marker.kind === 'point') {
      obstacles.push(item.x1)
    } else {
      obstacles.push(item.leftBoxX)
      obstacles.push(item.rightBoxX)
    }
  }

  const maxWidthFor = (selfId: string, labelX: number, limitEdge: number | undefined): number | undefined => {
    let limit = limitEdge !== undefined ? limitEdge - 4 : Infinity
    for (const ox of obstacles) {
      if (ox > labelX + 2 && ox - 4 < limit) limit = ox - 4
    }
    for (const other of meta) {
      if (other.marker.id !== selfId && other.marker.label && other.labelX > labelX + 2 && other.labelX - 4 < limit) {
        limit = other.labelX - 4
      }
    }
    return Number.isFinite(limit) ? Math.max(0, limit - labelX) : undefined
  }

  return (
    <div
      className="relative h-[22px] cursor-pointer overflow-hidden border-b border-line-soft/60 bg-surface"
      onMouseDown={(event) => {
        if (event.button !== 0 || event.target !== event.currentTarget) return
        const box = event.currentTarget.getBoundingClientRect()
        onSeek(Math.max(0, (event.clientX - box.left) / scale))
      }}
    >
      {meta.map(({ marker, num, w, x1, x2, spanPx, flagsCollapsed, leftBoxX, rightBoxX, labelInside, labelX }) => {
        const isSelected = selectedId === marker.id
        const isEditing = editingId === marker.id
        const maxW =
          marker.kind === 'range'
            ? labelInside
              ? maxWidthFor(marker.id, labelX, rightBoxX)
              : 0
            : maxWidthFor(marker.id, labelX, undefined)
        const showLabel =
          Boolean(marker.label) &&
          !isEditing &&
          (marker.kind === 'range' ? labelInside && (maxW ?? 0) >= 12 : maxW === undefined || maxW >= 12)

        if (marker.kind === 'point') {
          return (
            <div key={marker.id}>
              <div
                onMouseDown={(event) => {
                  if (event.button !== 0) return
                  event.stopPropagation()
                  onMarkerDown(event, marker, 'point')
                }}
                onDoubleClick={(event) => {
                  event.stopPropagation()
                  onMarkerDoubleClick(marker)
                }}
                onContextMenu={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  onMarkerContext(event, marker)
                }}
                title={
                  marker.label
                    ? `${marker.label} — 2×ЛКМ переименовать, потяните чтобы сдвинуть`
                    : 'Метка M — 2×ЛКМ чтобы подписать, ПКМ — меню, Delete — удалить'
                }
                className="absolute top-[2px] cursor-ew-resize"
                style={{ left: x1 }}
              >
                <PointFlag num={num} selected={isSelected} width={w} />
              </div>

              {showLabel && (
                <span
                  onDoubleClick={(event) => {
                    event.stopPropagation()
                    onMarkerDoubleClick(marker)
                  }}
                  style={{ left: labelX, maxWidth: maxW }}
                  className="pointer-events-auto absolute top-[4px] select-none truncate text-[11px] font-normal leading-none text-ink-dim"
                >
                  {marker.label}
                </span>
              )}

              {isEditing && (
                <InlineMarkerInput
                  value={marker.label}
                  left={labelX}
                  onSave={(next) => onCommitRename(marker.id, next)}
                  onCancel={onCancelRename}
                />
              )}
            </div>
          )
        }

        return (
          <div key={marker.id}>
            {spanPx > 0 && (
              <div
                className="pointer-events-none absolute top-[2px] h-[15px]"
                style={{
                  left: x1,
                  width: spanPx,
                  backgroundColor: 'rgba(82, 150, 96, 0.12)',
                  borderTop: '1px solid rgba(82, 150, 96, 0.65)',
                }}
              />
            )}

            {/* Левый флажок (внутрь от x1 при растянутом, либо левая половинка 7|7 при сомкнутом) */}
            <div
              onMouseDown={(event) => {
                if (event.button !== 0) return
                event.stopPropagation()
                onMarkerDown(event, marker, 'start')
              }}
              onDoubleClick={(event) => {
                event.stopPropagation()
                onMarkerDoubleClick(marker)
              }}
              onContextMenu={(event) => {
                event.preventDefault()
                event.stopPropagation()
                onMarkerContext(event, marker)
              }}
              title={
                marker.label
                  ? `${marker.label} (начало) — 2×ЛКМ переименовать, потяните границу`
                  : 'Начало отрезка R — 2×ЛКМ чтобы подписать, потяните за край'
              }
              className="absolute top-[2px] cursor-ew-resize"
              style={{ left: leftBoxX }}
            >
              <RangeFlag num={num} side="left" collapsed={flagsCollapsed} selected={isSelected} width={w} />
            </div>

            {/* Правый флажок (внутрь от x2 при растянутом, либо правая половинка 7|7 при сомкнутом) */}
            <div
              onMouseDown={(event) => {
                if (event.button !== 0) return
                event.stopPropagation()
                onMarkerDown(event, marker, 'end')
              }}
              onDoubleClick={(event) => {
                event.stopPropagation()
                onMarkerDoubleClick(marker)
              }}
              onContextMenu={(event) => {
                event.preventDefault()
                event.stopPropagation()
                onMarkerContext(event, marker)
              }}
              title={
                marker.label
                  ? `${marker.label} (конец) — 2×ЛКМ переименовать, потяните границу`
                  : 'Конец отрезка R — 2×ЛКМ чтобы подписать, потяните за край'
              }
              className="absolute top-[2px] cursor-ew-resize"
              style={{ left: rightBoxX }}
            >
              <RangeFlag num={num} side="right" collapsed={flagsCollapsed} selected={isSelected} width={w} />
            </div>

            {showLabel && (
              <span
                onDoubleClick={(event) => {
                  event.stopPropagation()
                  onMarkerDoubleClick(marker)
                }}
                style={{ left: labelX, maxWidth: maxW }}
                className="pointer-events-auto absolute top-[4px] select-none truncate text-[11px] font-normal leading-none text-ink-dim"
              >
                {marker.label}
              </span>
            )}

            {isEditing && (
              <InlineMarkerInput
                value={marker.label}
                left={labelX}
                onSave={(next) => onCommitRename(marker.id, next)}
                onCancel={onCancelRename}
              />
            )}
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
  visFrom,
  visTo,
}: {
  span: number
  scale: number
  fps: number
  renderIn: number | null
  renderOut: number | null
  duration: number
  onSeek: (at: number) => void
  visFrom?: number
  visTo?: number
}) {
  // На сильном приближении деления идут кадрами: 1, 2, 5, 10 кадров.
  const frame = 1 / fps
  const steps = [frame, 2 * frame, 5 * frame, 10 * frame, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600]
  const step = steps.find((value) => value * scale >= 70) ?? 900
  const inFrames = step < 1
  const startIdx = visFrom !== undefined ? Math.max(0, Math.floor(visFrom / step) - 1) : 0
  const endIdx =
    visTo !== undefined
      ? Math.min(Math.floor(span / step), Math.ceil(visTo / step) + 1)
      : Math.floor(span / step)
  const marks: number[] = []
  for (let index = startIdx; index <= endIdx; index++) marks.push(index * step)
  // Черта на каждом кадре — когда кадр шире нескольких пикселей. Рисуется
  // фоном, а не тысячей делений.
  const frameWidth = scale / fps

  const from = renderIn ?? 0
  const to = renderOut ?? duration
  const marked = renderIn !== null || renderOut !== null
  const ready = usePreviewReady((state) => state.ranges)
  // Склеиваем соприкасающиеся и пересекающиеся куски в единые отрезки, чтобы
  // полупрозрачные полосы не накладывались друг на друга с разницей в яркости.
  const mergedReady: { at: number; span: number }[] = []
  for (const range of [...ready].sort((a, b) => a.at - b.at)) {
    const last = mergedReady[mergedReady.length - 1]
    if (last && range.at <= last.at + last.span + 0.02) {
      const end = Math.max(last.at + last.span, range.at + range.span)
      last.span = end - last.at
    } else {
      mergedReady.push({ at: range.at, span: range.span })
    }
  }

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
            borderTop: '2px solid rgba(90, 166, 158, 0.55)',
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
      {/* Собранные для просмотра куски — приглушённой тонкой полоской по верху
          линейки (по низу она закрывала подписи времени): здесь просмотр пойдёт
          без ожидания. Правка монтажа сбрасывает задетый участок. */}
      {mergedReady.map((range, index) => (
        <div
          key={`${range.at.toFixed(3)}-${index}`}
          className="pointer-events-none absolute top-0 h-[2px] bg-accent/45"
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
