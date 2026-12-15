import { useEffect, useRef, useState } from 'react'
import { clipRect, useCompose, type ClipMask, type ComposeClip } from '../composeStore'
import { POINTS } from '../composeAnim'
import { useHandles } from '../lib/handles'
import { BoxHandle, BoxOutline, VertexDot } from './BoxOutline'

/**
 * Маска клипа в окне просмотра: её двигают и растягивают прямо по кадру.
 *
 * Результат виден сразу — кадр собирается с маской, как и в готовом файле, —
 * а поверх лежит контур формы с ручками. Тянешь за середину — маска едет,
 * за край или уголок — меняется размер, противоположная сторона стоит на
 * месте. Правка ложится в ключ под иглой: маску можно вести за лицом.
 *
 * Своя форма рисуется точками: нажатие ставит точку, нажатие по первой
 * замыкает форму. Готовую форму можно поправить, перетаскивая точки.
 *
 * Выйти — Enter, Esc или кнопка «Готово» в колонке справа.
 */

type Side = 'l' | 't' | 'r' | 'b'

const MIN = 0.03
/** Насколько близко к первой точке надо нажать, чтобы замкнуть форму, в пикселях. */
const CLOSE_PIXELS = 10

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

/** Прямоугольник вокруг точек и сами точки в его долях. */
function frameOf(points: [number, number][]): {
  box: { x: number; y: number; w: number; h: number }
  inside: [number, number][]
} {
  const xs = points.map((point) => point[0])
  const ys = points.map((point) => point[1])
  const left = Math.min(...xs)
  const top = Math.min(...ys)
  const w = Math.max(MIN, Math.max(...xs) - left)
  const h = Math.max(MIN, Math.max(...ys) - top)
  return {
    box: { x: left + w / 2, y: top + h / 2, w, h },
    inside: points.map(([x, y]) => [(x - left) / w, (y - top) / h]),
  }
}

