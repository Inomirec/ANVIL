/**
 * Поиск и перенос вшитого текста в кадре (локальный OCR).
 *
 * По аналогии с `lib/speech.ts`: статус установки, выбор видеодорожки,
 * добавление найденных реплик на таймлайн (в одном из 4 режимов перекрытия),
 * сохранение .srt и поиск по слову в кадре.
 */

import { useSyncExternalStore } from 'react'
import {
  clipRect,
  shownAt,
  speedOf,
  TEXT_DEFAULTS,
  trackNumber,
  useCompose,
  type ComposeClip,
} from '../composeStore'
import { useStore } from '../store'
import { api } from './api'

export interface OcrStatus {
  localPath?: string
  ready: boolean
  gpu?: boolean
  gpuCapable?: boolean
  installing: boolean
  sizeBytes: number
  languages: { value: string; label: string }[]
  folder: string
}

export interface OcrPiece {
  source: string
  begin: number
  end: number
  start: number
  speed: number
  clipId: string
}

export interface OcrEvent {
  start: number
  end: number
  text: string
  box: [number, number, number, number]
  lines: number
  score: number
  watermark: boolean
  watermarkReason: string
  srcWidth: number
  srcHeight: number
  clipId: string
}

export type OcrCoverMode = 'none' | 'solid' | 'blur' | 'retouch'

let status: OcrStatus | null = null
let asked = false
let inFlight: Promise<OcrStatus | null> | null = null
let busy = false
const listeners = new Set<() => void>()
const notify = () => listeners.forEach((listener) => listener())

function newFxId() {
  return 'e' + Math.random().toString(36).slice(2, 10)
}

/** Спросить сервер заново — после установки, удаления или открытия настроек. */
export async function refreshOcr(): Promise<OcrStatus | null> {
  asked = true
  if (inFlight) return inFlight
  inFlight = (async () => {
    try {
      status = await api.ocrStatus()
    } catch {
      // Сохраняем прежний статус, если сервер временно не ответил.
    } finally {
      inFlight = null
      notify()
    }
    return status
  })()
  return inFlight
}

function subscribe(listener: () => void) {
  listeners.add(listener)
  if (!asked) void refreshOcr()
  return () => listeners.delete(listener)
}

/** Установлен ли локальный OCR и идёт ли сейчас распознавание/поиск. */
export function useOcr(): { status: OcrStatus | null; busy: boolean } {
  const ready = useSyncExternalStore(subscribe, () => status)
  const working = useSyncExternalStore(subscribe, () => busy)
  return { status: ready, busy: working }
}

async function runBusy<T>(job: () => Promise<T>): Promise<T | null> {
  const toast = useStore.getState().toast
  busy = true
  notify()
  try {
    return await job()
  } catch (error) {
    toast((error as Error).message, 'error', 'ocr')
    return null
  } finally {
    busy = false
    notify()
  }
}

/** Открыть окно настроек на вкладке «Нейросети», где ставится OCR. */
export function openOcrSettings() {
  window.dispatchEvent(new CustomEvent('anvil:settings', { detail: { tab: 'neural' } }))
}

/** Видеодорожки, на которых есть видеоклипы. */
export function videoTracks() {
  const { tracks } = useCompose.getState()
  return tracks
    .map((track) => ({ track, number: trackNumber(tracks, track.id) }))
    .filter(({ track }) => track.kind === 'video' && !track.muted && track.clips.some((clip) => clip.kind === 'video'))
}

/** Какую видеодорожку сканировать по умолчанию (выбранная или первая видеодорожка с роликом). */
export function pickVideoTrackId(preferred: string | null): string | null {
  const tracks = videoTracks()
  if (preferred && tracks.some(({ track }) => track.id === preferred)) return preferred
  return tracks[0]?.track.id ?? null
}

function round4(value: number): number {
  return Math.round(value * 10000) / 10000
}

/**
 * Какая часть исходника клипа реально видна в кадре проекта (с учётом обрезки
 * ``cropLeft/Top/Right/Bottom`` и масштаба/сдвига клипа) в момент ``at``.
 * Возвращает ``[x0, y0, x1, y1]`` в долях исходника ``0..1`` или ``null``, если
 * клип целиком вне зоны ``[0, canvasYMin, 1, canvasYMax]``.
 */
