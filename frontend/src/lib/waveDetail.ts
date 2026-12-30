import { useEffect, useMemo, useState } from 'react'
import { api } from './api'

/**
 * Трёхуровневый бинарный плиточный движок звуковой волны для «Обработки» и «Монтажа».
 *
 * Как устроен:
 *  - короткие файлы (до 25 с) грузятся ОДНОЙ бинарной плиткой 44.1 кГц целиком —
 *    после этого любой зум, прокрутка и воспроизведение работают без единого
 *    повторного запроса и без миганий;
 *  - длинные файлы используют фиксированные выровненные плитки трёх уровней:
 *      · уровень 44.1 кГц по 8 с  (крупный и предельный зум: span ≤ 2.8 с);
 *      · уровень 8 кГц по 30 с    (средний зум: span ≤ 24 с);
 *      · уровень 2 кГц по 120 с   (промежуточный зум: span ≤ 180 с);
 *    соседние плитки предзагружаются заранее, как только окно приближается к
 *    краю текущей плитки — поэтому на любом масштабе от 2 часов до 0.02 с
 *    всегда хватает реальных отсчётов на каждый пиксель, без «мыльных»
 *    промежуточных состояний и сдвига краёв звука;
 *  - все режимы рисуются на одном `<canvas>`:
 *      · обзор / промежуточный / средний зум — чистый однородный силуэт без обводки;
 *      · крупный зум — тонкая чёткая осциллограмма верхних и нижних пиков;
 *      · предельный зум — плавная непрерывная кривая живых звуковых колебаний.
 */

export interface PcmTile {
  samples: Int16Array
  rate: number
  channels: number
  scale: number
  start: number
  end: number
  frames: number
}

export interface WavePcmState {
  hi: PcmTile[]
  mid: PcmTile[]
  lo: PcmTile[]
  channels: number
}

const WHOLE_FILE_MAX_SEC = 25
const HI_RATE = 44100
const HI_TILE_SEC = 8
const MID_RATE = 8000
const MID_TILE_SEC = 30
const LO_RATE = 2000
const LO_TILE_SEC = 120
const TILE_CACHE_LIMIT = 48

const tileCache = new Map<string, PcmTile>()
const inFlight = new Map<string, Promise<PcmTile | null>>()
const listeners = new Map<string, Set<() => void>>()
let cacheEpoch = 0

function notifySource(sourceKey: string) {
  const set = listeners.get(sourceKey)
  if (!set) return
  for (const fn of set) fn()
}

function putTile(key: string, tile: PcmTile) {
  tileCache.delete(key)
  tileCache.set(key, tile)
  if (tileCache.size > TILE_CACHE_LIMIT) {
    const oldest = tileCache.keys().next().value
    if (oldest !== undefined) tileCache.delete(oldest)
  }
}

export function invalidateWaveDetail(path: string) {
  const prefix = `${path}|`
  for (const key of [...tileCache.keys()]) {
    if (key.startsWith(prefix)) tileCache.delete(key)
  }
  for (const key of [...inFlight.keys()]) {
    if (key.startsWith(prefix)) inFlight.delete(key)
  }
  cacheEpoch += 1
  for (const [sourceKey, set] of listeners.entries()) {
    if (sourceKey.startsWith(prefix)) {
      for (const fn of set) fn()
    }
  }
}

function makeSourceKey(path: string, track: number, stereo: boolean, normalize: boolean): string {
  return `${path}|${track}|${stereo ? 1 : 0}|${normalize ? 1 : 0}`
}

function makeTileKey(sourceKey: string, rate: number, startSec: number, durSec: number): string {
  return `${sourceKey}|${rate}|${startSec.toFixed(3)}|${durSec.toFixed(3)}`
}

