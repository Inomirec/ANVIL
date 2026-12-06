import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  Brush,
  Crop,
  Eraser,
  FlipHorizontal2,
  ListX,
  Maximize2,
  MousePointer2,
  PaintBucket,
  Redo2,
  RotateCwSquare,
  SquareDashedMousePointer,
  Trash2,
  Type,
  Undo2,
} from 'lucide-react'
import { mediaUrl } from '../lib/api'
import { noStraySelection } from '../lib/noSelect'
import { humanSize } from '../lib/format'
import { clientToShare, orientTransform, sideways, type Orient } from '../lib/orient'
import { drawStrokes, pruneErasedStrokes, visibleStrokeIndicesInRect } from '../lib/paint'
import type { FileInfo, ImagePreview, Rect, Stroke } from '../lib/types'
import { RectCanvas, type Selection, type Tool } from './RectCanvas'
import { fullMark, ImageTexts, readTextStyle, type ImageTextMark } from './ImageTexts'
import { ColorButton, registerColorSampler } from './ColorPicker'
import { buildLayerList, ImageLayers, type ImageLayerRef } from './ImageLayers'

export interface ImageEdit {
  crop: Rect | null
  boxes: Rect[]
  /** Мазки кистью и ластиком — для надписей, которые не влезают в прямоугольник. */
  strokes: Stroke[]
  /** Порядок слоя кисти среди заливок и надписей. */
  paintZ?: number
  /** Надписи поверх картинки. */
  texts: ImageTextMark[]
  /** Поворот и отражение — после правок и обрезки. */
  rotate?: Orient['rotate']
  flipH?: boolean
}

export const emptyImageEdit: ImageEdit = { crop: null, boxes: [], strokes: [], paintZ: 0, texts: [], rotate: 0, flipH: false }

interface MarkedState {
  boxes: number[]
  texts: number[]
  strokes: number[]
  bounds: Rect | null
}

const EMPTY_MARKED: MarkedState = { boxes: [], texts: [], strokes: [], bounds: null }

function nextZ(edit: ImageEdit): number {
  let maxZ = edit.paintZ ?? 0
  edit.boxes.forEach((box, index) => {
    maxZ = Math.max(maxZ, box.z ?? 1 + index)
  })
  ;(edit.texts ?? []).forEach((mark, index) => {
    maxZ = Math.max(maxZ, mark.z ?? 1000 + index)
  })
  return maxZ + 1
}

function estimateTextRect(raw: ImageTextMark): Rect {
  const v = fullMark(raw)
  const lines = v.text.split('\n')
  const maxChars = Math.max(1, ...lines.map((line) => line.length))
  const pad = v.box ? Math.round(v.boxPad * 2) : 0
  const width = Math.max(24, Math.round(maxChars * v.size * 0.62)) + pad
  const height = Math.max(20, Math.round(lines.length * v.size * 1.2)) + pad
  const x = v.align === 'left' ? v.x : v.align === 'right' ? v.x - width : Math.round(v.x - width / 2)
  const y = Math.round(v.y - height / 2)
  return { x, y, width, height }
}

/** Что выбрано на картинке — его настройки показывает колонка справа. */
export type ImageFocus = { type: 'text'; index: number } | { type: 'box'; index: number } | null

type ToolInfo = { value: Tool; label: string; hint: string; icon: typeof Brush }

/** Обычные инструменты. Курсор первым, как в редакторах: с него начинают. */
const TOOLS: ToolInfo[] = [
  { value: 'view', label: 'Курсор', hint: 'выбирать и двигать надписи, заливки и обрезку', icon: MousePointer2 },
  { value: 'brush', label: 'Кисть', hint: 'закрасить от руки, для надписей дугой и наискось', icon: Brush },
  { value: 'eraser', label: 'Ластик', hint: 'стереть лишнее, что закрасили кистью', icon: Eraser },
  { value: 'crop', label: 'Обрезать', hint: 'отрезать пустые поля и чёрные края', icon: Crop },
  { value: 'select', label: 'Выделить', hint: 'обвести область и двигать, перекрашивать или удалять разом', icon: SquareDashedMousePointer },
]

/** Объекты со своими настройками в колонке справа — как в монтаже. */
const OBJECT_TOOLS: ToolInfo[] = [
  { value: 'box', label: 'Заливка', hint: 'прямоугольник: бренд, надпись, спойлер. Настройки — в колонке справа', icon: PaintBucket },
  { value: 'text', label: 'Текст', hint: 'надпись на картинке: нажмите, где она должна стоять. Настройки — в колонке справа', icon: Type },
]

/** Ключ запомненного цвета закраски. */
export const COLOR_KEY = 'sgh.paintColor'

/** Пределы приближения: отдалить — до половины, приблизить — в 16 раз. */
const ZOOM_MIN = 0.5
const ZOOM_MAX = 16

/** Кнопка панели инструментов: все одного размера, чтобы панель была ровной. */
function ToolButton({
  active = false,
  danger = false,
  disabled = false,
  title,
  onClick,
  children,
}: {
  active?: boolean
  danger?: boolean
  disabled?: boolean
  title: string
  onClick: () => void
  children: React.ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      disabled={disabled}
      title={title}
      aria-label={title.split(' — ')[0]}
      className={`flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors disabled:opacity-30 disabled:hover:bg-transparent ${
        active
          ? 'bg-accent-strong text-white'
          : `text-ink-faint hover:bg-surface-3 ${danger ? 'hover:text-danger' : 'hover:text-ink-dim'}`
      }`}
    >
      {children}
    </button>
  )
}

/** Группа кнопок — одной плашкой, все группы одинаковой высоты. */
function ToolGroup({ children }: { children: React.ReactNode }) {
  return (
    <span className="flex h-8 shrink-0 items-center gap-0.5 rounded-lg bg-surface-2 px-0.5 ring-1 ring-line-soft">
      {children}
    </span>
  )
}

/**
 * Просмотр и правка изображения.
 *
 * Маски и рамка обрезки — редактируемые объекты: их двигают, растягивают за
 * стороны и углы, удаляют клавишей Delete и откатывают через Ctrl+Z.
 */
