import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { Magnet, Maximize, ZoomIn, ZoomOut } from 'lucide-react'
import type { ReactNode } from 'react'
import { timecode } from '../lib/format'
import { loadPrefs, onPrefs } from '../lib/prefs'
import type { FilmstripInfo, SceneInfo, WaveformDetail } from '../lib/types'
import { drawSignedWave, useWaveDetail } from '../lib/waveDetail'
import { SceneStrip } from './SceneStrip'
import { IconButton } from './ui'
import { FadeCurveMenu } from './FadeCurveMenu'
import { fadeClip, shownCurve, type FadeCurve } from '../lib/fades'

type Drag =
  | { kind: 'playhead' }
  | { kind: 'in' }
  | { kind: 'out' }
  | { kind: 'fade'; lane: Lane; side: 'in' | 'out' }
  | { kind: 'pan'; grabX: number; startAt: number }
  // Линию громкости тянут вверх-вниз, поэтому запоминаем границы дорожки:
  // по ним считается доля, а искать элемент на каждом движении не нужно.
  | { kind: 'volume'; top: number; height: number }
  | null

export type Lane = 'video' | 'audio'

/** Затухание одной дорожки: длины в секундах и формы (`lib/fades.ts`). */
export interface LaneFade {
  in: number
  out: number
  inCurve?: FadeCurve
  outCurve?: FadeCurve
}

/** Затухания по дорожкам. */
export interface Fades {
  video: LaneFade
  audio: LaneFade
}

/** Радиус прилипания и радиус захвата метки, в пикселях. */
const SNAP_PIXELS = 10
const PLAYHEAD_SNAP = 8
const GRAB_PIXELS = 14

export const emptyFades: Fades = { video: { in: 0, out: 0 }, audio: { in: 0, out: 0 } }

const STRIP_HEIGHT = 72
const WAVE_HEIGHT = 56
const TIMELINE_EXTRA_KEY = 'sgh.mediaTimelineExtra'
const MAX_EXTRA_HEIGHT = 200

function loadTimelineExtra(): number {
  try {
    const raw = localStorage.getItem(TIMELINE_EXTRA_KEY)
    if (!raw) return 0
    const value = Number(raw)
    return Number.isFinite(value) && value >= 0 ? Math.min(MAX_EXTRA_HEIGHT, Math.round(value)) : 0
  } catch {
    return 0
  }
}
/** Самый мелкий видимый кусок таймлайна — вплоть до отдельных колебаний волны. */
const MIN_VISIBLE_SECONDS = 0.02

const clamp = (value: number, low: number, high: number) =>
  Math.min(Math.max(value, low), high)

/**
 * Таймлайн в духе монтажных программ: отдельная дорожка видео с кадрами и
 * отдельная дорожка звука с осциллограммой. Метки In/Out общие, а затухание
 * у каждой дорожки своё — его тянут за уголок.
 *
 * Дорожку можно приблизить: на часовом видео иначе не поставить метку точнее
 * чем «плюс-минус полминуты». Приближение всегда идёт к игле воспроизведения,
 * а под дорожкой появляется полоса прокрутки.
 */
