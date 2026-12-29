import { useEffect, useRef, useState } from 'react'
import { sampleAt } from '../lib/scenes'
import type { SceneInfo } from '../lib/types'

/** Больше плиток на одну ленту не рисуем — на сильном приближении их тысячи. */
const MAX_TILES = 1500
/** Сцена уже этого в пикселях не начинает свою плитку — была бы щелью. */
const MIN_SEGMENT = 6

/** Кэш загруженных спрайтов: один и тот же файл на нескольких клипах не декодируется повторно. */
const MAX_CACHED_IMAGES = 24
const spriteImages = new Map<string, HTMLImageElement>()

function loadSpriteImage(url: string, onReady: (img: HTMLImageElement) => void): () => void {
  const cached = spriteImages.get(url)
  if (cached) {
    // LRU: поднимаем использованный спрайт в конец очереди.
    spriteImages.delete(url)
    spriteImages.set(url, cached)
    if (cached.complete && cached.naturalWidth > 0) {
      onReady(cached)
      return () => {}
    }
  }
  const img = cached ?? new Image()
  if (!cached) {
    img.decoding = 'async'
    img.src = url
    spriteImages.set(url, img)
    if (spriteImages.size > MAX_CACHED_IMAGES) {
      const oldest = spriteImages.keys().next().value
      if (oldest) spriteImages.delete(oldest)
    }
  }
  let alive = true
  const done = () => {
    if (alive && img.naturalWidth > 0) onReady(img)
  }
  img.addEventListener('load', done)
  if (img.complete && img.naturalWidth > 0) done()
  return () => {
    alive = false
    img.removeEventListener('load', done)
  }
}

/**
 * Лента кадров по сценам на одном `<canvas>` строго под видимую область:
 * вместо десятков DOM-плиток с многомегапиксельным `background-image`
 * браузер делает один быстрый проход `drawImage`, поэтому прокрутка
 * длинных проектов остаётся плавной.
 *
 * При `info.partial === true` рисует только уже дошедшие слева кадры —
 * лента плавно заполняется слева направо по мере сканирования видео.
 */
export function SceneStrip({
  info,
  from,
  to,
  width,
  height,
  reverse = false,
  className = '',
  viewFromPx,
  viewToPx,
}: {
  info: SceneInfo
  from: number
  to: number
  width: number
  height: number
  reverse?: boolean
  className?: string
  /** Видимое окно в пикселях внутри клипа: рисуем только видимые плитки. */
  viewFromPx?: number
  viewToPx?: number
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)
  const [loaded, setLoaded] = useState<{ img: HTMLImageElement; info: SceneInfo } | null>(() => {
    const cached = spriteImages.get(info.url)
    return cached && cached.complete && cached.naturalWidth > 0 ? { img: cached, info } : null
  })

  useEffect(() => {
    return loadSpriteImage(info.url, (img) => {
      setLoaded({ img, info })
    })
  }, [info])

  const clipFrom = viewFromPx !== undefined ? Math.max(0, Math.floor(viewFromPx)) : 0
  const clipTo = viewToPx !== undefined ? Math.min(Math.ceil(width), Math.ceil(viewToPx)) : Math.ceil(width)
  const drawW = Math.max(1, clipTo - clipFrom)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !loaded || !loaded.info.times.length || width <= 0 || height <= 0 || to <= from) return
    const cur = loaded.info
    const img = loaded.img
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const cw = Math.max(1, Math.round(drawW * dpr))
    const ch = Math.max(1, Math.round(height * dpr))
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw
      canvas.height = ch
    }
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0)
    ctx.clearRect(0, 0, drawW, height)

    const perSecond = width / (to - from)
    let tile = (height * cur.tileWidth) / cur.tileHeight
    if (width / tile > MAX_TILES) tile = width / MAX_TILES
    const sourceAt = (x: number) => (reverse ? to - x / perSecond : from + x / perSecond)

    // Если кадры ещё подгружаются — строго отрезаем отрисовку по границе
    // последней готовой секунды (canvas clip), чтобы крайняя плитка не
    // вылезала на 128 px вправо поверх черновой ленты и не мигала при каждом
    // обновлении прогресса.
    const isPartial = Boolean(cur.partial && cur.loadedUntil !== undefined)
    const maxSourceTime = isPartial ? cur.loadedUntil! + 0.05 : Infinity
    const edgeX = isPartial && !reverse ? (cur.loadedUntil! - from) * perSecond - clipFrom : null

    const edges: number[] = [0]
    const cuts = cur.cuts
      .map((index) => cur.times[index])
      .filter((at) => at > from && at < to && at <= maxSourceTime)
      .map((at) => (reverse ? (to - at) * perSecond : (at - from) * perSecond))
      .sort((a, b) => a - b)
    for (const x of cuts) {
      if (x - edges[edges.length - 1] >= MIN_SEGMENT && width - x >= MIN_SEGMENT) edges.push(x)
    }
    edges.push(width)

    const cols = Math.max(1, cur.columns)
    const tw = cur.tileWidth
    const th = cur.tileHeight

    if (edgeX !== null) {
      if (edgeX <= 0) return
      ctx.save()
      ctx.beginPath()
      ctx.rect(0, 0, Math.min(drawW, edgeX), height)
      ctx.clip()
    }

    for (let segment = 0; segment < edges.length - 1; segment++) {
      const start = edges[segment]
      const end = edges[segment + 1]
      if (end < clipFrom || start > clipTo) continue
      const firstK = start < clipFrom ? Math.floor((clipFrom - start) / tile) : 0
      for (let x = start + firstK * tile; x < end && x <= clipTo; x += tile) {
        const t = sourceAt(x + 0.5)
        if (t > maxSourceTime) continue
        const w = Math.min(tile, end - x)
        if (w <= 0) continue
        const idx = sampleAt(cur, t)
        const sx = (idx % cols) * tw
        const sy = Math.floor(idx / cols) * th
        // Если плитка обрезана границей следующей сцены, берём ту же долю исходного тайла.
        const sw = (w / tile) * tw
        ctx.drawImage(img, sx, sy, sw, th, x - clipFrom, 0, w, height)
      }
    }

    // Тонкие линии склеек поверх плиток.
    ctx.fillStyle = 'rgba(255, 255, 255, 0.35)'
    for (let i = 1; i < edges.length - 1; i++) {
      const x = edges[i]
      if (x >= clipFrom && x <= clipTo) {
        ctx.fillRect(Math.round(x - clipFrom) - 0.5, 0, 1, height)
      }
    }

    if (edgeX !== null) {
      ctx.restore()
      // Мягкий вертикальный край прогресса — ровно по границе отсечения.
      if (edgeX > 0 && edgeX < drawW) {
        ctx.fillStyle = 'rgba(94, 240, 226, 0.38)'
        ctx.fillRect(edgeX, 0, 1.5, height)
      }
    }
  }, [loaded, from, to, width, height, reverse, clipFrom, clipTo, drawW])

  if (!info.times.length || width <= 0 || height <= 0 || to <= from) return null

  return (
    <div className={`pointer-events-none absolute inset-0 overflow-hidden ${className}`}>
      <canvas
        ref={canvasRef}
        className="absolute top-0 h-full"
        style={{ left: clipFrom, width: drawW }}
      />
    </div>
  )
}