function clipVisibleSourceRect(
  clip: ComposeClip,
  frameW: number,
  frameH: number,
  at: number,
  canvasYMin = 0,
  canvasYMax = 1,
): [number, number, number, number] | null {
  const shown = shownAt(clip, at)
  const fitted = clipRect(shown, frameW, frameH)
  const fitW = Math.max(1e-6, fitted.w)
  const fitH = Math.max(1e-6, fitted.h)
  const left = shown.x - fitW / 2
  const top = shown.y - fitH / 2

  const cL = Math.max(0, Math.min(0.99, shown.cropLeft ?? 0))
  const cT = Math.max(0, Math.min(0.99, shown.cropTop ?? 0))
  const cR = Math.max(0, Math.min(0.99, shown.cropRight ?? 0))
  const cB = Math.max(0, Math.min(0.99, shown.cropBottom ?? 0))

  const x0 = Math.max(0, cL, (0 - left) / fitW)
  const y0 = Math.max(0, cT, (canvasYMin - top) / fitH)
  const x1 = Math.min(1, 1 - cR, (1 - left) / fitW)
  const y1 = Math.min(1, 1 - cB, (canvasYMax - top) / fitH)
  if (x1 <= x0 + 0.005 || y1 <= y0 + 0.005) return null
  return [x0, y0, x1, y1]
}

export type OcrRegionMode = 'bottom' | 'top' | 'full'

/**
 * Зона OCR в координатах исходного ролика ``[x0, y0, x1, y1]`` с учётом обрезки
 * клипов, их кадрирования и выбранного режима («Нижняя часть» / «Верхняя часть» / «Весь кадр»).
 * Возвращает ``null``, только если сканируется весь исходник целиком.
 */
export function ocrRegionForTrack(
  trackId: string | null,
  mode: OcrRegionMode,
): [number, number, number, number] | null {
  const { tracks, width, height, renderIn, renderOut } = useCompose.getState()
  const frameW = Math.max(2, width)
  const frameH = Math.max(2, height)
  const chosen = pickVideoTrackId(trackId)
  const track = tracks.find((item) => item.id === chosen && !item.muted)
  const from = renderIn ?? 0
  const to = renderOut ?? Infinity
  const clips = (track?.clips ?? []).filter(
    (clip) =>
      clip.kind === 'video' &&
      Boolean(clip.source) &&
      Math.min(clip.start + clip.duration, to) - Math.max(clip.start, from) >= 0.05,
  )

  // В режимах «Нижняя часть» и «Верхняя часть» для вертикального кадра зона берётся чуть шире.
  let canvasYMin = 0
  let canvasYMax = 1
  if (mode === 'bottom' || mode === 'top') {
    const portraitProject = frameH > frameW
    const portraitVisible = clips.some((clip) => {
      const shown = shownAt(clip, clip.start + clip.duration / 2)
      const fitted = clipRect(shown, frameW, frameH)
      const visW = fitted.w * frameW * Math.max(0.01, 1 - (shown.cropLeft ?? 0) - (shown.cropRight ?? 0))
      const visH = fitted.h * frameH * Math.max(0.01, 1 - (shown.cropTop ?? 0) - (shown.cropBottom ?? 0))
      return visW / visH < 0.95
    })
    const portrait = portraitProject || portraitVisible
    if (mode === 'bottom') {
      canvasYMin = portrait ? 0.6 : 0.72
    } else {
      canvasYMax = portrait ? 0.45 : 0.4
    }
  }

  let ux0 = 1
  let uy0 = 1
  let ux1 = 0
  let uy1 = 0
  for (const clip of clips) {
    const start = Math.max(clip.start, from)
    const end = Math.min(clip.start + clip.duration, to)
    const times = [start, (start + end) / 2, Math.max(start, end - 0.01)]
    for (const t of times) {
      const rect = clipVisibleSourceRect(clip, frameW, frameH, t, canvasYMin, canvasYMax)
      if (!rect) continue
      ux0 = Math.min(ux0, rect[0])
      uy0 = Math.min(uy0, rect[1])
      ux1 = Math.max(ux1, rect[2])
      uy1 = Math.max(uy1, rect[3])
    }
  }

  if (ux1 <= ux0 + 0.005 || uy1 <= uy0 + 0.005) {
    if (mode === 'bottom') return [0, canvasYMin, 1, 1]
    if (mode === 'top') return [0, 0, 1, canvasYMax]
    return null
  }
  const rx0 = round4(ux0)
  const ry0 = round4(uy0)
  const rx1 = round4(ux1)
  const ry1 = round4(uy1)
  if (rx0 <= 0.005 && ry0 <= 0.005 && rx1 >= 0.995 && ry1 >= 0.995) return null
  return [rx0, ry0, rx1, ry1]
}

