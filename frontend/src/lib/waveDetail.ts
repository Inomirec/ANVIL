import { useEffect, useRef, useState } from 'react'
import { api } from './api'
import type { WaveformDetail } from './types'

/**
 * Детальная и обзорная звуковая волна для таймлайнов «Обработки» и «Монтажа».
 *
 * Рисуется только плавными векторными контурами (без квадратных столбцов):
 *  - обзор и средний зум — гладкий заполненный силуэт с чётким контуром 1 px;
 *  - крупный зум — тонкая чёткая осциллограмма верхних и нижних пиков;
 *  - предельный зум — плавная непрерывная кривая живых звуковых колебаний.
 */

const detailCache = new Map<string, WaveformDetail>()
const CACHE_LIMIT = 96

export function invalidateWaveDetail(path: string) {
  for (const key of [...detailCache.keys()]) {
    if (key.startsWith(`${path}|`)) detailCache.delete(key)
  }
}

function putCache(key: string, value: WaveformDetail) {
  detailCache.delete(key)
  detailCache.set(key, value)
  if (detailCache.size > CACHE_LIMIT) {
    const oldest = detailCache.keys().next().value
    if (oldest !== undefined) detailCache.delete(oldest)
  }
}

/** Округляет размер окна до ближайшего удобного шага 1 / 1.5 / 2 / 3 / 5 / 7.5. */
function quantizeSpan(span: number): number {
  const clamped = Math.max(0.01, Math.min(span, 14))
  const exp = Math.pow(10, Math.floor(Math.log10(clamped)))
  const norm = clamped / exp
  const step =
    norm <= 1.05 ? 1 : norm <= 1.55 ? 1.5 : norm <= 2.1 ? 2 : norm <= 3.1 ? 3 : norm <= 5.2 ? 5 : norm <= 7.6 ? 7.5 : 10
  return step * exp
}

/** Достаточно ли уже загруженного среза для текущего окна и масштаба. */
function coversWindow(
  slice: WaveformDetail | null,
  reqStart: number,
  reqEnd: number,
  targetCols: number,
  stereo: boolean,
): boolean {
  if (!slice) return false
  if (stereo && slice.channels < 2 && !slice.samples && !slice.minmax) return false
  const sliceSpan = slice.end - slice.start
  const reqSpan = reqEnd - reqStart
  if (sliceSpan <= 0 || reqSpan <= 0) return false
  if (slice.start > reqStart + 1e-4 || slice.end < reqEnd - 1e-4) return false
  const data = slice.left ?? slice.samples ?? slice.minmax ?? []
  if (!data.length) return false
  if (slice.mode === 'line') {
    if (reqSpan <= 0.5 && slice.rate < 44100) return false
    if (reqSpan <= 2.0 && slice.rate < 22050) return false
    return true
  }
  const pairs = data.length / 2
  const visiblePairs = pairs * (reqSpan / sliceSpan)
  return visiblePairs >= targetCols * 0.78
}