export function ImageEditor({
  file,
  edit,
  preview,
  squareCrop = false,
  onEditChange,
  onFocusChange,
  commitRef,
}: {
  file: FileInfo
  edit: ImageEdit
  /** Просчитанный результат сжатия — то, что покажет кнопка «После». */
  preview?: ImagePreview | null
  /** Ограничить обрезку квадратом 1:1 (для формата ICO). */
  squareCrop?: boolean
  onEditChange: (edit: ImageEdit) => void
  /** Выбрали надпись или заливку — колонка справа покажет её настройки. */
  onFocusChange?: (focus: ImageFocus) => void
  /** Сюда редактор кладёт «запомнить для Ctrl+Z» — им пользуется колонка. */
  commitRef?: React.MutableRefObject<(() => void) | null>
}) {
  const [showAfter, setShowAfter] = useState(false)
  const [tool, setTool] = useState<Tool>('box')
  const [selection, setSelection] = useState<Selection>(null)
  const [history, setHistory] = useState<ImageEdit[]>([])
  const [future, setFuture] = useState<ImageEdit[]>([])
  const [brushSize, setBrushSize] = useState(40)
  const [paintColor, setPaintColor] = useState(
    () => localStorage.getItem(COLOR_KEY) || '#000000',
  )
  // Что обвели рамкой выделения: номера заливок, надписей, мазков и общая рамка.
  const [marked, setMarked] = useState<MarkedState>(EMPTY_MARKED)
  const markedDragRef = useRef<{
    edit: ImageEdit
    bounds: Rect
    boxes: number[]
    texts: number[]
    strokes: number[]
  } | null>(null)
  // Меню по правой кнопке над маской.
  const [menu, setMenu] = useState<{ index: number; x: number; y: number } | null>(null)

  // Надписи: какая выбрана и какая только что поставлена.
  const texts = edit.texts ?? []
  const [textSel, setTextSel] = useState<number | null>(null)
  const [freshText, setFreshText] = useState<number | null>(null)
  // Точек окна на пиксель оригинала: по нему растут буквы надписей.
  const [scale, setScale] = useState(1)
  const [, setViewport] = useState(0)

  // Масштаб и сдвиг картинки. Сдвиг — в экранных пикселях: так его проще
  // удержать, когда масштаб меняется прямо под курсором.
  const [zoom, setZoom] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  const [spaceHeld, setSpaceHeld] = useState(false)
  const [panning, setPanning] = useState(false)
  const viewportRef = useRef<HTMLDivElement>(null)
  const wrapperRef = useRef<HTMLDivElement>(null)
  const imageRef = useRef<HTMLImageElement>(null)
  const overlayRef = useRef<HTMLDivElement>(null)
  const editRef = useRef(edit)
  editRef.current = edit
  const onEditChangeRef = useRef(onEditChange)
  onEditChangeRef.current = onEditChange
  const autoIcoCropRef = useRef<Rect | null>(null)
  const spaceRef = useRef(false)
  const panRef = useRef<{ x: number; y: number; px: number; py: number } | null>(null)
  // Обработчик колеса живёт вне React, поэтому текущие значения берём из ссылок.
  const viewRef = useRef({ zoom: 1, pan: { x: 0, y: 0 } })
  viewRef.current = { zoom, pan }

  const media = file.media
  const natural = { width: media?.width ?? 0, height: media?.height ?? 0 }
  const orient: Orient = { rotate: edit.rotate ?? 0, flipH: edit.flipH ?? false }
  const turned = sideways(orient)

  const resetView = useCallback(() => {
    setZoom(1)
    setPan({ x: 0, y: 0 })
  }, [])

  useEffect(() => {
    setTool('box')
    setSelection(null)
    setHistory([])
    setFuture([])
    autoIcoCropRef.current = null
    resetView()
    setShowAfter(false)
    setMenu(null)
    setMarked(EMPTY_MARKED)
    setTextSel(null)
    setFreshText(null)
  }, [file.path, resetView])

  // При выборе ICO сразу показываем квадратную обрезку 1:1 по центру.
  useEffect(() => {
    if (!natural.width || !natural.height) return
    const cur = editRef.current
    if (squareCrop) {
      if (!cur.crop) {
        const side = Math.min(natural.width, natural.height)
        const square: Rect = {
          x: Math.round((natural.width - side) / 2),
          y: Math.round((natural.height - side) / 2),
          width: side,
          height: side,
        }
        autoIcoCropRef.current = square
        onEditChangeRef.current({ ...cur, crop: square })
      } else if (cur.crop.width !== cur.crop.height) {
        const side = Math.min(cur.crop.width, cur.crop.height)
        const square: Rect = {
          x: Math.round(cur.crop.x + (cur.crop.width - side) / 2),
          y: Math.round(cur.crop.y + (cur.crop.height - side) / 2),
          width: side,
          height: side,
        }
        autoIcoCropRef.current = null
        onEditChangeRef.current({ ...cur, crop: square })
      }
      setTool('crop')
      setSelection({ type: 'crop' })
      return
    }
    const auto = autoIcoCropRef.current
    autoIcoCropRef.current = null
    if (
      auto &&
      cur.crop &&
      cur.crop.x === auto.x &&
      cur.crop.y === auto.y &&
      cur.crop.width === auto.width &&
      cur.crop.height === auto.height
    ) {
      onEditChangeRef.current({ ...cur, crop: null })
      setSelection((was) => (was?.type === 'crop' ? null : was))
    }
  }, [squareCrop, natural.width, natural.height, file.path])

  // Ширина сцены — по ней ужимается картинка, повёрнутая боком.
  const [stageWidth, setStageWidth] = useState(0)
  useLayoutEffect(() => {
    const image = imageRef.current
    if (image && natural.width && image.offsetWidth) {
      const next = image.offsetWidth / natural.width
      if (Math.abs(next - scale) > 1e-4) setScale(next)
    }
    const stage = viewportRef.current
    if (stage && Math.abs(stage.clientWidth - stageWidth) > 1) setStageWidth(stage.clientWidth)
  })
  // Окно поменяло размер — картинка тоже, а с ней и буквы.
  useEffect(() => {
    const onResize = () => setViewport((value) => value + 1)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  // Ушли с инструмента «Текст» и «Курсор» — надпись больше не выбрана.
  useEffect(() => {
    if (tool !== 'text' && tool !== 'view') setTextSel(null)
  }, [tool])

  // Колонке справа — что выбрано сейчас.
  const focusText = textSel !== null && texts[textSel] ? textSel : null
  const focusBox = selection?.type === 'box' && edit.boxes[selection.index] ? selection.index : null
  useEffect(() => {
    onFocusChange?.(
      focusText !== null
        ? { type: 'text', index: focusText }
        : focusBox !== null
          ? { type: 'box', index: focusBox }
          : null,
    )
  }, [focusText, focusBox, onFocusChange])
  useEffect(() => () => onFocusChange?.(null), [onFocusChange])
  // Цвет заливки меняют в колонке справа — следующая встанет того же цвета.
  useEffect(() => {
    if (focusBox === null) setPaintColor((was) => localStorage.getItem(COLOR_KEY) || was)
  }, [focusBox])

  /** Правка надписи. */
  const patchText = useCallback(
    (index: number, patch: Partial<ImageTextMark>) => {
      onEditChange({
        ...edit,
        texts: texts.map((mark, i) => (i === index ? { ...mark, ...patch } : mark)),
      })
    },
    [edit, texts, onEditChange],
  )

  const applyColor = useCallback((color: string) => {
    setPaintColor(color)
    localStorage.setItem(COLOR_KEY, color)
  }, [])

  /** Точка окна → пиксели оригинала, с учётом приближения и поворота. */
  const toImage = useCallback(
    (clientX: number, clientY: number) => {
      const layer = overlayRef.current
      if (!layer || !natural.width) return null
      const share = clientToShare(layer, clientX, clientY, orient)
      return share && { x: share.u * natural.width, y: share.v * natural.height }
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [natural.width, natural.height, orient.rotate, orient.flipH],
  )

  // Пипетка внутри настроек цвета должна видеть и саму картинку, и добавленные
  // поверх неё мазки, заливки и надписи.
  useEffect(() => {
    const holder = wrapperRef.current
    if (!holder || showAfter || !natural.width || !natural.height) return
    let cached: Uint8ClampedArray | null = null

    const renderComposite = (): Uint8ClampedArray | null => {
      const img = imageRef.current
      if (!img || !img.complete || !img.naturalWidth) return null
      const w = natural.width
      const h = natural.height
      const canvas = document.createElement('canvas')
      canvas.width = w
      canvas.height = h
      const ctx = canvas.getContext('2d', { willReadFrequently: true })
      if (!ctx) return null
      ctx.drawImage(img, 0, 0, w, h)

      const resetShadow = () => {
        ctx.shadowColor = 'transparent'
        ctx.shadowBlur = 0
        ctx.shadowOffsetX = 0
        ctx.shadowOffsetY = 0
      }

      const ordered = buildLayerList(edit.boxes, texts, edit.strokes, edit.paintZ ?? 0).slice().reverse()
      for (const layer of ordered) {
        if (layer.ref.kind === 'paint') {
          const sc = document.createElement('canvas')
          sc.width = w
          sc.height = h
          const sctx = sc.getContext('2d')
          if (sctx) {
            drawStrokes(sctx, edit.strokes, paintColor)
            ctx.drawImage(sc, 0, 0)
          }
          continue
        }

        if (layer.ref.kind === 'box') {
          const box = edit.boxes[layer.ref.index]
          const r = Math.min(box.radius ?? 0, Math.min(box.width, box.height) / 2)
          const border = box.strokeOn && (box.stroke ?? 0) > 0 ? box.stroke ?? 0 : 0
          const hasShadow = Boolean(box.shadowOn && (box.shadowAlpha ?? 0.75) > 0)
          const applyBoxShadow = () => {
            if (!hasShadow) return
            ctx.shadowColor = hexAlpha(box.shadowColor ?? '#000000', box.shadowAlpha ?? 0.75)
            ctx.shadowOffsetX = box.shadowX ?? 0
            ctx.shadowOffsetY = box.shadowY ?? 0
            ctx.shadowBlur = 2 * (box.shadowBlur ?? 0)
          }
          if (border > 0) {
            applyBoxShadow()
            fillRoundedRect(
              ctx,
              box.x - border,
              box.y - border,
              box.width + 2 * border,
              box.height + 2 * border,
              r > 0 ? r + border : 0,
              box.strokeColor ?? '#ffffff',
            )
            resetShadow()
          } else {
            applyBoxShadow()
          }
          fillRoundedRect(ctx, box.x, box.y, box.width, box.height, r, box.color ?? '#000000')
          resetShadow()
          continue
        }

        const v = fullMark(texts[layer.ref.index])
        if (!v.text.trim()) continue
        ctx.font = `${v.italic ? 'italic ' : ''}${v.bold ? 'bold ' : ''}${v.size}px "${v.font}", Arial, sans-serif`
        const lines = v.text.split('\n')
        const first = ctx.measureText(lines[0] || ' ')
        const last = ctx.measureText(lines[lines.length - 1] || ' ')
        const ascent = first.fontBoundingBoxAscent || v.size * 0.8
        const descent = first.fontBoundingBoxDescent || v.size * 0.2
        const line = v.size * 1.2
        const baseline = (line - (ascent + descent)) / 2 + ascent
        const top = baseline - (first.actualBoundingBoxAscent || ascent)
        const bottom = baseline + (lines.length - 1) * line + (last.actualBoundingBoxDescent || descent)
        const inkShiftY = (line * lines.length) / 2 - (top + bottom) / 2
        const topY = v.y + inkShiftY - (line * lines.length) / 2

        const widths = lines.map((item) => ctx.measureText(item || ' ').width)
        const wide = Math.max(...widths)
        if (v.box) {
          const leftX = v.align === 'left' ? v.x : v.align === 'right' ? v.x - wide : v.x - wide / 2
          fillRoundedRect(
            ctx,
            leftX - v.boxPad,
            topY + top - v.boxPad,
            wide + 2 * v.boxPad,
            Math.max(0, bottom - top) + 2 * v.boxPad,
            v.boxRadius,
            hexAlpha(v.boxColor, v.boxAlpha),
          )
        }

        ctx.textAlign = v.align ?? 'center'
        ctx.textBaseline = 'alphabetic'
        if (v.shadowOn && v.shadowAlpha > 0) {
          ctx.shadowColor = hexAlpha(v.shadowColor, v.shadowAlpha)
          ctx.shadowOffsetX = v.shadowX
          ctx.shadowOffsetY = v.shadowY
          ctx.shadowBlur = 2 * v.shadowBlur
        }
        if (v.strokeOn && v.stroke > 0) {
          ctx.lineJoin = 'round'
          ctx.lineCap = 'round'
          ctx.lineWidth = 2 * v.stroke
          ctx.strokeStyle = v.strokeColor
          for (let i = 0; i < lines.length; i += 1) {
            ctx.strokeText(lines[i], v.x, topY + baseline + i * line)
          }
          resetShadow()
        }
        ctx.fillStyle = v.color
        for (let i = 0; i < lines.length; i += 1) {
          ctx.fillText(lines[i], v.x, topY + baseline + i * line)
        }
        resetShadow()
      }

      return ctx.getImageData(0, 0, w, h).data
    }

    return registerColorSampler(holder, (clientX, clientY) => {
      const point = toImage(clientX, clientY)
      if (!point) return null
      const x = Math.floor(point.x)
      const y = Math.floor(point.y)
      if (x < 0 || y < 0 || x >= natural.width || y >= natural.height) return null
      if (!cached) cached = renderComposite()
      if (!cached) return null
      const at = (y * natural.width + x) * 4
      return `#${[cached[at], cached[at + 1], cached[at + 2]].map((c) => c.toString(16).padStart(2, '0')).join('')}`
    })
  }, [file.path, edit, texts, paintColor, natural.width, natural.height, showAfter, toImage])

  useEffect(() => {
    if (!preview) setShowAfter(false)
  }, [preview])

  // Ушли с выделения — снимаем его: номера объектов после правок сдвигаются,
  // и «убрать выделенное» удалило бы не то.
  useEffect(() => {
    if (tool !== 'select') setMarked(EMPTY_MARKED)
  }, [tool])

  // Колесо приближает к курсору, а не к центру: иначе нужная деталь уезжает
  // за край ровно в тот момент, когда её пытаешься рассмотреть. Отдаляется
  // до половины — чтобы окинуть взглядом высокую картинку целиком.
  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return

    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      const box = viewport.getBoundingClientRect()
      // Курсор относительно центра: вокруг него и построено преобразование.
      const mx = event.clientX - (box.left + box.width / 2)
      const my = event.clientY - (box.top + box.height / 2)

      const { zoom: current, pan: offset } = viewRef.current
      let next = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, current * (event.deltaY < 0 ? 1.2 : 1 / 1.2)))
      // Через обычный размер не проскакиваем: на нём удобно остановиться.
      if ((current < 1 && next > 1) || (current > 1 && next < 1)) next = 1
      if (next === current) return
      const ratio = next / current

      setZoom(next)
      // Мельче обычного картинка стоит посередине: двигать её незачем.
      setPan(
        next <= 1
          ? { x: 0, y: 0 }
          : { x: mx - ratio * (mx - offset.x), y: my - ratio * (my - offset.y) },
      )
    }

    viewport.addEventListener('wheel', onWheel, { passive: false })
    return () => viewport.removeEventListener('wheel', onWheel)
  }, [])

  // Пробел — временный режим руки: левая кнопка занята кистью и рамками.
  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (target && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable)) return
      if (event.code !== 'Space') return
      // Иначе пробел нажмёт кнопку, на которой остался фокус, и прокрутит страницу.
      event.preventDefault()
      spaceRef.current = true
      setSpaceHeld(true)
    }
    const up = (event: KeyboardEvent) => {
      if (event.code !== 'Space') return
      spaceRef.current = false
      setSpaceHeld(false)
    }
    // Переключение окна оставляет пробел «залипшим» — сбрасываем.
    const blur = () => {
      spaceRef.current = false
      setSpaceHeld(false)
    }
    window.addEventListener('keydown', down)
    window.addEventListener('keyup', up)
    window.addEventListener('blur', blur)
    return () => {
      window.removeEventListener('keydown', down)
      window.removeEventListener('keyup', up)
      window.removeEventListener('blur', blur)
    }
  }, [])

  useEffect(() => {
    if (!panning) return
    const move = (event: PointerEvent) => {
      const start = panRef.current
      if (!start) return
      setPan({ x: start.px + (event.clientX - start.x), y: start.py + (event.clientY - start.y) })
    }
    const stop = () => {
      panRef.current = null
      setPanning(false)
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', stop)
    window.addEventListener('pointercancel', stop)
    return () => {
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', stop)
      window.removeEventListener('pointercancel', stop)
    }
  }, [panning])

  const startPan = (event: React.PointerEvent) => {
    // Средняя кнопка — всегда рука, левая — только с зажатым пробелом.
    if (event.button !== 1 && !(event.button === 0 && spaceRef.current)) return
    event.preventDefault()
    event.stopPropagation()
    panRef.current = { x: event.clientX, y: event.clientY, px: pan.x, py: pan.y }
    setPanning(true)
  }

  /** Запоминает текущее состояние, чтобы Ctrl+Z вернул именно его. */
  const commit = useCallback(() => {
    setHistory((current) => [...current.slice(-40), edit])
    setFuture([])
  }, [edit])
  if (commitRef) commitRef.current = commit

  const undo = useCallback(() => {
    if (!history.length) return
    const previous = history[history.length - 1]
    setHistory(history.slice(0, -1))
    setFuture((current) => [...current.slice(-40), edit])
    onEditChange(previous)
    setSelection(null)
    setTextSel(null)
    setMarked(EMPTY_MARKED)
  }, [history, edit, onEditChange])

  const redo = useCallback(() => {
    if (!future.length) return
    const next = future[future.length - 1]
    setFuture(future.slice(0, -1))
    setHistory((current) => [...current.slice(-40), edit])
    onEditChange(next)
    setSelection(null)
    setTextSel(null)
    setMarked(EMPTY_MARKED)
  }, [future, edit, onEditChange])

  /** Убирает выбранное: надпись, маску или рамку обрезки. */
  const removeSelected = useCallback(() => {
    if (focusText !== null) {
      commit()
      onEditChange({ ...edit, texts: texts.filter((_, i) => i !== focusText) })
      setTextSel(null)
      return
    }
    if (!selection) return
    commit()
    if (selection.type === 'crop') onEditChange({ ...edit, crop: null })
    else onEditChange({ ...edit, boxes: edit.boxes.filter((_, i) => i !== selection.index) })
    setSelection(null)
  }, [focusText, selection, edit, texts, onEditChange, commit])

  /** Собирает всё, что попало в обведённую область. */
  const markArea = useCallback(
    (area: Rect) => {
      const right = area.x + area.width
      const bottom = area.y + area.height
      // Берём то, что хотя бы задевает рамку: требовать попадания целиком
      // неудобно — крупный мазок пришлось бы обводить полностью.
      const matchedBoxes = edit.boxes
        .map((box, index) => ({ box, index }))
        .filter(
          ({ box }) =>
            box.x < right &&
            box.x + box.width > area.x &&
            box.y < bottom &&
            box.y + box.height > area.y,
        )

      const matchedTexts = texts
        .map((mark, index) => ({ mark, rect: estimateTextRect(mark), index }))
        .filter(
          ({ mark, rect }) =>
            mark.text.trim().length > 0 &&
            rect.x < right &&
            rect.x + rect.width > area.x &&
            rect.y < bottom &&
            rect.y + rect.height > area.y,
        )

      const strokes = visibleStrokeIndicesInRect(edit.strokes, area, natural.width, natural.height)

      if (!matchedBoxes.length && !matchedTexts.length && !strokes.length) {
        setMarked(EMPTY_MARKED)
        setSelection(null)
        setTextSel(null)
        return
      }

      let x1 = Infinity
      let y1 = Infinity
      let x2 = -Infinity
      let y2 = -Infinity
      for (const { box } of matchedBoxes) {
        x1 = Math.min(x1, box.x)
        y1 = Math.min(y1, box.y)
        x2 = Math.max(x2, box.x + box.width)
        y2 = Math.max(y2, box.y + box.height)
      }
      for (const { rect } of matchedTexts) {
        x1 = Math.min(x1, rect.x)
        y1 = Math.min(y1, rect.y)
        x2 = Math.max(x2, rect.x + rect.width)
        y2 = Math.max(y2, rect.y + rect.height)
      }
      for (const idx of strokes) {
        const stroke = edit.strokes[idx]
        const r = stroke.size / 2
        for (const p of stroke.points) {
          x1 = Math.min(x1, p.x - r)
          y1 = Math.min(y1, p.y - r)
          x2 = Math.max(x2, p.x + r)
          y2 = Math.max(y2, p.y + r)
        }
      }
      x1 = Math.max(0, Math.floor(x1))
      y1 = Math.max(0, Math.floor(y1))
      x2 = Math.min(natural.width, Math.ceil(x2))
      y2 = Math.min(natural.height, Math.ceil(y2))
      const bounds: Rect = {
        x: x1,
        y: y1,
        width: Math.max(8, x2 - x1),
        height: Math.max(8, y2 - y1),
      }

      setMarked({
        boxes: matchedBoxes.map(({ index }) => index),
        texts: matchedTexts.map(({ index }) => index),
        strokes,
        bounds,
      })
      setSelection(null)
      setTextSel(null)
    },
    [edit.boxes, edit.strokes, texts, natural.width, natural.height],
  )

  /** Убирает всё выделенное рамкой одним действием. */
  const removeMarked = useCallback(() => {
    if (!marked.boxes.length && !marked.texts.length && !marked.strokes.length) return
    commit()
    const remainingStrokes = pruneErasedStrokes(
      edit.strokes.filter((_, index) => !marked.strokes.includes(index)),
      natural.width,
      natural.height,
    )
    onEditChange({
      ...edit,
      boxes: edit.boxes.filter((_, index) => !marked.boxes.includes(index)),
      texts: texts.filter((_, index) => !marked.texts.includes(index)),
      strokes: remainingStrokes,
      paintZ: remainingStrokes.length ? edit.paintZ : 0,
    })
    setMarked(EMPTY_MARKED)
  }, [marked, edit, texts, natural.width, natural.height, onEditChange, commit])

  const startMarkedDrag = useCallback(() => {
    if (!marked.bounds) return
    commit()
    markedDragRef.current = {
      edit,
      bounds: marked.bounds,
      boxes: marked.boxes,
      texts: marked.texts,
      strokes: marked.strokes,
    }
  }, [marked, edit, commit])

  const moveMarkedDrag = useCallback(
    (dx: number, dy: number) => {
      const snap = markedDragRef.current
      if (!snap) return
      const minDx = -snap.bounds.x
      const maxDx = natural.width - (snap.bounds.x + snap.bounds.width)
      const minDy = -snap.bounds.y
      const maxDy = natural.height - (snap.bounds.y + snap.bounds.height)
      const cdx = Math.round(Math.max(minDx, Math.min(maxDx, dx)))
      const cdy = Math.round(Math.max(minDy, Math.min(maxDy, dy)))
      const boxSet = new Set(snap.boxes)
      const textSet = new Set(snap.texts)
      const strokeSet = new Set(snap.strokes)

      onEditChangeRef.current({
        ...snap.edit,
        boxes: snap.edit.boxes.map((box, i) =>
          boxSet.has(i) ? { ...box, x: box.x + cdx, y: box.y + cdy } : box,
        ),
        texts: (snap.edit.texts ?? []).map((mark, i) =>
          textSet.has(i) ? { ...mark, x: mark.x + cdx, y: mark.y + cdy } : mark,
        ),
        strokes: snap.edit.strokes.map((stroke, i) =>
          strokeSet.has(i)
            ? { ...stroke, points: stroke.points.map((pt) => ({ x: pt.x + cdx, y: pt.y + cdy })) }
            : stroke,
        ),
      })
      setMarked((cur) => ({
        ...cur,
        bounds: {
          ...snap.bounds,
          x: snap.bounds.x + cdx,
          y: snap.bounds.y + cdy,
        },
      }))
    },
    [natural.width, natural.height],
  )

  /** Красит выбранную маску, не трогая остальные. */
  const paintSelected = useCallback(
    (index: number, color: string) => {
      commit()
      onEditChange({
        ...edit,
        boxes: edit.boxes.map((box, i) => (i === index ? { ...box, color } : box)),
      })
    },
    [edit, onEditChange, commit],
  )

  // Цвет на панели относится не только к следующему мазку: маски, надписи и мазки,
  // обведённые рамкой, перекрашиваются в него.
  const colorSession = useRef(false)
  const recolorChosen = useCallback(
    (color: string) => {
      const boxes = new Set(marked.boxes)
      const textsSet = new Set(marked.texts)
      const strokes = new Set(marked.strokes)
      if (!boxes.size && !textsSet.size && !strokes.size) return
      // Окно выбора цвета присылает цвет на каждое движение мыши — отмена
      // должна вернуть цвет до окна, а не предпоследний оттенок из него.
      if (!colorSession.current) {
        commit()
        colorSession.current = true
      }
      onEditChange({
        ...edit,
        boxes: edit.boxes.map((box, i) => (boxes.has(i) ? { ...box, color } : box)),
        texts: texts.map((mark, i) => (textsSet.has(i) ? { ...mark, color } : mark)),
        strokes: edit.strokes.map((stroke, i) =>
          strokes.has(i) && !stroke.erase ? { ...stroke, color } : stroke,
        ),
      })
    },
    [marked, edit, texts, onEditChange, commit],
  )
  const hasMarked = marked.boxes.length > 0 || marked.texts.length > 0 || marked.strokes.length > 0

  // Горячие клавиши работают, пока фокус не в поле ввода.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return

      // code не зависит от раскладки (на русской это «я»), но синтетические
      // события иногда его не проставляют — поэтому проверяем и key.
      const isZ = event.code === 'KeyZ' || event.key?.toLowerCase() === 'z'
      const isY = event.code === 'KeyY' || event.key?.toLowerCase() === 'y'
      const isA = event.code === 'KeyA' || event.key?.toLowerCase() === 'a'
      if ((event.ctrlKey || event.metaKey) && isA) {
        // Выделить всю картинку, а не всю страницу программы: всё
        // нарисованное попадает в рамку, и его можно убрать разом.
        if (target?.isContentEditable || !natural.width) return
        event.preventDefault()
        setTool('select')
        setSelection(null)
        markArea({ x: 0, y: 0, width: natural.width, height: natural.height })
      } else if ((event.ctrlKey || event.metaKey) && ((isZ && event.shiftKey) || isY)) {
        event.preventDefault()
        redo()
      } else if ((event.ctrlKey || event.metaKey) && isZ) {
        event.preventDefault()
        undo()
      } else if (event.key === 'Delete' || event.key === 'Backspace') {
        if (hasMarked) {
          event.preventDefault()
          removeMarked()
        } else if (focusText !== null || selection) {
          event.preventDefault()
          removeSelected()
        }
      } else if (event.key === 'Escape') {
        setSelection(null)
        setTextSel(null)
        setMarked(EMPTY_MARKED)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [undo, redo, removeSelected, removeMarked, selection, hasMarked, focusText, markArea, natural.width, natural.height])

  const handleReorderLayers = useCallback(
    (from: number, to: number) => {
      const list = buildLayerList(edit.boxes, texts, edit.strokes, edit.paintZ ?? 0)
      if (from < 0 || to < 0 || from >= list.length || to >= list.length || from === to) return
      commit()
      const [moved] = list.splice(from, 1)
      list.splice(to, 0, moved)

      const nextBoxes = edit.boxes.map((box) => ({ ...box }))
      const nextTexts = texts.map((mark) => ({ ...mark }))
      let nextPaintZ = edit.paintZ ?? 0

      // Верхний слой в панели (индекс 0) получает самый большой z.
      list.forEach((item, idx) => {
        const z = list.length - idx
        if (item.ref.kind === 'paint') nextPaintZ = z
        else if (item.ref.kind === 'box') nextBoxes[item.ref.index].z = z
        else nextTexts[item.ref.index].z = z
      })
      onEditChange({ ...edit, boxes: nextBoxes, texts: nextTexts, paintZ: nextPaintZ })
    },
    [edit, texts, commit, onEditChange],
  )

  const handleSelectLayer = useCallback(
    (layer: ImageLayerRef) => {
      setMarked(EMPTY_MARKED)
      if (layer.kind === 'box') {
        setTextSel(null)
        setSelection({ type: 'box', index: layer.index })
        if (tool !== 'box' && tool !== 'view') setTool('view')
      } else if (layer.kind === 'text') {
        setSelection(null)
        setFreshText(null)
        setTextSel(layer.index)
        if (tool !== 'text' && tool !== 'view') setTool('view')
      } else {
        setSelection(null)
        setTextSel(null)
        setTool('brush')
      }
    },
    [tool],
  )

  const handleRemoveLayer = useCallback(
    (layer: ImageLayerRef) => {
      commit()
      if (layer.kind === 'box') {
        onEditChange({ ...edit, boxes: edit.boxes.filter((_, i) => i !== layer.index) })
        if (selection?.type === 'box') setSelection(null)
      } else if (layer.kind === 'text') {
        onEditChange({ ...edit, texts: texts.filter((_, i) => i !== layer.index) })
        setTextSel(null)
      } else {
        onEditChange({ ...edit, strokes: [], paintZ: 0 })
      }
    },
    [edit, texts, selection, commit, onEditChange],
  )

  const handleAddFillLayer = useCallback(() => {
    if (!natural.width || !natural.height) return
    commit()
    const w = Math.max(32, Math.min(natural.width, Math.round(natural.width * 0.25)))
    const h = Math.max(24, Math.min(natural.height, Math.round(natural.height * 0.16)))
    const box: Rect = {
      x: Math.round((natural.width - w) / 2),
      y: Math.round((natural.height - h) / 2),
      width: w,
      height: h,
      color: paintColor,
      z: nextZ(edit),
    }
    const index = edit.boxes.length
    onEditChange({ ...edit, boxes: [...edit.boxes, box] })
    setTextSel(null)
    setSelection({ type: 'box', index })
    setTool('box')
  }, [edit, natural.width, natural.height, paintColor, commit, onEditChange])

  const handleAddTextLayer = useCallback(() => {
    if (!natural.width || !natural.height) return
    commit()
    const index = texts.length
    onEditChange({
      ...edit,
      texts: [
        ...texts,
        {
          ...readTextStyle(),
          x: Math.round(natural.width / 2),
          y: Math.round(natural.height / 2),
          text: 'Текст',
          z: nextZ(edit),
        },
      ],
    })
    setSelection(null)
    setTextSel(index)
    setFreshText(index)
    setTool('text')
  }, [edit, texts, natural.width, natural.height, commit, onEditChange])

  const selectedLayer: ImageLayerRef | null =
    focusText !== null
      ? { kind: 'text', index: focusText }
      : focusBox !== null
        ? { kind: 'box', index: focusBox }
        : tool === 'brush' && edit.strokes.length > 0
          ? { kind: 'paint' }
          : null

  const hasEdits =
    Boolean(edit.crop) || edit.boxes.length > 0 || edit.strokes.length > 0 || texts.length > 0 ||
    Boolean(edit.rotate) || Boolean(edit.flipH)
  const canRemove = focusText !== null || Boolean(selection) || hasMarked

  const pickTool = (value: Tool) => {
    setTool(value)
    setSelection(null)
  }

  // Повёрнутая боком картинка ужимается по повёрнутым сторонам: ширину
  // держит высота сцены, высоту — её ширина.
  const fitHeight = 'calc(100vh - 330px)'
  const fitWidth = stageWidth ? `${Math.max(80, stageWidth - 32)}px` : '100%'

  return (
    <div className="relative flex h-full min-h-0 flex-col">
      {/* Сверху отступ под «До / После» и сведения о файле: они стоят над
          картинкой, а не на ней. */}
      <div
        ref={viewportRef}
        className={`stage relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4 pt-9 ${noStraySelection.className} ${
          panning ? 'cursor-grabbing' : spaceHeld ? 'cursor-grab' : ''
        }`}
        onMouseDownCapture={noStraySelection.onMouseDownCapture}
        onDragStart={noStraySelection.onDragStart}
        onPointerDown={startPan}
        // Без этого средняя кнопка включает автопрокрутку вместо руки.
        onAuxClick={(event) => event.preventDefault()}
        onDoubleClick={() => {
          if (tool === 'view' || spaceRef.current) resetView()
        }}
      >
        {/* Обёртка обтягивает картинку, поэтому наложения совпадают с ней точно.
            Масштаб, поворот и отражение заданы ей целиком — разметка правок едет
            вместе с картинкой. Переменная --z отдана вниз: по ней рамки и
            маркеры ужимаются обратно, чтобы не пухли при зуме. */}
        <div
          ref={wrapperRef}
          className="relative"
          style={{
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom}) ${orientTransform(orient)}`,
            '--z': zoom,
          } as React.CSSProperties}
        >
          <img
            key={file.path}
            ref={imageRef}
            src={mediaUrl(file.path)}
            alt={file.name}
            className={`block select-none object-contain ${showAfter && preview ? 'opacity-0' : ''}`}
            draggable={false}
            style={{
              maxWidth: turned ? fitHeight : '100%',
              maxHeight: turned ? fitWidth : fitHeight,
            }}
          />

          {/* Результат сжатия кладём поверх оригинала в ту же рамку: масштаб и
              положение общие, поэтому «до» и «после» можно щёлкать, разглядывая
              одну и ту же деталь. Он уже повёрнут сервером — поворот обёртки
              ему снимаем обратно. Правки вжжены в него, инструменты прячем. */}
          {showAfter && preview && (
            <img
              src={preview.url}
              alt="после сжатия"
              className={
                turned
                  ? 'absolute left-1/2 top-1/2 max-w-none select-none object-contain'
                  : 'absolute inset-0 h-full w-full select-none object-contain'
              }
              draggable={false}
              style={
                turned
                  ? {
                      width: `${(natural.height / (natural.width || 1)) * 100}%`,
                      height: `${(natural.width / (natural.height || 1)) * 100}%`,
                      transform: `translate(-50%, -50%) rotate(${-orient.rotate}deg)${orient.flipH ? ' scaleX(-1)' : ''}`,
                    }
                  : {
                      transform:
                        orient.rotate || orient.flipH
                          ? `rotate(${-orient.rotate}deg)${orient.flipH ? ' scaleX(-1)' : ''}`
                          : undefined,
                    }
              }
            />
          )}

          {natural.width > 0 && !showAfter && (
            <div
              ref={overlayRef}
              className="absolute inset-0"
              // Пока двигают картинку, инструменты не должны ловить нажатия.
              style={{ pointerEvents: spaceHeld || panning ? 'none' : undefined }}
            >
              <RectCanvas
                width={natural.width}
                height={natural.height}
                scale={scale}
                boxes={edit.boxes}
                crop={edit.crop}
                tool={tool}
                selection={selection}
                onSelect={(next) => {
                  if (next) setTextSel(null)
                  setSelection(next)
                }}
                strokes={edit.strokes}
                paintZ={edit.paintZ ?? 0}
                brushSize={brushSize}
                paintColor={paintColor}
                onBoxesChange={(boxes) => {
                  const placed =
                    boxes.length > edit.boxes.length
                      ? boxes.map((box, i) =>
                          i >= edit.boxes.length && box.z === undefined ? { ...box, z: nextZ(edit) } : box,
                        )
                      : boxes
                  onEditChange({ ...edit, boxes: placed })
                }}
                onCropChange={(crop) => onEditChange({ ...edit, crop })}
                onStrokesChange={(strokes) => {
                  const cleaned = pruneErasedStrokes(strokes, natural.width, natural.height)
                  const paintZ =
                    edit.strokes.length === 0 && cleaned.length > 0
                      ? nextZ(edit)
                      : cleaned.length === 0
                        ? 0
                        : edit.paintZ ?? 0
                  onEditChange({ ...edit, strokes: cleaned, paintZ })
                }}
                onCommit={commit}
                onBoxMenu={(index, x, y) => {
                  setTextSel(null)
                  setMenu({ index, x, y })
                }}
                marked={marked}
                marqueeBounds={marked.bounds}
                onMarquee={markArea}
                onMarkedDragStart={startMarkedDrag}
                onMarkedDragMove={moveMarkedDrag}
                onClearAll={() => {
                  setTextSel(null)
                  setMarked(EMPTY_MARKED)
                }}
                squareCrop={squareCrop}
                orient={orient}
              />
              <ImageTexts
                texts={texts}
                natural={natural}
                scale={scale}
                zoom={zoom}
                canCreate={tool === 'text'}
                canInteract={tool === 'text' || tool === 'view'}
                selected={textSel}
                marked={marked.texts}
                fresh={freshText}
                toImage={toImage}
                onSelect={(index) => {
                  setSelection(null)
                  setTextSel(index)
                  setFreshText(null)
                }}
                onChange={patchText}
                onCommit={commit}
                onRemove={(index) => {
                  onEditChange({ ...edit, texts: texts.filter((_, i) => i !== index) })
                  setTextSel(null)
                }}
                onCreate={(x, y) => {
                  // Нажали мимо надписей: снимаем выбор, а если ничего не было
                  // выбрано — ставим новую там, где нажали.
                  if (textSel !== null) {
                    setTextSel(null)
                    return
                  }
                  commit()
                  const index = texts.length
                  onEditChange({
                    ...edit,
                    texts: [
                      ...texts,
                      { ...readTextStyle(), x: Math.round(x), y: Math.round(y), text: 'Текст', z: nextZ(edit) },
                    ],
                  })
                  setSelection(null)
                  setTextSel(index)
                  setFreshText(index)
                }}
              />
            </div>
          )}
        </div>

        {!showAfter && natural.width > 0 && (
          <ImageLayers
            boxes={edit.boxes}
            texts={texts}
            strokes={edit.strokes}
            paintZ={edit.paintZ}
            selected={selectedLayer}
            onSelect={handleSelectLayer}
            onReorder={handleReorderLayers}
            onRemove={handleRemoveLayer}
            onAddFill={handleAddFillLayer}
            onAddText={handleAddTextLayer}
          />
        )}

        {/* Сведения о картинке — мелко в правом верхнем углу, над ней: во
            время правки они не нужны и не должны закрывать картинку. */}
        <div className="pointer-events-none absolute right-3 top-2.5 z-10 flex items-center gap-2.5 text-[11px] text-ink-faint">
          {edit.crop && (
            <span className="text-accent-soft">
              обрезка {edit.crop.width}×{edit.crop.height}
            </span>
          )}
          <span className="font-mono tabular-nums">{humanSize(file.size)}</span>
          {natural.width > 0 && (
            <span className="font-mono tabular-nums">
              {natural.width}×{natural.height}
            </span>
          )}
          <span>{file.ext.toUpperCase()}</span>
        </div>

        {/* Масштаб — в правом нижнем углу: верхний занят сведениями о файле.
            Нажатие возвращает картинку на место. */}
        {(zoom !== 1 || pan.x !== 0 || pan.y !== 0) && (
          <button
            type="button"
            onClick={resetView}
            title="Вписать — вернуть картинку в исходное положение. Колесо — приблизить или отдалить, средняя кнопка или пробел — двигать"
            className="absolute bottom-3 right-3 z-10 flex items-center gap-1 bg-accent/25 px-2 py-1 font-mono text-[11px] tabular-nums text-accent-soft backdrop-blur hover:bg-accent/35"
          >
            <Maximize2 size={11} />
            {Math.round(zoom * 100)}%
          </button>
        )}

        {preview && (
          <div className="absolute left-3 top-1.5 z-10 flex overflow-hidden ring-1 ring-line-soft">
            {[
              { value: false, label: 'До', size: file.size },
              { value: true, label: 'После', size: preview.size },
            ].map((item) => (
              <button
                key={item.label}
                type="button"
                onClick={() => setShowAfter(item.value)}
                className={`px-2.5 py-1 text-[11px] transition-colors ${
                  showAfter === item.value
                    ? 'bg-accent-strong text-white'
                    : 'bg-surface/90 text-ink-faint hover:text-ink-dim'
                }`}
              >
                {/* Подпись и вес — одним шрифтом, размером и цветом. */}
                {item.label}
                <span className="ml-1.5 font-mono tabular-nums">{humanSize(item.size)}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Инструменты — плашкой внизу по центру сцены, тремя группами одной
          высоты: обычные инструменты, объекты со своими настройками в колонке
          справа (заливка и текст), действия. У кисти толщина и цвет — прямо на
          плашке, между первыми двумя группами. Центрируется полями, а не
          transform: под transform всплывающее окошко цвета считало бы место
          от плашки, а не от окна. */}
      <div className="absolute inset-x-0 bottom-4 z-20 mx-auto flex h-11 w-fit max-w-[calc(100%-32px)] items-center gap-x-2 rounded-xl bg-surface px-2 text-[11px] text-ink-faint shadow-[0_12px_30px_rgba(0,0,0,0.45)] ring-1 ring-line-soft">
        <ToolGroup>
          {TOOLS.map((item) => (
            <span key={item.value} className="flex items-center">
              <ToolButton
                active={tool === item.value}
                title={`${item.label} — ${item.hint}`}
                onClick={() => pickTool(item.value)}
              >
                <item.icon size={14} />
              </ToolButton>
              {(tool === 'brush' || tool === 'eraser') && item.value === tool && (
                <span className="flex h-7 shrink-0 items-center gap-1 pl-1 pr-0.5">
                  <span className="h-4 w-px bg-line-soft" />
                  <label className="flex items-center gap-1.5 pl-0.5" title="Толщина кисти, в пикселях картинки">
                    <input
                      type="range"
                      min={4}
                      max={200}
                      step={2}
                      value={brushSize}
                      onChange={(event) => setBrushSize(Number(event.target.value))}
                      className="w-16"
                    />
                    <span className="min-w-[20px] text-right font-mono tabular-nums text-ink">{brushSize}</span>
                  </label>
                  {tool === 'brush' && (
                    <ColorButton
                      value={paintColor}
                      title="Цвет кисти"
                      onOpen={() => {
                        colorSession.current = false
                      }}
                      onChange={(color) => {
                        applyColor(color)
                        recolorChosen(color)
                      }}
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-surface-3"
                    />
                  )}
                  <span className="h-4 w-px bg-line-soft" />
                </span>
              )}
              {tool === 'select' && hasMarked && item.value === 'select' && (
                <span className="flex h-7 shrink-0 items-center gap-0.5 pl-0.5">
                  <span className="mx-0.5 h-4 w-px bg-line-soft" />
                  <ColorButton
                    value={paintColor}
                    title="Цвет — обведённое перекрасится в него"
                    onOpen={() => {
                      colorSession.current = false
                    }}
                    onChange={(color) => {
                      applyColor(color)
                      recolorChosen(color)
                    }}
                    className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-surface-3"
                  />
                </span>
              )}
            </span>
          ))}
        </ToolGroup>

        <ToolGroup>
          {OBJECT_TOOLS.map((item) => (
            <ToolButton
              key={item.value}
              active={tool === item.value}
              title={`${item.label} — ${item.hint}`}
              onClick={() => pickTool(item.value)}
            >
              <item.icon size={14} />
            </ToolButton>
          ))}
        </ToolGroup>

        <ToolGroup>
          <ToolButton
            title="Повернуть на 90° по часовой стрелке"
            onClick={() => {
              commit()
              onEditChange({ ...edit, rotate: (((edit.rotate ?? 0) + 90) % 360) as Orient['rotate'] })
            }}
          >
            <RotateCwSquare size={14} />
          </ToolButton>
          <ToolButton
            active={Boolean(edit.flipH)}
            title="Отразить по горизонтали"
            onClick={() => {
              commit()
              onEditChange({ ...edit, flipH: !edit.flipH })
            }}
          >
            <FlipHorizontal2 size={14} />
          </ToolButton>
          <span className="mx-0.5 h-4 w-px bg-line-soft" />
          <ToolButton title="Отменить последнее действие (Ctrl+Z)" disabled={!history.length} onClick={undo}>
            <Undo2 size={14} />
          </ToolButton>
          <ToolButton title="Вернуть отменённое действие (Ctrl+Y)" disabled={!future.length} onClick={redo}>
            <Redo2 size={14} />
          </ToolButton>
          <ToolButton
            danger
            disabled={!canRemove}
            title={hasMarked ? 'Убрать всё, что попало в рамку (Delete)' : 'Удалить выбранное (Delete)'}
            onClick={() => (hasMarked ? removeMarked() : removeSelected())}
          >
            <Trash2 size={14} />
          </ToolButton>
          <ToolButton
            danger
            disabled={!hasEdits}
            title="Убрать все правки картинки: заливки, кисть, надписи, обрезку и поворот"
            onClick={() => {
              commit()
              onEditChange(emptyImageEdit)
              setSelection(null)
              setTextSel(null)
            }}
          >
            <ListX size={14} />
          </ToolButton>
        </ToolGroup>
      </div>

      {menu && (
        <BoxMenu
          x={menu.x}
          y={menu.y}
          color={edit.boxes[menu.index]?.color ?? '#000000'}
          onClose={() => setMenu(null)}
          onDelete={() => {
            commit()
            onEditChange({
              ...edit,
              boxes: edit.boxes.filter((_, i) => i !== menu.index),
            })
            setSelection(null)
            setMenu(null)
          }}
          onColor={(color) => {
            paintSelected(menu.index, color)
            applyColor(color)
          }}
        />
      )}
    </div>
  )
}

/**
 * Меню по правой кнопке над маской.
 *
 * Держится на своём слое поверх всего: внутри картинки его обрезал бы
 * масштаб, а вместе с ней оно бы ещё и растянулось.
 */
function BoxMenu({
  x,
  y,
  color,
  onClose,
  onDelete,
  onColor,
}: {
  x: number
  y: number
  color: string
  onClose: () => void
  onDelete: () => void
  onColor: (color: string) => void
}) {
  useEffect(() => {
    const away = (event: MouseEvent) => {
      // Окошко цвета живёт отдельным слоем — нажатия в нём меню не закрывают.
      const target = event.target as HTMLElement
      if (!target.closest('[data-box-menu]') && !target.closest('[data-color-popover]')) onClose()
    }
    const escape = (event: KeyboardEvent) => event.key === 'Escape' && onClose()
    // Ждём следующего события: то, которое открыло меню, ещё не «отпустили».
    const timer = setTimeout(() => {
      window.addEventListener('mousedown', away)
      window.addEventListener('keydown', escape)
    }, 0)
    return () => {
      clearTimeout(timer)
      window.removeEventListener('mousedown', away)
      window.removeEventListener('keydown', escape)
    }
  }, [onClose])

  return (
    <div
      data-box-menu
      className="fixed z-50 min-w-[168px] overflow-hidden rounded-lg bg-surface-2 py-1 text-[12px] shadow-lg ring-1 ring-line"
      style={{ left: Math.min(x, window.innerWidth - 180), top: Math.min(y, window.innerHeight - 90) }}
    >
      <ColorButton
        value={color}
        onChange={onColor}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left hover:bg-surface-3"
      >
        <span
          className="h-3 w-3 shrink-0 rounded-[3px] ring-1 ring-line"
          style={{ background: color }}
        />
        Поменять цвет
      </ColorButton>
      <button
        type="button"
        onClick={onDelete}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-danger hover:bg-surface-3"
      >
        <Trash2 size={12} />
        Удалить
      </button>
    </div>
  )
}

function hexAlpha(hex: string, alpha: number): string {
  const clean = hex.replace('#', '')
  const r = parseInt(clean.slice(0, 2), 16) || 0
  const g = parseInt(clean.slice(2, 4), 16) || 0
  const b = parseInt(clean.slice(4, 6), 16) || 0
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

function fillRoundedRect(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
  fill: string,
): void {
  const r = Math.max(0, Math.min(radius, Math.min(w, h) / 2))
  ctx.beginPath()
  if (r === 0) {
    ctx.rect(x, y, w, h)
  } else {
    ctx.moveTo(x + r, y)
    ctx.lineTo(x + w - r, y)
    ctx.arcTo(x + w, y, x + w, y + r, r)
    ctx.lineTo(x + w, y + h - r)
    ctx.arcTo(x + w, y + h, x + w - r, y + h, r)
    ctx.lineTo(x + r, y + h)
    ctx.arcTo(x, y + h, x, y + h - r, r)
    ctx.lineTo(x, y + r)
    ctx.arcTo(x, y, x + r, y, r)
    ctx.closePath()
  }
  ctx.fillStyle = fill
  ctx.fill()
}