function ensureTile(
  path: string,
  sourceKey: string,
  startSec: number,
  durSec: number,
  rate: number,
  stereo: boolean,
  track: number,
  normalize: boolean,
) {
  const key = makeTileKey(sourceKey, rate, startSec, durSec)
  const hit = tileCache.get(key)
  if (hit) {
    tileCache.delete(key)
    tileCache.set(key, hit)
    return
  }
  if (inFlight.has(key)) return

  const epochAtStart = cacheEpoch
  const promise = api
    .waveformPcm(path, startSec, durSec, rate, stereo, track, normalize)
    .then((data) => {
      const frames = Math.floor(data.samples.length / Math.max(1, data.channels))
      const tile: PcmTile = {
        samples: data.samples,
        rate: data.rate,
        channels: data.channels,
        scale: data.scale,
        start: data.start,
        end: data.end,
        frames,
      }
      if (epochAtStart === cacheEpoch) {
        putTile(key, tile)
        notifySource(sourceKey)
      }
      return tile
    })
    .catch(() => null)
    .finally(() => {
      if (inFlight.get(key) === promise) inFlight.delete(key)
    })

  inFlight.set(key, promise)
}

function collectTiles(sourceKey: string, visStart: number, visEnd: number): WavePcmState | null {
  const hiPrefix = `${sourceKey}|${HI_RATE}|`
  const midPrefix = `${sourceKey}|${MID_RATE}|`
  const loPrefix = `${sourceKey}|${LO_RATE}|`
  const hi: PcmTile[] = []
  const mid: PcmTile[] = []
  const lo: PcmTile[] = []
  let channels = 0

  for (const [key, tile] of tileCache.entries()) {
    if (tile.frames <= 0) continue
    if (tile.end <= visStart - 0.01 || tile.start >= visEnd + 0.01) continue
    if (key.startsWith(hiPrefix)) {
      hi.push(tile)
      if (tile.channels > channels) channels = tile.channels
    } else if (key.startsWith(midPrefix)) {
      mid.push(tile)
      if (tile.channels > channels) channels = tile.channels
    } else if (key.startsWith(loPrefix)) {
      lo.push(tile)
      if (tile.channels > channels) channels = tile.channels
    }
  }

  if (!hi.length && !mid.length && !lo.length) return null
  if (hi.length > 1) hi.sort((a, b) => a.start - b.start)
  if (mid.length > 1) mid.sort((a, b) => a.start - b.start)
  if (lo.length > 1) lo.sort((a, b) => a.start - b.start)
  return { hi, mid, lo, channels }
}

/**
 * Подписка на бинарные PCM-плитки для видимого отрезка `[sourceStart, sourceEnd]`.
 *
 * Не использует debounce и не отменяет загрузку фиксированных плиток при
 * плавном движении воспроизведения или прокрутке — поэтому на экране никогда
 * не возникает обрезанных половин и «светофора».
 */