export function Timeline({
  duration,
  currentTime,
  inPoint,
  outPoint,
  onSeek,
  onChangeIn,
  onChangeOut,
  peaks,
  peaksTotal,
  peaksLoading,
  audioPath,
  audioTrack = 0,
  waveGain = 1,
  strip,
  stripLoading,
  scenes,
  draftScenes,
  thumbUrl,
  keyframes,
  fps,
  hasVideo = true,
  hasAudio = true,
  fades,
  volume,
  onVolumeChange,
  onFadesChange,
  playing = false,
  toolbar,
  framesOff = false,
}: {
  duration: number
  currentTime: number
  inPoint: number | null
  outPoint: number | null
  onSeek: (time: number) => void
  onChangeIn: (time: number | null) => void
  onChangeOut: (time: number | null) => void
  peaks?: number[] | null
  peaksTotal?: number
  peaksLoading?: boolean
  /** Путь к файлу звука для детальной волны при сильном приближении. */
  audioPath?: string
  /** Номер звуковой дорожки внутри файла (0 — первая). */
  audioTrack?: number
  /** Вертикальный масштаб отображения волны (Shift+↑/↓). */
  waveGain?: number
  strip?: FilmstripInfo | null
  stripLoading?: boolean
  /** Кадры по сценам: если пришли, лента рисуется по ним. */
  scenes?: SceneInfo | null
  /** Черновая лента на всю длину — лежит под постепенно подгружаемыми сценами, чтобы справа не было серой пустоты. */
  draftScenes?: SceneInfo | null
  /** Статичная миниатюра ролика — спокойно заполняет дорожку в первые секунды, пока готова черновая лента. */
  thumbUrl?: string
  /** Опорные кадры видео в режиме «Без сжатия» — рисуются белыми линиями на дорожке видео. */
  keyframes?: number[] | null
  /** Кадров в секунду: метки и игла встают на кадры. */
  fps?: number
  hasVideo?: boolean
  hasAudio?: boolean
  fades?: Fades
  onFadesChange?: (fades: Fades) => void
  /** Громкость дорожки: 1 — как есть, 0 — совсем без звука. */
  volume?: number
  onVolumeChange?: (volume: number) => void
  playing?: boolean
  /**
   * Панель над таймлайном — тремя частями, как в монтаже: слева время и
   * отрезок, посередине просмотр (держится по центру и не ездит), справа —
   * флажки I/O, магнит, масштаб и полный экран.
   */
  toolbar?: { left?: ReactNode; center?: ReactNode; right?: ReactNode; farRight?: ReactNode }
  /** Кадры на дорожке видео выключены в настройках — дорожка остаётся пустой. */
  framesOff?: boolean
}) {
  const trackRef = useRef<HTMLDivElement>(null)
  const hoverLineRef = useRef<HTMLDivElement>(null)
  const [drag, setDrag] = useState<Drag>(null)
  // Меню формы затухания — по правой кнопке на уголке.
  const [fadeMenu, setFadeMenu] = useState<{ x: number; y: number; lane: Lane; side: 'in' | 'out' } | null>(null)
  const [zoom, setZoom] = useState(1)
  // Ширина дорожки в пикселях: ленте по сценам нужно знать, сколько плиток
  // помещается.
  const [trackWidth, setTrackWidth] = useState(0)
  useEffect(() => {
    const track = trackRef.current
    if (!track) return
    const measure = () => setTrackWidth(track.getBoundingClientRect().width)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(track)
    window.addEventListener('resize', measure)
    return () => {
      observer.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [])
  const [viewStart, setViewStart] = useState(0)

  const safeDuration = duration > 0 ? duration : 1
  // Приближать дальше, чем «полсекунды на всю ширину», смысла нет.
  const maxZoom = Math.max(1, safeDuration / MIN_VISIBLE_SECONDS)
  const span = safeDuration / zoom
  const start = clamp(viewStart, 0, Math.max(safeDuration - span, 0))
  const end = start + span

  const toRatio = (time: number) => (time - start) / span

  const from = inPoint ?? 0
  const to = outPoint ?? safeDuration
  const trimSpan = Math.max(to - from, 0.01)
  const activeFades = fades ?? emptyFades

  // Высоту таймлайна можно тянуть за верхний край, чтобы лучше видеть волну
  // или ленту кадров. Двойной клик возвращает обычную высоту.
  const [extraHeight, setExtraHeight] = useState<number>(loadTimelineExtra)
  const startTimelineResize = (event: React.MouseEvent) => {
    if (event.button !== 0) return
    event.preventDefault()
    const startY = event.clientY
    const startExtra = extraHeight
    const maxExtra = Math.min(MAX_EXTRA_HEIGHT, Math.max(80, Math.floor(window.innerHeight * 0.32)))
    let latest = startExtra
    const onMove = (moveEvent: MouseEvent) => {
      latest = Math.round(clamp(startExtra + (startY - moveEvent.clientY), 0, maxExtra))
      setExtraHeight(latest)
    }
    const onUp = () => {
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      try {
        localStorage.setItem(TIMELINE_EXTRA_KEY, String(latest))
      } catch {
        // Запомнится до перезапуска.
      }
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }
  const resetTimelineResize = () => {
    setExtraHeight(0)
    try {
      localStorage.removeItem(TIMELINE_EXTRA_KEY)
    } catch {
      // Игнорируем ошибку хранилища.
    }
  }

  // Прилипание меток к игле и иглы к меткам. Кому мешает — выключает магнит.
  const [snap, setSnap] = useState(
    () => localStorage.getItem('sgh.snap') !== 'off',
  )
  useEffect(() => {
    localStorage.setItem('sgh.snap', snap ? 'on' : 'off')
  }, [snap])

  /** Сколько секунд «весит» один пиксель дорожки. */
  const secondsPerPixel = useCallback(() => {
    const track = trackRef.current
    if (!track) return 0
    const rect = track.getBoundingClientRect()
    return rect.width ? span / rect.width : 0
  }, [span])

  // Положение иглы и меток держим в ссылках, чтобы обработчики на window
  // всегда видели свежие значения.
  const currentTimeRef = useRef(currentTime)
  currentTimeRef.current = currentTime
  const inPointRef = useRef(inPoint)
  inPointRef.current = inPoint
  const outPointRef = useRef(outPoint)
  outPointRef.current = outPoint

  /** Притягивает время границы I/O к игле, если мышь подошла к ней вплотную. */
  const withSnap = useCallback(
    (time: number) => {
      if (!snap) return time
      const needle = currentTimeRef.current
      const threshold = secondsPerPixel() * SNAP_PIXELS
      return Math.abs(time - needle) <= threshold ? needle : time
    },
    [snap, secondsPerPixel],
  )

  /** Притягивает иглу к границам отрезка I/O при включённом магните. */
  const withPlayheadSnap = useCallback(
    (time: number) => {
      if (!snap) return time
      const threshold = secondsPerPixel() * PLAYHEAD_SNAP
      let best = time
      let bestDist = threshold
      const points = [inPointRef.current, outPointRef.current]
      for (const point of points) {
        if (point === null) continue
        const dist = Math.abs(time - point)
        if (dist <= bestDist) {
          bestDist = dist
          best = point
        }
      }
      return best
    },
    [snap, secondsPerPixel],
  )

  const timeAt = useCallback(
    (clientX: number) => {
      const track = trackRef.current
      if (!track) return 0
      const rect = track.getBoundingClientRect()
      const ratio = clamp((clientX - rect.left) / rect.width, 0, 1)
      const time = start + ratio * span
      // На кадр, а не между кадрами — и игла, и метки.
      return fps ? Math.min(Math.round(time * fps) / fps, safeDuration) : time
    },
    [start, span, fps, safeDuration],
  )

  /** Меняет масштаб, оставляя иглу в центре — размечают именно по ней. */
  const applyZoom = useCallback(
    (next: number, anchor?: number) => {
      const level = clamp(next, 1, maxZoom)
      if (Math.abs(level - zoom) < 1e-6) return
      const nextSpan = safeDuration / level
      const focus = anchor ?? currentTime
      setZoom(level)
      setViewStart(clamp(focus - nextSpan / 2, 0, Math.max(safeDuration - nextSpan, 0)))
    },
    [zoom, maxZoom, safeDuration, currentTime],
  )

  // Колесо над дорожкой — привычный способ приближать.
  useEffect(() => {
    const track = trackRef.current
    if (!track) return
    const onWheel = (event: WheelEvent) => {
      event.preventDefault()
      applyZoom(zoom * (event.deltaY < 0 ? 1.35 : 1 / 1.35))
    }
    track.addEventListener('wheel', onWheel, { passive: false })
    return () => track.removeEventListener('wheel', onWheel)
  }, [applyZoom, zoom])

  // При воспроизведении окно едет следом, иначе игла сразу убегает за край.
  useEffect(() => {
    if (!playing || zoom === 1) return
    if (currentTime < start || currentTime > end) {
      setViewStart(clamp(currentTime - span / 2, 0, Math.max(safeDuration - span, 0)))
    }
  }, [playing, currentTime, start, end, span, safeDuration, zoom])

  // Новый файл — новый масштаб.
  useEffect(() => {
    setZoom(1)
    setViewStart(0)
  }, [duration])

  const applyDrag = useCallback(
    (mode: Drag, event: PointerEvent) => {
      if (!mode) return
      if (mode.kind === 'pan') {
        const track = trackRef.current
        if (!track) return
        const rect = track.getBoundingClientRect()
        const moved = ((event.clientX - mode.grabX) / rect.width) * safeDuration
        setViewStart(clamp(mode.startAt + moved, 0, Math.max(safeDuration - span, 0)))
        return
      }

      if (mode.kind === 'volume') {
        if (!onVolumeChange || mode.height <= 0) return
        const level = 1 - (event.clientY - mode.top) / mode.height
        // У краёв защёлкиваем: попасть мышью ровно в ноль или единицу трудно,
        // а нужны чаще всего именно они — «без звука» и «как есть».
        const snapped = level < 0.06 ? 0 : level > 0.94 ? 1 : level
        onVolumeChange(clamp(snapped, 0, 1))
        return
      }

      const time = timeAt(event.clientX)
      if (mode.kind === 'playhead') {
        onSeek(withPlayheadSnap(time))
      } else if (mode.kind === 'in') {
        // Точка In не должна перепрыгнуть за Out — оставляем зазор в кадр.
        const limit = outPoint !== null ? Math.max(outPoint - 0.04, 0) : safeDuration
        onChangeIn(Math.min(withSnap(time), limit))
      } else if (mode.kind === 'out') {
        const limit = inPoint !== null ? inPoint + 0.04 : 0
        onChangeOut(Math.max(withSnap(time), limit))
      } else if (mode.kind === 'fade' && onFadesChange) {
        const raw = mode.side === 'in' ? time - from : to - time
        // Появление и уход вместе — не длиннее отрезка.
        const other = activeFades[mode.lane][mode.side === 'in' ? 'out' : 'in'] ?? 0
        const value = clamp(raw, 0, Math.max(0, trimSpan - other))
        onFadesChange({
          ...activeFades,
          [mode.lane]: {
            ...activeFades[mode.lane],
            [mode.side]: Math.round(value * 100) / 100,
          },
        })
      }
    },
    [
      inPoint, outPoint, onChangeIn, onChangeOut, onSeek, safeDuration, span,
      from, to, trimSpan, activeFades, onFadesChange, timeAt, withSnap, withPlayheadSnap,
    ],
  )

  useEffect(() => {
    if (!drag) return
    const onMove = (event: PointerEvent) => applyDrag(drag, event)
    const onUp = () => setDrag(null)
    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    return () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
    }
  }, [drag, applyDrag])

  // Деления шкалы считаем по видимому куску, а не по всей длине.
  const { ticks, tickStep } = useMemo(() => {
    const steps = [
      0.002, 0.005, 0.01, 0.02, 0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600, 900, 1800, 3600,
    ]
    const width = trackWidth || 600
    const step = steps.find((candidate) => (candidate / span) * width >= 70) ?? 3600
    const result: number[] = []
    for (let time = Math.ceil(start / step) * step; time <= end; time += step) {
      result.push(Math.round(time * 1000) / 1000)
    }
    return { ticks: result, tickStep: step }
  }, [span, start, end, trackWidth])

  const tickLabel = (value: number) => {
    if (tickStep < 0.01) {
      const totalMs = Math.round(value * 1000)
      const sec = Math.floor(totalMs / 1000)
      const ms = totalMs % 1000
      return `${timecode(sec)}.${String(ms).padStart(3, '0')}`
    }
    return tickStep < 1 ? timecode(value, true) : timecode(value)
  }

  const selection = { from: toRatio(from), to: toRatio(to) }
  // Метки что-то отрезают — только тогда отрезок подсвечен на линейке.
  const cutting = from > 0.05 || to < safeDuration - 0.05
  // Без кадров дорожка видео всё равно нужна: на ней тянут затухание картинки.
  const showStrip = hasVideo && (framesOff || Boolean(strip || stripLoading || scenes))
  const zoomed = zoom > 1.01
  // Распределяем добавленную высоту между видимыми дорожками.
  const stripHeight = showStrip
    ? STRIP_HEIGHT + (hasAudio ? Math.round(extraHeight * 0.55) : extraHeight)
    : STRIP_HEIGHT
  const waveHeight = hasAudio
    ? WAVE_HEIGHT + (showStrip ? Math.round(extraHeight * 0.45) : extraHeight)
    : WAVE_HEIGHT

  const startDrag = (event: React.PointerEvent, mode: Drag) => {
    event.stopPropagation()
    event.currentTarget.setPointerCapture(event.pointerId)
    if (hoverLineRef.current) hoverLineRef.current.style.display = 'none'
    setDrag(mode)
  }

  const updateHover = (clientX: number) => {
    const line = hoverLineRef.current
    if (!line) return
    if (drag) {
      line.style.display = 'none'
      return
    }
    const ratio = toRatio(timeAt(clientX))
    if (ratio < 0 || ratio > 1) {
      line.style.display = 'none'
      return
    }
    line.style.display = ''
    if (trackWidth > 0) {
      const dpr = window.devicePixelRatio || 1
      line.style.left = `${Math.round(ratio * trackWidth * dpr) / dpr}px`
      line.style.width = `${Math.max(1, Math.round(dpr)) / dpr}px`
    } else {
      line.style.left = `${ratio * 100}%`
    }
  }

  const clearHover = () => {
    if (hoverLineRef.current) hoverLineRef.current.style.display = 'none'
  }

  const seekFromRuler = (event: React.PointerEvent) => {
    event.stopPropagation()
    event.currentTarget.setPointerCapture(event.pointerId)
    clearHover()
    setDrag({ kind: 'playhead' })
    onSeek(withPlayheadSnap(timeAt(event.clientX)))
  }

  return (
    <div className="relative select-none border-t border-line-soft bg-surface">
      {/* Ручка растягивания таймлайна вверх — как у очереди задач и в монтаже. */}
      <div
        onMouseDown={startTimelineResize}
        onDoubleClick={resetTimelineResize}
        title="Потяните вверх или вниз, чтобы изменить высоту таймлайна. Двойной клик — обычная высота"
        className="absolute inset-x-0 -top-1 z-30 h-2 cursor-ns-resize transition-colors hover:bg-accent/45"
      />
      {/* Панель тремя частями, как в монтаже: середина — просмотр — стоит
          по центру и не ездит, когда по краям что-то появляется. */}
      <div className="@container flex h-9 items-center gap-2 border-b border-line-soft px-3">
        <div className="flex min-w-0 flex-auto items-center gap-1.5 overflow-hidden">{toolbar?.left}</div>
        <div className="flex shrink-0 items-center gap-0.5">{toolbar?.center}</div>
        <div className="flex min-w-0 flex-auto items-center justify-end gap-0.5 overflow-hidden">
          {toolbar?.right}
          {toolbar?.right && <span className="mx-0.5 h-4 w-px shrink-0 bg-line-soft" />}
          <IconButton className="h-7 w-7"
            onClick={() => setSnap(!snap)}
            active={snap}
            title={
              snap
                ? 'Магнит включён: игла и границы отрезка прилипают друг к другу'
                : 'Магнит выключен: игла и границы ставятся точно по мыши'
            }
          >
            <Magnet size={14} />
          </IconButton>
          <IconButton className="h-7 w-7" onClick={() => applyZoom(zoom / 1.6)} disabled={!zoomed} title="Отдалить (колесо мыши вниз)">
            <ZoomOut size={14} />
          </IconButton>
          <IconButton className="h-7 w-7"
            onClick={() => applyZoom(zoom * 1.6)}
            disabled={zoom >= maxZoom - 0.01}
            title="Приблизить к игле (колесо мыши вверх)"
          >
            <ZoomIn size={14} />
          </IconButton>
          <IconButton className="h-7 w-7"
            onClick={() => {
              setZoom(1)
              setViewStart(0)
            }}
            disabled={!zoomed}
            title={zoomed ? `Показать целиком (сейчас ×${zoom < 10 ? zoom.toFixed(1) : Math.round(zoom)})` : 'Показать целиком'}
          >
            <Maximize size={14} />
          </IconButton>
          {toolbar?.farRight && (
            <>
              <span className="mx-0.5 h-4 w-px shrink-0 bg-line-soft" />
              {toolbar.farRight}
            </>
          )}
        </div>
      </div>

      <div className="px-3 pb-2">
        <div ref={trackRef} className="relative">
          {/* Линейка со временем: приподнятые подписи с зазором снизу, как в
              монтаже, чтобы цифры не слипались с дорожками и не перекрывались
              засечками ключевых кадров в режиме «Без перекодирования». */}
          <div
            className="relative h-7 cursor-pointer overflow-hidden border-b border-line-soft bg-surface"
            onPointerDown={seekFromRuler}
            onPointerMove={(event) => updateHover(event.clientX)}
            onPointerLeave={clearHover}
            title="Нажмите или тяните — игла пойдёт сюда"
          >
            {/* Отрезок между метками — подсветкой и верхней линией, как в монтаже. */}
            {cutting && (
              <>
                <div
                  className="pointer-events-none absolute top-0 h-full bg-accent/14"
                  style={{
                    left: `${clamp(selection.from, 0, 1) * 100}%`,
                    width: `${Math.max(clamp(selection.to, 0, 1) - clamp(selection.from, 0, 1), 0) * 100}%`,
                    borderTop: '2px solid rgba(90, 166, 158, 0.55)',
                  }}
                />
                {selection.from >= 0 && selection.from <= 1 && (
                  <div
                    className="pointer-events-none absolute top-0 h-full w-px bg-accent-soft/80 text-accent-soft"
                    style={{ left: `${selection.from * 100}%` }}
                  >
                    <svg width="8" height="8" viewBox="0 0 8 8" className="absolute left-0 top-0">
                      <polygon points="0,0 8,0 0,8" fill="currentColor" />
                    </svg>
                  </div>
                )}
                {selection.to >= 0 && selection.to <= 1 && (
                  <div
                    className="pointer-events-none absolute top-0 h-full w-px bg-accent-soft/80 text-accent-soft"
                    style={{ left: `${selection.to * 100}%` }}
                  >
                    <svg width="8" height="8" viewBox="0 0 8 8" className="absolute right-0 top-0">
                      <polygon points="0,0 8,0 8,8" fill="currentColor" />
                    </svg>
                  </div>
                )}
              </>
            )}
            {/* Черта на каждом кадре — когда приблизили так, что кадр шире
                нескольких пикселей. */}
            {fps && trackWidth > 0 && trackWidth / span / fps >= 6 && (
              <div
                className="pointer-events-none absolute inset-x-0 bottom-0 h-1.5"
                style={{
                  backgroundImage: `repeating-linear-gradient(to right, rgba(255,255,255,0.22) 0 1px, transparent 1px ${trackWidth / span / fps}px)`,
                  backgroundPositionX: `${-((start * fps) % 1) * (trackWidth / span / fps)}px`,
                }}
              />
            )}
            {ticks.map((tick) => (
              <div key={tick} className="pointer-events-none absolute top-0 h-full" style={{ left: `${toRatio(tick) * 100}%` }}>
                <div className="h-2 w-px bg-line" />
                <span className="ml-1 block -translate-y-[3px] whitespace-nowrap font-mono text-[9.5px] leading-none tabular-nums text-ink-faint">
                  {tickLabel(tick)}
                </span>
              </div>
            ))}
            {/* Засечки ключевых кадров по самому низу линейки (режим «Без перекодирования»):
                подписи времени приподняты выше, поэтому треугольники их не закрывают. */}
            {keyframes && keyframes.length > 0 && (() => {
              let activeCutKf: number | null = null
              if (cutting && from > 0.05) {
                for (const kf of keyframes) {
                  if (kf <= from + 1e-4) activeCutKf = kf
                  else break
                }
              }
              const widthPx = trackWidth || 600
              const minGapSec = (7 / widthPx) * span
              let lastShown = -Infinity
              const marks: { t: number; active: boolean }[] = []
              for (const kf of keyframes) {
                if (kf <= 0.001 || kf < start || kf > end) continue
                const isActive = activeCutKf !== null && Math.abs(kf - activeCutKf) < 1e-4
                if (isActive || kf - lastShown >= minGapSec) {
                  marks.push({ t: kf, active: isActive })
                  lastShown = kf
                }
              }
              if (
                activeCutKf !== null &&
                activeCutKf >= start &&
                activeCutKf <= end &&
                !marks.some((m) => m.active)
              ) {
                marks.push({ t: activeCutKf, active: true })
              }
              return marks.map((m) => (
                <div
                  key={m.t}
                  className="pointer-events-none absolute bottom-0 z-[3] -translate-x-1/2"
                  style={{
                    left: `${toRatio(m.t) * 100}%`,
                    width: 0,
                    height: 0,
                    borderLeft: '3.5px solid transparent',
                    borderRight: '3.5px solid transparent',
                    borderTop: m.active ? '5px solid #f0a35e' : '5px solid #d4d4d4',
                  }}
                />
              ))
            })()}
          </div>

          <div
            className="relative cursor-pointer overflow-hidden bg-surface-2"
            onPointerDown={(event) => {
              event.currentTarget.setPointerCapture(event.pointerId)
              // Промах по узкой метке раньше уводил иглу в точку клика, и
              // размеченный кадр терялся. Рядом с границей считаем, что тянут
              // именно её, — игла остаётся там, где её поставили.
              const time = timeAt(event.clientX)
              const near = secondsPerPixel() * GRAB_PIXELS
              if (inPoint !== null && Math.abs(time - inPoint) <= near) {
                setDrag({ kind: 'in' })
                return
              }
              if (outPoint !== null && Math.abs(time - outPoint) <= near) {
                setDrag({ kind: 'out' })
                return
              }
              clearHover()
              setDrag({ kind: 'playhead' })
              onSeek(withPlayheadSnap(time))
            }}
            onPointerMove={(event) => updateHover(event.clientX)}
            onPointerLeave={clearHover}
          >
            {fadeMenu && onFadesChange && (
              <FadeCurveMenu
                at={fadeMenu}
                side={fadeMenu.side}
                current={shownCurve(
                  activeFades[fadeMenu.lane][fadeMenu.side === 'in' ? 'inCurve' : 'outCurve'],
                  fadeMenu.side,
                  fadeMenu.lane === 'audio',
                )}
                onPick={(curve) =>
                  onFadesChange({
                    ...activeFades,
                    [fadeMenu.lane]: {
                      ...activeFades[fadeMenu.lane],
                      [fadeMenu.side === 'in' ? 'inCurve' : 'outCurve']: curve,
                    },
                  })
                }
                onClose={() => setFadeMenu(null)}
              />
            )}

            {/* Дорожка видео */}
            {showStrip && (
              <TrackLane
                height={stripHeight}
                label="Видео"
                selection={selection}
                fade={activeFades.video}
                trimSpan={trimSpan}
                editable={Boolean(onFadesChange)}
                onFadeDown={(event, side) => startDrag(event, { kind: 'fade', lane: 'video', side })}
                onFadeMenu={(event, side) => setFadeMenu({ x: event.clientX, y: event.clientY, lane: 'video', side })}
              >
                {framesOff ? (
                  <div className="h-full w-full bg-surface-3/40" />
                ) : scenes && trackWidth > 0 ? (
                  <div className="relative h-full w-full">
                    {scenes.partial && draftScenes ? (
                      <SceneStrip info={draftScenes} from={start} to={end} width={trackWidth} height={stripHeight} />
                    ) : scenes.partial && thumbUrl ? (
                      <div
                        className="absolute inset-0 bg-surface-3/40 bg-repeat-x bg-[length:auto_100%] opacity-50"
                        style={{ backgroundImage: `url(${thumbUrl})` }}
                      />
                    ) : null}
                    <SceneStrip info={scenes} from={start} to={end} width={trackWidth} height={stripHeight} />
                  </div>
                ) : strip ? (
                  <FilmStrip strip={strip} height={stripHeight} view={{ start, span, total: safeDuration }} />
                ) : thumbUrl ? (
                  <div
                    className="h-full w-full bg-surface-3/40 bg-repeat-x bg-[length:auto_100%] opacity-50"
                    style={{ backgroundImage: `url(${thumbUrl})` }}
                  />
                ) : (
                  <div className="h-full w-full bg-surface-3/40" />
                )}
                {/* Одна контрастная линия с тёмной каймой ровно в месте реального
                    реза по ключевому кадру (если поставлена левая метка «От»):
                    читается одинаково чётко и на тёмной, и на ярко-белой сцене. */}
                {keyframes && keyframes.length > 0 && cutting && from > 0.05 && (() => {
                  let activeCutKf: number | null = null
                  for (const kf of keyframes) {
                    if (kf <= from + 1e-4) activeCutKf = kf
                    else break
                  }
                  if (activeCutKf === null || activeCutKf < start || activeCutKf > end) return null
                  return (
                    <div className="pointer-events-none absolute inset-0 z-[3]">
                      <div
                        className="absolute inset-y-0 w-[2px] -translate-x-1/2 bg-white shadow-[-1px_0_0_rgba(0,0,0,0.85),1px_0_0_rgba(0,0,0,0.85)]"
                        style={{ left: `${toRatio(activeCutKf) * 100}%` }}
                      />
                    </div>
                  )
                })()}
              </TrackLane>
            )}

            {/* Дорожка звука */}
            {hasAudio && (
              <TrackLane
                height={waveHeight}
                label="Звук"
                selection={selection}
                fade={activeFades.audio}
                sound
                trimSpan={trimSpan}
                editable={Boolean(onFadesChange)}
                onFadeDown={(event, side) => startDrag(event, { kind: 'fade', lane: 'audio', side })}
                onFadeMenu={(event, side) => setFadeMenu({ x: event.clientX, y: event.clientY, lane: 'audio', side })}
                volume={onVolumeChange ? (volume ?? 1) : undefined}
                onVolumeDown={(event) => {
                  const lane = (event.currentTarget as HTMLElement).closest('[data-lane]')
                  const rect = lane?.getBoundingClientRect()
                  if (rect) startDrag(event, { kind: 'volume', top: rect.top, height: rect.height })
                }}
              >
                <Waveform
                  peaks={peaks}
                  totalBuckets={peaksTotal}
                  loading={peaksLoading}
                  audioPath={audioPath}
                  audioTrack={audioTrack}
                  waveGain={waveGain}
                  trackWidth={trackWidth}
                  view={{ start, span, total: safeDuration }}
                />
              </TrackLane>
            )}

            {!showStrip && !hasAudio && <div style={{ height: waveHeight }} />}

            {/* Затемнение областей вне выделения */}
            <div
              className="pointer-events-none absolute inset-y-0 left-0 bg-base/70"
              style={{ width: `${clamp(selection.from, 0, 1) * 100}%` }}
            />
            <div
              className="pointer-events-none absolute inset-y-0 right-0 bg-base/70"
              style={{ width: `${clamp(1 - selection.to, 0, 1) * 100}%` }}
            />

            {/* Маркеры отрезка */}
            <Handle
              side="in"
              ratio={selection.from}
              onPointerDown={(event) => startDrag(event, { kind: 'in' })}
            />
            <Handle
              side="out"
              ratio={selection.to}
              onPointerDown={(event) => startDrag(event, { kind: 'out' })}
            />
          </div>

          {/* Позиция курсора мыши — через линейку и дорожки (обновляется напрямую без перерисовки React). */}
          <div
            ref={hoverLineRef}
            className="pointer-events-none absolute inset-y-0 w-px bg-ink/25"
            style={{ display: 'none' }}
          />

          {/* Игла воспроизведения — красная, как в монтаже: тонкая линия через
              линейку и дорожки и квадратная головка сверху на линейке. Привязана
              к физическим пикселям экрана, чтобы ширина не прыгала на 1 px при движении. */}
          {(() => {
            const dpr = window.devicePixelRatio || 1
            const ratio = toRatio(currentTime)
            const left =
              trackWidth > 0
                ? Math.round(ratio * trackWidth * dpr) / dpr
                : `${ratio * 100}%`
            const lineWidth = Math.max(1, Math.round(dpr)) / dpr
            return (
              <div
                className="pointer-events-none absolute inset-y-0 z-30 bg-danger"
                style={{
                  left,
                  width: lineWidth,
                  display: currentTime < start || currentTime > end ? 'none' : undefined,
                }}
              >
                <span className="absolute top-0 -left-[4px] h-2.5 w-[9px] rounded-b-sm bg-danger" />
              </div>
            )
          })()}
        </div>

        {/* Полоса прокрутки — тонкая скруглённая, как в монтаже; место
            зарезервировано заранее, чтобы интерфейс не прыгал при масштабировании. */}
        <div
          className={`relative mt-1 h-[10px] ${zoomed ? 'cursor-pointer' : 'pointer-events-none'}`}
          onPointerDown={(event) => {
            if (!zoomed) return
            // Клик мимо ползунка переносит окно туда, куда ткнули.
            const rect = event.currentTarget.getBoundingClientRect()
            const ratio = clamp((event.clientX - rect.left) / rect.width, 0, 1)
            setViewStart(
              clamp(ratio * safeDuration - span / 2, 0, Math.max(safeDuration - span, 0)),
            )
          }}
        >
          {zoomed && (
            <div
              className="group/bar absolute inset-y-0 cursor-grab active:cursor-grabbing"
              style={{
                left: `${(start / safeDuration) * 100}%`,
                width: `${Math.max((span / safeDuration) * 100, 4)}%`,
              }}
              onPointerDown={(event) => {
                event.stopPropagation()
                event.currentTarget.setPointerCapture(event.pointerId)
                setDrag({ kind: 'pan', grabX: event.clientX, startAt: start })
              }}
            >
              <div className="mt-[3px] h-[4px] w-full rounded-full bg-line transition-colors group-hover/bar:bg-surface-3" />
            </div>
          )}
        </div>
      </div>
    </div>
  )
}

/**
 * Одна дорожка: содержимое плюс уголки затухания на границах отрезка.
 * Уголок тянут внутрь — ровно как ручку fade в монтажных программах.
 */
function TrackLane({
  height,
  label,
  selection,
  fade,
  trimSpan,
  editable,
  onFadeDown,
  onFadeMenu,
  sound = false,
  volume,
  onVolumeDown,
  children,
}: {
  height: number
  label: string
  selection: { from: number; to: number }
  fade: LaneFade
  trimSpan: number
  editable: boolean
  onFadeDown: (event: React.PointerEvent, side: 'in' | 'out') => void
  /** Правая кнопка на уголке — выбор формы затухания. */
  onFadeMenu: (event: React.MouseEvent, side: 'in' | 'out') => void
  /** Дорожка звука: у неё другая форма по умолчанию. */
  sound?: boolean
  /** Громкость дорожки. undefined — линии громкости у этой дорожки нет. */
  volume?: number
  onVolumeDown?: (event: React.PointerEvent) => void
  children: React.ReactNode
}) {
  const width = Math.max(selection.to - selection.from, 0.0001)
  // Длительность затухания в долях видимой дорожки — чтобы рисовать в процентах.
  const fadeInWidth = (fade.in / trimSpan) * width
  const fadeOutWidth = (fade.out / trimSpan) * width

  const muted = volume !== undefined && volume <= 0

  return (
    <div
      data-lane
      className="relative border-b border-line-soft/60 last:border-b-0"
      style={{ height }}
    >
      {children}

      {/* Линия громкости — как в монтажных программах: тянешь вниз, звук тише,
          у самого низа дорожка глушится совсем. */}
      {volume !== undefined && (
        <>
          <div
            className={`pointer-events-none absolute inset-x-0 z-[6] border-t ${
              muted ? 'border-danger/70' : 'border-ok/70'
            }`}
            style={{ top: `${(1 - volume) * 100}%` }}
          />
          {volume < 1 && (
            <div
              className="pointer-events-none absolute inset-x-0 top-0 z-[5] bg-base/70"
              style={{ height: `${(1 - volume) * 100}%` }}
            />
          )}
          <div
            role="slider"
            aria-label="Громкость дорожки"
            aria-valuenow={Math.round(volume * 100)}
            title={
              muted
                ? 'Без звука. Тяните вверх, чтобы вернуть.'
                : `Громкость ${Math.round(volume * 100)}%. Тяните вниз — до самого низа звук выключится.`
            }
            onPointerDown={onVolumeDown}
            className="absolute inset-x-0 z-[7] h-3 -translate-y-1/2 cursor-ns-resize"
            style={{ top: `${(1 - volume) * 100}%` }}
          />
          {volume < 1 && (
            <span
              className={`pointer-events-none absolute right-1.5 top-1 z-[8] rounded px-1 text-[9px] font-medium ${
                muted ? 'bg-danger/80 text-white' : 'bg-black/55 text-white/80'
              }`}
            >
              {muted ? 'без звука' : `${Math.round(volume * 100)}%`}
            </span>
          )}
        </>
      )}

      <span className="pointer-events-none absolute left-1.5 top-1 z-[5] rounded bg-black/45 px-1 text-[9px] font-medium uppercase tracking-wide text-white/60">
        {label}
      </span>

      {/* Наклонная заливка, показывающая само затухание */}
      {fade.in > 0 && (
        <div
          className="pointer-events-none absolute inset-y-0 z-[4] bg-base/85"
          style={{
            left: `${selection.from * 100}%`,
            width: `${fadeInWidth * 100}%`,
            clipPath: fadeClip(fade.inCurve, 'in', sound),
          }}
        />
      )}
      {fade.out > 0 && (
        <div
          className="pointer-events-none absolute inset-y-0 z-[4] bg-base/85"
          style={{
            left: `${(selection.to - fadeOutWidth) * 100}%`,
            width: `${fadeOutWidth * 100}%`,
            clipPath: fadeClip(fade.outCurve, 'out', sound),
          }}
        />
      )}

      {editable && (
        <>
          <FadeGrip
            side="in"
            title={`Затухание в начале: ${fade.in.toFixed(2)} с. Тяните вправо, правая кнопка — форма.`}
            left={selection.from + fadeInWidth}
            onPointerDown={(event) => onFadeDown(event, 'in')}
            onContextMenu={(event) => onFadeMenu(event, 'in')}
            active={fade.in > 0}
          />
          <FadeGrip
            side="out"
            title={`Затухание в конце: ${fade.out.toFixed(2)} с. Тяните влево, правая кнопка — форма.`}
            left={selection.to - fadeOutWidth}
            onPointerDown={(event) => onFadeDown(event, 'out')}
            onContextMenu={(event) => onFadeMenu(event, 'out')}
            active={fade.out > 0}
          />
        </>
      )}
    </div>
  )
}

/**
 * Уголок затухания. Он растёт внутрь отрезка, а не по центру границы —
 * иначе на самых краях его срезала бы рамка дорожки, а посередине он дрался
 * бы за клик с маркером In/Out. Слой выше маркеров: верхние 16 пикселей
 * дорожки принадлежат затуханию, всё что ниже — обрезке.
 */
function FadeGrip({
  side,
  left,
  onPointerDown,
  onContextMenu,
  title,
  active,
}: {
  side: 'in' | 'out'
  left: number
  onPointerDown: (event: React.PointerEvent) => void
  onContextMenu: (event: React.MouseEvent) => void
  title: string
  active: boolean
}) {
  return (
    <div
      title={title}
      className="group absolute top-0 z-30 h-4 w-5 cursor-ew-resize"
      style={{
        left: `${left * 100}%`,
        transform: side === 'in' ? 'none' : 'translateX(-100%)',
      }}
      onPointerDown={(event) => {
        // Правая кнопка — меню формы, а не перетаскивание и не игла.
        if (event.button !== 0) {
          event.stopPropagation()
          return
        }
        onPointerDown(event)
      }}
      onContextMenu={(event) => {
        event.preventDefault()
        event.stopPropagation()
        onContextMenu(event)
      }}
    >
      <span
        className={`absolute top-[3px] h-2 w-2 rotate-45 rounded-[1.5px] border transition-all group-hover:scale-125 ${
          side === 'in' ? 'left-[3px]' : 'right-[3px]'
        } ${
          active
            ? 'border-white/70 bg-accent-soft'
            : 'border-white/50 bg-white/30 group-hover:bg-accent-soft'
        }`}
      />
    </div>
  )
}

interface View {
  start: number
  span: number
  total: number
}

/**
 * Лента кадров. Все кадры лежат в одной картинке-спрайте; при приближении
 * лента растягивается и сдвигается вместе с дорожкой, поэтому под иглой
 * остаётся тот же кадр, что и был.
 */
const FilmStrip = memo(function FilmStrip({
  strip,
  height,
  view,
}: {
  strip: FilmstripInfo
  height: number
  view: View
}) {
  const tileWidth = (height * strip.tileWidth) / strip.tileHeight
  // Лента растягивается во столько раз, во сколько приблизили дорожку...
  const scale = view.total / view.span
  // ...а сдвиг считается в процентах от её собственной (уже растянутой)
  // ширины — поэтому масштаб сюда второй раз умножать не нужно.
  const shift = (view.start / view.total) * 100

  return (
    <div className="h-full w-full overflow-hidden">
      <div
        className="flex h-full origin-left"
        style={{
          width: `${scale * 100}%`,
          transform: `translateX(-${shift}%)`,
        }}
      >
        {Array.from({ length: strip.frames }, (_, index) => (
          <div
            key={index}
            className="h-full min-w-0 flex-1 bg-no-repeat"
            style={{
              backgroundImage: `url(${strip.url})`,
              backgroundSize: `auto ${height}px`,
              backgroundPositionX: `-${index * tileWidth}px`,
            }}
          />
        ))}
      </div>
    </div>
  )
})

const DetailWaveCanvas = memo(function DetailWaveCanvas({
  detail,
  channelData,
  visStart,
  visEnd,
  gain = 1,
  className = '',
}: {
  detail: WaveformDetail
  channelData: number[]
  visStart: number
  visEnd: number
  gain?: number
  className?: string
}) {
  const ref = useRef<HTMLCanvasElement>(null)

  useLayoutEffect(() => {
    const canvas = ref.current
    if (!canvas) return
    const cssW = canvas.clientWidth || 600
    const cssH = canvas.clientHeight || 40
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const cw = Math.min(8192, Math.max(1, Math.round(cssW * dpr)))
    const ch = Math.max(1, Math.round(cssH * dpr))
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw
      canvas.height = ch
    }
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, cw, ch)
    const color = getComputedStyle(canvas).color || '#b5b5b5'
    drawSignedWave(ctx, cw, ch, detail, channelData, visStart, visEnd, {
      color,
      alpha: 0.72,
      gain,
      dpr: cw / Math.max(1, cssW),
    })
  }, [detail, channelData, visStart, visEnd, gain])

  return <canvas ref={ref} className={`pointer-events-none absolute inset-0 h-full w-full text-ink-dim ${className}`} />
})

