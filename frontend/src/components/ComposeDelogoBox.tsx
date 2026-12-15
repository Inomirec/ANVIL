import { useEffect, useRef } from 'react'
import { delogoPointsParams, parseDelogoPoints } from '../composeEffects'
import { clipRect, useCompose, type ClipEffect, type ComposeClip } from '../composeStore'
import { useHandles } from '../lib/handles'
import { magnetOn } from '../lib/magnet'
import { BoxHandle, BoxOutline, VertexDot } from './BoxOutline'

/**
 * Область эффекта «Ретушь области» прямо в окне просмотра.
 *
 * Видна у выбранного клипа, пока у эффекта стоит «Показать область в кадре».
 * Поддерживает два режима формы:
 * - Прямоугольник: тянешь край/уголок (размер) или середину (перемещение).
 * - Своя форма (многоугольник): клик по границе добавляет вершину, перетаскивание
 *   двигают вершины или всю фигуру, правый клик по вершине удаляет её.
 */

type Side = 'l' | 't' | 'r' | 'b'

/** Меньше этой доли картинки область не делаем — её не ухватить. */
const MIN_SIZE = 0.01
/** Край прилипает к краю картинки и к её середине, если подвести близко. */
const STICK = 0.015

const HANDLES: { id: string; x: number; y: number; sides: Side[]; cursor: string }[] = [
  { id: 'nw', x: 0, y: 0, sides: ['l', 't'], cursor: 'nwse-resize' },
  { id: 'n', x: 0.5, y: 0, sides: ['t'], cursor: 'ns-resize' },
  { id: 'ne', x: 1, y: 0, sides: ['r', 't'], cursor: 'nesw-resize' },
  { id: 'e', x: 1, y: 0.5, sides: ['r'], cursor: 'ew-resize' },
  { id: 'se', x: 1, y: 1, sides: ['r', 'b'], cursor: 'nwse-resize' },
  { id: 's', x: 0.5, y: 1, sides: ['b'], cursor: 'ns-resize' },
  { id: 'sw', x: 0, y: 1, sides: ['l', 'b'], cursor: 'nesw-resize' },
  { id: 'w', x: 0, y: 0.5, sides: ['l'], cursor: 'ew-resize' },
]

function stickTo(value: number): number {
  if (!magnetOn()) return value
  for (const guide of [0, 0.5, 1]) if (Math.abs(value - guide) < STICK) return guide
  return value
}

/** Место прямоугольной области в долях картинки — из настроек эффекта (там проценты). */
function areaOf(effect: ClipEffect) {
  const number = (key: string, fallback: number) => {
    const value = Number(effect.params?.[key])
    return Number.isFinite(value) ? value / 100 : fallback
  }
  return { l: number('left', 0.75), t: number('top', 0.05), w: number('width', 0.2), h: number('height', 0.12) }
}

/** Эффекты ретуши области, чью рамку видно в кадре. */
export function shownDelogos(clip: ComposeClip): ClipEffect[] {
  return (clip.effects ?? []).filter(
    (effect) => effect.type === 'delogo' && effect.on && Number(effect.params?.show ?? 1) >= 0.5,
  )
}

