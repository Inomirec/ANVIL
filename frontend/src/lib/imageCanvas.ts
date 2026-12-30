import { drawStrokes } from './paint'
import type { ImageLayer, RasterOp, Rect, Stroke } from './types'
import type { ImageEdit } from '../components/ImageEditorTop'
import { fullMark, type ImageTextMark } from '../components/ImageTexts'

export const DEFAULT_BASE_LAYER: ImageLayer = { id: 'base', kind: 'base', name: 'Слой 1' }

export function nextLayerName(layers: ImageLayer[]): string {
  const used = new Set(layers.map((item) => item.name))
  for (let i = 1; i < 1000; i += 1) {
    const candidate = `Слой ${i}`
    if (!used.has(candidate)) return candidate
  }
  return `Слой ${layers.length + 1}`
}

export interface RasterBand {
  key: string
  layerId: string
  z: number
  canvas: HTMLCanvasElement
}

const patchCache = new Map<string, HTMLImageElement>()
const patchListeners = new Map<string, Set<() => void>>()

/** Загружает и кэширует картинку растрового фрагмента по data URL. */
export function getPatchImage(png: string, onLoad?: () => void): HTMLImageElement | null {
  const cached = patchCache.get(png)
  if (cached) {
    if (cached.complete && cached.naturalWidth > 0) return cached
    if (onLoad) {
      let set = patchListeners.get(png)
      if (!set) {
        set = new Set()
        patchListeners.set(png, set)
      }
      set.add(onLoad)
    }
    return null
  }
  const img = new Image()
  if (onLoad) {
    const set = new Set<() => void>([onLoad])
    patchListeners.set(png, set)
  }
  img.onload = () => {
    const listeners = patchListeners.get(png)
    patchListeners.delete(png)
    listeners?.forEach((fn) => fn())
  }
  img.onerror = () => {
    patchListeners.delete(png)
  }
  patchCache.set(png, img)
  img.src = png
  return img.complete && img.naturalWidth > 0 ? img : null
}

/** Список слоёв снизу вверх (первый — нижний, последний — верхний). */
export function layersOf(edit: Pick<ImageEdit, 'layers'>): ImageLayer[] {
  return edit.layers && edit.layers.length > 0 ? edit.layers : [DEFAULT_BASE_LAYER]
}

export function layerIndexMap(edit: Pick<ImageEdit, 'layers'>): Map<string, number> {
  const map = new Map<string, number>()
  layersOf(edit).forEach((layer, index) => {
    map.set(layer.id, index)
  })
  return map
}

/** Единый z-индекс элемента на всей картинке с учётом его слоя и порядка внутри слоя. */
export function globalZ(layerIndex: number, order: number): number {
  const safeLayer = Math.max(0, layerIndex)
  const safeOrder = Math.max(0, Math.min(9999, Math.round(order)))
  return (safeLayer + 1) * 10000 + safeOrder
}

/** Следующий порядковый номер нового элемента внутри указанного слоя. */
export function nextOrderInLayer(edit: ImageEdit, layerId: string): number {
  let maxOrder = 0
  const layer = layersOf(edit).find((item) => item.id === layerId)
  if (layer?.rasterOps) {
    for (const op of layer.rasterOps) maxOrder = Math.max(maxOrder, op.order)
  }
  for (const stroke of edit.strokes) {
    if ((stroke.layerId ?? 'base') === layerId) {
      maxOrder = Math.max(maxOrder, stroke.order ?? 1)
    }
  }
  edit.boxes.forEach((box, idx) => {
    if ((box.layerId ?? 'base') === layerId) {
      maxOrder = Math.max(maxOrder, box.z ?? idx + 1)
    }
  })
  ;(edit.texts ?? []).forEach((mark, idx) => {
    if ((mark.layerId ?? 'base') === layerId) {
      maxOrder = Math.max(maxOrder, mark.z ?? idx + 1)
    }
  })
  return maxOrder + 1
}

export function rectsOverlap(a: Rect, b: Rect): boolean {
  return a.x < b.x + b.width && a.x + a.width > b.x && a.y < b.y + b.height && a.y + a.height > b.y
}

