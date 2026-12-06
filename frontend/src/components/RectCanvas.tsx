import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import type { Rect, Stroke } from '../lib/types'
import type { RasterBand } from '../lib/imageCanvas'
import { clientToShare, NO_ORIENT, type Orient } from '../lib/orient'

/** Точки, за которые можно тянуть прямоугольник. */
export type Grip = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'move'

export type Selection = { type: 'box'; index: number } | { type: 'crop' } | null

export type Tool = 'view' | 'crop' | 'box' | 'brush' | 'eraser' | 'pick' | 'select' | 'text'

export interface TransformBoxSession {
  png: string
  rect: Rect
  origin: Rect
  z: number
}

interface DragState {
  grip: Grip
  target: Selection
  /** Прямоугольник на момент начала перетаскивания. */
  origin: Rect
  startX: number
  startY: number
  /** Создаём новый прямоугольник, а не правим существующий. */
  creating: boolean
  /** Двигаем или меняем размер области свободной трансформации (Ctrl+T). */
  transforming?: boolean
}

const GRIPS: { id: Grip; x: number; y: number; cursor: string }[] = [
  { id: 'nw', x: 0, y: 0, cursor: 'nwse-resize' },
  { id: 'n', x: 0.5, y: 0, cursor: 'ns-resize' },
  { id: 'ne', x: 1, y: 0, cursor: 'nesw-resize' },
  { id: 'e', x: 1, y: 0.5, cursor: 'ew-resize' },
  { id: 'se', x: 1, y: 1, cursor: 'nwse-resize' },
  { id: 's', x: 0.5, y: 1, cursor: 'ns-resize' },
  { id: 'sw', x: 0, y: 1, cursor: 'nesw-resize' },
  { id: 'w', x: 0, y: 0.5, cursor: 'ew-resize' },
]

/** Минимальная сторона прямоугольника в пикселях оригинала. */
const MIN_SIZE = 8

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(value, max))
}

function clampMove(rect: Rect, width: number, height: number): Rect {
  const minW = Math.min(MIN_SIZE, width)
  const minH = Math.min(MIN_SIZE, height)
  const w = Math.round(clamp(rect.width, minW, width))
  const h = Math.round(clamp(rect.height, minH, height))
  const x = Math.round(clamp(rect.x, 0, Math.max(0, width - w)))
  const y = Math.round(clamp(rect.y, 0, Math.max(0, height - h)))
  return { ...rect, x, y, width: w, height: h }
}

function resizeAxis(
  start: number,
  size: number,
  delta: number,
  moveStart: boolean,
  moveEnd: boolean,
  limit: number,
): [number, number] {
  const minSize = Math.min(MIN_SIZE, limit)
  if (!moveStart && !moveEnd) {
    const w = Math.round(clamp(size, minSize, limit))
    const x = Math.round(clamp(start, 0, Math.max(0, limit - w)))
    return [x, w]
  }
  const anchor = Math.round(clamp(moveStart ? start + size : start, 0, limit))
  const moved = Math.round(clamp((moveStart ? start : start + size) + delta, 0, limit))
  const forward = moved > anchor || (moved === anchor && !moveStart)
  if (forward) {
    const end = Math.min(limit, Math.max(moved, anchor + minSize))
    const begin = Math.min(anchor, Math.max(0, end - minSize))
    return [begin, end - begin]
  }
  const begin = Math.max(0, Math.min(moved, anchor - minSize))
  const end = Math.max(anchor, Math.min(limit, begin + minSize))
  return [begin, end - begin]
}

/** Двигает или растягивает прямоугольник в пределах картинки, не сплющивая у края. */
function transform(
  origin: Rect,
  grip: Grip,
  dx: number,
  dy: number,
  width: number,
  height: number,
): Rect {
  if (grip === 'move') {
    return clampMove({ ...origin, x: origin.x + dx, y: origin.y + dy }, width, height)
  }

  const [x, w] = resizeAxis(origin.x, origin.width, dx, grip.includes('w'), grip.includes('e'), width)
  const [y, h] = resizeAxis(origin.y, origin.height, dy, grip.includes('n'), grip.includes('s'), height)
  return { ...origin, x, y, width: w, height: h }
}