/** Нижняя зона поиска субтитров (совместимость со старыми вызовами). */
export function bottomOcrRegion(trackId: string | null): [number, number, number, number] {
  return ocrRegionForTrack(trackId, 'bottom') ?? [0, 0.72, 1, 1]
}

/** Куски видеоклипов выбранной дорожки в пределах меток I/O (или весь монтаж). */
export function videoPieces(trackId: string | null): OcrPiece[] {
  const chosen = pickVideoTrackId(trackId)
  if (!chosen) return []
  const { tracks, renderIn, renderOut } = useCompose.getState()
  const from = renderIn ?? 0
  const to = renderOut ?? Infinity
  const seen = new Set<string>()
  const pieces: OcrPiece[] = []
  for (const track of tracks) {
    if (track.id !== chosen || track.muted) continue
    for (const clip of track.clips) {
      if (clip.kind !== 'video' || !clip.source) continue
      const start = Math.max(clip.start, from)
      const end = Math.min(clip.start + clip.duration, to)
      if (end - start < 0.05) continue
      const speed = speedOf(clip)
      const piece: OcrPiece = {
        source: clip.source,
        begin: clip.sourceIn + (start - clip.start) * speed,
        end: clip.sourceIn + (end - clip.start) * speed,
        start,
        speed,
        clipId: clip.id,
      }
      const key = `${piece.source}|${piece.begin.toFixed(2)}|${piece.start.toFixed(2)}`
      if (seen.has(key)) continue
      seen.add(key)
      pieces.push(piece)
    }
  }
  return pieces
}

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
}

/**
 * Перевод бокса в пикселях исходника в доли кадра монтажа ``[x0, y0, x1, y1]``.
 * Учитывает обрезку и кадрирование клипа; если бокс целиком (или почти целиком)
 * оказался за пределами видимой области, возвращает ``null``.
 */
function mapBoxToCanvas(
  ev: OcrEvent,
  clip: ComposeClip | undefined,
  frameW: number,
  frameH: number,
): [number, number, number, number] | null {
  const srcW = Math.max(1, ev.srcWidth)
  const srcH = Math.max(1, ev.srcHeight)
  let fitW = 1
  let fitH = 1
  let cx = 0.5
  let cy = 0.5
  let cvX0 = 0
  let cvY0 = 0
  let cvX1 = 1
  let cvY1 = 1
  if (clip) {
    const shown = shownAt(clip, ev.start)
    const withRatio = (shown.ratio ?? 0) > 0 ? shown : { ...shown, ratio: srcW / srcH }
    const fitted = clipRect(withRatio, frameW, frameH)
    fitW = fitted.w
    fitH = fitted.h
    cx = shown.x
    cy = shown.y
    const left = cx - fitW / 2
    const top = cy - fitH / 2
    const cL = Math.max(0, Math.min(0.99, shown.cropLeft ?? 0))
    const cT = Math.max(0, Math.min(0.99, shown.cropTop ?? 0))
    const cR = Math.max(0, Math.min(0.99, shown.cropRight ?? 0))
    const cB = Math.max(0, Math.min(0.99, shown.cropBottom ?? 0))
    cvX0 = Math.max(0, left + cL * fitW)
    cvY0 = Math.max(0, top + cT * fitH)
    cvX1 = Math.min(1, left + (1 - cR) * fitW)
    cvY1 = Math.min(1, top + (1 - cB) * fitH)
  }
  const left = cx - fitW / 2
  const top = cy - fitH / 2
  const [bx0, by0, bx1, by1] = ev.box
  const x0 = left + (bx0 / srcW) * fitW
  const y0 = top + (by0 / srcH) * fitH
  const x1 = left + (bx1 / srcW) * fitW
  const y1 = top + (by1 / srcH) * fitH
  const ix0 = Math.max(cvX0, x0)
  const iy0 = Math.max(cvY0, y0)
  const ix1 = Math.min(cvX1, x1)
  const iy1 = Math.min(cvY1, y1)
  if (ix1 <= ix0 || iy1 <= iy0) return null
  const boxArea = Math.max(1e-8, (x1 - x0) * (y1 - y0))
  const visArea = (ix1 - ix0) * (iy1 - iy0)
  if (visArea / boxArea < 0.25) return null
  return [ix0, iy0, ix1, iy1]
}