export function estimateTextRect(raw: ImageTextMark): Rect {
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

export function hexAlpha(hex: string, alpha: number): string {
  const clean = hex.replace('#', '')
  const r = parseInt(clean.slice(0, 2), 16) || 0
  const g = parseInt(clean.slice(2, 4), 16) || 0
  const b = parseInt(clean.slice(4, 6), 16) || 0
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

export function fillRoundedRect(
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

function resetShadow(ctx: CanvasRenderingContext2D): void {
  ctx.shadowColor = 'transparent'
  ctx.shadowBlur = 0
  ctx.shadowOffsetX = 0
  ctx.shadowOffsetY = 0
}

export function drawBoxToCanvas(ctx: CanvasRenderingContext2D, box: Rect): void {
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
    resetShadow(ctx)
  } else {
    applyBoxShadow()
  }
  fillRoundedRect(ctx, box.x, box.y, box.width, box.height, r, box.color ?? '#000000')
  resetShadow(ctx)
}

export function drawTextToCanvas(ctx: CanvasRenderingContext2D, mark: ImageTextMark): void {
  const v = fullMark(mark)
  if (!v.text.trim()) return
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
  const leftX = v.x - wide / 2
  if (v.box) {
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

  const align = v.align ?? 'center'
  const drawX = align === 'left' ? leftX : align === 'right' ? leftX + wide : v.x
  ctx.textAlign = align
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
      ctx.strokeText(lines[i], drawX, topY + baseline + i * line)
    }
    resetShadow(ctx)
  }
  ctx.fillStyle = v.color
  for (let i = 0; i < lines.length; i += 1) {
    ctx.fillText(lines[i], drawX, topY + baseline + i * line)
  }
  resetShadow(ctx)
}

type LayerDrawEntry =
  | { order: number; tie: number; kind: 'base' }
  | { order: number; tie: number; kind: 'rasterOp'; op: RasterOp }
  | { order: number; tie: number; kind: 'stroke'; stroke: Stroke }
  | { order: number; tie: number; kind: 'box'; box: Rect }
  | { order: number; tie: number; kind: 'text'; mark: ImageTextMark }

function collectLayerEntries(
  layer: ImageLayer,
  edit: ImageEdit,
  options: { includeBase?: boolean; includeVectors?: boolean; liveStroke?: Stroke | null },
): LayerDrawEntry[] {
  const entries: LayerDrawEntry[] = []
  if (options.includeBase && layer.kind === 'base') {
    entries.push({ order: 0, tie: 0, kind: 'base' })
  }
  ;(layer.rasterOps ?? []).forEach((op, idx) => {
    entries.push({ order: op.order, tie: 100 + idx, kind: 'rasterOp', op })
  })
  edit.strokes.forEach((stroke, idx) => {
    if ((stroke.layerId ?? 'base') === layer.id) {
      entries.push({ order: stroke.order ?? idx + 1, tie: 1000 + idx, kind: 'stroke', stroke })
    }
  })
  if (options.liveStroke && (options.liveStroke.layerId ?? 'base') === layer.id) {
    entries.push({ order: 9998, tie: 9999, kind: 'stroke', stroke: options.liveStroke })
  }
  if (options.includeVectors) {
    edit.boxes.forEach((box, idx) => {
      if ((box.layerId ?? 'base') === layer.id) {
        entries.push({ order: box.z ?? idx + 1, tie: 2000 + idx, kind: 'box', box })
      }
    })
    ;(edit.texts ?? []).forEach((mark, idx) => {
      if ((mark.layerId ?? 'base') === layer.id) {
        entries.push({ order: mark.z ?? idx + 1, tie: 3000 + idx, kind: 'text', mark })
      }
    })
  }
  entries.sort((a, b) => a.order - b.order || a.tie - b.tie)
  return entries
}

function drawEntry(
  ctx: CanvasRenderingContext2D,
  entry: LayerDrawEntry,
  baseImg: HTMLImageElement | null,
  width: number,
  height: number,
  defaultColor: string,
  onPatchLoad?: () => void,
): void {
  if (entry.kind === 'base') {
    if (baseImg && baseImg.complete && baseImg.naturalWidth > 0) {
      ctx.drawImage(baseImg, 0, 0, width, height)
    }
    return
  }
  if (entry.kind === 'rasterOp') {
    const op = entry.op
    if (op.kind === 'eraseRect') {
      ctx.clearRect(op.rect.x, op.rect.y, op.rect.width, op.rect.height)
    } else {
      const img = getPatchImage(op.png, onPatchLoad)
      if (img) ctx.drawImage(img, op.x, op.y, op.width, op.height)
    }
    return
  }
  if (entry.kind === 'stroke') {
    drawStrokes(ctx, [entry.stroke], defaultColor)
    return
  }
  if (entry.kind === 'box') {
    drawBoxToCanvas(ctx, entry.box)
    return
  }
  drawTextToCanvas(ctx, entry.mark)
}

/** Отрисовывает один конкретный слой целиком (растр + векторы) на переданный холст. */
export function renderLayerToCanvas(
  ctx: CanvasRenderingContext2D,
  layer: ImageLayer,
  edit: ImageEdit,
  baseImg: HTMLImageElement | null,
  width: number,
  height: number,
  defaultColor: string,
  options: { includeVectors?: boolean; liveStroke?: Stroke | null; onPatchLoad?: () => void } = {},
): void {
  if (!width || !height) return
  const entries = collectLayerEntries(layer, edit, {
    includeBase: true,
    includeVectors: options.includeVectors ?? true,
    liveStroke: options.liveStroke,
  })
  for (const entry of entries) {
    drawEntry(ctx, entry, baseImg, width, height, defaultColor, options.onPatchLoad)
  }
}

/** Проверяет, есть ли на холсте хоть одна непрозрачная точка. */
export function hasVisiblePixels(canvas: HTMLCanvasElement): boolean {
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx || !canvas.width || !canvas.height) return false
  const data = ctx.getImageData(0, 0, canvas.width, canvas.height).data
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] > 4) return true
  }
  return false
}