/**
 * Осциллограмма одной заливкой: строим верхнюю огибающую слева направо,
 * затем возвращаемся справа налево по нижней — получается симметричная
 * фигура, которую браузер рисует одним путём, а не тысячей прямоугольников.
 * При сильном приближении переключается на точную знаковую волну с реальными
 * пиками и колебаниями звука.
 */
const Waveform = memo(function Waveform({
  peaks,
  totalBuckets,
  loading,
  audioPath,
  audioTrack = 0,
  waveGain = 1,
  trackWidth = 0,
  view,
}: {
  peaks?: number[] | null
  totalBuckets?: number
  loading?: boolean
  audioPath?: string
  audioTrack?: number
  waveGain?: number
  trackWidth?: number
  view: View
}) {
  const [stereoWave, setStereoWave] = useState(() => loadPrefs().stereoWaveform === true)
  useEffect(() => onPrefs(() => setStereoWave(loadPrefs().stereoWaveform === true)), [])

  const overviewDensity = (totalBuckets ?? peaks?.length ?? 0) / Math.max(0.1, view.total)
  const detail = useWaveDetail({
    path: audioPath ?? '',
    enabled: Boolean(audioPath && peaks && peaks.length > 0 && trackWidth > 0),
    sourceStart: view.start,
    sourceEnd: view.start + view.span,
    sourceDuration: view.total,
    pixelWidth: trackWidth,
    overviewBucketsPerSec: overviewDensity,
    stereo: stereoWave,
    track: audioTrack,
    normalize: true,
  })
  // При приближении берём только те отсчёты, что попали в видимый кусок —
  // иначе волна остаётся «мелкой» и по ней всё так же не прицелиться.
  // Пока длинный файл ещё читается (`peaks.length < total`), рисуем только
  // уже готовую левую часть в её точных координатах (без растягивания).
  const drawn = useMemo(() => {
    if (!peaks || peaks.length === 0 || view.total <= 0 || view.span <= 0) return null
    const total = Math.max(peaks.length, totalBuckets ?? peaks.length)
    const rawFirst = Math.max(0, Math.floor((view.start / view.total) * total))
    // Видимый кусок правее ещё не прогруженного хвоста — показываем заглушку, пока файл дочитывается.
    if (rawFirst >= peaks.length) return null
    const rawLast = Math.min(total, Math.ceil(((view.start + view.span) / view.total) * total))
    // Берём по одному соседнему отсчёту с краёв, чтобы на максимальном приближении
    // (когда на экран приходится 1–2 отсчёта) волна не исчезала и не мигала заглушкой.
    const first = Math.max(0, rawFirst - 1)
    const lastLoaded = Math.min(peaks.length, Math.max(rawFirst + 1, rawLast + 1))

    let slice = peaks.slice(first, lastLoaded)
    if (!slice.length) return null

    const middle = 50
    const amplitude = 46

    if (slice.length === 1) {
      const t0 = (first / total) * view.total
      const t1 = ((first + 1) / total) * view.total
      const x0 = ((t0 - view.start) / view.span) * 1000
      const x1 = ((t1 - view.start) / view.span) * 1000
      if (x1 <= x0 + 0.1) return null
      const h = Math.max(Math.min(1, slice[0] * waveGain) * amplitude, 0.6)
      const a = x0.toFixed(2)
      const b = x1.toFixed(2)
      const yTop = (middle - h).toFixed(2)
      const yBot = (middle + h).toFixed(2)
      return `M${a},${yTop}L${b},${yTop}L${b},${yBot}L${a},${yBot}Z`
    }

    // Не плодим больше ~1000 вершин в SVG при отдалении на длинных файлах.
    if (slice.length > 1000) {
      const reduced: number[] = []
      const ratio = slice.length / 1000
      for (let i = 0; i < 1000; i++) {
        const s = Math.floor(i * ratio)
        const e = Math.max(s + 1, Math.floor((i + 1) * ratio))
        let hi = 0
        for (let j = s; j < e && j < slice.length; j++) {
          if (slice[j] > hi) hi = slice[j]
        }
        reduced.push(hi)
      }
      slice = reduced
    }

    // Координаты не зажимаем в [0..1000]: SVG сам обрежет края по viewBox,
    // зато масштаб волны при сильном приближении остаётся точным и не скачет.
    const tStart = first === 0 ? 0 : ((first + 0.5) / total) * view.total
    const tEnd =
      lastLoaded >= total
        ? view.total
        : lastLoaded === peaks.length
          ? (lastLoaded / total) * view.total
          : ((lastLoaded - 0.5) / total) * view.total
    const x0 = ((tStart - view.start) / view.span) * 1000
    const x1 = ((tEnd - view.start) / view.span) * 1000
    const spanX = x1 - x0
    if (spanX <= 0.5) return null

    const step = spanX / (slice.length - 1)

    const top: string[] = []
    const bottom: string[] = []
    slice.forEach((value, index) => {
      const x = (x0 + index * step).toFixed(2)
      // Совсем тихие места всё равно рисуем ниткой, иначе дорожка «рвётся».
      const height = Math.max(Math.min(1, value * waveGain) * amplitude, 0.6)
      top.push(`${x},${(middle - height).toFixed(2)}`)
      bottom.push(`${x},${(middle + height).toFixed(2)}`)
    })

    return `M${top.join('L')}L${bottom.reverse().join('L')}Z`
  }, [peaks, totalBuckets, view.start, view.span, view.total, waveGain])

  if (detail) {
    const visStart = view.start
    const visEnd = view.start + view.span
    if (stereoWave && detail.channels >= 2 && detail.left?.length && detail.right?.length) {
      return (
        <div className="pointer-events-none absolute inset-0" aria-hidden>
          <div className="absolute inset-x-0 top-0 h-1/2">
            <div className="absolute inset-x-0 top-1/2 h-px bg-ink-dim/20" />
            <DetailWaveCanvas detail={detail} channelData={detail.left} visStart={visStart} visEnd={visEnd} gain={waveGain} />
          </div>
          <div className="absolute inset-x-0 top-1/2 h-px bg-black/25" />
          <div className="absolute inset-x-0 bottom-0 h-1/2">
            <div className="absolute inset-x-0 top-1/2 h-px bg-ink-dim/20" />
            <DetailWaveCanvas detail={detail} channelData={detail.right} visStart={visStart} visEnd={visEnd} gain={waveGain} />
          </div>
        </div>
      )
    }
    const monoData = detail.samples ?? detail.minmax ?? detail.left ?? []
    if (monoData.length > 0) {
      return (
        <div className="pointer-events-none absolute inset-0" aria-hidden>
          <div className="absolute inset-x-0 top-1/2 h-px bg-ink-dim/20" />
          <DetailWaveCanvas detail={detail} channelData={monoData} visStart={visStart} visEnd={visEnd} gain={waveGain} />
        </div>
      )
    }
  }

  if (!drawn) {
    return (
      <div
        className={`pointer-events-none absolute inset-0 opacity-[0.12] ${
          loading ? 'animate-pulse-soft' : ''
        }`}
        style={{
          backgroundImage:
            'repeating-linear-gradient(90deg, var(--color-ink) 0 1px, transparent 1px 6px)',
        }}
      />
    )
  }

  return (
    <svg
      className="pointer-events-none absolute inset-0 h-full w-full"
      viewBox="0 0 1000 100"
      preserveAspectRatio="none"
      aria-hidden
    >
      <path d={drawn} fill="var(--color-ink-dim)" opacity="0.55" />
    </svg>
  )
})