export function useWavePcm({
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
  sourceStart: number
  sourceEnd: number
  sourceDuration: number
  pixelWidth: number
  overviewBucketsPerSec: number
  stereo?: boolean
  track?: number
  normalize?: boolean
}): WavePcmState | null {
  const span = Math.max(0, sourceEnd - sourceStart)
  const clampedPx = Math.min(2600, Math.max(0, pixelWidth))
  const pxPerSec = span > 1e-6 ? clampedPx / span : 0
  const shortWholeFile = sourceDuration > 0 && sourceDuration <= WHOLE_FILE_MAX_SEC

  const wantPcm =
    enabled &&
    Boolean(path) &&
    span > 1e-4 &&
    clampedPx >= 24 &&
    (shortWholeFile
      ? pxPerSec > Math.max(overviewBucketsPerSec * 0.65, 18) || span <= 25
      : span <= 180.0 && pxPerSec > Math.max(overviewBucketsPerSec * 0.45, 5))

  const sourceKey = makeSourceKey(path, track, stereo, normalize)
  const [rev, setRev] = useState(0)

  useEffect(() => {
    if (!enabled || !path) return
    let set = listeners.get(sourceKey)
    if (!set) {
      set = new Set()
      listeners.set(sourceKey, set)
    }
    const bump = () => setRev((value) => value + 1)
    set.add(bump)
    return () => {
      const current = listeners.get(sourceKey)
      if (!current) return
      current.delete(bump)
      if (current.size === 0) listeners.delete(sourceKey)
    }
  }, [enabled, path, sourceKey])

  useEffect(() => {
    if (!wantPcm) return
    const reqStart = Math.max(0, sourceStart)
    const maxEnd = sourceDuration > 0 ? sourceDuration : sourceEnd
    const reqEnd = Math.min(maxEnd, Math.max(reqStart + 0.002, sourceEnd))
    if (reqEnd <= reqStart + 1e-4) return

    if (shortWholeFile) {
      ensureTile(path, sourceKey, 0, Math.max(0.1, sourceDuration), HI_RATE, stereo, track, normalize)
      return
    }

    let rate: number
    let tileDur: number
    if (span <= 2.8 || pxPerSec >= 350) {
      rate = HI_RATE
      tileDur = HI_TILE_SEC
    } else if (span <= 24.0 || pxPerSec >= 55) {
      rate = MID_RATE
      tileDur = MID_TILE_SEC
    } else {
      rate = LO_RATE
      tileDur = LO_TILE_SEC
    }

    const idx0 = Math.max(0, Math.floor(reqStart / tileDur))
    const idx1 = Math.min(idx0 + 2, Math.max(idx0, Math.floor(Math.max(0, reqEnd - 1e-5) / tileDur)))

    for (let idx = idx0; idx <= idx1; idx++) {
      const tStart = idx * tileDur
      if (sourceDuration > 0 && tStart >= sourceDuration - 0.005) break
      const dur = sourceDuration > 0 ? Math.min(tileDur, Math.max(0.05, sourceDuration - tStart)) : tileDur
      ensureTile(path, sourceKey, tStart, dur, rate, stereo, track, normalize)
    }

    // Предзагрузка соседних плиток, когда окно подходит ближе 45% к границе —
    // при воспроизведении и прокрутке следующая плитка всегда уже лежит в памяти.
    const nextIdx = idx1 + 1
    const nextStart = nextIdx * tileDur
    if (
      reqEnd >= nextStart - tileDur * 0.45 &&
      (sourceDuration <= 0 || nextStart < sourceDuration - 0.01)
    ) {
      const dur = sourceDuration > 0 ? Math.min(tileDur, Math.max(0.05, sourceDuration - nextStart)) : tileDur
      ensureTile(path, sourceKey, nextStart, dur, rate, stereo, track, normalize)
    }
    if (idx0 > 0 && reqStart <= idx0 * tileDur + tileDur * 0.45) {
      const prevStart = (idx0 - 1) * tileDur
      ensureTile(path, sourceKey, prevStart, tileDur, rate, stereo, track, normalize)
    }
  }, [
    wantPcm,
    shortWholeFile,
    path,
    sourceKey,
    sourceStart,
    sourceEnd,
    sourceDuration,
    span,
    pxPerSec,
    stereo,
    track,
    normalize,
  ])

  return useMemo(() => {
    if (!wantPcm) return null
    return collectTiles(sourceKey, sourceStart, sourceEnd)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wantPcm, sourceKey, sourceStart, sourceEnd, rev])
}

/** Находит лучшую загруженную плитку (44.1 кГц → 8 кГц → 2 кГц) для момента `t`. */
function findTileForTime(pcm: WavePcmState, t: number): PcmTile | null {
  for (let i = 0; i < pcm.hi.length; i++) {
    const tile = pcm.hi[i]
    const eps = 1.5 / tile.rate
    if (t >= tile.start - eps && t <= tile.end + eps) return tile
  }
  for (let i = 0; i < pcm.mid.length; i++) {
    const tile = pcm.mid[i]
    const eps = 1.5 / tile.rate
    if (t >= tile.start - eps && t <= tile.end + eps) return tile
  }
  for (let i = 0; i < pcm.lo.length; i++) {
    const tile = pcm.lo[i]
    const eps = 1.5 / tile.rate
    if (t >= tile.start - eps && t <= tile.end + eps) return tile
  }
  return null
}