export function ComposeMaskBox({ clip }: { clip: ComposeClip }) {
  const frameW = useCompose((state) => state.width)
  const frameH = useCompose((state) => state.height)
  const setMasking = useCompose((state) => state.setMasking)
  const box = useRef<HTMLDivElement>(null)
  // Ручки и точки — экранного размера при любом приближении: внешняя рамка
  // меряет картинку клипа, внутренняя — прямоугольник маски.
  const maskArea = useRef<HTMLDivElement>(null)
  const outer = useHandles(box)
  const fit = useHandles(maskArea)
  const { w: wide, h: tall } = clipRect(clip, frameW, frameH)
  const mask = clip.mask
  // Точки своей формы, пока её рисуют, — в долях картинки клипа.
  const [draft, setDraft] = useState<[number, number][]>([])
  const drawing = mask?.shape === 'custom' && (mask.points?.length ?? 0) < 3

  const drag = useRef<
    | { kind: 'sides'; sides: Side[]; start: ClipMask }
    | { kind: 'move'; fromX: number; fromY: number; start: ClipMask }
    | { kind: 'point'; index: number; start: ClipMask }
    | null
  >(null)

  useEffect(() => {
    const move = (event: MouseEvent) => {
      const current = drag.current
      const area = box.current?.getBoundingClientRect()
      if (!current || !area || !area.width || !area.height) return
      const state = useCompose.getState()
      const m = current.start
      const atX = (event.clientX - area.left) / area.width
      const atY = (event.clientY - area.top) / area.height
      if (current.kind === 'move') {
        const dx = (event.clientX - current.fromX) / area.width
        const dy = (event.clientY - current.fromY) / area.height
        state.applyValues(clip.id, {
          'mask.x': Math.min(1.5, Math.max(-0.5, m.x + dx)),
          'mask.y': Math.min(1.5, Math.max(-0.5, m.y + dy)),
        })
        return
      }
      if (current.kind === 'point') {
        // Точка своей формы: переводим все точки в доли картинки, двигаем
        // одну и заново находим прямоугольник вокруг них.
        const absolute = (m.points ?? []).map(
          ([u, v]) => [m.x - m.w / 2 + u * m.w, m.y - m.h / 2 + v * m.h] as [number, number],
        )
        absolute[current.index] = [atX, atY]
        const { box: frame, inside } = frameOf(absolute)
        // Точки — тоже показатель маски: у маски с ключами правка ляжет в
        // ключ под иглой, и форма будет меняться во времени.
        state.applyValues(clip.id, {
          'mask.x': frame.x,
          'mask.y': frame.y,
          'mask.w': frame.w,
          'mask.h': frame.h,
          [POINTS]: inside,
        })
        return
      }
      // Края маски в долях картинки; двигается та сторона, за которую взяли.
      let l = m.x - m.w / 2
      let r = m.x + m.w / 2
      let t = m.y - m.h / 2
      let b = m.y + m.h / 2
      for (const side of current.sides) {
        if (side === 'l') l = Math.min(r - MIN, atX)
        if (side === 'r') r = Math.max(l + MIN, atX)
        if (side === 't') t = Math.min(b - MIN, atY)
        if (side === 'b') b = Math.max(t + MIN, atY)
      }
      state.applyValues(clip.id, {
        'mask.x': (l + r) / 2,
        'mask.y': (t + b) / 2,
        'mask.w': r - l,
        'mask.h': b - t,
      })
    }
    const drop = () => {
      drag.current = null
    }
    const keys = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return
      if (event.key === 'Enter' || event.key === 'Escape') {
        event.preventDefault()
        // Рисуют форму — Esc сначала отменяет недорисованное.
        if (event.key === 'Escape' && draft.length) {
          setDraft([])
          return
        }
        setMasking(null)
      }
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', drop)
    window.addEventListener('keydown', keys)
    return () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', drop)
      window.removeEventListener('keydown', keys)
    }
  }, [clip.id, setMasking, draft.length])

  if (!mask) return null

  const begin = (event: React.MouseEvent) => {
    if (event.button !== 0) return false
    event.preventDefault()
    event.stopPropagation()
    useCompose.getState().mark()
    return true
  }

  const place = {
    left: `${(clip.x - wide / 2) * 100}%`,
    top: `${(clip.y - tall / 2) * 100}%`,
    width: `${wide * 100}%`,
    height: `${tall * 100}%`,
  }

  if (drawing) {
    // Рисуем свою форму: нажатие — точка, нажатие по первой — готово.
    const addPoint = (event: React.MouseEvent) => {
      if (event.button !== 0) return
      event.preventDefault()
      event.stopPropagation()
      const area = box.current?.getBoundingClientRect()
      if (!area) return
      const point: [number, number] = [
        (event.clientX - area.left) / area.width,
        (event.clientY - area.top) / area.height,
      ]
      if (draft.length >= 3) {
        const first = draft[0]
        const gap = Math.hypot((point[0] - first[0]) * area.width, (point[1] - first[1]) * area.height)
        if (gap <= CLOSE_PIXELS) {
          const state = useCompose.getState()
          state.mark()
          const { box: frame, inside } = frameOf(draft)
          // Нарисованная форма — во всех ключах маски: иначе до первого
          // ключа или после последнего осталась бы прежняя.
          const found = state.findClip(clip.id)?.clip
          if (found?.anim?.[POINTS]?.length) {
            state.updateClip(clip.id, { anim: { ...found.anim, [POINTS]: [] } })
          }
          state.applyValues(clip.id, {
            'mask.x': frame.x,
            'mask.y': frame.y,
            'mask.w': frame.w,
            'mask.h': frame.h,
            [POINTS]: inside,
          })
          setDraft([])
          return
        }
      }
      setDraft([...draft, point])
    }
    return (
      <div
        ref={box}
        className="absolute cursor-crosshair"
        style={place}
        onMouseDown={addPoint}
        onContextMenu={(event) => {
          if (!draft.length) return
          event.preventDefault()
          event.stopPropagation()
          setDraft((prev) => prev.slice(0, -1))
        }}
      >
        <BoxOutline color="rgba(255,255,255,0.3)" dashed halo={false} unit={outer.unit} />
        <svg className="pointer-events-none absolute inset-0 h-full w-full overflow-visible" viewBox="0 0 100 100" preserveAspectRatio="none">
          {draft.length > 1 && (
            <>
              <polyline
                points={draft.map(([x, y]) => `${x * 100},${y * 100}`).join(' ')}
                fill="none"
                stroke="rgba(0,0,0,0.5)"
                strokeWidth={1.75 * outer.unit}
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
              <polyline
                points={draft.map(([x, y]) => `${x * 100},${y * 100}`).join(' ')}
                fill="none"
                stroke="var(--color-warn)"
                strokeWidth={1 * outer.unit}
                strokeLinejoin="round"
                strokeLinecap="round"
                vectorEffect="non-scaling-stroke"
              />
            </>
          )}
        </svg>
        {draft.map(([x, y], index) => (
          <VertexDot
            key={index}
            x={x}
            y={y}
            unit={outer.unit}
            fill={index === 0 && draft.length >= 3 ? '#ffffff' : 'var(--color-warn)'}
            radius={index === 0 && draft.length >= 3 ? 4.25 : 3.25}
          />
        ))}
        <span style={outer.label}
          className="pointer-events-none absolute left-0 whitespace-nowrap rounded bg-black/60 px-1.5 font-mono text-[9.5px] leading-[15px] text-white/85">
          {draft.length < 3 ? 'ставьте точки · ПКМ — отменить' : 'нажмите по первой точке, чтобы замкнуть'}
        </span>
      </div>
    )
  }

  const custom = mask.shape === 'custom' ? mask.points ?? [] : []

  if (mask.shape === 'custom') {
    return (
      <div ref={box} className="pointer-events-none absolute" style={place}>
        {/* Граница картинки клипа — маска считается от неё. */}
        <BoxOutline color="rgba(255,255,255,0.3)" dashed halo={false} unit={outer.unit} />
        <div
          ref={maskArea}
          className="pointer-events-none absolute"
          style={{
            left: `${(mask.x - mask.w / 2) * 100}%`,
            top: `${(mask.y - mask.h / 2) * 100}%`,
            width: `${mask.w * 100}%`,
            height: `${mask.h * 100}%`,
          }}
        >
          <svg
            className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
            viewBox="0 0 100 100"
            preserveAspectRatio="none"
          >
            <polygon
              points={custom.map(([x, y]) => `${x * 100},${y * 100}`).join(' ')}
              fill="rgba(245, 158, 11, 0.08)"
              stroke="none"
              className="pointer-events-auto cursor-move"
              onMouseDown={(event) => {
                if (!begin(event)) return
                drag.current = { kind: 'move', fromX: event.clientX, fromY: event.clientY, start: mask }
              }}
            />
            {custom.map(([x1, y1], i) => {
              const [x2, y2] = custom[(i + 1) % custom.length]
              return (
                <g key={i}>
                  <line
                    x1={x1 * 100}
                    y1={y1 * 100}
                    x2={x2 * 100}
                    y2={y2 * 100}
                    stroke="rgba(0,0,0,0.5)"
                    strokeWidth={1.75 * fit.unit}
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
                    strokeWidth={1 * fit.unit}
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
                    strokeWidth={12 * fit.unit}
                    vectorEffect="non-scaling-stroke"
                    className="pointer-events-auto cursor-copy"
                    onMouseDown={(event) => {
                      if (!begin(event)) return
                      const areaRect = box.current?.getBoundingClientRect()
                      if (!areaRect || !areaRect.width || !areaRect.height) return
                      const atX = (event.clientX - areaRect.left) / areaRect.width
                      const atY = (event.clientY - areaRect.top) / areaRect.height
                      const state = useCompose.getState()
                      const absolute = custom.map(
                        ([u, v]) => [mask.x - mask.w / 2 + u * mask.w, mask.y - mask.h / 2 + v * mask.h] as [number, number],
                      )
                      absolute.splice(i + 1, 0, [atX, atY])
                      const { box: frame, inside } = frameOf(absolute)
                      state.applyValues(clip.id, {
                        'mask.x': frame.x,
                        'mask.y': frame.y,
                        'mask.w': frame.w,
                        'mask.h': frame.h,
                        [POINTS]: inside,
                      })
                      drag.current = {
                        kind: 'point',
                        index: i + 1,
                        start: { ...mask, x: frame.x, y: frame.y, w: frame.w, h: frame.h, points: inside },
                      }
                    }}
                  />
                </g>
              )
            })}
          </svg>
          {custom.map(([x, y], index) => (
            <VertexDot
              key={index}
              x={x}
              y={y}
              unit={fit.unit}
              interactive
              cursor="grab"
              title="Тяните вершину · правый клик — удалить вершину"
              onMouseDown={(event) => {
                if (!begin(event)) return
                drag.current = { kind: 'point', index, start: mask }
              }}
              onContextMenu={(event) => {
                event.preventDefault()
                event.stopPropagation()
                if (custom.length <= 3) return
                const state = useCompose.getState()
                state.mark()
                const absolute = custom.map(
                  ([u, v]) => [mask.x - mask.w / 2 + u * mask.w, mask.y - mask.h / 2 + v * mask.h] as [number, number],
                )
                const remaining = absolute.filter((_, idx) => idx !== index)
                const { box: frame, inside } = frameOf(remaining)
                state.applyValues(clip.id, {
                  'mask.x': frame.x,
                  'mask.y': frame.y,
                  'mask.w': frame.w,
                  'mask.h': frame.h,
                  [POINTS]: inside,
                })
              }}
            />
          ))}
          <span
            style={fit.label}
            className="pointer-events-none absolute left-0 whitespace-nowrap rounded bg-black/60 px-1.5 font-mono text-[9.5px] leading-[15px] text-white/85"
          >
            маска · клик по линии — добавить точку · ПКМ — удалить
          </span>
        </div>
      </div>
    )
  }

  return (
    <div ref={box} className="absolute" style={place}>
      {/* Граница картинки клипа — маска считается от неё. */}
      <BoxOutline color="rgba(255,255,255,0.3)" dashed halo={false} unit={outer.unit} />
      <div
        ref={maskArea}
        className="absolute cursor-move"
        style={{
          left: `${(mask.x - mask.w / 2) * 100}%`,
          top: `${(mask.y - mask.h / 2) * 100}%`,
          width: `${mask.w * 100}%`,
          height: `${mask.h * 100}%`,
        }}
        onMouseDown={(event) => {
          if (!begin(event)) return
          drag.current = { kind: 'move', fromX: event.clientX, fromY: event.clientY, start: mask }
        }}
      >
        <BoxOutline color="var(--color-warn)" width={1} ellipse={mask.shape === 'ellipse'} unit={fit.unit} />
        {mask.shape === 'ellipse' && (
          <BoxOutline color="rgba(245, 158, 11, 0.45)" dashed halo={false} width={1} unit={fit.unit} />
        )}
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
              if (!begin(event)) return
              drag.current = { kind: 'sides', sides: handle.sides, start: mask }
            }}
          />
        ))}
        <span style={fit.label}
          className="pointer-events-none absolute left-0 whitespace-nowrap rounded bg-black/60 px-1.5 font-mono text-[9.5px] leading-[15px] text-white/85">
          маска
        </span>
      </div>
    </div>
  )
}
