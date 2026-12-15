import { useEffect, useId, useRef, useState } from 'react'
import { clipRect, useCompose, type ClipMask, type ComposeClip } from '../composeStore'
import { POINTS } from '../composeAnim'
import { useHandles } from '../lib/handles'
import { magnetOn } from '../lib/magnet'
import { BoxHandle, BoxOutline, VertexDot } from './BoxOutline'

/**
 * Маска клипа в окне просмотра: её двигают, тянут и крутят прямо по кадру.
 *
 * Пока идёт правка маски, затемнённая часть клипа остаётся полупрозрачной —
 * видно и саму маску, и то, что за её пределами, чтобы точнее попадать по
 * деталям кадра. При рисовании своей формы с нуля кадр виден целиком.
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

/** Экранные координаты мыши в неповёрнутые доли клипа вокруг центра маски ``m``. */
function toUnrotatedClip(
  clientX: number,
  clientY: number,
  area: DOMRect,
  m: ClipMask,
): [number, number] {
  const rad = ((m.angle ?? 0) * Math.PI) / 180
  if (Math.abs(rad) <= 1e-4) {
    return [(clientX - area.left) / area.width, (clientY - area.top) / area.height]
  }
  const cos = Math.cos(rad)
  const sin = Math.sin(rad)
  const cx = m.x * area.width
  const cy = m.y * area.height
  const dx = clientX - area.left - cx
  const dy = clientY - area.top - cy
  const lx = dx * cos + dy * sin
  const ly = -dx * sin + dy * cos
  return [m.x + lx / area.width, m.y + ly / area.height]
}

/** Пересчитывает рамку своей формы с учётом поворота ``m.angle``, не сдвигая неподвижные вершины. */
function reframeRotated(
  absolute: [number, number][],
  m: ClipMask,
  area: DOMRect,
): { box: { x: number; y: number; w: number; h: number }; inside: [number, number][] } {
  const { box: frame, inside } = frameOf(absolute)
  const rad = ((m.angle ?? 0) * Math.PI) / 180
  if (Math.abs(rad) <= 1e-4) return { box: frame, inside }
  const cos = Math.cos(rad)
  const sin = Math.sin(rad)
  const dFx = (frame.x - m.x) * area.width
  const dFy = (frame.y - m.y) * area.height
  const shiftX = (dFx * cos - dFy * sin) / area.width
  const shiftY = (dFx * sin + dFy * cos) / area.height
  return {
    box: { x: m.x + shiftX, y: m.y + shiftY, w: frame.w, h: frame.h },
    inside,
  }
}