/** Читает один сэмпл канала `channelIndex` (0 или 1) с учётом `scale` плитки. */
function sampleAt(tile: PcmTile, frameIdx: number, channelIndex: 0 | 1): number {
  const clamped = frameIdx < 0 ? 0 : frameIdx >= tile.frames ? tile.frames - 1 : frameIdx
  if (tile.channels >= 2) {
    return (tile.samples[clamped * 2 + (channelIndex === 1 ? 1 : 0)] / 32768) * tile.scale
  }
  return (tile.samples[clamped] / 32768) * tile.scale
}

/** Вычисляет минимум и максимум PCM-сэмплов в интервале `[tA, tB]` по лучшим покрывающим плиткам. */
function rangeMinMax(
  pcm: WavePcmState,
  tA: number,
  tB: number,
  channelIndex: 0 | 1,
): [number, number] | null {
  const collectFrom = (tiles: PcmTile[]): [number, number] | null => {
    let lo = Infinity
    let hi = -Infinity
    let hit = false
    for (let k = 0; k < tiles.length; k++) {
      const tile = tiles[k]
      const eps = 1.5 / tile.rate
      if (tB < tile.start - eps || tA > tile.end + eps) continue
      const f0 = Math.max(0, Math.floor((tA - tile.start) * tile.rate) - 1)
      const f1 = Math.min(tile.frames - 1, Math.ceil((tB - tile.start) * tile.rate))
      if (f1 < f0) continue
      const samples = tile.samples
      const stride = tile.channels >= 2 ? 2 : 1
      const offset = tile.channels >= 2 && channelIndex === 1 ? 1 : 0
      const mult = tile.scale / 32768
      let rawLo = 32767
      let rawHi = -32768
      for (let f = f0; f <= f1; f++) {
        const v = samples[f * stride + offset]
        if (v < rawLo) rawLo = v
        if (v > rawHi) rawHi = v
      }
      const sLo = rawLo * mult
      const sHi = rawHi * mult
      if (sLo < lo) lo = sLo
      if (sHi > hi) hi = sHi
      hit = true
    }
    return hit ? [lo, hi] : null
  }

  return collectFrom(pcm.hi) ?? collectFrom(pcm.mid) ?? collectFrom(pcm.lo)
}

/**
 * Рисует чистый однородный обзорный силуэт без внешней обводки для `[visStart, visEnd]`.
 */