/** Свободная трансформация вырезанного фрагмента (можно двигать, тянуть и сжимать по осям). */
function resizeFreeRect(
  origin: Rect,
  grip: Grip,
  dx: number,
  dy: number,
  canvasWidth: number,
  canvasHeight: number,
  keepAspect: boolean,
): Rect {
  if (grip === 'move') {
    const x = Math.round(clamp(origin.x + dx, -origin.width + 8, canvasWidth - 8))
    const y = Math.round(clamp(origin.y + dy, -origin.height + 8, canvasHeight - 8))
    return { ...origin, x, y }
  }

  let left = origin.x
  let top = origin.y
  let right = origin.x + origin.width
  let bottom = origin.y + origin.height

  const moveW = grip.includes('w')
  const moveE = grip.includes('e')
  const moveN = grip.includes('n')
  const moveS = grip.includes('s')

  if (moveW) left = Math.min(right - 4, left + dx)
  if (moveE) right = Math.max(left + 4, right + dx)
  if (moveN) top = Math.min(bottom - 4, top + dy)
  if (moveS) bottom = Math.max(top + 4, bottom + dy)

  if (keepAspect && (moveW || moveE) && (moveN || moveS) && origin.width > 0 && origin.height > 0) {
    const aspect = origin.width / origin.height
    const curW = right - left
    const curH = bottom - top
    const scale = Math.max(curW / origin.width, curH / origin.height)
    const nextW = Math.max(4, Math.round(origin.width * scale))
    const nextH = Math.max(4, Math.round(nextW / aspect))
    if (moveW) left = right - nextW
    else right = left + nextW
    if (moveN) top = bottom - nextH
    else bottom = top + nextH
  }

  return {
    x: Math.round(left),
    y: Math.round(top),
    width: Math.max(4, Math.round(right - left)),
    height: Math.max(4, Math.round(bottom - top)),
  }
}

/** Растягивает или сжимает рамку в строгом квадрате 1:1 (для значка ICO). */
function resizeSquare(
  origin: Rect,
  grip: Grip,
  dx: number,
  dy: number,
  width: number,
  height: number,
): Rect {
  const minSide = Math.min(MIN_SIZE, width, height)
  const moveW = grip.includes('w')
  const moveE = grip.includes('e')
  const moveN = grip.includes('n')
  const moveS = grip.includes('s')

  if ((moveW || moveE) && (moveN || moveS)) {
    const ax = Math.round(clamp(moveW ? origin.x + origin.width : origin.x, 0, width))
    const ay = Math.round(clamp(moveN ? origin.y + origin.height : origin.y, 0, height))
    const mx = clamp((moveW ? origin.x : origin.x + origin.width) + dx, 0, width)
    const my = clamp((moveN ? origin.y : origin.y + origin.height) + dy, 0, height)
    const toRight = mx >= ax ? width - ax >= minSide || ax < minSide : ax < minSide
    const toBottom = my >= ay ? height - ay >= minSide || ay < minSide : ay < minSide
    const maxSide = Math.min(toRight ? width - ax : ax, toBottom ? height - ay : ay)
    const side = Math.round(clamp(Math.max(Math.abs(mx - ax), Math.abs(my - ay)), minSide, Math.max(minSide, maxSide)))
    return {
      ...origin,
      x: Math.round(clamp(toRight ? ax : ax - side, 0, Math.max(0, width - side))),
      y: Math.round(clamp(toBottom ? ay : ay - side, 0, Math.max(0, height - side))),
      width: side,
      height: side,
    }
  }

  if (moveW || moveE) {
    const ax = Math.round(clamp(moveW ? origin.x + origin.width : origin.x, 0, width))
    const mx = clamp((moveW ? origin.x : origin.x + origin.width) + dx, 0, width)
    const toRight = mx >= ax ? width - ax >= minSide || ax < minSide : ax < minSide
    const maxSide = Math.min(toRight ? width - ax : ax, height)
    const side = Math.round(clamp(Math.abs(mx - ax), minSide, Math.max(minSide, maxSide)))
    const cy = origin.y + origin.height / 2
    return {
      ...origin,
      x: Math.round(clamp(toRight ? ax : ax - side, 0, Math.max(0, width - side))),
      y: Math.round(clamp(cy - side / 2, 0, Math.max(0, height - side))),
      width: side,
      height: side,
    }
  }

  const ay = Math.round(clamp(moveN ? origin.y + origin.height : origin.y, 0, height))
  const my = clamp((moveN ? origin.y : origin.y + origin.height) + dy, 0, height)
  const toBottom = my >= ay ? height - ay >= minSide || ay < minSide : ay < minSide
  const maxSide = Math.min(toBottom ? height - ay : ay, width)
  const side = Math.round(clamp(Math.abs(my - ay), minSide, Math.max(minSide, maxSide)))
  const cx = origin.x + origin.width / 2
  return {
    ...origin,
    x: Math.round(clamp(cx - side / 2, 0, Math.max(0, width - side))),
    y: Math.round(clamp(toBottom ? ay : ay - side, 0, Math.max(0, height - side))),
    width: side,
    height: side,
  }
}

