import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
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
import { pruneErasedStrokes } from '../lib/paint'
import {
  buildRasterBands,
  DEFAULT_BASE_LAYER,
  drawBoxToCanvas,
  drawTextToCanvas,
  estimateTextRect,
  getPatchImage,
  globalZ,
  hasVisiblePixels,
  layerIndexMap,
  layersOf,
  nextOrderInLayer,
  rectsOverlap,
  renderLayerToCanvas,
} from '../lib/imageCanvas'
import type { FileInfo, ImageLayer, ImagePreview, RasterOp, Rect, Stroke } from '../lib/types'
import { RectCanvas, type Selection, type Tool, type TransformBoxSession } from './RectCanvas'
import { fullMark, ImageTexts, readTextStyle, type ImageTextMark } from './ImageTexts'
import { ColorButton, registerColorSampler } from './ColorPicker'
import { ImageLayers } from './ImageLayers'

export interface ImageEdit {
  crop: Rect | null
  boxes: Rect[]
  /** Мазки кистью и ластиком — для надписей, которые не влезают в прямоугольник. */
  strokes: Stroke[]
  /** Порядок слоя кисти среди заливок и надписей (для старого формата). */
  paintZ?: number
  /** Надписи поверх картинки. */
  texts: ImageTextMark[]
  /** Стопка слоёв снизу вверх: первый по умолчанию — исходная картинка. */
  layers?: ImageLayer[]
  /** Поворот и отражение — после правок и обрезки. */
  rotate?: Orient['rotate']
  flipH?: boolean
}

export const emptyImageEdit: ImageEdit = {
  crop: null,
  boxes: [],
  strokes: [],
  paintZ: 0,
  texts: [],
  layers: [DEFAULT_BASE_LAYER],
  rotate: 0,
  flipH: false,
}

/** Что выбрано на картинке — его настройки показывает колонка справа. */
export type ImageFocus = { type: 'text'; index: number } | { type: 'box'; index: number } | null

type ToolInfo = { value: Tool; label: string; hint: string; icon: typeof Brush }