function drawOverviewSegment(
  ctx: CanvasRenderingContext2D,
  cw: number,
  ch: number,
  heights: number[],
  spanStart: number,
  spanEnd: number,
  visStart: number,
  visEnd: number,
  options: {
    color: string
    alpha: number
    reverse?: boolean
    dpr: number
    clipX0?: number
    clipX1?: number
  },
): void {
  const n = heights.length
  const ovSpan = spanEnd - spanStart
  const visSpan = visEnd - visStart
  if (!n || ovSpan <= 1e-6 || visSpan <= 1e-6 || cw <= 0 || ch <= 0) return

  const ovFrom = Math.max(visStart, spanStart)
  const ovTo = Math.min(visEnd, spanEnd)
  if (ovTo <= ovFrom + 1e-6) return

  const mid = ch / 2
  const maxAmp = ch * 0.46
  const dpr = options.dpr
  const reverse = Boolean(options.reverse)
  const toX = (t: number) => {
    const share = (t - visStart) / visSpan
    return (reverse ? 1 - share : share) * cw
  }

  const iStart = Math.max(0, Math.floor(((ovFrom - spanStart) / ovSpan) * n) - 1)
  const iEnd = Math.min(n - 1, Math.ceil(((ovTo - spanStart) / ovSpan) * n) + 1)
  const bucketCount = iEnd - iStart + 1
  if (bucketCount < 1) return

  const cssW = cw / Math.max(0.5, dpr)
  let xs: Float32Array
  let topY: Float32Array
  let botY: Float32Array
  let count: number

  if (bucketCount <= Math.round(cssW)) {
    count = bucketCount
    xs = new Float32Array(count)
    topY = new Float32Array(count)
    botY = new Float32Array(count)
    for (let k = 0; k < count; k++) {
      const idx = iStart + k
      const t = spanStart + ((idx + 0.5) / n) * ovSpan
      xs[k] = toX(t)
      const amp = Math.max(heights[idx] * maxAmp, 0.55 * dpr)
      topY[k] = mid - amp
      botY[k] = mid + amp
    }
    if (reverse && count > 1) {
      xs.reverse()
      topY.reverse()
      botY.reverse()
    }
  } else {
    const pxA = Math.min(toX(ovFrom), toX(ovTo))
    const pxB = Math.max(toX(ovFrom), toX(ovTo))
    const segPx = Math.max(1, pxB - pxA)
    count = Math.min(cw, Math.max(2, Math.round(segPx / Math.max(0.5, dpr))))
    xs = new Float32Array(count)
    topY = new Float32Array(count)
    botY = new Float32Array(count)
    for (let col = 0; col < count; col++) {
      const x0 = pxA + (col / count) * segPx
      const x1 = pxA + ((col + 1) / count) * segPx
      const s0 = x0 / cw
      const s1 = x1 / cw
      const tA = reverse ? visEnd - s1 * visSpan : visStart + s0 * visSpan
      const tB = reverse ? visEnd - s0 * visSpan : visStart + s1 * visSpan
      const b0 = Math.max(0, Math.min(n - 1, Math.floor(((tA - spanStart) / ovSpan) * n)))
      const b1 = Math.max(b0, Math.min(n - 1, Math.floor(((tB - spanStart) / ovSpan) * n)))
      let peak = 0
      for (let b = b0; b <= b1; b++) {
        if (heights[b] > peak) peak = heights[b]
      }
      xs[col] = (x0 + x1) * 0.5
      const amp = Math.max(peak * maxAmp, 0.55 * dpr)
      topY[col] = mid - amp
      botY[col] = mid + amp
    }
  }

  ctx.save()
  if (options.clipX0 !== undefined && options.clipX1 !== undefined) {
    ctx.beginPath()
    ctx.rect(options.clipX0, 0, Math.max(0, options.clipX1 - options.clipX0), ch)
    ctx.clip()
  }
  ctx.fillStyle = options.color
  ctx.globalAlpha = options.alpha

  ctx.beginPath()
  ctx.moveTo(xs[0], topY[0])
  for (let i = 1; i < count; i++) {
    ctx.lineTo(xs[i], topY[i])
  }
  for (let i = count - 1; i >= 0; i--) {
    ctx.lineTo(xs[i], botY[i])
  }
  ctx.closePath()
  ctx.fill()
  ctx.restore()
}

/**
 * Единая функция отрисовки одного канала звуковой волны на `<canvas>`.
 *
 * Автоматически выбирает наилучшее разрешение из загруженных PCM-плиток
 * (44.1 / 8 / 2 кГц), бесшовно сшивает границы соседних плиток и мгновенно
 * подставляет обзорный силуэт на любом ещё не загруженном участке.
 */