export function ComposeMaskBox({ clip }: { clip: ComposeClip }) {
  const frameW = useCompose((state) => state.width)
  const frameH = useCompose((state) => state.height)
  const setMasking = useCompose((state) => state.setMasking)
  const box = useRef<HTMLDivElement>(null)
  const veilId = useId()
  // Метрики считаются от неповёрнутой рамки клипа: getBoundingClientRect() на
  // повёрнутой рамке маски даёт описанный прямоугольник и искажает масштаб.
  const outer = useHandles(box)
  const { w: wide, h: tall } = clipRect(clip, frameW, frameH)
  const mask = clip.mask
  // Точки своей формы, пока её рисуют, — в долях картинки клипа.
  const [draft, setDraft] = useState<[number, number][]>([])
  const drawing = mask?.shape === 'custom' && (mask.points?.length ?? 0) < 3

  const drag = useRef<
    | { kind: 'sides'; sides: Side[]; start: ClipMask }
    | { kind: 'move'; fromX: number; fromY: number; start: ClipMask }
    | { kind: 'point'; index: number; start: ClipMask }
    | { kind: 'rotate'; centerX: number; centerY: number }
    | null
  >(null)

  useEffect(() => {
    const move = (event: MouseEvent) => {
      const current = drag.current
      const area = box.current?.getBoundingClientRect()
      if (!current || !area || !area.width || !area.height) return
      const state = useCompose.getState()

      if (current.kind === 'rotate') {
        let deg =
          (Math.atan2(event.clientY - current.centerY, event.clientX - current.centerX) * 180) / Math.PI + 90
        deg = ((((deg + 180) % 360) + 360) % 360) - 180
        if (event.shiftKey) {
          deg = Math.round(deg / 15) * 15
        } else if (magnetOn()) {
          for (const guide of [-180, -135, -90, -45, 0, 45, 90, 135, 180]) {
            if (Math.abs(deg - guide) <= 2.5) {
              deg = guide
              break
            }
          }
        }
        state.applyValues(clip.id, { 'mask.angle': Math.round(deg * 10) / 10 })
        return
      }

      const m = current.start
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
        const absolute = (m.points ?? []).map(
          ([u, v]) => [m.x - m.w / 2 + u * m.w, m.y - m.h / 2 + v * m.h] as [number, number],
        )
        absolute[current.index] = toUnrotatedClip(event.clientX, event.clientY, area, m)
        const { box: frame, inside } = reframeRotated(absolute, m, area)
        state.applyValues(clip.id, {
          'mask.x': frame.x,
          'mask.y': frame.y,
          'mask.w': frame.w,
          'mask.h': frame.h,
          [POINTS]: inside,
        })
        return
      }
      // Края маски в локальных координатах (с учётом поворота): двигается взятая сторона,
      // противоположная остаётся на месте.
      const rad = ((m.angle ?? 0) * Math.PI) / 180
      const cos = Math.cos(rad)
      const sin = Math.sin(rad)
      const cx = m.x * area.width
      const cy = m.y * area.height
      const dx = event.clientX - area.left - cx
      const dy = event.clientY - area.top - cy
      const lx = dx * cos + dy * sin
      const ly = -dx * sin + dy * cos
      let l = -(m.w * area.width) / 2
      let r = (m.w * area.width) / 2
      let t = -(m.h * area.height) / 2
      let b = (m.h * area.height) / 2
      const minW = MIN * area.width
      const minH = MIN * area.height
      for (const side of current.sides) {
        if (side === 'l') l = Math.min(r - minW, lx)
        if (side === 'r') r = Math.max(l + minW, lx)
        if (side === 't') t = Math.min(b - minH, ly)
        if (side === 'b') b = Math.max(t + minH, ly)
      }
      const ocx = (l + r) / 2
      const ocy = (t + b) / 2
      const newCx = cx + ocx * cos - ocy * sin
      const newCy = cy + ocx * sin + ocy * cos
      state.applyValues(clip.id, {
        'mask.x': newCx / area.width,
        'mask.y': newCy / area.height,
        'mask.w': (r - l) / area.width,
        'mask.h': (b - t) / area.height,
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
          const found = state.findClip(clip.id)?.clip
          if (found?.anim?.[POINTS]?.length) {
            state.updateClip(clip.id, { anim: { ...found.anim, [POINTS]: [] } })
          }
          state.applyValues(clip.id, {
            'mask.x': frame.x,
            'mask.y': frame.y,
            'mask.w': frame.w,
            'mask.h': frame.h,
            'mask.angle': 0,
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
      </div>
    )
  }

  const unit = outer.unit
  const midX = outer.w * mask.w >= 28
  const midY = outer.h * mask.h >= 28
  const angle = mask.angle ?? 0
  const custom = mask.shape === 'custom' ? mask.points ?? [] : []

  // Полупрозрачное затемнение отсечённой области, чтобы во время правки было видно
  // остальную картинку под маской.
  const showVeil = mask.on && !(mask.showInside && mask.showOutside)
  const svgW = Math.max(1, wide * frameW)
  const svgH = Math.max(1, tall * frameH)
  const vCx = mask.x * svgW
  const vCy = mask.y * svgH
  const vW = mask.w * svgW
  const vH = mask.h * svgH
  const onlyOutside = mask.showOutside && !mask.showInside
  const onlyInside = mask.showInside && !mask.showOutside
  const veilBaseFill = onlyOutside ? 'black' : 'white'
  const holeFill = onlyOutside ? 'white' : 'black'

  const veilSvg = showVeil ? (
    <svg className="pointer-events-none absolute inset-0 h-full w-full" viewBox={`0 0 ${svgW} ${svgH}`} preserveAspectRatio="none">
      <defs>
        <mask id={veilId}>
          <rect width={svgW} height={svgH} fill={veilBaseFill} />
          {(onlyInside || onlyOutside) && (
            <g transform={angle ? `rotate(${angle} ${vCx} ${vCy})` : undefined}>
              {mask.shape === 'ellipse' ? (
                <ellipse cx={vCx} cy={vCy} rx={vW / 2} ry={vH / 2} fill={holeFill} />
              ) : mask.shape === 'custom' ? (
                <polygon
                  points={custom
                    .map(([u, v]) => `${(vCx - vW / 2 + u * vW).toFixed(2)},${(vCy - vH / 2 + v * vH).toFixed(2)}`)
                    .join(' ')}
                  fill={holeFill}
                  fillRule="nonzero"
                />
              ) : (
                <rect x={vCx - vW / 2} y={vCy - vH / 2} width={vW} height={vH} fill={holeFill} />
              )}
            </g>
          )}
        </mask>
      </defs>
      <rect width={svgW} height={svgH} fill="rgba(0, 0, 0, 0.55)" mask={`url(#${veilId})`} />
    </svg>
  ) : null

  const rotateHandle = (
    <div
      className="pointer-events-auto absolute z-10 cursor-grab active:cursor-grabbing"
      title="Потяните — повернуть маску (Shift — шаг 15°, двойной клик — сбросить)"
      style={{
        left: '50%',
        top: 0,
        width: 16,
        height: 26,
        transform: `translate(-50%, -100%) scale(${unit})`,
        transformOrigin: 'bottom center',
      }}
      onDoubleClick={(event) => {
        event.stopPropagation()
        useCompose.getState().mark()
        useCompose.getState().applyValues(clip.id, { 'mask.angle': 0 })
      }}
      onMouseDown={(event) => {
        if (!begin(event)) return
        const area = box.current?.getBoundingClientRect()
        if (!area) return
        drag.current = {
          kind: 'rotate',
          centerX: area.left + mask.x * area.width,
          centerY: area.top + mask.y * area.height,
        }
      }}
    >
      <svg className="pointer-events-none block" width={16} height={26} viewBox="0 0 16 26">
        <line x1="8" y1="11" x2="8" y2="26" stroke="rgba(0,0,0,0.65)" strokeWidth="2" />
        <line x1="8" y1="11" x2="8" y2="26" stroke="var(--color-warn)" strokeWidth="1" />
        <circle cx="8" cy="7" r="4" fill="none" stroke="rgba(0,0,0,0.75)" strokeWidth="2" />
        <circle cx="8" cy="7" r="4" fill="none" stroke="var(--color-warn)" strokeWidth="1.25" />
      </svg>
    </div>
  )

  const maskBoxStyle = {
    left: `${(mask.x - mask.w / 2) * 100}%`,
    top: `${(mask.y - mask.h / 2) * 100}%`,
    width: `${mask.w * 100}%`,
    height: `${mask.h * 100}%`,
    transform: angle ? `rotate(${angle}deg)` : undefined,
    transformOrigin: 'center center' as const,
  }

  if (mask.shape === 'custom') {
    return (
      <div ref={box} className="pointer-events-none absolute" style={place}>
        {veilSvg}
        {/* Граница картинки клипа — маска считается от неё. */}
        <BoxOutline color="rgba(255,255,255,0.3)" dashed halo={false} unit={unit} />
        <div className="pointer-events-none absolute" style={maskBoxStyle}>
          {rotateHandle}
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
                    strokeWidth={1.75 * unit}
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
                    strokeWidth={1 * unit}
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
                    strokeWidth={12 * unit}
                    vectorEffect="non-scaling-stroke"
                    className="pointer-events-auto cursor-copy"
                    onMouseDown={(event) => {
                      if (!begin(event)) return
                      const areaRect = box.current?.getBoundingClientRect()
                      if (!areaRect || !areaRect.width || !areaRect.height) return
                      const pt = toUnrotatedClip(event.clientX, event.clientY, areaRect, mask)
                      const state = useCompose.getState()
                      const absolute = custom.map(
                        ([u, v]) => [mask.x - mask.w / 2 + u * mask.w, mask.y - mask.h / 2 + v * mask.h] as [number, number],
                      )
                      absolute.splice(i + 1, 0, pt)
                      const { box: frame, inside } = reframeRotated(absolute, mask, areaRect)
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
              unit={unit}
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
                const areaRect = box.current?.getBoundingClientRect()
                if (!areaRect || !areaRect.width || !areaRect.height) return
                const state = useCompose.getState()
                state.mark()
                const absolute = custom.map(
                  ([u, v]) => [mask.x - mask.w / 2 + u * mask.w, mask.y - mask.h / 2 + v * mask.h] as [number, number],
                )
                const remaining = absolute.filter((_, idx) => idx !== index)
                const { box: frame, inside } = reframeRotated(remaining, mask, areaRect)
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
        </div>
      </div>
    )
  }

  return (
    <div ref={box} className="absolute" style={place}>
      {veilSvg}
      {/* Граница картинки клипа — маска считается от неё. */}
      <BoxOutline color="rgba(255,255,255,0.3)" dashed halo={false} unit={unit} />
      <div
        className="absolute cursor-move"
        style={maskBoxStyle}
        onMouseDown={(event) => {
          if (!begin(event)) return
          drag.current = { kind: 'move', fromX: event.clientX, fromY: event.clientY, start: mask }
        }}
      >
        {rotateHandle}
        <BoxOutline color="var(--color-warn)" width={1} ellipse={mask.shape === 'ellipse'} unit={unit} />
        {mask.shape === 'ellipse' && (
          <BoxOutline color="rgba(245, 158, 11, 0.45)" dashed halo={false} width={1} unit={unit} />
        )}
        {HANDLES.filter((handle) => (handle.x === 0.5 ? midX : handle.y === 0.5 ? midY : true)).map((handle) => (
          <BoxHandle
            key={handle.id}
            kind={handle.x === 0.5 || handle.y === 0.5 ? 'edge' : 'corner'}
            color="var(--color-warn)"
            x={handle.x}
            y={handle.y}
            cursor={handle.cursor}
            unit={unit}
            onMouseDown={(event) => {
              if (!begin(event)) return
              drag.current = { kind: 'sides', sides: handle.sides, start: mask }
            }}
          />
        ))}
      </div>
    </div>
  )
}
