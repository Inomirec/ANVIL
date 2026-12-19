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
  speedOf,
  TEXT_DEFAULTS,
  useCompose,
  type ComposeClip,
} from '../composeStore'
import { useStore } from '../store'
import { api } from './api'

export interface OcrStatus {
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
    .map((track, index) => ({ track, number: index + 1 }))
    .filter(({ track }) => track.kind === 'video' && !track.muted && track.clips.some((clip) => clip.kind === 'video'))
}

/** Какую видеодорожку сканировать по умолчанию (выбранная или первая видеодорожка с роликом). */
export function pickVideoTrackId(preferred: string | null): string | null {
  const tracks = videoTracks()
  if (preferred && tracks.some(({ track }) => track.id === preferred)) return preferred
  return tracks[0]?.track.id ?? null
}

/** Нижняя зона поиска субтитров: шире для вертикальных кадров/роликов и компактнее для остальных. */
export function bottomOcrRegion(trackId: string | null): [number, number, number, number] {
  const { tracks, width, height } = useCompose.getState()
  if (height > width) return [0, 0.6, 1, 1]
  const chosen = pickVideoTrackId(trackId)
  const track = tracks.find((item) => item.id === chosen && !item.muted)
  const hasVerticalClip = track?.clips.some(
    (clip) => clip.kind === 'video' && (clip.ratio ?? 0) > 0 && (clip.ratio ?? 0) < 0.95,
  )
  return hasVerticalClip ? [0, 0.6, 1, 1] : [0, 0.72, 1, 1]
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

/** Перевод бокса в пикселях исходника в доли кадра монтажа ``[x0, y0, x1, y1]``. */
function mapBoxToCanvas(
  ev: OcrEvent,
  clip: ComposeClip | undefined,
  frameW: number,
  frameH: number,
): [number, number, number, number] {
  const srcW = Math.max(1, ev.srcWidth)
  const srcH = Math.max(1, ev.srcHeight)
  let fitW = 1
  let fitH = 1
  let cx = 0.5
  let cy = 0.5
  if (clip) {
    const withRatio = (clip.ratio ?? 0) > 0 ? clip : { ...clip, ratio: srcW / srcH }
    const fitted = clipRect(withRatio, frameW, frameH)
    fitW = fitted.w
    fitH = fitted.h
    cx = clip.x
    cy = clip.y
  }
  const left = cx - fitW / 2
  const top = cy - fitH / 2
  const [bx0, by0, bx1, by1] = ev.box
  return [
    left + (bx0 / srcW) * fitW,
    top + (by0 / srcH) * fitH,
    left + (bx1 / srcW) * fitW,
    top + (by1 / srcH) * fitH,
  ]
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
    toast('В кадре не нашлось текста', 'error', 'ocr')
    return
  }

  const state = useCompose.getState()
  const frameW = Math.max(2, state.width)
  const frameH = Math.max(2, state.height)
  const fps = Math.max(1, state.fps || 30)
  const k = Math.min(frameW, frameH) / 1080
  const allClips = state.tracks.flatMap((track) => track.clips)

  const mapped = answer.events.map((ev) => {
    const clip = allClips.find((c) => c.id === ev.clipId)
    const [x0, y0, x1, y1] = mapBoxToCanvas(ev, clip, frameW, frameH)
    const f0 = Math.max(0, Math.round(ev.start * fps))
    const f1 = Math.max(f0 + 1, Math.round(ev.end * fps))
    return {
      ev,
      start: f0 / fps,
      end: f1 / fps,
      x0,
      y0,
      x1,
      y1,
      cy: (y0 + y1) / 2,
      bh: Math.max(0.01, y1 - y0),
    }
  })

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

  const textLanes: { name: string; clips: Partial<ComposeClip>[] }[] = []
  const overlayLanes: { name: string; clips: Partial<ComposeClip>[] }[] = []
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
      const cx = (px0 + px1) / 2
      const cy = (py0 + py1) / 2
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
        x: cx,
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
        oClips.push({
          kind: 'effect',
          name: 'Размытие',
          start,
          duration,
          x: cx,
          y: cy,
          size,
          sizeY,
          opacity: 1,
          effects: [{ id: newFxId(), type: 'blur', on: true, params: { strength: 14 } }],
        })
      } else if (options.coverMode === 'retouch') {
        oClips.push({
          kind: 'effect',
          name: 'Ретушь',
          start,
          duration,
          x: cx,
          y: cy,
          size,
          sizeY,
          opacity: 1,
          effects: [
            { id: newFxId(), type: 'delogo', on: true, params: { left: 0, top: 0, width: 100, height: 100, show: 0 } },
          ],
        })
      }
    }

    textLanes.push({ name: laneName('Текст', idx), clips: tClips })
    if (overlayBase && oClips.length) {
      overlayLanes.push({ name: laneName(overlayBase, idx), clips: oClips })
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