/** Обычные инструменты. Курсор первым, как в редакторах: с него начинают. */
const TOOLS: ToolInfo[] = [
  { value: 'view', label: 'Курсор', hint: 'выбирать и двигать надписи, заливки и обрезку', icon: MousePointer2 },
  { value: 'brush', label: 'Кисть', hint: 'закрасить от руки, для надписей дугой и наискось', icon: Brush },
  { value: 'eraser', label: 'Ластик', hint: 'стереть лишнее, что нарисовали на активном слое', icon: Eraser },
  { value: 'crop', label: 'Обрезать', hint: 'отрезать пустые поля и чёрные края', icon: Crop },
  {
    value: 'select',
    label: 'Выделить',
    hint: 'выделить область: ограничивает кисть/ластик, Delete вырезает, Ctrl+T трансформирует',
    icon: SquareDashedMousePointer,
  },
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

const STAGE_CHECKER: React.CSSProperties = {
  backgroundColor: '#202020',
  backgroundImage:
    'linear-gradient(45deg, #2a2a2a 25%, transparent 25%), linear-gradient(-45deg, #2a2a2a 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #2a2a2a 75%), linear-gradient(-45deg, transparent 75%, #2a2a2a 75%)',
  backgroundSize: '16px 16px',
  backgroundPosition: '0 0, 0 8px, 8px -8px, -8px 0',
}

interface EditorTransformState {
  layerId: string
  png: string
  rect: Rect
  origin: Rect
  z: number
  beforeEdit: ImageEdit
  flipped?: boolean
  order?: number
  hadMarquee?: boolean
  beforeSelection?: Selection
  beforeTextSel?: number | null
}

function expandRect(rect: Rect, margin: number): Rect {
  return {
    x: rect.x - margin,
    y: rect.y - margin,
    width: rect.width + margin * 2,
    height: rect.height + margin * 2,
  }
}

function clampRectToCanvas(rect: Rect, width: number, height: number): Rect | null {
  const x1 = Math.max(0, Math.floor(rect.x))
  const y1 = Math.max(0, Math.floor(rect.y))
  const x2 = Math.min(width, Math.ceil(rect.x + rect.width))
  const y2 = Math.min(height, Math.ceil(rect.y + rect.height))
  if (x2 <= x1 || y2 <= y1) return null
  return { x: x1, y: y1, width: x2 - x1, height: y2 - y1 }
}

/** Обрезает холст по минимальному прямоугольнику непрозрачных пикселей. */
function cropCanvasToOpaque(canvas: HTMLCanvasElement): { png: string; rect: Rect } | null {
  const ctx = canvas.getContext('2d')
  if (!ctx || !canvas.width || !canvas.height) return null
  const { data } = ctx.getImageData(0, 0, canvas.width, canvas.height)
  let minX = canvas.width
  let minY = canvas.height
  let maxX = -1
  let maxY = -1
  for (let y = 0; y < canvas.height; y += 1) {
    const row = y * canvas.width * 4
    for (let x = 0; x < canvas.width; x += 1) {
      if (data[row + x * 4 + 3] > 0) {
        if (x < minX) minX = x
        if (x > maxX) maxX = x
        if (y < minY) minY = y
        if (y > maxY) maxY = y
      }
    }
  }
  if (maxX < minX || maxY < minY) return null
  const rect = { x: minX, y: minY, width: maxX - minX + 1, height: maxY - minY + 1 }
  const out = document.createElement('canvas')
  out.width = rect.width
  out.height = rect.height
  const octx = out.getContext('2d')
  if (!octx) return null
  octx.drawImage(canvas, rect.x, rect.y, rect.width, rect.height, 0, 0, rect.width, rect.height)
  return { png: out.toDataURL('image/png'), rect }
}

/** Поворачивает или отражает растровый фрагмент (PNG) и возвращает новый data URL. */
function transformPatchPng(
  png: string,
  op: 'cw' | 'ccw' | 'flipH' | 'flipV',
  onDone: (nextPng: string) => void,
): void {
  const render = (img: HTMLImageElement) => {
    const w = img.naturalWidth
    const h = img.naturalHeight
    if (!w || !h) return
    const out = document.createElement('canvas')
    out.width = op === 'cw' || op === 'ccw' ? h : w
    out.height = op === 'cw' || op === 'ccw' ? w : h
    const ctx = out.getContext('2d')
    if (!ctx) return
    if (op === 'cw') {
      ctx.translate(out.width, 0)
      ctx.rotate(Math.PI / 2)
    } else if (op === 'ccw') {
      ctx.translate(0, out.height)
      ctx.rotate(-Math.PI / 2)
    } else if (op === 'flipH') {
      ctx.translate(out.width, 0)
      ctx.scale(-1, 1)
    } else {
      ctx.translate(0, out.height)
      ctx.scale(1, -1)
    }
    ctx.drawImage(img, 0, 0)
    onDone(out.toDataURL('image/png'))
  }
  const cached = getPatchImage(png)
  if (cached) {
    render(cached)
    return
  }
  const img = new Image()
  img.onload = () => render(img)
  img.src = png
}

function nextLayerName(layers: ImageLayer[]): string {
  const used = new Set(layers.map((item) => item.name))
  for (let i = 1; i < 1000; i += 1) {
    const candidate = `Слой ${i}`
    if (!used.has(candidate)) return candidate
  }
  return `Слой ${layers.length + 1}`
}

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
 * Просмотр и правка изображения: настоящие слои, область выделения,
 * свободная трансформация (Ctrl+T), заливки, кисть и надписи.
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
  const [tool, setTool] = useState<Tool>('view')
  const [selection, setSelection] = useState<Selection>(null)
  const [history, setHistory] = useState<ImageEdit[]>([])
  const [future, setFuture] = useState<ImageEdit[]>([])
  const [brushSize, setBrushSize] = useState(40)
  const [paintColor, setPaintColor] = useState(
    () => localStorage.getItem(COLOR_KEY) || '#000000',
  )

  const layers = layersOf(edit)
  const [activeLayerId, setActiveLayerId] = useState<string>('base')
  const activeLayer = layers.find((l) => l.id === activeLayerId) ?? layers[layers.length - 1] ?? DEFAULT_BASE_LAYER
  const currentLayerId = activeLayer.id
  const layerMap = useMemo(() => layerIndexMap(edit), [edit])
  const currentLayerIndex = layerMap.get(currentLayerId) ?? 0

  // Если активный слой исчез (после отмены/удаления), выбираем ближайший доступный.
  useEffect(() => {
    if (activeLayerId !== currentLayerId) setActiveLayerId(currentLayerId)
  }, [activeLayerId, currentLayerId])

  // Пунктирная область выделения и сеанс свободной трансформации (Ctrl+T).
  const [marquee, setMarquee] = useState<Rect | null>(null)
  const [transformSession, setTransformSession] = useState<EditorTransformState | null>(null)
  const clipboardRef = useRef<{ png: string; rect: Rect } | null>(null)
  const [liveStroke, setLiveStroke] = useState<Stroke | null>(null)
  const [renderTick, setRenderTick] = useState(0)
  const bumpRender = useCallback(() => setRenderTick((n) => n + 1), [])

  // Меню по правой кнопке над заливкой.
  const [menu, setMenu] = useState<{ index: number; x: number; y: number } | null>(null)

  // Надписи: какая выбрана и какая только что поставлена.
  const texts = edit.texts ?? []
  const [textSel, setTextSel] = useState<number | null>(null)
  const [freshText, setFreshText] = useState<number | null>(null)
  const [scale, setScale] = useState(1)
  const [, setViewport] = useState(0)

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
    setTool('view')
    setActiveLayerId('base')
    setSelection(null)
    setHistory([])
    setFuture([])
    autoIcoCropRef.current = null
    resetView()
    setShowAfter(false)
    setMenu(null)
    setMarquee(null)
    setTransformSession(null)
    setLiveStroke(null)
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

  useEffect(() => {
    const onResize = () => setViewport((value) => value + 1)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])

  useEffect(() => {
    if (tool !== 'text' && tool !== 'view') setTextSel(null)
  }, [tool])

  const focusText =
    textSel !== null && texts[textSel] && (texts[textSel].layerId ?? 'base') === currentLayerId
      ? textSel
      : null
  const focusBox =
    selection?.type === 'box' &&
    edit.boxes[selection.index] &&
    (edit.boxes[selection.index].layerId ?? 'base') === currentLayerId
      ? selection.index
      : null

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

  useEffect(() => {
    if (focusBox === null) setPaintColor((was) => localStorage.getItem(COLOR_KEY) || was)
  }, [focusBox])

  const zForBox = useCallback(
    (box: Rect, index: number) => globalZ(layerMap.get(box.layerId ?? 'base') ?? 0, box.z ?? index + 1),
    [layerMap],
  )
  const zForText = useCallback(
    (mark: ImageTextMark, index: number) =>
      globalZ(layerMap.get(mark.layerId ?? 'base') ?? 0, mark.z ?? index + 1),
    [layerMap],
  )

  const rasterInfo = useMemo(
    () =>
      buildRasterBands(edit, imageRef.current, natural.width, natural.height, paintColor, {
        liveStroke,
        onPatchLoad: bumpRender,
      }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [edit, natural.width, natural.height, paintColor, liveStroke, renderTick, bumpRender],
  )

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

  // Пипетка внутри настроек цвета видит итоговую картинку со всеми слоями.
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
      for (const layer of layersOf(edit)) {
        renderLayerToCanvas(ctx, layer, edit, img, w, h, paintColor, { includeVectors: true })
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
  }, [file.path, edit, paintColor, natural.width, natural.height, showAfter, renderTick, toImage])

  useEffect(() => {
    if (!preview) setShowAfter(false)
  }, [preview])

  useEffect(() => {
    const viewport = viewportRef.current
    if (!viewport) return

    const onWheel = (event: WheelEvent) => {
      if ((event.target as HTMLElement | null)?.closest('[data-layers-panel]')) return
      event.preventDefault()
      const box = viewport.getBoundingClientRect()
      const mx = event.clientX - (box.left + box.width / 2)
      const my = event.clientY - (box.top + box.height / 2)

      const { zoom: current, pan: offset } = viewRef.current
      let next = Math.min(ZOOM_MAX, Math.max(ZOOM_MIN, current * (event.deltaY < 0 ? 1.2 : 1 / 1.2)))
      if ((current < 1 && next > 1) || (current > 1 && next < 1)) next = 1
      if (next === current) return
      const ratio = next / current

      setZoom(next)
      setPan(
        next <= 1
          ? { x: 0, y: 0 }
          : { x: mx - ratio * (mx - offset.x), y: my - ratio * (my - offset.y) },
      )
    }

    viewport.addEventListener('wheel', onWheel, { passive: false })
    return () => viewport.removeEventListener('wheel', onWheel)
  }, [])

  useEffect(() => {
    const down = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (target && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable)) return
      if (event.code !== 'Space') return
      event.preventDefault()
      spaceRef.current = true
      setSpaceHeld(true)
    }
    const up = (event: KeyboardEvent) => {
      if (event.code !== 'Space') return
      spaceRef.current = false
      setSpaceHeld(false)
    }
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
    if (event.button === 0 && !spaceRef.current && event.target === viewportRef.current) {
      if (transformSession) {
        commitTransform()
        return
      }
      if (tool === 'select' && marquee) {
        setMarquee(null)
        return
      }
      if (tool === 'view') {
        setSelection(null)
        setTextSel(null)
      }
    }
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
    if (transformSession) return
    if (!history.length) return
    const previous = history[history.length - 1]
    setHistory(history.slice(0, -1))
    setFuture((current) => [...current.slice(-40), edit])
    onEditChange(previous)
    setSelection(null)
    setTextSel(null)
  }, [history, edit, transformSession, onEditChange])

  const redo = useCallback(() => {
    if (transformSession) return
    if (!future.length) return
    const next = future[future.length - 1]
    setFuture(future.slice(0, -1))
    setHistory((current) => [...current.slice(-40), edit])
    onEditChange(next)
    setSelection(null)
    setTextSel(null)
  }, [future, edit, transformSession, onEditChange])

  /** Запекает задетые заливки/надписи слоя в растр и вырезает прямоугольник `rect` на этом слое. */
  const bakeVectorOverlapAndErase = useCallback(
    (baseEdit: ImageEdit, layerId: string, rect: Rect): ImageEdit => {
      const w = natural.width
      const h = natural.height
      if (!w || !h) return baseEdit
      const addedOps: RasterOp[] = []
      const removedBoxes = new Set<number>()
      const removedTexts = new Set<number>()

      baseEdit.boxes.forEach((box, idx) => {
        if ((box.layerId ?? 'base') !== layerId) return
        const margin =
          Math.ceil(box.strokeOn ? box.stroke ?? 0 : 0) +
          Math.ceil(box.shadowOn ? Math.max(Math.abs(box.shadowX ?? 0), Math.abs(box.shadowY ?? 0)) + 2 * (box.shadowBlur ?? 0) : 0) +
          4
        if (!rectsOverlap(expandRect(box, margin), rect)) return
        const c = document.createElement('canvas')
        c.width = w
        c.height = h
        const cctx = c.getContext('2d')
        if (cctx) {
          drawBoxToCanvas(cctx, box)
          addedOps.push({
            kind: 'patch',
            png: c.toDataURL('image/png'),
            x: 0,
            y: 0,
            width: w,
            height: h,
            order: box.z ?? idx + 1,
          })
          removedBoxes.add(idx)
        }
      })

      ;(baseEdit.texts ?? []).forEach((mark, idx) => {
        if ((mark.layerId ?? 'base') !== layerId || !mark.text.trim()) return
        const v = fullMark(mark)
        const margin =
          Math.ceil(v.strokeOn ? v.stroke : 0) +
          Math.ceil(v.shadowOn ? Math.max(Math.abs(v.shadowX), Math.abs(v.shadowY)) + 2 * v.shadowBlur : 0) +
          Math.round(v.size * 0.5) +
          12
        if (!rectsOverlap(expandRect(estimateTextRect(mark), margin), rect)) return
        const c = document.createElement('canvas')
        c.width = w
        c.height = h
        const cctx = c.getContext('2d')
        if (cctx) {
          drawTextToCanvas(cctx, mark)
          addedOps.push({
            kind: 'patch',
            png: c.toDataURL('image/png'),
            x: 0,
            y: 0,
            width: w,
            height: h,
            order: mark.z ?? idx + 1,
          })
          removedTexts.add(idx)
        }
      })

      const eraseOrder = nextOrderInLayer(baseEdit, layerId)
      addedOps.push({ kind: 'eraseRect', rect, order: eraseOrder })

      const currentLayers = layersOf(baseEdit)
      const nextLayers = currentLayers.map((layer) =>
        layer.id === layerId
          ? { ...layer, rasterOps: [...(layer.rasterOps ?? []), ...addedOps] }
          : layer,
      )

      return {
        ...baseEdit,
        layers: nextLayers,
        boxes: baseEdit.boxes.filter((_, i) => !removedBoxes.has(i)),
        texts: (baseEdit.texts ?? []).filter((_, i) => !removedTexts.has(i)),
      }
    },
    [natural.width, natural.height],
  )

  /** Достаёт пиксели активного слоя внутри выделения `rect`. */
  const extractMarqueeCutout = useCallback(
    (baseEdit: ImageEdit, layerId: string, rect: Rect): { png: string; rect: Rect } | null => {
      const clamped = clampRectToCanvas(rect, natural.width, natural.height)
      if (!clamped) return null
      const targetLayer = layersOf(baseEdit).find((l) => l.id === layerId)
      if (!targetLayer) return null
      const full = document.createElement('canvas')
      full.width = natural.width
      full.height = natural.height
      const fctx = full.getContext('2d')
      if (!fctx) return null
      renderLayerToCanvas(fctx, targetLayer, baseEdit, imageRef.current, natural.width, natural.height, paintColor, {
        includeVectors: true,
      })

      const cut = document.createElement('canvas')
      cut.width = clamped.width
      cut.height = clamped.height
      const cctx = cut.getContext('2d')
      if (!cctx) return null
      cctx.drawImage(
        full,
        clamped.x,
        clamped.y,
        clamped.width,
        clamped.height,
        0,
        0,
        clamped.width,
        clamped.height,
      )
      if (!hasVisiblePixels(cut)) return null
      return { png: cut.toDataURL('image/png'), rect: clamped }
    },
    [natural.width, natural.height, paintColor],
  )

  const startTransform = useCallback(() => {
    if (transformSession || !natural.width || !natural.height) return

    const useMarquee = () => {
      if (!marquee) return
      const cutout = extractMarqueeCutout(edit, currentLayerId, marquee)
      if (!cutout) return
      const beforeEdit = edit
      const erased = bakeVectorOverlapAndErase(edit, currentLayerId, cutout.rect)
      const idx = layerIndexMap(erased).get(currentLayerId) ?? currentLayerIndex
      const z = globalZ(idx, 9997)
      onEditChange(erased)
      setSelection(null)
      setTextSel(null)
      setTransformSession({
        layerId: currentLayerId,
        png: cutout.png,
        rect: { ...cutout.rect },
        origin: { ...cutout.rect },
        z,
        beforeEdit,
        hadMarquee: true,
        beforeSelection: selection,
        beforeTextSel: textSel,
      })
    }

    const useBox = (boxIndex: number) => {
      const box = edit.boxes[boxIndex]
      if (!box) return
      const canvas = document.createElement('canvas')
      canvas.width = natural.width
      canvas.height = natural.height
      const cctx = canvas.getContext('2d')
      if (!cctx) return
      drawBoxToCanvas(cctx, box)
      const cutout = cropCanvasToOpaque(canvas)
      if (!cutout) return
      const beforeEdit = edit
      const order = box.z ?? boxIndex + 1
      const idx = layerIndexMap(edit).get(currentLayerId) ?? currentLayerIndex
      const z = globalZ(idx, order)
      const nextBoxes = edit.boxes.filter((_, i) => i !== boxIndex)
      onEditChange({ ...edit, boxes: nextBoxes })
      setSelection(null)
      setTextSel(null)
      setTransformSession({
        layerId: currentLayerId,
        png: cutout.png,
        rect: { ...cutout.rect },
        origin: { ...cutout.rect },
        z,
        order,
        beforeEdit,
        hadMarquee: false,
        beforeSelection: selection,
        beforeTextSel: textSel,
      })
    }

    const useText = (textIndex: number) => {
      const mark = texts[textIndex]
      if (!mark?.text.trim()) return
      const canvas = document.createElement('canvas')
      canvas.width = natural.width
      canvas.height = natural.height
      const cctx = canvas.getContext('2d')
      if (!cctx) return
      drawTextToCanvas(cctx, mark)
      const cutout = cropCanvasToOpaque(canvas)
      if (!cutout) return
      const beforeEdit = edit
      const order = mark.z ?? textIndex + 1
      const idx = layerIndexMap(edit).get(currentLayerId) ?? currentLayerIndex
      const z = globalZ(idx, order)
      const nextTexts = texts.filter((_, i) => i !== textIndex)
      onEditChange({ ...edit, texts: nextTexts })
      setSelection(null)
      setTextSel(null)
      setTransformSession({
        layerId: currentLayerId,
        png: cutout.png,
        rect: { ...cutout.rect },
        origin: { ...cutout.rect },
        z,
        order,
        beforeEdit,
        hadMarquee: false,
        beforeSelection: selection,
        beforeTextSel: textSel,
      })
    }

    if (tool === 'select' && marquee) useMarquee()
    else if (focusBox !== null) useBox(focusBox)
    else if (focusText !== null) useText(focusText)
    else if (marquee) useMarquee()
  }, [
    tool,
    marquee,
    focusBox,
    focusText,
    selection,
    textSel,
    texts,
    transformSession,
    natural.width,
    natural.height,
    edit,
    currentLayerId,
    currentLayerIndex,
    extractMarqueeCutout,
    bakeVectorOverlapAndErase,
    onEditChange,
  ])

  const rotateTransform90 = useCallback(() => {
    if (!transformSession) return
    const expectedPng = transformSession.png
    const op = edit.flipH ? 'ccw' : 'cw'
    transformPatchPng(expectedPng, op, (nextPng) => {
      setTransformSession((cur) => {
        if (!cur || cur.png !== expectedPng) return cur
        const cx = cur.rect.x + cur.rect.width / 2
        const cy = cur.rect.y + cur.rect.height / 2
        const nextW = cur.rect.height
        const nextH = cur.rect.width
        return {
          ...cur,
          png: nextPng,
          rect: {
            x: Math.round(cx - nextW / 2),
            y: Math.round(cy - nextH / 2),
            width: nextW,
            height: nextH,
          },
          origin: {
            ...cur.origin,
            width: cur.origin.height,
            height: cur.origin.width,
          },
        }
      })
    })
  }, [transformSession, edit.flipH])

  const flipTransformH = useCallback(() => {
    if (!transformSession) return
    const expectedPng = transformSession.png
    const op = orient.rotate === 90 || orient.rotate === 270 ? 'flipV' : 'flipH'
    transformPatchPng(expectedPng, op, (nextPng) => {
      setTransformSession((cur) =>
        cur && cur.png === expectedPng ? { ...cur, png: nextPng, flipped: !cur.flipped } : cur,
      )
    })
  }, [transformSession, orient.rotate])

  const commitTransform = useCallback(() => {
    if (!transformSession) return
    const ts = transformSession
    const order = ts.order ?? nextOrderInLayer(edit, ts.layerId)
    const nextLayers = layersOf(edit).map((layer) =>
      layer.id === ts.layerId
        ? {
            ...layer,
            rasterOps: [
              ...(layer.rasterOps ?? []),
              {
                kind: 'patch' as const,
                png: ts.png,
                x: ts.rect.x,
                y: ts.rect.y,
                width: ts.rect.width,
                height: ts.rect.height,
                order,
              },
            ],
          }
        : layer,
    )
    setHistory((current) => [...current.slice(-40), ts.beforeEdit])
    setFuture([])
    onEditChange({ ...edit, layers: nextLayers })
    setTransformSession(null)
    setMarquee(ts.hadMarquee ? clampRectToCanvas(ts.rect, natural.width, natural.height) : null)
  }, [transformSession, edit, natural.width, natural.height, onEditChange])

  const cancelTransform = useCallback(() => {
    if (!transformSession) return
    onEditChange(transformSession.beforeEdit)
    if (transformSession.beforeSelection !== undefined) setSelection(transformSession.beforeSelection)
    if (transformSession.beforeTextSel !== undefined) setTextSel(transformSession.beforeTextSel)
    setTransformSession(null)
  }, [transformSession, onEditChange])

  const eraseMarquee = useCallback(() => {
    if (!marquee) return
    commit()
    onEditChange(bakeVectorOverlapAndErase(edit, currentLayerId, marquee))
    setSelection((was) => (was?.type === 'box' ? null : was))
    setTextSel(null)
  }, [marquee, commit, bakeVectorOverlapAndErase, edit, currentLayerId, onEditChange])

  /** Убирает выбранный объект или вырезает область выделения. */
  const removeSelected = useCallback(() => {
    if (transformSession) {
      setHistory((current) => [...current.slice(-40), transformSession.beforeEdit])
      setFuture([])
      setTransformSession(null)
      setMarquee(null)
      return
    }
    if (focusText !== null) {
      commit()
      onEditChange({ ...edit, texts: texts.filter((_, i) => i !== focusText) })
      setTextSel(null)
      return
    }
    if (selection) {
      commit()
      if (selection.type === 'crop') onEditChange({ ...edit, crop: null })
      else onEditChange({ ...edit, boxes: edit.boxes.filter((_, i) => i !== selection.index) })
      setSelection(null)
      return
    }
    if (marquee) {
      eraseMarquee()
    }
  }, [transformSession, focusText, selection, marquee, edit, texts, onEditChange, commit, eraseMarquee])

  /** Красит выбранную заливку, не трогая остальные. */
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

  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (target && (/^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName) || target.isContentEditable)) return

      const ctrl = event.ctrlKey || event.metaKey
      const key = event.key?.toLowerCase() ?? ''
      const isZ = event.code === 'KeyZ' || key === 'z'
      const isY = event.code === 'KeyY' || key === 'y'
      const isA = event.code === 'KeyA' || key === 'a'
      const isT = event.code === 'KeyT' || key === 't'
      const isD = event.code === 'KeyD' || key === 'd'
      const isC = event.code === 'KeyC' || key === 'c'
      const isX = event.code === 'KeyX' || key === 'x'
      const isV = event.code === 'KeyV' || key === 'v'

      if (transformSession) {
        if (event.key === 'Enter') {
          event.preventDefault()
          commitTransform()
          return
        }
        if (event.key === 'Escape') {
          event.preventDefault()
          cancelTransform()
          return
        }
        if (event.key === 'Delete' || event.key === 'Backspace') {
          event.preventDefault()
          removeSelected()
          return
        }
      }

      if (ctrl && isT) {
        event.preventDefault()
        if (!transformSession && (marquee || focusBox !== null || focusText !== null)) startTransform()
      } else if (ctrl && isD) {
        event.preventDefault()
        setMarquee(null)
      } else if (ctrl && isA) {
        if (!natural.width) return
        event.preventDefault()
        setMarquee({ x: 0, y: 0, width: natural.width, height: natural.height })
      } else if (ctrl && isC) {
        if (marquee && !window.getSelection()?.toString()) {
          const cutout = extractMarqueeCutout(edit, currentLayerId, marquee)
          if (cutout) {
            clipboardRef.current = cutout
            event.preventDefault()
          }
        }
      } else if (ctrl && isX) {
        if (marquee) {
          const cutout = extractMarqueeCutout(edit, currentLayerId, marquee)
          if (cutout) clipboardRef.current = cutout
          eraseMarquee()
          event.preventDefault()
        }
      } else if (ctrl && isV) {
        if (clipboardRef.current) {
          event.preventDefault()
          const clip = clipboardRef.current
          const x = Math.max(0, Math.min(Math.max(0, natural.width - clip.rect.width), clip.rect.x))
          const y = Math.max(0, Math.min(Math.max(0, natural.height - clip.rect.height), clip.rect.y))
          const rect = { x, y, width: clip.rect.width, height: clip.rect.height }
          const z = globalZ(currentLayerIndex, 9997)
          setSelection(null)
          setTextSel(null)
          setTransformSession({
            layerId: currentLayerId,
            png: clip.png,
            rect,
            origin: { ...rect },
            z,
            beforeEdit: edit,
          })
        }
      } else if (ctrl && ((isZ && event.shiftKey) || isY)) {
        event.preventDefault()
        redo()
      } else if (ctrl && isZ) {
        event.preventDefault()
        undo()
      } else if (event.key === 'Delete' || event.key === 'Backspace') {
        if (focusText !== null || selection || marquee) {
          event.preventDefault()
          removeSelected()
        }
      } else if (event.key === 'Escape') {
        setSelection(null)
        setTextSel(null)
        setMarquee(null)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [
    undo,
    redo,
    removeSelected,
    startTransform,
    commitTransform,
    cancelTransform,
    eraseMarquee,
    extractMarqueeCutout,
    edit,
    currentLayerId,
    currentLayerIndex,
    selection,
    focusBox,
    focusText,
    tool,
    marquee,
    transformSession,
    natural.width,
    natural.height,
  ])

  const handleReorderLayers = useCallback(
    (fromDisplay: number, toDisplay: number) => {
      if (transformSession) return
      const currentLayers = layersOf(edit)
      const from = currentLayers.length - 1 - fromDisplay
      const to = currentLayers.length - 1 - toDisplay
      if (from < 0 || to < 0 || from >= currentLayers.length || to >= currentLayers.length || from === to) {
        return
      }
      commit()
      const nextLayers = [...currentLayers]
      const [moved] = nextLayers.splice(from, 1)
      nextLayers.splice(to, 0, moved)
      onEditChange({ ...edit, layers: nextLayers })
    },
    [edit, transformSession, commit, onEditChange],
  )

  const handleSelectLayer = useCallback(
    (layerId: string) => {
      if (transformSession) return
      setActiveLayerId(layerId)
      if (selection?.type === 'box' && (edit.boxes[selection.index]?.layerId ?? 'base') !== layerId) {
        setSelection(null)
      }
      if (textSel !== null && (texts[textSel]?.layerId ?? 'base') !== layerId) {
        setTextSel(null)
      }
    },
    [edit.boxes, texts, selection, textSel, transformSession],
  )

  const handleRemoveLayer = useCallback(
    (layerId: string) => {
      if (transformSession) return
      const currentLayers = layersOf(edit)
      if (currentLayers.length <= 1) return
      const idx = currentLayers.findIndex((item) => item.id === layerId)
      if (idx < 0) return
      commit()
      const nextLayers = currentLayers.filter((item) => item.id !== layerId)
      onEditChange({
        ...edit,
        layers: nextLayers,
        boxes: edit.boxes.filter((box) => (box.layerId ?? 'base') !== layerId),
        texts: texts.filter((mark) => (mark.layerId ?? 'base') !== layerId),
        strokes: edit.strokes.filter((stroke) => (stroke.layerId ?? 'base') !== layerId),
      })
      if (currentLayerId === layerId) {
        const fallback = nextLayers[Math.min(idx, nextLayers.length - 1)]
        if (fallback) setActiveLayerId(fallback.id)
      }
      setSelection(null)
      setTextSel(null)
    },
    [edit, texts, currentLayerId, transformSession, commit, onEditChange],
  )

  const handleAddLayer = useCallback(() => {
    if (transformSession) return
    const currentLayers = layersOf(edit)
    const newLayer: ImageLayer = {
      id: `layer-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      kind: 'layer',
      name: nextLayerName(currentLayers),
    }
    commit()
    onEditChange({
      ...edit,
      layers: [...currentLayers, newLayer],
    })
    setActiveLayerId(newLayer.id)
    setSelection(null)
    setTextSel(null)
  }, [edit, transformSession, commit, onEditChange])

  const hasLayerRasterEdits = layers.some((l) => (l.rasterOps?.length ?? 0) > 0) || layers[0]?.kind !== 'base'
  const hasEdits =
    Boolean(edit.crop) ||
    edit.boxes.length > 0 ||
    edit.strokes.length > 0 ||
    texts.length > 0 ||
    hasLayerRasterEdits ||
    Boolean(edit.rotate) ||
    Boolean(edit.flipH)
  const canRemove = focusText !== null || Boolean(selection) || Boolean(marquee) || Boolean(transformSession)

  const pickTool = (value: Tool) => {
    if (transformSession) commitTransform()
    setTool(value)
    setSelection(null)
    if (value !== 'text') setTextSel(null)
  }

  const fitHeight = 'calc(100vh - 330px)'
  const fitWidth = stageWidth ? `${Math.max(80, stageWidth - 32)}px` : '100%'

  return (
    <div className="relative flex h-full min-h-0 flex-col">
      <div
        ref={viewportRef}
        className={`stage relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4 pt-9 ${noStraySelection.className} ${
          panning ? 'cursor-grabbing' : spaceHeld ? 'cursor-grab' : ''
        }`}
        onMouseDownCapture={noStraySelection.onMouseDownCapture}
        onDragStart={noStraySelection.onDragStart}
        onPointerDown={startPan}
        onAuxClick={(event) => event.preventDefault()}
        onDoubleClick={() => {
          if (tool === 'view' || spaceRef.current) resetView()
        }}
      >
        <div
          ref={wrapperRef}
          className="relative"
          style={{
            ...(rasterInfo.replaceBase || showAfter ? STAGE_CHECKER : {}),
            transform: `translate(${pan.x}px, ${pan.y}px) scale(${zoom}) ${orientTransform(orient)}`,
            '--z': zoom,
          } as React.CSSProperties}
        >
          <img
            key={file.path}
            ref={imageRef}
            src={mediaUrl(file.path)}
            alt={file.name}
            onLoad={bumpRender}
            className={`block select-none object-contain ${
              (showAfter && preview) || (!showAfter && rasterInfo.replaceBase) ? 'opacity-0' : ''
            }`}
            draggable={false}
            style={{
              maxWidth: turned ? fitHeight : '100%',
              maxHeight: turned ? fitWidth : fitHeight,
            }}
          />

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
                rasterBands={rasterInfo.bands}
                activeLayerId={currentLayerId}
                zForBox={zForBox}
                brushSize={brushSize}
                paintColor={paintColor}
                onBoxesChange={(boxes) => {
                  const order = nextOrderInLayer(edit, currentLayerId)
                  const placed =
                    boxes.length > edit.boxes.length
                      ? boxes.map((box, i) =>
                          i >= edit.boxes.length && box.z === undefined
                            ? { ...box, layerId: box.layerId ?? currentLayerId, z: order }
                            : box,
                        )
                      : boxes
                  onEditChange({ ...edit, boxes: placed })
                }}
                onCropChange={(crop) => onEditChange({ ...edit, crop })}
                onStrokesChange={(nextStrokes) => {
                  const baseOrder = nextOrderInLayer(edit, currentLayerId)
                  const withMeta = nextStrokes.map((stroke, i) =>
                    i >= edit.strokes.length
                      ? {
                          ...stroke,
                          layerId: stroke.layerId ?? currentLayerId,
                          order: stroke.order ?? baseOrder + (i - edit.strokes.length),
                        }
                      : stroke,
                  )
                  const activeIsPurePaint =
                    activeLayer.kind !== 'base' &&
                    !(activeLayer.rasterOps ?? []).some((op) => op.kind === 'patch')
                  let finalStrokes = withMeta
                  if (activeIsPurePaint) {
                    const layerStrokes = pruneErasedStrokes(
                      withMeta.filter((s) => (s.layerId ?? 'base') === currentLayerId),
                      natural.width,
                      natural.height,
                    )
                    const otherStrokes = withMeta.filter((s) => (s.layerId ?? 'base') !== currentLayerId)
                    finalStrokes = [...otherStrokes, ...layerStrokes]
                  }
                  onEditChange({ ...edit, strokes: finalStrokes })
                }}
                onLiveStrokeChange={setLiveStroke}
                onCommit={commit}
                onBoxMenu={(index, x, y) => {
                  setTextSel(null)
                  setMenu({ index, x, y })
                }}
                marquee={marquee}
                onMarqueeChange={setMarquee}
                transformSession={
                  transformSession
                    ? {
                        png: transformSession.png,
                        rect: transformSession.rect,
                        origin: transformSession.origin,
                        z: transformSession.z,
                      }
                    : null
                }
                onTransformChange={(rect) =>
                  setTransformSession((cur) => (cur ? { ...cur, rect } : null))
                }
                onTransformCommit={commitTransform}
                onClearAll={() => {
                  setTextSel(null)
                }}
                squareCrop={squareCrop}
                orient={orient}
              />
              <ImageTexts
                texts={texts}
                natural={natural}
                scale={scale}
                zoom={zoom}
                canCreate={tool === 'text' && !transformSession}
                canInteract={(tool === 'text' || tool === 'view') && !transformSession}
                selected={textSel}
                activeLayerId={currentLayerId}
                zFor={zForText}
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
                      {
                        ...readTextStyle(),
                        x: Math.round(x),
                        y: Math.round(y),
                        text: 'Текст',
                        layerId: currentLayerId,
                        z: nextOrderInLayer(edit, currentLayerId),
                      },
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
            layers={layers}
            activeLayerId={currentLayerId}
            edit={edit}
            baseImg={imageRef.current}
            natural={natural}
            paintColor={paintColor}
            renderTick={renderTick}
            onPatchLoad={bumpRender}
            onSelect={handleSelectLayer}
            onAddLayer={handleAddLayer}
            onReorder={handleReorderLayers}
            onRemove={handleRemoveLayer}
          />
        )}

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
                {item.label}
                <span className="ml-1.5 font-mono tabular-nums">{humanSize(item.size)}</span>
              </button>
            ))}
          </div>
        )}
      </div>

      {/* Нижняя панель инструментов */}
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
                      onChange={applyColor}
                      className="flex h-7 w-7 shrink-0 items-center justify-center rounded-md transition-colors hover:bg-surface-3"
                    />
                  )}
                  <span className="h-4 w-px bg-line-soft" />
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
            title={
              transformSession
                ? 'Повернуть выделенную область на 90° по часовой стрелке'
                : 'Повернуть на 90° по часовой стрелке'
            }
            onClick={() => {
              if (transformSession) {
                rotateTransform90()
                return
              }
              commit()
              onEditChange({ ...edit, rotate: (((edit.rotate ?? 0) + 90) % 360) as Orient['rotate'] })
            }}
          >
            <RotateCwSquare size={14} />
          </ToolButton>
          <ToolButton
            active={transformSession ? Boolean(transformSession.flipped) : Boolean(edit.flipH)}
            title={
              transformSession
                ? 'Отразить выделенную область по горизонтали'
                : 'Отразить по горизонтали'
            }
            onClick={() => {
              if (transformSession) {
                flipTransformH()
                return
              }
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
            title={
              marquee && !selection && focusText === null
                ? 'Вырезать выделенную область с активного слоя (Delete)'
                : 'Удалить выбранное (Delete)'
            }
            onClick={removeSelected}
          >
            <Trash2 size={14} />
          </ToolButton>
          <ToolButton
            danger
            disabled={!hasEdits}
            title="Убрать все правки картинки: слои, заливки, кисть, надписи, обрезку и поворот"
            onClick={() => {
              commit()
              onEditChange(emptyImageEdit)
              setActiveLayerId('base')
              setSelection(null)
              setTextSel(null)
              setMarquee(null)
              setTransformSession(null)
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
      const target = event.target as HTMLElement
      if (!target.closest('[data-box-menu]') && !target.closest('[data-color-popover]')) onClose()
    }
    const escape = (event: KeyboardEvent) => event.key === 'Escape' && onClose()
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