export function drawWaveChannel(
  ctx: CanvasRenderingContext2D,
  cw: number,
  ch: number,
  params: {
    overviewHeights?: number[] | null
    overviewSpanStart: number
    overviewSpanEnd: number
    visStart: number
    visEnd: number
    pcm?: WavePcmState | null
    channelIndex: 0 | 1
    pcmGain: number
    color: string
    alpha: number
    reverse?: boolean
    dpr?: number
  },
): void {
  const {
    overviewHeights,
    overviewSpanStart,
    overviewSpanEnd,
    visStart,
    visEnd,
    pcm,
    channelIndex,
    pcmGain,
    color,
    alpha,
    reverse = false,
  } = params
  const visSpan = visEnd - visStart
  if (visSpan <= 1e-6 || cw <= 0 || ch <= 0) return

  const dpr = Math.max(0.5, params.dpr ?? 1)
  const cssW = cw / dpr
  const mid = ch / 2
  const maxAmp = ch * 0.46
  const gain = Math.max(0, pcmGain)
  const toX = (t: number) => {
    const share = (t - visStart) / visSpan
    return (reverse ? 1 - share : share) * cw
  }
  const toY = (val: number) => mid - Math.max(-1, Math.min(1, val * gain)) * maxAmp

  const drawFallback = (clipX0?: number, clipX1?: number) => {
    if (!overviewHeights || !overviewHeights.length) return
    drawOverviewSegment(ctx, cw, ch, overviewHeights, overviewSpanStart, overviewSpanEnd, visStart, visEnd, {
      color,
      alpha,
      reverse,
      dpr,
      clipX0,
      clipX1,
    })
  }

  if (!pcm || (!pcm.hi.length && !pcm.mid.length && !pcm.lo.length)) {
    drawFallback()
    return
  }

  const bestRate = pcm.hi.length > 0 ? HI_RATE : pcm.mid.length > 0 ? MID_RATE : LO_RATE
  const samplesPerPx = (bestRate * visSpan) / Math.max(1, cssW)

  // Режим 1 — предельное приближение: живая непрерывная кривая сэмплов.
  if (samplesPerPx <= 1.8 && pcm.hi.length > 0) {
    const pxPerSample = cw / Math.max(1, HI_RATE * visSpan)
    const dt = 1 / HI_RATE
    const tFirst = Math.max(0, visStart - dt * 2)
    const tLast = visEnd + dt * 2
    const sampleCount = Math.min(12000, Math.max(2, Math.ceil((tLast - tFirst) * HI_RATE) + 1))

    const coveredRuns: Array<Array<{ x: number; y: number }>> = []
    let currentRun: Array<{ x: number; y: number }> | null = null
    const uncoveredPixelRuns: Array<[number, number]> = []
    let uncovStartX: number | null = null

    for (let i = 0; i < sampleCount; i++) {
      const t = tFirst + i * dt
      const tile = findTileForTime(pcm, t)
      const x = toX(t)
      if (tile && tile.rate >= HI_RATE) {
        if (uncovStartX !== null) {
          uncoveredPixelRuns.push([Math.min(uncovStartX, x), Math.max(uncovStartX, x)])
          uncovStartX = null
        }
        const f = Math.round((t - tile.start) * tile.rate)
        const y = toY(sampleAt(tile, f, channelIndex))
        if (!currentRun) {
          currentRun = []
          coveredRuns.push(currentRun)
        }
        currentRun.push({ x, y })
      } else {
        if (currentRun) currentRun = null
        if (uncovStartX === null) uncovStartX = x
      }
    }
    if (uncovStartX !== null) {
      const endX = toX(tLast)
      uncoveredPixelRuns.push([Math.min(uncovStartX, endX), Math.max(uncovStartX, endX)])
    }

    for (const [x0, x1] of uncoveredPixelRuns) {
      if (x1 - x0 >= 1) drawFallback(x0, x1)
    }

    if (coveredRuns.length > 0) {
      ctx.save()
      ctx.strokeStyle = color
      ctx.lineJoin = 'round'
      ctx.lineCap = 'round'
      ctx.globalAlpha = Math.min(1, alpha + 0.16)
      ctx.lineWidth = Math.max(1, 1.15 * dpr)

      for (const pts of coveredRuns) {
        if (pts.length < 2) continue
        ctx.beginPath()
        if (pxPerSample >= 2.2) {
          ctx.moveTo(pts[0].x, pts[0].y)
          for (let i = 0; i < pts.length - 1; i++) {
            const c = pts[i]
            const next = pts[i + 1]
            ctx.quadraticCurveTo(c.x, c.y, (c.x + next.x) * 0.5, (c.y + next.y) * 0.5)
          }
          const last = pts[pts.length - 1]
          ctx.lineTo(last.x, last.y)
        } else {
          ctx.moveTo(pts[0].x, pts[0].y)
          for (let i = 1; i < pts.length; i++) {
            ctx.lineTo(pts[i].x, pts[i].y)
          }
        }
        ctx.stroke()
      }
      ctx.restore()
    }
    return
  }

  // Режимы 2 и 3 — поколоночные точные (min, max) напрямую из Int16Array.
  const crispTrace = samplesPerPx <= 14 && (pcm.hi.length > 0 || pcm.mid.length > 0)
  const cols = Math.min(
    cw,
    Math.max(2, Math.round(cssW * (crispTrace ? Math.min(dpr, 1.5) : 1))),
  )
  const xs = new Float32Array(cols)
  const ysTop = new Float32Array(cols)
  const ysBot = new Float32Array(cols)
  const valid = new Uint8Array(cols)
  let validCount = 0
  const minThickness = 1.0 * dpr

  for (let col = 0; col < cols; col++) {
    const s0 = col / cols
    const s1 = (col + 1) / cols
    const tA = reverse ? visEnd - s1 * visSpan : visStart + s0 * visSpan
    const tB = reverse ? visEnd - s0 * visSpan : visStart + s1 * visSpan
    const mm = rangeMinMax(pcm, tA, tB, channelIndex)
    xs[col] = ((col + 0.5) / cols) * cw
    if (mm) {
      let top = toY(mm[1])
      let bot = toY(mm[0])
      if (!crispTrace && bot - top < minThickness) {
        const c = (top + bot) * 0.5
        top = c - minThickness * 0.5
        bot = c + minThickness * 0.5
      }
      ysTop[col] = top
      ysBot[col] = bot
      valid[col] = 1
      validCount += 1
    }
  }

  if (validCount === 0) {
    drawFallback()
    return
  }

  // Непокрытые плиткой участки закрываем обзором — ноль пустых дыр.
  if (validCount < cols) {
    let gapStart = -1
    for (let col = 0; col <= cols; col++) {
      const isGap = col < cols && !valid[col]
      if (isGap) {
        if (gapStart < 0) gapStart = col
      } else if (gapStart >= 0) {
        const x0 = (gapStart / cols) * cw
        const x1 = (col / cols) * cw
        drawFallback(x0, x1)
        gapStart = -1
      }
    }
  }

  ctx.save()
  ctx.strokeStyle = color
  ctx.fillStyle = color
  ctx.lineJoin = 'round'
  ctx.lineCap = 'round'

  if (crispTrace) {
    // Режим 2 — тонкая чёткая осциллограмма 1 px (видны отдельные колебания).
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
    ctx.globalAlpha = Math.min(1, alpha + 0.16)
    ctx.lineWidth = Math.max(1, 1.0 * dpr)
    ctx.stroke()
    ctx.restore()
    return
  }

  // Режим 3 — чистая однородная заливка по точным (min, max) без обводки по краям.
  let segStart = -1
  const flush = (a: number, b: number) => {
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
    ctx.globalAlpha = alpha
    ctx.fill()
  }

  for (let col = 0; col < cols; col++) {
    if (valid[col]) {
      if (segStart < 0) segStart = col
    } else if (segStart >= 0) {
      flush(segStart, col - 1)
      segStart = -1
    }
  }
  if (segStart >= 0) flush(segStart, cols - 1)

  ctx.restore()
}