export function useWaveDetail({
  path,
  enabled,
  sourceStart,
  sourceEnd,
  sourceDuration,
  pixelWidth,
  overviewBucketsPerSec,
  stereo = false,
  track = 0,
  normalize = false,
}: {
  path: string
  enabled: boolean
  /** Начало видимого куска в секундах исходного файла. */
  sourceStart: number
  /** Конец видимого куска в секундах исходного файла. */
  sourceEnd: number
  /** Общая длительность файла (0 — неизвестна). */
  sourceDuration: number
  /** Ширина видимого участка волны в CSS-пикселях. */
  pixelWidth: number
  /** Сколько точек в секунду есть в обзорной карте волны. */
  overviewBucketsPerSec: number
  stereo?: boolean
  track?: number
  normalize?: boolean
}): WaveformDetail | null {
  const span = Math.max(0, sourceEnd - sourceStart)
  const clampedPx = Math.min(2600, Math.max(0, pixelWidth))
  const pxPerSec = span > 1e-6 ? clampedPx / span : 0
  const needDetail =
    enabled &&
    Boolean(path) &&
    span > 1e-4 &&
    span <= 14.0 &&
    clampedPx >= 32 &&
    pxPerSec > Math.max(overviewBucketsPerSec * 0.9, 30)

  const [slice, setSlice] = useState<WaveformDetail | null>(null)
  const sliceRef = useRef<WaveformDetail | null>(null)
  sliceRef.current = slice
  const sourceKeyRef = useRef('')

  const sourceKey = `${path}|${track}|${stereo ? 1 : 0}|${normalize ? 1 : 0}`
  if (sourceKeyRef.current !== sourceKey) {
    sourceKeyRef.current = sourceKey
    if (sliceRef.current !== null) {
      sliceRef.current = null
      setSlice(null)
    }
  }

  useEffect(() => {
    if (!needDetail) return

    const reqStart = Math.max(0, sourceStart)
    const maxEnd = sourceDuration > 0 ? sourceDuration : sourceEnd
    const reqEnd = Math.min(maxEnd, Math.max(reqStart + 0.002, sourceEnd))
    const reqSpan = reqEnd - reqStart
    if (reqSpan <= 1e-4) return

    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const targetCols = Math.min(2400, Math.max(240, Math.round(clampedPx * dpr)))

    if (coversWindow(sliceRef.current, reqStart, reqEnd, targetCols, stereo)) return

    // Умеренный запас по краям (~1.35× экрана), чтобы не размазывать разрешение по 6 экранам.
    const qSpan = quantizeSpan(Math.min(14.5, reqSpan * 1.35))
    const grid = Math.max(0.002, qSpan * 0.2)
    const center = (reqStart + reqEnd) / 2
    let fetchStart = Math.max(0, Math.floor((center - qSpan / 2) / grid) * grid)
    let fetchEnd = Math.min(maxEnd, fetchStart + qSpan)
    if (fetchEnd - fetchStart < reqSpan && fetchStart > 0) {
      fetchStart = Math.max(0, fetchEnd - qSpan)
    }
    if (fetchEnd <= fetchStart + 0.001) return

    const fetchCols = Math.min(4000, Math.max(480, Math.round(targetCols * ((fetchEnd - fetchStart) / reqSpan))))
    const cacheKey = `${sourceKey}|${fetchStart.toFixed(4)}|${fetchEnd.toFixed(4)}|${fetchCols}`
    const cached = detailCache.get(cacheKey)
    if (cached) {
      setSlice(cached)
      return
    }

    const controller = new AbortController()
    let alive = true
    const timer = window.setTimeout(() => {
      void api
        .waveformDetail(path, fetchStart, fetchEnd, fetchCols, stereo, track, normalize, controller.signal)
        .then((data) => {
          if (!alive) return
          putCache(cacheKey, data)
          setSlice(data)
        })
        .catch(() => {
          // Отменённый или неудачный запрос — остаёмся на предыдущем срезе/обзоре.
        })
    }, 28)

    return () => {
      alive = false
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [needDetail, path, sourceKey, sourceStart, sourceEnd, sourceDuration, clampedPx, stereo, track, normalize])

  if (!needDetail || !slice) return null
  if (slice.end <= sourceStart || slice.start >= sourceEnd) return null
  return slice
}

/**
 * Рисует гладкий векторный обзорный силуэт волны (без квадратных столбцов).
 */
export function drawOverviewWave(
  ctx: CanvasRenderingContext2D,
  cw: number,
  ch: number,
  heights: number[],
  fromPx: number,
  drawW: number,
  boxWidth: number,
  options: { color: string; alpha: number; dpr?: number },
): void {
  const n = heights.length
  if (!n || cw <= 0 || ch <= 0 || boxWidth <= 0 || drawW <= 0) return

  const mid = ch / 2
  const maxAmp = ch * 0.46
  const dpr = options.dpr ?? 1

  const iStart = Math.max(0, Math.floor((fromPx / boxWidth) * n) - 1)
  const iEnd = Math.min(n - 1, Math.ceil(((fromPx + drawW) / boxWidth) * n) + 1)
  const bucketCount = iEnd - iStart + 1
  if (bucketCount < 1) return

  let xs: Float32Array
  let topY: Float32Array
  let botY: Float32Array
  let count: number

  if (bucketCount <= Math.round(drawW)) {
    // Отсчётов меньше, чем пикселей: соединяем вершины напрямую от отсчёта к отсчёту,
    // без плоских «ступенек» и квадратных полок.
    count = bucketCount
    xs = new Float32Array(count)
    topY = new Float32Array(count)
    botY = new Float32Array(count)
    for (let k = 0; k < count; k++) {
      const idx = iStart + k
      const px = ((idx + 0.5) / n) * boxWidth
      xs[k] = ((px - fromPx) / drawW) * cw
      const amp = Math.max(heights[idx] * maxAmp, 0.45 * dpr)
      topY[k] = mid - amp
      botY[k] = mid + amp
    }
  } else {
    // Отсчётов больше, чем пикселей: берём максимум на каждый 1 CSS-пиксель.
    count = Math.min(cw, Math.max(2, Math.round(drawW)))
    xs = new Float32Array(count)
    topY = new Float32Array(count)
    botY = new Float32Array(count)
    const xStep = count > 1 ? cw / (count - 1) : 0
    for (let col = 0; col < count; col++) {
      const px0 = fromPx + (col / count) * drawW
      const px1 = fromPx + ((col + 1) / count) * drawW
      const i0 = Math.max(0, Math.min(n - 1, Math.floor((px0 / boxWidth) * n)))
      const i1 = Math.max(i0, Math.min(n - 1, Math.floor((px1 / boxWidth) * n)))
      let peak = 0
      for (let i = i0; i <= i1; i++) {
        if (heights[i] > peak) peak = heights[i]
      }
      xs[col] = col * xStep
      const amp = Math.max(peak * maxAmp, 0.45 * dpr)
      topY[col] = mid - amp
      botY[col] = mid + amp
    }
  }

  ctx.save()
  ctx.fillStyle = options.color
  ctx.strokeStyle = options.color
  ctx.lineJoin = 'round'
  ctx.lineCap = 'round'

  ctx.beginPath()
  ctx.moveTo(xs[0], topY[0])
  for (let i = 1; i < count; i++) {
    ctx.lineTo(xs[i], topY[i])
  }
  for (let i = count - 1; i >= 0; i--) {
    ctx.lineTo(xs[i], botY[i])
  }
  ctx.closePath()
  ctx.globalAlpha = options.alpha * 0.72
  ctx.fill()

  ctx.globalAlpha = Math.min(1, options.alpha * 0.95)
  ctx.lineWidth = Math.max(1, 0.9 * dpr)
  ctx.stroke()
  ctx.restore()
}

/**
 * Рисует знаковую звуковую волну (режим `line` или `minmax`) на холсте `<canvas>`.
 *
 * `visStart`/`visEnd` — видимое время в секундах исходного файла для области `[0..cw]` холста.
 * Если `reverse = true`, ось времени зеркалится справа налево (для перевёрнутых клипов).
 */
export function drawSignedWave(
  ctx: CanvasRenderingContext2D,
  cw: number,
  ch: number,
  slice: WaveformDetail,
  channelData: number[],
  visStart: number,
  visEnd: number,
  options: {
    color: string
    alpha: number
    gain: number
    reverse?: boolean
    dpr?: number
  },
): boolean {
  const sliceSpan = slice.end - slice.start
  const visSpan = visEnd - visStart
  if (!channelData.length || sliceSpan <= 0 || visSpan <= 0 || cw <= 0 || ch <= 0) return false

  const mid = ch / 2
  const maxAmp = ch * 0.46
  const gain = Math.max(0, options.gain)
  const dpr = options.dpr ?? 1
  const reverse = Boolean(options.reverse)
  const toX = (t: number) => {
    const share = (t - visStart) / visSpan
    return (reverse ? 1 - share : share) * cw
  }
  const toY = (val: number) => mid - Math.max(-1, Math.min(1, val * gain)) * maxAmp

  ctx.save()
  ctx.strokeStyle = options.color
  ctx.fillStyle = options.color
  ctx.lineJoin = 'round'
  ctx.lineCap = 'round'

  if (slice.mode === 'line') {
    const n = channelData.length
    if (n < 2) {
      ctx.restore()
      return false
    }
    const i0 = Math.max(0, Math.floor(((visStart - slice.start) / sliceSpan) * (n - 1)) - 2)
    const i1 = Math.min(n - 1, Math.ceil(((visEnd - slice.start) / sliceSpan) * (n - 1)) + 2)
    const count = i1 - i0 + 1
    if (count < 2) {
      ctx.restore()
      return false
    }

    const pxPerSample = Math.abs(toX(slice.start + sliceSpan / (n - 1)) - toX(slice.start))
    ctx.globalAlpha = Math.min(1, options.alpha + 0.14)
    ctx.lineWidth = Math.max(1, 1.15 * dpr)
    ctx.beginPath()

    if (pxPerSample >= 2.2) {
      // Предельное приближение: плавная кривая через середины отрезков.
      const xFirst = toX(slice.start + (i0 / (n - 1)) * sliceSpan)
      const yFirst = toY(channelData[i0])
      ctx.moveTo(xFirst, yFirst)
      for (let i = i0; i < i1; i++) {
        const xCurr = toX(slice.start + (i / (n - 1)) * sliceSpan)
        const yCurr = toY(channelData[i])
        const xNext = toX(slice.start + ((i + 1) / (n - 1)) * sliceSpan)
        const yNext = toY(channelData[i + 1])
        ctx.quadraticCurveTo(xCurr, yCurr, (xCurr + xNext) / 2, (yCurr + yNext) / 2)
      }
      ctx.lineTo(toX(slice.start + (i1 / (n - 1)) * sliceSpan), toY(channelData[i1]))
    } else {
      for (let i = i0; i <= i1; i++) {
        const x = toX(slice.start + (i / (n - 1)) * sliceSpan)
        const y = toY(channelData[i])
        if (i === i0) ctx.moveTo(x, y)
        else ctx.lineTo(x, y)
      }
    }
    ctx.stroke()
    ctx.restore()
    return true
  }

  // Режим `minmax`: строим плавный векторный контур или тонкую осциллограмму
  // без единого квадратного `fillRect`.
  const pairs = Math.floor(channelData.length / 2)
  if (pairs < 1) {
    ctx.restore()
    return false
  }

  const cols = Math.min(cw, 3600)
  const xs = new Float32Array(cols)
  const ysTop = new Float32Array(cols)
  const ysBot = new Float32Array(cols)
  const valid = new Uint8Array(cols)
  let validCount = 0

  for (let col = 0; col < cols; col++) {
    const share0 = col / cols
    const share1 = (col + 1) / cols
    const tA = reverse ? visEnd - share1 * visSpan : visStart + share0 * visSpan
    const tB = reverse ? visEnd - share0 * visSpan : visStart + share1 * visSpan
    if (tB < slice.start || tA > slice.end) continue
    const p0 = Math.max(0, Math.min(pairs - 1, Math.floor(((tA - slice.start) / sliceSpan) * pairs)))
    const p1 = Math.max(p0, Math.min(pairs - 1, Math.floor(((tB - slice.start) / sliceSpan) * pairs)))
    let lo = Infinity
    let hi = -Infinity
    for (let p = p0; p <= p1; p++) {
      const mn = channelData[p * 2]
      const mx = channelData[p * 2 + 1]
      if (mn < lo) lo = mn
      if (mx > hi) hi = mx
    }
    if (lo <= hi) {
      xs[col] = ((col + 0.5) / cols) * cw
      ysTop[col] = toY(hi)
      ysBot[col] = toY(lo)
      valid[col] = 1
      validCount += 1
    }
  }

  if (validCount < 2) {
    ctx.restore()
    return false
  }

  // Сколько исходных отсчётов приходится на 1 столбец: при малом числе рисуем
  // тонкую чёткую осциллограмму (видны отдельные пики), при большом —
  // заполненный гладкий силуэт с контуром.
  const samplesPerCol = (slice.rate * visSpan) / cols

  if (samplesPerCol <= 14) {
    ctx.beginPath()
    let started = false
    for (let col = 0; col < cols; col++) {
      if (!valid[col]) {
        started = false
        continue
      }
      const x = xs[col]
      if (!started) {
        ctx.moveTo(x, ysTop[col])
        ctx.lineTo(x, ysBot[col])
        started = true
      } else {
        ctx.lineTo(x, ysTop[col])
        ctx.lineTo(x, ysBot[col])
      }
    }
    ctx.globalAlpha = Math.min(1, options.alpha + 0.1)
    ctx.lineWidth = Math.max(1, 1.0 * dpr)
    ctx.stroke()
    ctx.restore()
    return true
  }

  // Гладкий замкнутый полигон по непрерывным сегментам + тонкий контур 1 px.
  let segStart = -1
  const flushSegment = (a: number, b: number) => {
    if (b - a < 1) return
    ctx.beginPath()
    ctx.moveTo(xs[a], ysTop[a])
    for (let i = a + 1; i <= b; i++) {
      ctx.lineTo(xs[i], ysTop[i])
    }
    for (let i = b; i >= a; i--) {
      ctx.lineTo(xs[i], ysBot[i])
    }
    ctx.closePath()
    ctx.globalAlpha = options.alpha * 0.72
    ctx.fill()
    ctx.globalAlpha = Math.min(1, options.alpha * 0.96)
    ctx.lineWidth = Math.max(1, 0.95 * dpr)
    ctx.stroke()
  }

  for (let col = 0; col < cols; col++) {
    if (valid[col]) {
      if (segStart < 0) segStart = col
    } else if (segStart >= 0) {
      flushSegment(segStart, col - 1)
      segStart = -1
    }
  }
  if (segStart >= 0) flushSegment(segStart, cols - 1)

  ctx.restore()
  return true
}