function Handle({
  side,
  ratio,
  onPointerDown,
}: {
  side: 'in' | 'out'
  ratio: number
  onPointerDown: (event: React.PointerEvent) => void
}) {
  // Метка, оставшаяся за краем окна, не исчезает, а прижимается к краю
  // призраком: иначе на сильном приближении отмерить пару секунд можно было
  // бы только с клавиатуры. Схватив призрака, метку утаскивают в видимое.
  const outside = ratio < 0 ? 'left' : ratio > 1 ? 'right' : null
  const left = outside === 'left' ? 0.004 : outside === 'right' ? 0.996 : ratio

  return (
    <div
      className="absolute inset-y-0 z-20 w-4 -translate-x-1/2 cursor-ew-resize"
      style={{ left: `${left * 100}%` }}
      title={
        outside
          ? `Метка ${side === 'in' ? 'начала' : 'конца'} осталась ${
              outside === 'left' ? 'левее' : 'правее'
            } — потяните её сюда`
          : undefined
      }
      onPointerDown={onPointerDown}
    >
      <div
        className={`absolute inset-y-0 left-1/2 w-[3px] -translate-x-1/2 ${
          outside ? 'bg-accent/30' : 'bg-accent'
        }`}
      />
      <div
        className={`absolute top-1/2 left-1/2 flex h-7 w-4 -translate-x-1/2 -translate-y-1/2 items-center justify-center rounded-[4px] text-[9px] font-bold text-white shadow ${
          outside ? 'bg-accent/40 ring-1 ring-accent/50' : 'bg-accent'
        }`}
      >
        {side === 'in' ? 'I' : 'O'}
      </div>
    </div>
  )
}
