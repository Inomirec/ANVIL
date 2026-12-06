import type { Rect, Stroke } from './types'

/**
 * Рисует мазки на холсте в координатах оригинала.
 *
 * Одной и той же функцией пользуются и предпросмотр поверх картинки, и
 * подготовка слоя для отправки — иначе они рано или поздно разойдутся,
 * и человек получит не то, что видел.
 */
export function drawStrokes(
  ctx: CanvasRenderingContext2D,
  strokes: Stroke[],
  color: string,
): void {
  ctx.lineCap = 'round'
  ctx.lineJoin = 'round'
  for (const stroke of strokes) {
    if (!stroke.points.length) continue
    if (stroke.clip) {
      ctx.save()
      ctx.beginPath()
      ctx.rect(stroke.clip.x, stroke.clip.y, stroke.clip.width, stroke.clip.height)
      ctx.clip()
    }
    // Ластик не рисует прозрачным цветом, а вырезает уже нарисованное.
    ctx.globalCompositeOperation = stroke.erase ? 'destination-out' : 'source-over'
    // Цвет запомнен в самом мазке: иначе смена цвета перекрасила бы всё
    // нарисованное раньше.
    const ink = stroke.color ?? color
    ctx.strokeStyle = ink
    ctx.fillStyle = ink
    ctx.lineWidth = stroke.size

    if (stroke.points.length === 1) {
      const point = stroke.points[0]
      ctx.beginPath()
      ctx.arc(point.x, point.y, stroke.size / 2, 0, Math.PI * 2)
      ctx.fill()
      if (stroke.clip) ctx.restore()
      continue
    }

    ctx.beginPath()
    ctx.moveTo(stroke.points[0].x, stroke.points[0].y)
    for (const point of stroke.points.slice(1)) ctx.lineTo(point.x, point.y)
    ctx.stroke()
    if (stroke.clip) ctx.restore()
  }
  ctx.globalCompositeOperation = 'source-over'
}

/** Готовит слой для отправки: прозрачный PNG размером с оригинал. */
export function strokesToPng(
  strokes: Stroke[],
  width: number,
  height: number,
  color: string,
): string | null {
  if (!strokes.length || !width || !height) return null
  const canvas = document.createElement('canvas')
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext('2d')
  if (!ctx) return null
  drawStrokes(ctx, strokes, color)
  return canvas.toDataURL('image/png')
}

function strokeBounds(stroke: Stroke): { x1: number; y1: number; x2: number; y2: number } | null {
  if (!stroke.points.length) return null
  const r = stroke.size / 2 + 1
  let x1 = Infinity
  let y1 = Infinity
  let x2 = -Infinity
  let y2 = -Infinity
  for (const p of stroke.points) {
    if (p.x - r < x1) x1 = p.x - r
    if (p.y - r < y1) y1 = p.y - r
    if (p.x + r > x2) x2 = p.x + r
    if (p.y + r > y2) y2 = p.y + r
  }
  return { x1, y1, x2, y2 }
}

function boxesOverlap(
  a: { x1: number; y1: number; x2: number; y2: number },
  b: { x1: number; y1: number; x2: number; y2: number },
): boolean {
  return a.x1 <= b.x2 && a.x2 >= b.x1 && a.y1 <= b.y2 && a.y2 >= b.y1
}

function hasVisibleAlpha(
  subset: Stroke[],
  width: number,
  height: number,
  region?: Rect,
): boolean {
  if (!subset.length || !width || !height) return false
  const k = Math.min(1, 512 / Math.max(width, height))
  const cw = Math.max(1, Math.round(width * k))
  const ch = Math.max(1, Math.round(height * k))
  const canvas = document.createElement('canvas')
  canvas.width = cw
  canvas.height = ch
  const ctx = canvas.getContext('2d', { willReadFrequently: true })
  if (!ctx) return true
  ctx.save()
  ctx.scale(k, k)
  drawStrokes(ctx, subset, '#000000')
  ctx.restore()

  const sx = region ? Math.max(0, Math.floor(region.x * k)) : 0
  const sy = region ? Math.max(0, Math.floor(region.y * k)) : 0
  const ex = region ? Math.min(cw, Math.ceil((region.x + region.width) * k)) : cw
  const ey = region ? Math.min(ch, Math.ceil((region.y + region.height) * k)) : ch
  const rw = ex - sx
  const rh = ey - sy
  if (rw <= 0 || rh <= 0) return false
  const data = ctx.getImageData(sx, sy, rw, rh).data
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] > 8) return true
  }
  return false
}

/**
 * Убирает мазки кисти, полностью перекрытые последующими мазками ластика,
 * а также лишние мазки ластика, под которыми ничего не осталось.
 */
export function pruneErasedStrokes(strokes: Stroke[], width: number, height: number): Stroke[] {
  if (!strokes.length || !width || !height) return strokes
  if (!strokes.some((item) => item.erase)) return strokes

  const alive = new Set<number>()
  for (let i = 0; i < strokes.length; i += 1) {
    const stroke = strokes[i]
    if (stroke.erase) continue
    const laterErases = strokes.slice(i + 1).filter((item) => item.erase)
    if (!laterErases.length || hasVisibleAlpha([stroke, ...laterErases], width, height)) {
      alive.add(i)
    }
  }
  if (!alive.size) return []

  const kept: Stroke[] = []
  const survivingPaintBounds: { x1: number; y1: number; x2: number; y2: number }[] = []
  for (let i = 0; i < strokes.length; i += 1) {
    const stroke = strokes[i]
    const b = strokeBounds(stroke)
    if (!stroke.erase) {
      if (!alive.has(i)) continue
      kept.push(stroke)
      if (b) survivingPaintBounds.push(b)
    } else if (b && survivingPaintBounds.some((pb) => boxesOverlap(pb, b))) {
      kept.push(stroke)
    }
  }
  return kept
}

/** Индексы мазков кисти, у которых в области `area` действительно видны пиксели. */
export function visibleStrokeIndicesInRect(
  strokes: Stroke[],
  area: Rect,
  width: number,
  height: number,
): number[] {
  const areaBox = { x1: area.x, y1: area.y, x2: area.x + area.width, y2: area.y + area.height }
  const found: number[] = []
  for (let i = 0; i < strokes.length; i += 1) {
    const stroke = strokes[i]
    if (stroke.erase) continue
    const b = strokeBounds(stroke)
    if (!b || !boxesOverlap(b, areaBox)) continue
    const laterErases = strokes.slice(i + 1).filter((item) => item.erase)
    if (hasVisibleAlpha([stroke, ...laterErases], width, height, area)) {
      found.push(i)
    }
  }
  return found
}
