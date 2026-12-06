import { useCallback, useEffect, useRef, useState } from 'react'
import type { Rect, Stroke } from '../lib/types'
import { drawStrokes } from '../lib/paint'
import { clientToShare, NO_ORIENT, type Orient } from '../lib/orient'

/** Точки, за которые можно тянуть прямоугольник. */
export type Grip = 'nw' | 'n' | 'ne' | 'e' | 'se' | 's' | 'sw' | 'w' | 'move'

export type Selection = { type: 'box'; index: number } | { type: 'crop' } | null

export type Tool = 'view' | 'crop' | 'box' | 'brush' | 'eraser' | 'pick' | 'select' | 'text'

interface DragState {
  grip: Grip
  target: Selection
  /** Прямоугольник на момент начала перетаскивания. */
  origin: Rect
  startX: number
  startY: number
  /** Создаём новый прямоугольник, а не правим существующий. */
  creating: boolean
  /** Двигаем всё, что обведено рамкой «Выделить». */
  marked?: boolean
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

/**
 * Слой поверх картинки, на котором живут маски закраски и рамка обрезки.
 *
 * Прямоугольники здесь — полноценные объекты: их можно выбрать, подвинуть,
 * растянуть за любую сторону или угол и удалить. Всё в координатах оригинала,
 * поэтому правки не зависят от того, как сильно картинка ужата на экране.
 */
export function RectCanvas({
  width,
  height,
  scale,
  boxes,
  crop,
  strokes,
  paintZ = 0,
  brushSize,
  paintColor,
  tool,
  selection,
  onSelect,
  onBoxesChange,
  onCropChange,
  onStrokesChange,
  onCommit,
  onPick,
  onBoxMenu,
  marked,
  marqueeBounds,
  onMarquee,
  onMarkedDragStart,
  onMarkedDragMove,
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
  paintZ?: number
  brushSize: number
  paintColor: string
  tool: Tool
  selection: Selection
  onSelect: (selection: Selection) => void
  onBoxesChange: (boxes: Rect[]) => void
  onCropChange: (crop: Rect | null) => void
  onStrokesChange: (strokes: Stroke[]) => void
  /** Вызывается перед каждым изменением — родитель кладёт состояние в историю. */
  onCommit: () => void
  /** Пипетка: отдаёт точку в координатах оригинала. */
  onPick?: (point: { x: number; y: number }) => void
  /** Правая кнопка по маске — родитель показывает меню. */
  onBoxMenu?: (index: number, x: number, y: number) => void
  /** Что сейчас выделено рамкой: номера масок и мазков. */
  marked?: { boxes: number[]; strokes: number[] }
  /** Общая рамка выделенной группы — её можно таскать целиком. */
  marqueeBounds?: Rect | null
  /** Обвели область — родитель решает, что в неё попало. */
  onMarquee?: (rect: Rect) => void
  onMarkedDragStart?: () => void
  onMarkedDragMove?: (dx: number, dy: number) => void
  /** Нажали курсором по пустому месту — снять выбор со всего. */
  onClearAll?: () => void
  /** Держать рамку обрезки строго квадратной (для формата ICO). */
  squareCrop?: boolean
  /** Как картинка повёрнута и отражена в окне — мышь считаем обратно. */
  orient?: Orient
}) {
  const shellRef = useRef<HTMLDivElement>(null)
  const canvasRef = useRef<HTMLCanvasElement>(null)
  // Текущий мазок держим в ref: обработчики на window иначе увидят снимок
  // из прошлого рендера и потеряют половину точек.
  const strokeRef = useRef<Stroke | null>(null)
  const [liveStroke, setLiveStroke] = useState<Stroke | null>(null)
  // Состояние перетаскивания держим в ref: обработчики на window иначе видят
  // снимок из прошлого рендера и считают размеры по устаревшим данным.
  const dragRef = useRef<DragState | null>(null)
  const draftRef = useRef<Rect | null>(null)
  const [draft, setDraft] = useState<Rect | null>(null)
  const [dragging, setDragging] = useState(false)
  // Где сейчас курсор — по нему рисуем круг размером с кисть.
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

  // Перерисовываем холст на каждое изменение мазков: их немного, а держать
  // отдельный слой «уже нарисованного» — лишняя сложность на ровном месте.
  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !width || !height) return
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, width, height)
    drawStrokes(ctx, liveStroke ? [...strokes, liveStroke] : strokes, paintColor)

    // Выделенные мазки подкрашиваем поверх: иначе непонятно, что именно
    // попало в рамку и что сейчас удалится.
    const chosen = (marked?.strokes ?? [])
      .map((index) => strokes[index])
      .filter((stroke): stroke is Stroke => Boolean(stroke) && !stroke.erase)
    if (chosen.length) {
      ctx.save()
      ctx.globalAlpha = 0.55
      drawStrokes(ctx, chosen.map((stroke) => ({ ...stroke, color: undefined })), '#169c91')
      ctx.restore()
    }
  }, [strokes, liveStroke, width, height, paintColor, marked])

  const painting = tool === 'brush' || tool === 'eraser'
  const canCrop = tool === 'crop' || tool === 'view'
  const canBox = tool === 'box' || tool === 'view'

  /** Пиксели оригинала в точках окна, без containerType (он бы рвал общий порядок слоёв). */
  const unit = (value: number) => `${value * scale}px`

  const asStyle = (rect: Rect) => ({
    left: `${(rect.x / width) * 100}%`,
    top: `${(rect.y / height) * 100}%`,
    width: `${(rect.width / width) * 100}%`,
    height: `${(rect.height / height) * 100}%`,
  })

  const begin = (
    event: React.PointerEvent,
    state: Omit<DragState, 'startX' | 'startY'>,
  ) => {
    event.stopPropagation()
    // Браузер иначе начинает собственное перетаскивание элемента: курсор
    // становится перечёркнутым, а события мыши уходят ему, и маска
    // перестаёт тянуться.
    event.preventDefault()
    const point = toImage(event.clientX, event.clientY)
    if (!point) return
    // Захват вешаем на общий слой, а не на сам прямоугольник: тот при
    // перерисовке заменяется новым узлом, захват теряется вместе со старым,
    // и половина движений мыши до нас не доходит — тянется «по пикселю».
    const holder = shellRef.current ?? event.currentTarget
    try {
      holder.setPointerCapture(event.pointerId)
    } catch {
      // Указатель мог уже отпуститься — тогда обойдёмся без захвата.
    }
    dragRef.current = { ...state, startX: point.x, startY: point.y }
    draftRef.current = null
    setDraft(null)
    setDragging(true)
  }

  // Перетаскивание слушаем на окне: курсор часто уезжает за пределы картинки.
  useEffect(() => {
    if (!dragging) return

    const onMove = (event: PointerEvent) => {
      const point = toImage(event.clientX, event.clientY)
      const stroke = strokeRef.current
      if (stroke && point) {
        stroke.points.push(point)
        setLiveStroke({ ...stroke, points: [...stroke.points] })
        return
      }

      const drag = dragRef.current
      if (!drag || !point) return

      if (drag.marked) {
        onMarkedDragMove?.(point.x - drag.startX, point.y - drag.startY)
        return
      }

      if (drag.creating) {
        const x1 = clamp(drag.startX, 0, width)
        const x2 = clamp(point.x, 0, width)
        const y1 = clamp(drag.startY, 0, height)
        const y2 = clamp(point.y, 0, height)
        if (tool === 'crop' && squareCrop) {
          const dx = x2 - x1
          const dy = y2 - y1
          const maxSide = Math.min(dx >= 0 ? width - x1 : x1, dy >= 0 ? height - y1 : y1)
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
        drag.target?.type === 'crop' && drag.grip !== 'move' && squareCrop
          ? resizeSquare(drag.origin, drag.grip, point.x - drag.startX, point.y - drag.startY, width, height)
          : transform(drag.origin, drag.grip, point.x - drag.startX, point.y - drag.startY, width, height)
      if (drag.target?.type === 'crop') {
        onCropChange(rounded)
      } else if (drag.target?.type === 'box') {
        const index = drag.target.index
        onBoxesChange(boxes.map((item, i) => (i === index ? rounded : item)))
      }
    }

    const onUp = () => {
      const stroke = strokeRef.current
      if (stroke) {
        strokeRef.current = null
        setLiveStroke(null)
        setDragging(false)
        if (stroke.points.length) onStrokesChange([...strokes, stroke])
        return
      }

      const drag = dragRef.current
      const pending = draftRef.current
      if (drag?.creating && pending && pending.width > MIN_SIZE && pending.height > MIN_SIZE) {
        let rect: Rect
        if (tool === 'crop' && squareCrop) {
          const side = Math.min(Math.round(pending.width), width, height)
          rect = {
            x: Math.round(clamp(pending.x, 0, Math.max(0, width - side))),
            y: Math.round(clamp(pending.y, 0, Math.max(0, height - side))),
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
        if (tool === 'select') {
          onMarquee?.(rect)
        } else if (tool === 'crop') {
          onCropChange(rect)
          onSelect({ type: 'crop' })
        } else {
          onBoxesChange([...boxes, { ...rect, color: paintColor }])
          onSelect({ type: 'box', index: boxes.length })
        }
      }
      dragRef.current = null
      draftRef.current = null
      setDraft(null)
      setDragging(false)
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
    }
  }, [
    dragging, boxes, strokes, tool, width, height, squareCrop, toImage,
    onBoxesChange, onCropChange, onStrokesChange, onSelect, onMarquee, onMarkedDragMove,
  ])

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
        tool === 'view' ? '' : painting ? 'cursor-none' : 'cursor-crosshair'
      }`}
      // Страница не должна уметь начинать перетаскивание сама: именно из-за
      // него появлялся перечёркнутый курсор посреди расстановки масок.
      onDragStart={(event) => event.preventDefault()}
      onPointerMove={(event) => {
        if (!painting) return
        setCursor(toImage(event.clientX, event.clientY))
      }}
      onPointerLeave={() => setCursor(null)}
      onPointerDown={(event) => {
        if (event.button !== 0) return
        if (tool === 'view') {
          onSelect(null)
          onClearAll?.()
          return
        }
        if (tool === 'select') {
          onSelect(null)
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
          event.currentTarget.setPointerCapture(event.pointerId)
          const stroke: Stroke = {
            points: [point],
            size: brushSize,
            erase: tool === 'eraser',
            color: paintColor,
          }
          strokeRef.current = stroke
          setLiveStroke(stroke)
          setDragging(true)
          return
        }

        // Клик по пустому месту снимает выделение и начинает новый прямоугольник.
        begin(event, {
          grip: 'se',
          target: null,
          origin: { x: 0, y: 0, width: 0, height: 0 },
          creating: true,
        })
      }}
    >
      <canvas
        ref={canvasRef}
        width={width}
        height={height}
        className="pointer-events-none absolute inset-0 h-full w-full"
        style={{ zIndex: paintZ }}
      />

      {/* Рамка обрезки: всё вне неё притемнено */}
      {crop && (
        <div
          className={`absolute ${
            isSelected({ type: 'crop' }) ? 'outline-accent' : 'outline-accent/60'
          } ${canCrop ? 'cursor-move' : ''}`}
          // Толщину делим на масштаб: иначе при увеличении рамка превращается
          // в жирную полосу и закрывает то, что человек пришёл рассмотреть.
          style={{
            ...asStyle(crop),
            zIndex: tool === 'crop' ? 9990 : 0,
            pointerEvents: canCrop ? 'auto' : 'none',
            outlineStyle: 'solid',
            outlineWidth: 'calc(2px / var(--z, 1))',
            boxShadow: '0 0 0 9999px rgba(0,0,0,0.6)',
          }}
          onPointerDown={(event) => {
            if (!canCrop || event.button !== 0) return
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

      {/* Маски закраски */}
      {boxes.map((box, index) => {
        const selected = isSelected({ type: 'box', index })
        const inMarquee = Boolean(marked?.boxes.includes(index))
        return (
          <div
            key={index}
            className={`absolute ${
              selected || inMarquee ? 'outline-accent' : 'outline-white/25 hover:outline-white/60'
            } ${canBox ? 'cursor-move' : ''}`}
            style={{
              ...asStyle(box),
              zIndex: box.z ?? index + 1,
              pointerEvents: canBox ? 'auto' : 'none',
              outlineStyle: inMarquee ? 'dashed' : 'solid',
              outlineWidth: `calc(${selected || inMarquee ? 2 : 1}px / var(--z, 1))`,
            }}
            onContextMenu={(event) => {
              if (!canBox || !onBoxMenu) return
              event.preventDefault()
              event.stopPropagation()
              onSelect({ type: 'box', index })
              onBoxMenu(index, event.clientX, event.clientY)
            }}
            onPointerDown={(event) => {
              if (!canBox || event.button !== 0) return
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
              canBox &&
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

      {/* Сохраняющаяся область выделения — за неё можно тащить все попавшие объекты разом */}
      {tool === 'select' && marqueeBounds && (
        <div
          className="absolute cursor-move bg-accent/10 outline-accent"
          style={{
            ...asStyle(marqueeBounds),
            zIndex: 9995,
            outlineStyle: 'dashed',
            outlineWidth: 'calc(2px / var(--z, 1))',
          }}
          onPointerDown={(event) => {
            if (event.button !== 0) return
            onMarkedDragStart?.()
            begin(event, {
              grip: 'move',
              target: null,
              origin: marqueeBounds,
              creating: false,
              marked: true,
            })
          }}
        />
      )}

      {/* Круг под курсором: показывает, какой след оставит кисть. Размеры в
          долях холста — значит при увеличении он растёт вместе с картинкой,
          как и сам мазок. */}
      {painting && cursor && (
        <span
          className="pointer-events-none absolute rounded-full border border-white/80"
          style={{
            left: `${(cursor.x / width) * 100}%`,
            top: `${(cursor.y / height) * 100}%`,
            width: `${(brushSize / width) * 100}%`,
            height: `${(brushSize / height) * 100}%`,
            zIndex: 9998,
            transform: 'translate(-50%, -50%)',
            borderWidth: 'calc(1px / var(--z, 1))',
            boxShadow: 'inset 0 0 0 calc(1px / var(--z, 1)) rgba(0,0,0,0.55)',
            background: tool === 'eraser' ? 'transparent' : `${paintColor}55`,
          }}
        />
      )}

      {/* Прямоугольник, который сейчас рисуют */}
      {draft && (
        <div
          className={`pointer-events-none absolute ${
            tool === 'crop' || tool === 'select' ? 'outline-accent' : 'outline-white/40'
          }`}
          style={{
            ...asStyle(draft),
            zIndex: 9999,
            background: tool === 'crop' || tool === 'select' ? undefined : paintColor,
            opacity: tool === 'crop' || tool === 'select' ? undefined : 0.75,
            outlineStyle: tool === 'select' ? 'dashed' : 'solid',
            outlineWidth: `calc(${tool === 'crop' || tool === 'select' ? 2 : 1}px / var(--z, 1))`,
          }}
        />
      )}
    </div>
  )
}

/** Цвет #rrggbb с прозрачностью — для тени. */
function withAlpha(hex: string, alpha: number): string {
  const clean = hex.replace('#', '')
  const r = parseInt(clean.slice(0, 2), 16)
  const g = parseInt(clean.slice(2, 4), 16)
  const b = parseInt(clean.slice(4, 6), 16)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

/**
 * Заливка с украшениями — так же, как её нарисует сервер: рамка снаружи
 * заливки и повторяет её форму (внешние углы — скругление плюс толщина),
 * тень — от всей фигуры вместе с рамкой. Размытие в CSS — радиус, примерно
 * две сигмы.
 *
 * Скругление больше половины меньшей стороны («пилюля») обрезаем сами, до
 * прибавки толщины: CSS урезал бы его только у внешней рамки, и её бока
 * выходили бы прямее, чем у самой заливки.
 */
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
      // Маркер ужимаем обратно по масштабу: иначе при увеличении он закрывает
      // собой тот угол, за который его и тянут.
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
