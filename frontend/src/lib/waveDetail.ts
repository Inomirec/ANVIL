import { useEffect, useRef, useState } from 'react'
import { api } from './api'
import type { WaveformDetail } from './types'

/**
 * Детальная звуковая волна для крупного приближения таймлайна.
 *
 * Когда масштаб превышает плотность общей обзорной карты пиков, модуль тихо
 * подгружает точный короткий срез звука для видимой области (с запасом по краям
 * и кэшем в памяти) и рисует настоящую знаковую волну:
 *  - на крупном зуме — точные верхние/нижние пики `min/max` по каждому пикселю;
 *  - на предельном зуме — непрерывную плавную линию реальных колебаний звука.
 */

const detailCache = new Map<string, WaveformDetail>()
const CACHE_LIMIT = 80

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

/** Округляет размер окна до ближайшего удобного шага 1 / 2 / 5, чтобы попадать в кэш. */
function quantizeSpan(span: number): number {
  const clamped = Math.max(0.01, Math.min(span, 12))
  const exp = Math.pow(10, Math.floor(Math.log10(clamped)))
  const norm = clamped / exp
  const step = norm <= 1.2 ? 1 : norm <= 2.4 ? 2 : norm <= 5.5 ? 5 : 10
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
  // Если приблизились сильнее, чем разрешение уже загруженного среза, пора обновить.
  const data = slice.left ?? slice.samples ?? slice.minmax ?? []
  if (!data.length) return false
  if (slice.mode === 'line') {
    // Живые отсчёты: проверяем, хватает ли частоты дискретизации для текущего окна.
    if (reqSpan <= 0.35 && slice.rate < 44100) return false
    if (reqSpan <= 1.5 && slice.rate < 16000) return false
    return true
  }
  const pairs = data.length / 2
  const visiblePairs = pairs * (reqSpan / sliceSpan)
  return visiblePairs >= targetCols * 0.65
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
}): WaveformDetail | null {
  const span = Math.max(0, sourceEnd - sourceStart)
  const pxPerSec = span > 1e-6 ? pixelWidth / span : 0
  // Включаем детальный режим, когда на экране уже видно меньше ~12 с и
  // экранная плотность выше обзорного кэша.
  const needDetail =
    enabled &&
    Boolean(path) &&
    span > 1e-4 &&
    span <= 12.0 &&
    pixelWidth >= 32 &&
    pxPerSec > Math.max(overviewBucketsPerSec * 1.1, 40)

  const [slice, setSlice] = useState<WaveformDetail | null>(null)
  const sliceRef = useRef<WaveformDetail | null>(null)
  sliceRef.current = slice
  const sourceKeyRef = useRef('')

  const sourceKey = `${path}|${track}|${stereo ? 1 : 0}`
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

    const targetCols = Math.min(2000, Math.max(200, Math.round(pixelWidth)))

    // Если текущий срез уже покрывает видимый участок с нужной плотностью — ничего не просим.
    if (coversWindow(sliceRef.current, reqStart, reqEnd, targetCols, stereo)) return

    // Просим с запасом по краям (~2× ширины экрана), квантуя границы для попадания в кэш.
    const qSpan = quantizeSpan(Math.min(14.0, reqSpan * 2.0))
    const grid = Math.max(0.002, qSpan * 0.25)
    const center = (reqStart + reqEnd) / 2
    let fetchStart = Math.max(0, Math.floor((center - qSpan / 2) / grid) * grid)
    let fetchEnd = Math.min(maxEnd, fetchStart + qSpan)
    if (fetchEnd - fetchStart < reqSpan && fetchStart > 0) {
      fetchStart = Math.max(0, fetchEnd - qSpan)
    }
    if (fetchEnd <= fetchStart + 0.001) return

    const fetchCols = Math.min(2400, Math.max(400, Math.round(targetCols * ((fetchEnd - fetchStart) / reqSpan))))
    const cacheKey = `${sourceKey}|${fetchStart.toFixed(4)}|${fetchEnd.toFixed(4)}|${fetchCols}`
    const cached = detailCache.get(cacheKey)
    if (cached) {
      setSlice(cached)
      return
    }

    const controller = new AbortController()
    let alive = true
    // Короткая задержка при быстром кручении колеса, чтобы не плодить лишние запуски ffmpeg.
    const timer = window.setTimeout(() => {
      void api
        .waveformDetail(path, fetchStart, fetchEnd, fetchCols, stereo, track, controller.signal)
        .then((data) => {
          if (!alive) return
          putCache(cacheKey, data)
          setSlice(data)
        })
        .catch(() => {
          // Отменённый или неудачный запрос — спокойно остаёмся на предыдущем срезе/обзоре.
        })
    }, 32)

    return () => {
      alive = false
      window.clearTimeout(timer)
      controller.abort()
    }
  }, [needDetail, path, sourceKey, sourceStart, sourceEnd, sourceDuration, pixelWidth, stereo, track])

  if (!needDetail || !slice) return null
  // Отдаём срез, только если он перекрывает видимую область (иначе откатываемся к обзорной волне).
  if (slice.end <= sourceStart || slice.start >= sourceEnd) return null
  return slice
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
    ctx.globalAlpha = Math.min(1, options.alpha + 0.15)
    ctx.lineWidth = Math.max(1, 1.25 * dpr)
    ctx.beginPath()

    if (pxPerSample >= 3.0) {
      // Очень сильное приближение (отдельные колебания): плавная кривая через середины отрезков.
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

  // Режим `minmax`: на каждый столбец пикселей — точные верхний и нижний пики.
  const pairs = Math.floor(channelData.length / 2)
  if (pairs < 1) {
    ctx.restore()
    return false
  }

  const cols = Math.min(cw, 2400)
  const colW = cw / cols
  const ysTop = new Float32Array(cols)
  const ysBot = new Float32Array(cols)
  const valid = new Uint8Array(cols)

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
      ysTop[col] = toY(hi)
      ysBot[col] = toY(lo)
      valid[col] = 1
    }
  }

  // Заливаем силуэт между верхней и нижней огибающей и соединяем соседние
  // столбцы без разрывов — на быстрых колебаниях волна остаётся чёткой и слитной.
  ctx.globalAlpha = options.alpha
  let prevTop = 0
  let prevBot = 0
  let hasPrev = false
  for (let col = 0; col < cols; col++) {
    if (!valid[col]) {
      hasPrev = false
      continue
    }
    let y0 = ysTop[col]
    let y1 = ysBot[col]
    if (hasPrev) {
      if (y0 > prevBot) y0 = prevBot
      if (y1 < prevTop) y1 = prevTop
    }
    const h = Math.max(y1 - y0, Math.max(1, dpr))
    ctx.fillRect(col * colW, y0, Math.max(colW, 1), h)
    prevTop = ysTop[col]
    prevBot = ysBot[col]
    hasPrev = true
  }

  ctx.restore()
  return true
}