export function ComposeDelogoBox({
  clip,
  effect,
  ordinal,
}: {
  clip: ComposeClip
  effect: ClipEffect
  ordinal?: number
}) {
  const frameW = useCompose((state) => state.width)
  const frameH = useCompose((state) => state.height)
  const box = useRef<HTMLDivElement>(null)
  const area = useRef<HTMLDivElement>(null)
  const outer = useHandles(box)
  const fit = useHandles(area)
  const { w: wide, h: tall } = clipRect(clip, frameW, frameH)

  const isPolygon = String(effect.params?.shape ?? 'rect') === 'polygon'
  const polyPoints = isPolygon ? parseDelogoPoints(effect) : []
  const rectBounds = isPolygon
    ? (() => {
        const xs = polyPoints.map((p) => p[0])
        const ys = polyPoints.map((p) => p[1])
        const l = Math.min(...xs)
        const t = Math.min(...ys)
        return { l, t, w: Math.max(MIN_SIZE, Math.max(...xs) - l), h: Math.max(MIN_SIZE, Math.max(...ys) - t) }
      })()
    : areaOf(effect)
  const { l, t, w, h } = rectBounds

  const drag = useRef<
    | { kind: 'sides'; sides: Side[] }
    | { kind: 'move'; fromX: number; fromY: number; l: number; t: number }
    | { kind: 'polyMove'; fromX: number; fromY: number; startPoints: [number, number][] }
    | { kind: 'polyVertex'; index: number; startPoints: [number, number][] }
    | null
  >(null)

  useEffect(() => {
    const put = (next: { l: number; t: number; w: number; h: number }) => {
      const percent = (value: number) => Math.round(value * 10000) / 100
      useCompose.getState().updateEffect(clip.id, effect.id, {
        params: { left: percent(next.l), top: percent(next.t), width: percent(next.w), height: percent(next.h) },
      })
    }
    const move = (event: MouseEvent) => {
      const current = drag.current
      const rect = box.current?.getBoundingClientRect()
      if (!current || !rect || !rect.width || !rect.height) return

      if (current.kind === 'polyMove') {
        const rawDx = (event.clientX - current.fromX) / rect.width
        const rawDy = (event.clientY - current.fromY) / rect.height
        const xs = current.startPoints.map((p) => p[0])
        const ys = current.startPoints.map((p) => p[1])
        const dx = Math.min(1 - Math.max(...xs), Math.max(-Math.min(...xs), rawDx))
        const dy = Math.min(1 - Math.max(...ys), Math.max(-Math.min(...ys), rawDy))
        const next = current.startPoints.map(([px, py]) => [px + dx, py + dy] as [number, number])
        useCompose.getState().updateEffect(clip.id, effect.id, { params: delogoPointsParams(next) })
        return
      }

      if (current.kind === 'polyVertex') {
        const atX = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width))
        const atY = Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height))
        const next = current.startPoints.map((pt, i) =>
          i === current.index ? ([atX, atY] as [number, number]) : pt,
        )
        useCompose.getState().updateEffect(clip.id, effect.id, { params: delogoPointsParams(next) })
        return
      }

      const found = useCompose.getState().findClip(clip.id)?.clip
      const now = found?.effects?.find((item) => item.id === effect.id)
      if (!now) return
      const was = areaOf(now)
      if (current.kind === 'move') {
        const dx = (event.clientX - current.fromX) / rect.width
        const dy = (event.clientY - current.fromY) / rect.height
        put({
          l: Math.min(1 - was.w, Math.max(0, stickTo(current.l + dx))),
          t: Math.min(1 - was.h, Math.max(0, stickTo(current.t + dy))),
          w: was.w,
          h: was.h,
        })
        return
      }
      const atX = stickTo(Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width)))
      const atY = stickTo(Math.min(1, Math.max(0, (event.clientY - rect.top) / rect.height)))
      let left = was.l
      let top = was.t
      let right = was.l + was.w
      let bottom = was.t + was.h
      for (const side of current.sides) {
        if (side === 'l') left = Math.min(right - MIN_SIZE, atX)
        if (side === 'r') right = Math.max(left + MIN_SIZE, atX)
        if (side === 't') top = Math.min(bottom - MIN_SIZE, atY)
        if (side === 'b') bottom = Math.max(top + MIN_SIZE, atY)
      }
      put({ l: left, t: top, w: right - left, h: bottom - top })
    }
    const drop = () => {
      drag.current = null
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', drop)
    return () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', drop)
    }
  }, [clip.id, effect.id])

  const start = (event: React.MouseEvent) => {
    if (event.button !== 0) return false
    event.preventDefault()
    // Иначе нажатие досталось бы рамке клипа под областью и клип поехал бы.
    event.stopPropagation()
    useCompose.getState().mark()
    return true
  }

  const labelText = `${ordinal ? `ретушь #${ordinal}` : 'ретушь'} · ${Math.round(wide * w * frameW)} × ${Math.round(tall * h * frameH)}`

  const place = {
    left: `${(clip.x - wide / 2) * 100}%`,
    top: `${(clip.y - tall / 2) * 100}%`,
    width: `${wide * 100}%`,
    height: `${tall * 100}%`,
  }

  if (isPolygon) {
    const svgPoints = polyPoints.map(([px, py]) => `${px * 100},${py * 100}`).join(' ')
    return (
      <div ref={box} className="pointer-events-none absolute" style={place}>
        <svg
          className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
          viewBox="0 0 100 100"
          preserveAspectRatio="none"
        >
          <polygon
            points={svgPoints}
            fill="rgba(245, 158, 11, 0.14)"
            stroke="none"
            className="pointer-events-auto cursor-move"
            onMouseDown={(event) => {
              if (!start(event)) return
              drag.current = { kind: 'polyMove', fromX: event.clientX, fromY: event.clientY, startPoints: polyPoints }
            }}
          />
          {polyPoints.map(([x1, y1], i) => {
            const [x2, y2] = polyPoints[(i + 1) % polyPoints.length]
            return (
              <g key={i}>
                <line
                  x1={x1 * 100}
                  y1={y1 * 100}
                  x2={x2 * 100}
                  y2={y2 * 100}
                  stroke="rgba(0,0,0,0.5)"
                  strokeWidth={1.75 * outer.unit}
                  strokeLinecap="round"
                  vectorEffect="non-scaling-stroke"
                  pointerEvents="none"
                />
                <line
                  x1={x1 * 100}
                  y1={y1 * 100}
                  x2={x2 * 100}
                  y2={y2 * 100}
                  stroke="var(--color-warn)"
                  strokeWidth={1 * outer.unit}
                  strokeLinecap="round"
                  vectorEffect="non-scaling-stroke"
                  pointerEvents="none"
                />
                <line
                  x1={x1 * 100}
                  y1={y1 * 100}
                  x2={x2 * 100}
                  y2={y2 * 100}
                  stroke="transparent"
                  strokeWidth={12 * outer.unit}
                  vectorEffect="non-scaling-stroke"
                  className="pointer-events-auto cursor-copy"
                  onMouseDown={(event) => {
                    if (!start(event)) return
                    const areaRect = box.current?.getBoundingClientRect()
                    if (!areaRect || !areaRect.width || !areaRect.height) return
                    const atX = Math.min(1, Math.max(0, (event.clientX - areaRect.left) / areaRect.width))
                    const atY = Math.min(1, Math.max(0, (event.clientY - areaRect.top) / areaRect.height))
                    const next = [...polyPoints]
                    next.splice(i + 1, 0, [atX, atY])
                    useCompose.getState().updateEffect(clip.id, effect.id, { params: delogoPointsParams(next) })
                    drag.current = { kind: 'polyVertex', index: i + 1, startPoints: next }
                  }}
                />
              </g>
            )
          })}
        </svg>

        {polyPoints.map(([px, py], index) => (
          <VertexDot
            key={index}
            x={px}
            y={py}
            unit={outer.unit}
            interactive
            cursor="grab"
            title="Тяните вершину · правый клик — удалить вершину"
            onMouseDown={(event) => {
              if (!start(event)) return
              drag.current = { kind: 'polyVertex', index, startPoints: polyPoints }
            }}
            onContextMenu={(event) => {
              event.preventDefault()
              event.stopPropagation()
              if (polyPoints.length <= 3) return
              useCompose.getState().mark()
              const next = polyPoints.filter((_, i) => i !== index)
              useCompose.getState().updateEffect(clip.id, effect.id, { params: delogoPointsParams(next) })
            }}
          />
        ))}

        <div
          className="pointer-events-none absolute"
          style={{ left: `${l * 100}%`, top: `${t * 100}%` }}
        >
          <span
            style={outer.label}
            className="whitespace-nowrap rounded bg-black/60 px-1.5 font-mono text-[9.5px] leading-[15px] tabular-nums text-white/85"
          >
            {labelText}
          </span>
        </div>
      </div>
    )
  }

  return (
    <div ref={box} className="pointer-events-none absolute" style={place}>
      <div
        ref={area}
        className="pointer-events-auto absolute cursor-move"
        style={{ left: `${l * 100}%`, top: `${t * 100}%`, width: `${w * 100}%`, height: `${h * 100}%` }}
        title="Область ретуши: тяните за край или уголок, чтобы изменить, за середину — чтобы передвинуть"
        onMouseDown={(event) => {
          if (!start(event)) return
          drag.current = { kind: 'move', fromX: event.clientX, fromY: event.clientY, l, t }
        }}
      >
        <BoxOutline color="var(--color-warn)" dashed width={1} unit={fit.unit} />
        {HANDLES.filter((handle) => (handle.x === 0.5 ? fit.midX : handle.y === 0.5 ? fit.midY : true)).map((handle) => (
          <BoxHandle
            key={handle.id}
            kind={handle.x === 0.5 || handle.y === 0.5 ? 'edge' : 'corner'}
            color="var(--color-warn)"
            x={handle.x}
            y={handle.y}
            cursor={handle.cursor}
            unit={fit.unit}
            onMouseDown={(event) => {
              if (!start(event)) return
              drag.current = { kind: 'sides', sides: handle.sides }
            }}
          />
        ))}
        <span
          style={fit.label}
          className="pointer-events-none absolute left-0 whitespace-nowrap rounded bg-black/60 px-1.5 font-mono text-[9.5px] leading-[15px] tabular-nums text-white/85"
        >
          {labelText}
        </span>
      </div>
    </div>
  )
}