function laneName(base: string, idx: number): string {
  return idx === 0 ? base : `${base} ${idx + 1}`
}

/** Найти текст в кадре и разложить на таймлайн (надписи + выбранный способ перекрытия). */
export async function addOcrToTimeline(options: {
  trackId: string | null
  language: string
  region: number[] | null
  ignoreWatermarks: boolean
  coverMode: OcrCoverMode
}) {
  const toast = useStore.getState().toast
  const revealQueue = useStore.getState().revealQueue
  const pieces = videoPieces(options.trackId)
  if (!pieces.length) {
    toast('На выбранной дорожке нет видеоклипов', 'error', 'ocr')
    return
  }

  const timer = window.setTimeout(() => revealQueue(), 500)
  let answer: { events: OcrEvent[]; watermarks: number } | null = null
  try {
    answer = await runBusy(() =>
      api.ocrTimeline({
        pieces,
        language: options.language,
        region: options.region,
        ignore_watermarks: options.ignoreWatermarks,
      }),
    )
  } finally {
    window.clearTimeout(timer)
  }
  if (!answer) return
  if (!answer.events.length) {
    toast(
      answer.watermarks > 0 && options.ignoreWatermarks
        ? 'Найдены только вотермарки — отключите «Игнорировать вотермарки», если нужный текст отфильтровался'
        : 'В кадре не нашлось текста',
      'error',
      'ocr',
    )
    return
  }

  const state = useCompose.getState()
  const frameW = Math.max(2, state.width)
  const frameH = Math.max(2, state.height)
  const fps = Math.max(1, state.fps || 30)
  const k = Math.min(frameW, frameH) / 1080
  const allClips = state.tracks.flatMap((track) => track.clips)

  const mapped: {
    ev: OcrEvent
    start: number
    end: number
    x0: number
    y0: number
    x1: number
    y1: number
    cy: number
    bh: number
  }[] = []
  for (const ev of answer.events) {
    const clip = allClips.find((c) => c.id === ev.clipId)
    const box = mapBoxToCanvas(ev, clip, frameW, frameH)
    if (!box) continue
    const [x0, y0, x1, y1] = box
    const f0 = Math.max(0, Math.round(ev.start * fps))
    const f1 = Math.max(f0 + 1, Math.round(ev.end * fps))
    mapped.push({
      ev,
      start: f0 / fps,
      end: f1 / fps,
      x0,
      y0,
      x1,
      y1,
      cy: (y0 + y1) / 2,
      bh: Math.max(0.01, y1 - y0),
    })
  }
  if (!mapped.length) {
    toast('В видимой области кадра не нашлось текста', 'error', 'ocr')
    return
  }

  // Стабилизация экранных полос субтитров: реплики с одинаковым числом строк в
  // одной вертикальной зоне кадра получают единую высоту и базовую линию, чтобы
  // плашки и текст не скакали вверх-вниз на каждом слове. Отдельные верхние/боковые
  // подписи образуют свои независимые группы и не трогаются.
  const bands: (typeof mapped)[] = []
  for (const item of mapped) {
    const lines = Math.max(1, item.ev.lines || 1)
    let matchedBand: (typeof mapped) | null = null
    for (const band of bands) {
      if (Math.max(1, band[0].ev.lines || 1) !== lines) continue
      const medCy = median(band.map((b) => b.cy))
      const medBh = median(band.map((b) => b.bh))
      if (
        Math.abs(item.cy - medCy) <= Math.max(0.035, 0.55 * medBh) &&
        item.bh >= medBh * 0.55 &&
        item.bh <= medBh * 1.75
      ) {
        matchedBand = band
        break
      }
    }
    if (matchedBand) matchedBand.push(item)
    else bands.push([item])
  }
  const centeredTextX = new Map<(typeof mapped)[number], number>()
  for (const band of bands) {
    if (band.length < 2) continue
    const medBh = median(band.map((b) => b.bh))
    const normal = band.filter((b) => b.bh <= medBh * 1.38)
    const ref = normal.length ? normal : band
    let bandY0 = Math.min(...ref.map((b) => b.y0))
    let bandY1 = Math.max(...ref.map((b) => b.y1))
    if (bandY1 - bandY0 > medBh * 1.35) {
      const medCy = median(ref.map((b) => b.cy))
      const half = medBh * 0.675
      bandY0 = Math.max(0, medCy - half)
      bandY1 = Math.min(1, medCy + half)
    }
    const bandCy = (bandY0 + bandY1) / 2
    const bandBh = Math.max(0.01, bandY1 - bandY0)
    const nearCenterCount = band.filter((b) => Math.abs((b.x0 + b.x1) / 2 - 0.5) <= 0.035).length
    for (const item of band) {
      if (item.bh <= medBh * 1.38) {
        item.y0 = bandY0
        item.y1 = bandY1
        item.cy = bandCy
        item.bh = bandBh
      }
      const itemCx = (item.x0 + item.x1) / 2
      if (nearCenterCount >= 3 && Math.abs(itemCx - 0.5) <= 0.025) {
        centeredTextX.set(item, 0.5)
      }
    }
  }

  // Авторазмер шрифта в долях высоты проекта (под высоту оригинала, без искусственного потолка 60 px)
  const hAll: number[] = []
  const hSingle: number[] = []
  for (const item of mapped) {
    const lines = Math.max(1, item.ev.lines || 1)
    const lh = item.bh / (1 + 1.25 * (lines - 1))
    hAll.push(lh)
    if (lines === 1) hSingle.push(lh)
  }
  const minFrac = (20 * k) / frameH
  const maxFrac = 0.45
  const medH = hSingle.length >= 3 ? median(hSingle) : hAll.length ? median(hAll) : (48 * k) / frameH
  const baseFontSize = Math.min(maxFrac, Math.max(minFrac, medH * 0.88))

  // Склейка микро-пауз в 1–2 кадра в одной вертикальной зоне, чтобы не мигало на стыках
  mapped.sort((a, b) => a.start - b.start || a.y0 - b.y0)
  const bridgeGap = 2.5 / fps
  for (let i = 0; i < mapped.length - 1; i++) {
    const cur = mapped[i]
    for (let j = i + 1; j < mapped.length; j++) {
      const nxt = mapped[j]
      const gap = nxt.start - cur.end
      if (gap > bridgeGap) break
      if (gap >= -0.005 && Math.abs(nxt.cy - cur.cy) <= Math.max(0.06, cur.bh * 1.4)) {
        cur.end = Math.max(cur.end, nxt.start)
        break
      }
    }
  }

  // Разносим пересекающиеся по времени реплики на запасные дорожки
  const lanes: (typeof mapped)[] = []
  for (const item of mapped) {
    let targetLane = lanes.find((lane) => lane[lane.length - 1].end <= item.start + 0.005)
    if (!targetLane) {
      targetLane = []
      lanes.push(targetLane)
    }
    const prev = targetLane[targetLane.length - 1]
    if (prev && item.start < prev.end) {
      item.start = prev.end
    }
    if (item.end - item.start < 0.04) item.end = item.start + 0.04
    targetLane.push(item)
  }

  const cjk = mapped.some((item) => /[\u3040-\u30ff\u4e00-\u9fff]/.test(item.ev.text))
  const padX = (14 * k) / frameW
  const padY = (14 * k) / frameH
  const blurPadX = (8 * k) / frameW
  const blurPadY = (6 * k) / frameH

  const textLanes: { name: string; role: 'text'; clips: Partial<ComposeClip>[] }[] = []
  const overlayLanes: { name: string; role: 'overlay'; clips: Partial<ComposeClip>[] }[] = []
  const overlayBase =
    options.coverMode === 'solid'
      ? 'Заливка'
      : options.coverMode === 'blur'
        ? 'Размытие'
        : options.coverMode === 'retouch'
          ? 'Ретушь'
          : ''

  lanes.forEach((laneItems, idx) => {
    const tClips: Partial<ComposeClip>[] = []
    const oClips: Partial<ComposeClip>[] = []

    for (const item of laneItems) {
      const px0 = Math.max(0, item.x0 - padX)
      const py0 = Math.max(0, item.y0 - padY)
      const px1 = Math.min(1, item.x1 + padX)
      const py1 = Math.min(1, item.y1 + padY * 1.2)
      const cx = options.coverMode === 'solid' ? (px0 + px1) / 2 : (item.x0 + item.x1) / 2
      const cy = options.coverMode === 'solid' ? (py0 + py1) / 2 : (item.y0 + item.y1) / 2
      const textX = centeredTextX.get(item) ?? cx
      const size = Math.max(0.01, px1 - px0)
      const sizeY = Math.max(0.01, py1 - py0)
      // Единая привязка границ реплики к сетке кадров: текст и парное перекрытие
      // всегда получают строго одинаковые start и duration.
      const f0 = Math.max(0, Math.round(item.start * fps))
      const f1 = Math.max(f0 + 1, Math.round(item.end * fps))
      const start = Math.round((f0 / fps) * 1000) / 1000
      const end = Math.round((f1 / fps) * 1000) / 1000
      const duration = Math.max(0.04, Math.round((end - start) * 1000) / 1000)

      const itemLines = Math.max(1, item.ev.lines || 1)
      const itemLh = item.bh / (1 + 1.25 * (itemLines - 1))
      const fontSize =
        itemLh > medH * 1.35 || itemLh < medH * 0.72
          ? Math.min(maxFrac, Math.max(minFrac, itemLh * 0.88))
          : baseFontSize
      const needStroke = options.coverMode !== 'solid'
      const strokeW = Math.round(Math.max(0.003, Math.min(0.007, fontSize * 0.08)) * 10000) / 10000

      tClips.push({
        ...TEXT_DEFAULTS,
        ...(cjk ? { font: 'Yu Gothic' } : {}),
        fontSize,
        text: item.ev.text,
        name: item.ev.text.split('\n')[0] || 'Текст',
        start,
        duration,
        x: textX,
        y: cy,
        ...(needStroke
          ? { strokeOn: true, stroke: strokeW, strokeColor: '#000000' }
          : { strokeOn: false }),
      })

      if (options.coverMode === 'solid') {
        oClips.push({
          kind: 'color',
          name: 'Заливка',
          color: '#000000',
          start,
          duration,
          x: cx,
          y: cy,
          size,
          sizeY,
          opacity: 1,
        })
      } else if (options.coverMode === 'blur') {
        const bx0 = Math.max(0, item.x0 - blurPadX)
        const by0 = Math.max(0, item.y0 - blurPadY)
        const bx1 = Math.min(1, item.x1 + blurPadX)
        const by1 = Math.min(1, item.y1 + blurPadY)
        oClips.push({
          kind: 'effect',
          name: 'Размытие',
          start,
          duration,
          x: (bx0 + bx1) / 2,
          y: (by0 + by1) / 2,
          size: Math.max(0.01, bx1 - bx0),
          sizeY: Math.max(0.01, by1 - by0),
          opacity: 1,
          effects: [{ id: newFxId(), type: 'blur', on: true, params: { strength: 14 } }],
        })
      } else if (options.coverMode === 'retouch') {
        // Запас для ретуши пропорционален высоте строки: компактный на мелких
        // субтитрах и достаточный для толстой обводки и свечения на крупных.
        const lhPx = itemLh * frameH
        const retPadX = Math.max(6 * k, Math.min(15 * k, lhPx * 0.18)) / frameW
        const retPadY = Math.max(5 * k, Math.min(12 * k, lhPx * 0.16)) / frameH
        const rx0 = Math.max(0, item.x0 - retPadX)
        const ry0 = Math.max(0, item.y0 - retPadY)
        const rx1 = Math.min(1, item.x1 + retPadX)
        const ry1 = Math.min(1, item.y1 + retPadY)
        const dlLeft = Math.round(Math.max(0, Math.min(99, rx0 * 100)) * 100) / 100
        const dlTop = Math.round(Math.max(0, Math.min(99, ry0 * 100)) * 100) / 100
        const dlW = Math.round(Math.max(1, Math.min(100 - dlLeft, (rx1 - rx0) * 100)) * 100) / 100
        const dlH = Math.round(Math.max(1, Math.min(100 - dlTop, (ry1 - ry0) * 100)) * 100) / 100
        oClips.push({
          kind: 'effect',
          name: 'Ретушь',
          start,
          duration,
          x: 0.5,
          y: 0.5,
          size: 1,
          sizeY: 0,
          opacity: 1,
          effects: [
            {
              id: newFxId(),
              type: 'delogo',
              on: true,
              params: { shape: 'rect', left: dlLeft, top: dlTop, width: dlW, height: dlH, show: 1 },
            },
          ],
        })
      }
    }

    textLanes.push({ name: laneName('Текст', idx), role: 'text', clips: tClips })
    if (overlayBase && oClips.length) {
      overlayLanes.push({ name: laneName(overlayBase, idx), role: 'overlay', clips: oClips })
    }
  })

  // Вставляем сразу НАД выбранной видеодорожкой: сначала все дорожки текста,
  // а непосредственно над видео — все дорожки перекрытия (Заливка/Размытие/Ретушь).
  const anchorTrackId = pickVideoTrackId(options.trackId)
  useCompose.getState().addOcrBatch([...textLanes, ...overlayLanes], anchorTrackId)
  toast(`Найдено реплик: ${mapped.length}`, 'ok', 'ocr')
}