/**
 * Разбивает растровую часть каждого слоя на полосы между заливками и надписями,
 * чтобы порядок наложения на экране и на сервере совпадал идеально.
 */
export function buildRasterBands(
  edit: ImageEdit,
  baseImg: HTMLImageElement | null,
  width: number,
  height: number,
  defaultColor: string,
  options: { liveStroke?: Stroke | null; onPatchLoad?: () => void } = {},
): { replaceBase: boolean; bands: RasterBand[] } {
  const layers = layersOf(edit)
  const baseIdx = layers.findIndex((layer) => layer.kind === 'base')
  const baseLayer = baseIdx >= 0 ? layers[baseIdx] : null
  const liveStroke = options.liveStroke ?? null

  const baseHasCutOrErase = Boolean(
    baseLayer &&
      ((baseLayer.rasterOps ?? []).length > 0 ||
        edit.strokes.some((s) => (s.layerId ?? 'base') === baseLayer.id && s.erase) ||
        (liveStroke && (liveStroke.layerId ?? 'base') === baseLayer.id && liveStroke.erase)),
  )
  const replaceBase = baseIdx !== 0 || baseHasCutOrErase

  if (!width || !height) return { replaceBase, bands: [] }

  const bands: RasterBand[] = []
  layers.forEach((layer, layerIndex) => {
    const rasterEntries = collectLayerEntries(layer, edit, {
      includeBase: replaceBase && layer.kind === 'base',
      includeVectors: false,
      liveStroke,
    })
    if (!rasterEntries.length) return

    const hasContentBeforeEnd = rasterEntries.some(
      (item) =>
        item.kind === 'base' ||
        (item.kind === 'rasterOp' && item.op.kind === 'patch') ||
        (item.kind === 'stroke' && !item.stroke.erase),
    )
    if (!hasContentBeforeEnd) return

    // Порядки векторных элементов на этом же слое делят растр на полосы «до/после».
    const splits = new Set<number>()
    edit.boxes.forEach((box, idx) => {
      if ((box.layerId ?? 'base') === layer.id) splits.add(box.z ?? idx + 1)
    })
    ;(edit.texts ?? []).forEach((mark, idx) => {
      if ((mark.layerId ?? 'base') === layer.id) splits.add(mark.z ?? idx + 1)
    })
    const cuts = [...splits].sort((a, b) => a - b)

    const intervals: { items: LayerDrawEntry[]; maxCut: number }[] = []
    let cursor = -Infinity
    for (const cut of cuts) {
      const slice = rasterEntries.filter((e) => e.order > cursor && e.order <= cut)
      if (slice.length) intervals.push({ items: slice, maxCut: cut })
      cursor = cut
    }
    const tail = rasterEntries.filter((e) => e.order > cursor)
    if (tail.length) intervals.push({ items: tail, maxCut: Infinity })

    const erasers = rasterEntries.filter(
      (e) =>
        (e.kind === 'rasterOp' && e.op.kind === 'eraseRect') ||
        (e.kind === 'stroke' && e.stroke.erase),
    )

    intervals.forEach((interval, bandIdx) => {
      const hasAdditive = interval.items.some(
        (item) =>
          item.kind === 'base' ||
          (item.kind === 'rasterOp' && item.op.kind === 'patch') ||
          (item.kind === 'stroke' && !item.stroke.erase),
      )
      if (!hasAdditive) return

      const bandMaxOrder = interval.items.reduce((acc, item) => Math.max(acc, item.order), 0)
      const laterErasers = erasers.filter((e) => e.order > bandMaxOrder)

      const canvas = document.createElement('canvas')
      canvas.width = width
      canvas.height = height
      const ctx = canvas.getContext('2d')
      if (!ctx) return

      for (const item of interval.items) {
        drawEntry(ctx, item, baseImg, width, height, defaultColor, options.onPatchLoad)
      }
      for (const eraser of laterErasers) {
        drawEntry(ctx, eraser, baseImg, width, height, defaultColor, options.onPatchLoad)
      }

      const zOrder =
        bandMaxOrder === 9998
          ? 9998
          : interval.maxCut < Infinity
            ? Math.min(bandMaxOrder, interval.maxCut - 1)
            : bandMaxOrder
      bands.push({
        key: `${layer.id}-${bandIdx}`,
        layerId: layer.id,
        z: globalZ(layerIndex, Math.max(0, zOrder)),
        canvas,
      })
    })
  })

  bands.sort((a, b) => a.z - b.z)
  return { replaceBase, bands }
}