function RasterBandCanvas({
  band,
  width,
  height,
}: {
  band: RasterBand
  width: number
  height: number
}) {
  const ref = useRef<HTMLCanvasElement>(null)
  useLayoutEffect(() => {
    const target = ref.current
    if (!target || !width || !height) return
    if (target.width !== width) target.width = width
    if (target.height !== height) target.height = height
    const ctx = target.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, width, height)
    ctx.drawImage(band.canvas, 0, 0)
  }, [band, width, height])

  return (
    <canvas
      ref={ref}
      width={width}
      height={height}
      className="pointer-events-none absolute inset-0 h-full w-full"
      style={{ zIndex: band.z }}
    />
  )
}

/**
 * Холст поверх картинки: растровые полосы слоёв, заливки, рамка обрезки,
 * область выделения (marquee) и рамка свободной трансформации (Ctrl+T).
 */
export function RectCanvas({
  width,
  height,
  scale,
  boxes,
  crop,
  strokes,
  rasterBands,
  activeLayerId,
  zForBox,
  brushSize,
  paintColor,
  tool,
  selection,
  onSelect,
  onBoxesChange,
  onCropChange,
  onStrokesChange,
  onLiveStrokeChange,
  onCommit,
  onPick,
  onBoxMenu,
  marquee,
  onMarqueeChange,
  transformSession,
  onTransformChange,
  onTransformCommit,
  onClearAll,
  squareCrop = false,
  orient = NO_ORIENT,
}: {
  width: number
  height: number
  /** Точек экрана на пиксель оригинала — без приближения. */
  scale: number
  boxes: Rect[]
  crop: Rect | null
  strokes: Stroke[]
  rasterBands: RasterBand[]
  activeLayerId: string
  zForBox: (box: Rect, index: number) => number
  brushSize: number
  paintColor: string
  tool: Tool
  selection: Selection
  onSelect: (selection: Selection) => void
  onBoxesChange: (boxes: Rect[]) => void
  onCropChange: (crop: Rect | null) => void
  onStrokesChange: (strokes: Stroke[]) => void
  onLiveStrokeChange?: (stroke: Stroke | null) => void
  /** Вызывается перед каждым изменением — родитель кладёт состояние в историю. */
  onCommit: () => void
  /** Пипетка: отдаёт точку в координатах оригинала. */
  onPick?: (point: { x: number; y: number }) => void
  /** Правая кнопка по маске — родитель показывает меню. */
  onBoxMenu?: (index: number, x: number, y: number) => void
  /** Текущая пунктирная область выделения на картинке. */
  marquee: Rect | null
  onMarqueeChange: (rect: Rect | null) => void
  /** Плавающий фрагмент в режиме трансформации Ctrl+T. */
  transformSession: TransformBoxSession | null
  onTransformChange?: (rect: Rect) => void
  onTransformCommit?: () => void
  /** Нажали курсором по пустому месту — снять выбор с объектов. */
  onClearAll?: () => void
  /** Держать рамку обрезки строго квадратной (для формата ICO). */
  squareCrop?: boolean
  /** Как картинка повёрнута и отражена в окне — мышь считаем обратно. */
  orient?: Orient
}) {
  const shellRef = useRef<HTMLDivElement>(null)
  const strokeRef = useRef<Stroke | null>(null)
  const dragRef = useRef<DragState | null>(null)
  const draftRef = useRef<Rect | null>(null)
  const [draft, setDraft] = useState<Rect | null>(null)
  const [cursor, setCursor] = useState<{ x: number; y: number } | null>(null)

  const toImage = useCallback(
    (clientX: number, clientY: number) => {
      const shell = shellRef.current
      if (!shell || !width || !height) return null
      const share = clientToShare(shell, clientX, clientY, orient)
      return share && { x: share.u * width, y: share.v * height }
    },
    [width, height, orient],
  )

  const latestRef = useRef({
    boxes,
    strokes,
    tool,
    width,
    height,
    squareCrop,
    paintColor,
    activeLayerId,
    toImage,
    onBoxesChange,
    onCropChange,
    onStrokesChange,
    onLiveStrokeChange,
    onSelect,
    onMarqueeChange,
    onTransformChange,
  })
  latestRef.current = {
    boxes,
    strokes,
    tool,
    width,
    height,
    squareCrop,
    paintColor,
    activeLayerId,
    toImage,
    onBoxesChange,
    onCropChange,
    onStrokesChange,
    onLiveStrokeChange,
    onSelect,
    onMarqueeChange,
    onTransformChange,
  }

  const painting = tool === 'brush' || tool === 'eraser'
  const canCrop = tool === 'crop' || tool === 'view'
  const canBox = tool === 'box' || tool === 'view'

  const unit = (value: number) => `${value * scale}px`

  const asStyle = (rect: Rect) => ({
    left: `${(rect.x / width) * 100}%`,
    top: `${(rect.y / height) * 100}%`,
    width: `${(rect.width / width) * 100}%`,
    height: `${(rect.height / height) * 100}%`,
  })

  const dragCleanupRef = useRef<(() => void) | null>(null)
  const detachWindowDrag = useCallback(() => {
    dragCleanupRef.current?.()
    dragCleanupRef.current = null
  }, [])
  useEffect(() => detachWindowDrag, [detachWindowDrag])

  const attachWindowDrag = useCallback(() => {
    detachWindowDrag()
    const onMove = (event: PointerEvent) => {
      const cur = latestRef.current
      const point = cur.toImage(event.clientX, event.clientY)
      const stroke = strokeRef.current
      if (stroke && point) {
        stroke.points.push(point)
        cur.onLiveStrokeChange?.({ ...stroke, points: [...stroke.points] })
        return
      }

      const drag = dragRef.current
      if (!drag || !point) return

      if (drag.transforming) {
        const next = resizeFreeRect(
          drag.origin,
          drag.grip,
          point.x - drag.startX,
          point.y - drag.startY,
          cur.width,
          cur.height,
          event.shiftKey,
        )
        cur.onTransformChange?.(next)
        return
      }

      if (drag.creating) {
        const x1 = clamp(drag.startX, 0, cur.width)
        const x2 = clamp(point.x, 0, cur.width)
        const y1 = clamp(drag.startY, 0, cur.height)
        const y2 = clamp(point.y, 0, cur.height)
        if (cur.tool === 'crop' && cur.squareCrop) {
          const dx = x2 - x1
          const dy = y2 - y1
          const maxSide = Math.min(dx >= 0 ? cur.width - x1 : x1, dy >= 0 ? cur.height - y1 : y1)
          const side = Math.min(Math.max(Math.abs(dx), Math.abs(dy)), maxSide)
          const rect: Rect = {
            x: dx >= 0 ? x1 : x1 - side,
            y: dy >= 0 ? y1 : y1 - side,
            width: side,
            height: side,
          }
          draftRef.current = rect
          setDraft(rect)
          return
        }
        const rect: Rect = {
          x: Math.min(x1, x2),
          y: Math.min(y1, y2),
          width: Math.abs(x2 - x1),
          height: Math.abs(y2 - y1),
        }
        draftRef.current = rect
        setDraft(rect)
        return
      }

      const rounded =
        drag.target?.type === 'crop' && drag.grip !== 'move' && cur.squareCrop
          ? resizeSquare(drag.origin, drag.grip, point.x - drag.startX, point.y - drag.startY, cur.width, cur.height)
          : transform(drag.origin, drag.grip, point.x - drag.startX, point.y - drag.startY, cur.width, cur.height)
      if (drag.target?.type === 'crop') {
        cur.onCropChange(rounded)
      } else if (drag.target?.type === 'box') {
        const index = drag.target.index
        cur.onBoxesChange(cur.boxes.map((item, i) => (i === index ? rounded : item)))
      }
    }

    const onUp = () => {
      detachWindowDrag()
      const cur = latestRef.current
      const stroke = strokeRef.current
      if (stroke) {
        strokeRef.current = null
        cur.onLiveStrokeChange?.(null)
        if (stroke.points.length) cur.onStrokesChange([...cur.strokes, stroke])
        return
      }

      const drag = dragRef.current
      const pending = draftRef.current
      if (drag?.creating) {
        if (pending && pending.width > MIN_SIZE && pending.height > MIN_SIZE) {
          let rect: Rect
          if (cur.tool === 'crop' && cur.squareCrop) {
            const side = Math.min(Math.round(pending.width), cur.width, cur.height)
            rect = {
              x: Math.round(clamp(pending.x, 0, Math.max(0, cur.width - side))),
              y: Math.round(clamp(pending.y, 0, Math.max(0, cur.height - side))),
              width: side,
              height: side,
            }
          } else {
            const x1 = Math.round(pending.x)
            const y1 = Math.round(pending.y)
            const x2 = Math.round(pending.x + pending.width)
            const y2 = Math.round(pending.y + pending.height)
            rect = {
              x: x1,
              y: y1,
              width: x2 - x1,
              height: y2 - y1,
            }
          }
          if (cur.tool === 'select') {
            cur.onMarqueeChange(rect)
          } else if (cur.tool === 'crop') {
            cur.onCropChange(rect)
            cur.onSelect({ type: 'crop' })
          } else {
            cur.onBoxesChange([...cur.boxes, { ...rect, color: cur.paintColor, layerId: cur.activeLayerId }])
            cur.onSelect({ type: 'box', index: cur.boxes.length })
          }
        } else if (cur.tool === 'select') {
          cur.onMarqueeChange(null)
        }
      }
      dragRef.current = null
      draftRef.current = null
      setDraft(null)
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    dragCleanupRef.current = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [detachWindowDrag])

  const begin = (
    event: React.PointerEvent,
    state: Omit<DragState, 'startX' | 'startY'>,
  ) => {
    event.stopPropagation()
    event.preventDefault()
    const point = toImage(event.clientX, event.clientY)
    if (!point) return
    const holder = shellRef.current ?? event.currentTarget
    try {
      holder.setPointerCapture(event.pointerId)
    } catch {
      // Игнорируем, если захват уже недоступен.
    }
    dragRef.current = { ...state, startX: point.x, startY: point.y }
    draftRef.current = null
    setDraft(null)
    attachWindowDrag()
  }

  const isSelected = (target: Selection) =>
    Boolean(
      selection &&
        target &&
        selection.type === target.type &&
        (selection.type !== 'box' || selection.index === (target as { index: number }).index),
    )

  return (
    <div
      ref={shellRef}
      className={`absolute inset-0 select-none ${
        transformSession
          ? 'cursor-default'
          : tool === 'view'
            ? ''
            : painting
              ? 'cursor-none'
              : 'cursor-crosshair'
      }`}
      onDragStart={(event) => event.preventDefault()}
      onPointerMove={(event) => {
        if (!painting || transformSession) return
        setCursor(toImage(event.clientX, event.clientY))
      }}
      onPointerLeave={() => setCursor(null)}
      onPointerDown={(event) => {
        if (event.button !== 0) return
        if (transformSession) {
          onTransformCommit?.()
          return
        }
        if (tool === 'view') {
          onSelect(null)
          onClearAll?.()
          return
        }
        if (tool === 'select') {
          onMarqueeChange(null)
          begin(event, {
            grip: 'se',
            target: null,
            origin: { x: 0, y: 0, width: 0, height: 0 },
            creating: true,
          })
          return
        }
        if (tool === 'pick') {
          const point = toImage(event.clientX, event.clientY)
          if (point) onPick?.(point)
          return
        }
        onSelect(null)
        onCommit()

        if (painting) {
          const point = toImage(event.clientX, event.clientY)
          if (!point) return
          try {
            event.currentTarget.setPointerCapture(event.pointerId)
          } catch {
            // Захват может быть недоступен.
          }
          const stroke: Stroke = {
            points: [point],
            size: brushSize,
            erase: tool === 'eraser',
            color: paintColor,
            layerId: activeLayerId,
            clip: marquee ? { ...marquee } : undefined,
          }
          strokeRef.current = stroke
          onLiveStrokeChange?.(stroke)
          attachWindowDrag()
          return
        }

        // Рисуем новую заливку или новую рамку обрезки.
        begin(event, {
          grip: 'se',
          target: null,
          origin: { x: 0, y: 0, width: 0, height: 0 },
          creating: true,
        })
      }}
    >
      {/* Растровые полосы всех слоёв строго на своих местах */}
      {rasterBands.map((band) => (
        <RasterBandCanvas key={band.key} band={band} width={width} height={height} />
      ))}

      {/* Рамка обрезки: всё вне неё притемнено */}
      {crop && (
        <div
          className={`absolute ${
            isSelected({ type: 'crop' }) ? 'outline-accent' : 'outline-accent/60'
          } ${canCrop && !transformSession ? 'cursor-move' : ''}`}
          style={{
            ...asStyle(crop),
            zIndex: tool === 'crop' ? 1000000 : 990000,
            pointerEvents: canCrop && !transformSession ? 'auto' : 'none',
            outlineStyle: 'solid',
            outlineWidth: 'calc(2px / var(--z, 1))',
            boxShadow: '0 0 0 9999px rgba(0,0,0,0.6)',
          }}
          onPointerDown={(event) => {
            if (!canCrop || transformSession || event.button !== 0) return
            onSelect({ type: 'crop' })
            onCommit()
            begin(event, { grip: 'move', target: { type: 'crop' }, origin: crop, creating: false })
          }}
        >
          <span
            className="pointer-events-none absolute bottom-full left-0 mb-0.5 origin-bottom-left whitespace-nowrap rounded bg-accent px-1.5 text-[10px] font-medium text-white"
            style={{ transform: 'scale(calc(1 / var(--z, 1)))' }}
          >
            обрезка {crop.width}×{crop.height}
          </span>
          {isSelected({ type: 'crop' }) &&
            canCrop &&
            !transformSession &&
            GRIPS.map((grip) => (
              <GripDot
                key={grip.id}
                grip={grip}
                onPointerDown={(event) => {
                  onCommit()
                  begin(event, {
                    grip: grip.id,
                    target: { type: 'crop' },
                    origin: crop,
                    creating: false,
                  })
                }}
              />
            ))}
        </div>
      )}

      {/* Заливки */}
      {boxes.map((box, index) => {
        const selected = isSelected({ type: 'box', index })
        const onActiveLayer = (box.layerId ?? 'base') === activeLayerId
        const interactive = canBox && onActiveLayer && !transformSession
        return (
          <div
            key={index}
            className={`absolute ${
              selected && interactive
                ? 'outline-accent'
                : interactive
                  ? 'outline-white/25 hover:outline-white/60'
                  : 'outline-transparent'
            } ${interactive ? 'cursor-move' : ''}`}
            style={{
              ...asStyle(box),
              zIndex: zForBox(box, index),
              pointerEvents: interactive ? 'auto' : 'none',
              outlineStyle: 'solid',
              outlineWidth: `calc(${selected && interactive ? 2 : 1}px / var(--z, 1))`,
            }}
            onContextMenu={(event) => {
              if (!interactive || !onBoxMenu) return
              event.preventDefault()
              event.stopPropagation()
              onSelect({ type: 'box', index })
              onBoxMenu(index, event.clientX, event.clientY)
            }}
            onPointerDown={(event) => {
              if (!interactive || event.button !== 0) return
              onSelect({ type: 'box', index })
              onCommit()
              begin(event, {
                grip: 'move',
                target: { type: 'box', index },
                origin: box,
                creating: false,
              })
            }}
          >
            <BoxFill box={box} unit={unit} />
            {selected &&
              interactive &&
              GRIPS.map((grip) => (
                <GripDot
                  key={grip.id}
                  grip={grip}
                  onPointerDown={(event) => {
                    onCommit()
                    begin(event, {
                      grip: grip.id,
                      target: { type: 'box', index },
                      origin: box,
                      creating: false,
                    })
                  }}
                />
              ))}
          </div>
        )
      })}

      {/* Свободная трансформация фрагмента (Ctrl+T) */}
      {transformSession && (
        <>
          <img
            src={transformSession.png}
            alt=""
            draggable={false}
            className="pointer-events-none absolute select-none object-fill"
            style={{
              ...asStyle(transformSession.rect),
              zIndex: transformSession.z,
            }}
          />
          <div
            className="absolute cursor-move outline-accent"
            style={{
              ...asStyle(transformSession.rect),
              zIndex: 1000020,
              outlineStyle: 'solid',
              outlineWidth: 'calc(2px / var(--z, 1))',
              boxShadow: '0 0 0 calc(1px / var(--z, 1)) rgba(0,0,0,0.65)',
            }}
            onPointerDown={(event) => {
              if (event.button !== 0) return
              begin(event, {
                grip: 'move',
                target: null,
                origin: transformSession.rect,
                creating: false,
                transforming: true,
              })
            }}
          >
            <span
              className="pointer-events-none absolute bottom-full left-0 mb-0.5 origin-bottom-left whitespace-nowrap rounded bg-accent px-1.5 text-[10px] font-medium text-white"
              style={{ transform: 'scale(calc(1 / var(--z, 1)))' }}
            >
              {transformSession.rect.width}×{transformSession.rect.height} · Enter / Esc
            </span>
            {GRIPS.map((grip) => (
              <GripDot
                key={grip.id}
                grip={grip}
                onPointerDown={(event) => {
                  begin(event, {
                    grip: grip.id,
                    target: null,
                    origin: transformSession.rect,
                    creating: false,
                    transforming: true,
                  })
                }}
              />
            ))}
          </div>
        </>
      )}

      {/* Пунктирная область выделения — ограничивает кисть/ластик, вырезается по Delete и двигается по Ctrl+T */}
      {marquee && !transformSession && (
        <div
          className="pointer-events-none absolute outline-accent-soft"
          style={{
            ...asStyle(marquee),
            zIndex: 1000010,
            outlineStyle: 'dashed',
            outlineWidth: 'calc(1.5px / var(--z, 1))',
          }}
        />
      )}

      {/* Круг под курсором для кисти и ластика */}
      {painting && cursor && !transformSession && (
        <span
          className="pointer-events-none absolute rounded-full border border-white/80"
          style={{
            left: `${(cursor.x / width) * 100}%`,
            top: `${(cursor.y / height) * 100}%`,
            width: `${(brushSize / width) * 100}%`,
            height: `${(brushSize / height) * 100}%`,
            zIndex: 1000030,
            transform: 'translate(-50%, -50%)',
            borderWidth: 'calc(1px / var(--z, 1))',
            boxShadow: 'inset 0 0 0 calc(1px / var(--z, 1)) rgba(0,0,0,0.55)',
            background: tool === 'eraser' ? 'transparent' : `${paintColor}55`,
          }}
        />
      )}

      {/* Рисуемый прямо сейчас прямоугольник */}
      {draft && (
        <div
          className={`pointer-events-none absolute ${
            tool === 'select'
              ? 'outline-accent-soft'
              : tool === 'crop'
                ? 'outline-accent'
                : 'outline-white/40'
          }`}
          style={{
            ...asStyle(draft),
            zIndex: 1000040,
            background: tool === 'crop' || tool === 'select' ? undefined : paintColor,
            opacity: tool === 'crop' || tool === 'select' ? undefined : 0.75,
            outlineStyle: tool === 'select' ? 'dashed' : 'solid',
            outlineWidth: `calc(${tool === 'crop' ? 2 : tool === 'select' ? 1.5 : 1}px / var(--z, 1))`,
          }}
        />
      )}
    </div>
  )
}

function withAlpha(hex: string, alpha: number): string {
  const clean = hex.replace('#', '')
  const r = parseInt(clean.slice(0, 2), 16)
  const g = parseInt(clean.slice(2, 4), 16)
  const b = parseInt(clean.slice(4, 6), 16)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

function BoxFill({ box, unit }: { box: Rect; unit: (value: number) => string }) {
  const radius = Math.min(box.radius ?? 0, Math.min(box.width, box.height) / 2)
  const border = box.strokeOn && (box.stroke ?? 0) > 0 ? box.stroke ?? 0 : 0
  const outer = radius > 0 ? radius + border : 0
  const shadow =
    box.shadowOn && (box.shadowAlpha ?? 0.75) > 0
      ? `${unit(box.shadowX ?? 0)} ${unit(box.shadowY ?? 0)} ${unit(2 * (box.shadowBlur ?? 0))} ${withAlpha(box.shadowColor ?? '#000000', box.shadowAlpha ?? 0.75)}`
      : undefined
  return (
    <>
      {border > 0 && (
        <span
          className="pointer-events-none absolute"
          style={{
            inset: `calc(-1 * ${unit(border)})`,
            background: box.strokeColor ?? '#ffffff',
            borderRadius: outer ? unit(outer) : undefined,
            boxShadow: shadow,
          }}
        />
      )}
      <span
        className="pointer-events-none absolute inset-0"
        style={{
          background: box.color ?? '#000000',
          borderRadius: radius ? unit(radius) : undefined,
          boxShadow: border > 0 ? undefined : shadow,
        }}
      />
    </>
  )
}

function GripDot({
  grip,
  onPointerDown,
}: {
  grip: { id: Grip; x: number; y: number; cursor: string }
  onPointerDown: (event: React.PointerEvent) => void
}) {
  return (
    <span
      className="absolute z-10 h-3 w-3 rounded-[2px] border border-base bg-accent"
      style={{
        left: `${grip.x * 100}%`,
        top: `${grip.y * 100}%`,
        transform: 'translate(-50%, -50%) scale(calc(1 / var(--z, 1)))',
        cursor: grip.cursor,
      }}
      onPointerDown={onPointerDown}
    />
  )
}