/** Сохранить найденный в кадре текст отдельным файлом .srt задачей в очереди. */
export async function srtFromOcr(options: {
  trackId: string | null
  language: string
  region: number[] | null
  ignoreWatermarks: boolean
  directory: string | null
  name: string
}) {
  const { toast, upsertJob, revealQueue } = useStore.getState()
  const pieces = videoPieces(options.trackId)
  if (!pieces.length) {
    toast('На выбранной дорожке нет видеоклипов', 'error', 'ocr')
    return
  }

  const job = await runBusy(() =>
    api.ocrTimelineSrt({
      pieces,
      language: options.language,
      region: options.region,
      ignore_watermarks: options.ignoreWatermarks,
      directory: options.directory,
      name: options.name,
    }),
  )
  if (!job) return
  upsertJob(job)
  revealQueue()
}

/** Найти слово или фразу в тексте кадра на дорожке. */
export async function searchOcr(
  query: string,
  options: {
    trackId: string | null
    language: string
    region: number[] | null
    ignoreWatermarks: boolean
  },
) {
  const toast = useStore.getState().toast
  const pieces = videoPieces(options.trackId)
  if (!pieces.length) {
    toast('На выбранной дорожке нет видеоклипов', 'error', 'ocr')
    return []
  }
  if (!query.trim()) return []
  const revealQueue = useStore.getState().revealQueue
  const timer = window.setTimeout(() => revealQueue(), 500)
  try {
    const answer = await runBusy(() =>
      api.ocrSearch({
        pieces,
        query,
        language: options.language,
        region: options.region,
        ignore_watermarks: options.ignoreWatermarks,
      }),
    )
    return answer?.hits ?? []
  } finally {
    window.clearTimeout(timer)
  }
}