/**
 * Объединяет выбранный слой с лежащим под ним слоем.
 * Если верхний слой не содержит ластика/вырезания и не является фоном,
 * элементы переносятся без растрирования (надписи и заливки остаются редактируемыми).
 */
export function mergeLayerDown(
  edit: ImageEdit,
  activeLayerId: string,
  baseImg: HTMLImageElement | null,
  width: number,
  height: number,
  defaultColor: string,
): { edit: ImageEdit; nextActiveLayerId: string } | null {
  const layers = layersOf(edit)
  const idx = layers.findIndex((layer) => layer.id === activeLayerId)
  if (idx <= 0) return null

  const upper = layers[idx]
  const lower = layers[idx - 1]
  const upperHasEraser =
    (upper.rasterOps ?? []).some((op) => op.kind === 'eraseRect') ||
    edit.strokes.some((s) => (s.layerId ?? 'base') === upper.id && s.erase)
  const needsRaster = upper.kind === 'base' || upperHasEraser

  if (!needsRaster) {
    const offset = nextOrderInLayer(edit, lower.id)
    const movedOps = (upper.rasterOps ?? []).map((op) => ({
      ...op,
      order: op.order + offset,
    }))
    const nextLayers = layers
      .filter((layer) => layer.id !== upper.id)
      .map((layer) =>
        layer.id === lower.id
          ? { ...layer, rasterOps: [...(layer.rasterOps ?? []), ...movedOps] }
          : layer,
      )
    const nextBoxes = edit.boxes.map((box, i) =>
      (box.layerId ?? 'base') === upper.id
        ? { ...box, layerId: lower.id, z: (box.z ?? i + 1) + offset }
        : box,
    )
    const nextTexts = (edit.texts ?? []).map((mark, i) =>
      (mark.layerId ?? 'base') === upper.id
        ? { ...mark, layerId: lower.id, z: (mark.z ?? i + 1) + offset }
        : mark,
    )
    const nextStrokes = edit.strokes.map((stroke, i) =>
      (stroke.layerId ?? 'base') === upper.id
        ? { ...stroke, layerId: lower.id, order: (stroke.order ?? i + 1) + offset }
        : stroke,
    )
    return {
      edit: {
        ...edit,
        layers: nextLayers,
        boxes: nextBoxes,
        texts: nextTexts,
        strokes: nextStrokes,
      },
      nextActiveLayerId: lower.id,
    }
  }

  if (!width || !height) return null
  if ((lower.kind === 'base' || upper.kind === 'base') && (!baseImg || !baseImg.complete || !baseImg.naturalWidth)) {
    return null
  }

  const lowerCanvas = document.createElement('canvas')
  lowerCanvas.width = width
  lowerCanvas.height = height
  const lctx = lowerCanvas.getContext('2d')
  const upperCanvas = document.createElement('canvas')
  upperCanvas.width = width
  upperCanvas.height = height
  const uctx = upperCanvas.getContext('2d')
  if (!lctx || !uctx) return null

  renderLayerToCanvas(lctx, lower, edit, baseImg, width, height, defaultColor, { includeVectors: true })
  renderLayerToCanvas(uctx, upper, edit, baseImg, width, height, defaultColor, { includeVectors: true })
  lctx.drawImage(upperCanvas, 0, 0)

  const mergedLayer: ImageLayer = {
    id: lower.id,
    kind: 'layer',
    name: lower.name,
    rasterOps: [
      {
        kind: 'patch',
        png: lowerCanvas.toDataURL('image/png'),
        x: 0,
        y: 0,
        width,
        height,
        order: 1,
      },
    ],
  }

  const dropIds = new Set([lower.id, upper.id])
  const nextLayers = layers
    .filter((layer) => layer.id !== upper.id)
    .map((layer) => (layer.id === lower.id ? mergedLayer : layer))

  return {
    edit: {
      ...edit,
      layers: nextLayers,
      boxes: edit.boxes.filter((box) => !dropIds.has(box.layerId ?? 'base')),
      texts: (edit.texts ?? []).filter((mark) => !dropIds.has(mark.layerId ?? 'base')),
      strokes: edit.strokes.filter((stroke) => !dropIds.has(stroke.layerId ?? 'base')),
    },
    nextActiveLayerId: lower.id,
  }
}
