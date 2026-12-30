/**
 * Клип на дорожке монтажа: кадры, волна, затухания, линия уровня.
 */
import { memo, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Link2, Music2, Type, VolumeX } from 'lucide-react'
import { api } from '../lib/api'
import { plural, timecode } from '../lib/format'
import { loadPrefs, onPrefs } from '../lib/prefs'
import { useFrames } from '../lib/scenes'
import type { WaveformDetail } from '../lib/types'
import { drawSignedWave, invalidateWaveDetail, useWaveDetail } from '../lib/waveDetail'
import { groupOf, hasKeys, KEY_NEAR, keyPlayhead, keyTimes, valueAt } from '../composeAnim'
import { SceneStrip } from './SceneStrip'
import {
  type ComposeClip,
  isCropped,
  scaledWaveHeight,
  speedOf,
  useCompose,
  volumeLabel,
  volumeShare,
} from '../composeStore'
import { fadeClip } from '../lib/fades'
import { FADE_CORNER, GRIP_PIXELS, TRACK_HEIGHT } from './ComposeTimelineShared'
import { KeyMenu } from './ComposeTimelineMenus'

export interface WaveData {
  peaks: number[]
  left?: number[]
  right?: number[]
  totalBuckets?: number
}

export const waveCache = new Map<string, WaveData | null>()

/** Сбрасывает кэш звуковой волны для заменённого файла. */
export function invalidateWave(path: string) {
  invalidateWaveDetail(path)
  for (const key of [...waveCache.keys()]) {
    if (key === path || key.startsWith(`${path}#`)) waveCache.delete(key)
  }
}

function useStereoWavePref(): boolean {
  const [stereo, setStereo] = useState(() => loadPrefs().stereoWaveform === true)
  useEffect(() => onPrefs(() => setStereo(loadPrefs().stereoWaveform === true)), [])
  return stereo
}

/**
 * Точек волны просим по длине файла, а не поровну на все.
 *
 * Одно и то же число точек на тридцатисекундный ролик и на десятиминутную
 * запись даёт совсем разную подробность: у длинного файла волна вырождается в
 * несколько ступенек. Считаем примерно по сорок точек на секунду.
 */
export function wavePoints(seconds: number): number {
  return Math.min(24000, Math.max(2000, Math.round((seconds || 30) * 60)))
}

export function useWave(
  path: string,
  enabled: boolean,
  seconds: number,
  stereo = false,
  track = 0,
): WaveData | null {
  const key = `${path}${stereo ? '#st' : ''}${track > 0 ? `#t${track}` : ''}`
  const [wave, setWave] = useState<WaveData | null>(() => waveCache.get(key) ?? null)
  useEffect(() => {
    if (!enabled) {
      setWave(waveCache.get(key) ?? null)
      return
    }
    if (waveCache.has(key)) {
      setWave(waveCache.get(key) ?? null)
      return
    }
    let alive = true
    const buckets = wavePoints(seconds)
    // Пики как есть, без подгонки под файл: высоту задаёт общая шкала в
    // децибелах (`waveHeight`). При включённой настройке просим 2 канала.
    // Прогрессивная загрузка: на длинных файлах волна рисуется слева направо.
    void (async () => {
      try {
        while (alive) {
          const data = await api.waveformProgress(path, buckets, true, stereo, track, '', 260)
          if (!alive) return
          if (data.ready) {
            const entry: WaveData | null = data.peaks
              ? { peaks: data.peaks, left: data.left, right: data.right }
              : null
            waveCache.set(key, entry)
            setWave(entry)
            return
          }
          if (data.peaks && data.peaks.length > 0) {
            setWave({
              peaks: data.peaks,
              left: data.left,
              right: data.right,
              totalBuckets: data.totalBuckets || buckets,
            })
          }
          await new Promise((resolve) => window.setTimeout(resolve, 260))
        }
      } catch {
        waveCache.set(key, null)
      }
    })()
    return () => {
      alive = false
    }
  }, [path, key, enabled, seconds, stereo, track])
  return wave
}

function slicePeaks(clip: ComposeClip, peaks: number[], totalBuckets?: number): number[] {
  const whole = clip.sourceDuration || clip.duration
  const total = Math.max(peaks.length, totalBuckets ?? peaks.length)
  const from = Math.max(0, Math.floor((clip.sourceIn / whole) * total))
  const to = Math.max(from + 1, Math.ceil(((clip.sourceIn + clip.duration * speedOf(clip)) / whole) * total))
  const sliced = peaks.slice(from, Math.min(to, peaks.length))
  const need = to - from
  if (sliced.length < need) {
    // Пока длинный файл догружается, незаполненный хвост справа оставляем нулями,
    // чтобы готовая левая часть стояла точно по времени и не растягивалась.
    return sliced.concat(new Array<number>(need - sliced.length).fill(0))
  }
  return sliced
}

/**
 * Звуковая волна внутри клипа — в общей шкале децибел (`scaledWaveHeight`), с
 * громкостью клипа и дорожки: при опускании шторки волна плавно сжимается до
 * самого дна (−∞), а посередине всегда остаётся тонкая базовая линия 1 px.
 * При включённой стерео-волне у стереодорожек рисуются два канала (левый/правый).
 */
/**
 * Рисует звуковую волну на `<canvas>` только для видимого участка клипа:
 * на длинных 20-минутных проектах это заменяет 24 000-вершинный SVG на
 * быструю отрисовку за доли миллисекунды.
 */
let cachedOkColor = ''

function hexRgba(hex: string, alpha: number): string {
  const clean = hex.replace('#', '')
  if (clean.length !== 6) return `rgba(74, 156, 148, ${alpha})`
  const r = parseInt(clean.slice(0, 2), 16)
  const g = parseInt(clean.slice(2, 4), 16)
  const b = parseInt(clean.slice(4, 6), 16)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

function WaveCanvas({
  heights,
  boxWidth,
  viewFromPx,
  viewToPx,
  muted,
  color,
  detail,
  detailChannel,
  visStart,
  visEnd,
  detailGain = 1,
  reverse = false,
  className = '',
}: {
  heights: number[]
  boxWidth: number
  viewFromPx?: number
  viewToPx?: number
  muted: boolean
  color?: string
  detail?: WaveformDetail | null
  detailChannel?: number[] | null
  visStart?: number
  visEnd?: number
  detailGain?: number
  reverse?: boolean
  className?: string
}) {
  const ref = useRef<HTMLCanvasElement>(null)
  const fromPx = viewFromPx !== undefined ? Math.max(0, Math.floor(viewFromPx)) : 0
  const toPx = viewToPx !== undefined ? Math.min(Math.ceil(boxWidth), Math.ceil(viewToPx)) : Math.ceil(boxWidth)
  const drawW = Math.max(1, toPx - fromPx)

  useLayoutEffect(() => {
    const canvas = ref.current
    if (!canvas || !heights.length || boxWidth <= 0) return
    const cssH = canvas.clientHeight || 40
    const dpr = Math.min(window.devicePixelRatio || 1, 2)
    const cw = Math.max(1, Math.round(drawW * dpr))
    const ch = Math.max(1, Math.round(cssH * dpr))
    if (canvas.width !== cw || canvas.height !== ch) {
      canvas.width = cw
      canvas.height = ch
    }
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, cw, ch)
    if (!color && !cachedOkColor) {
      cachedOkColor = getComputedStyle(canvas).color || '#4a9c94'
    }
    const strokeColor = color || cachedOkColor
    if (
      detail &&
      detailChannel &&
      detailChannel.length > 0 &&
      visStart !== undefined &&
      visEnd !== undefined &&
      visEnd > visStart
    ) {
      const drew = drawSignedWave(ctx, cw, ch, detail, detailChannel, visStart, visEnd, {
        color: strokeColor,
        alpha: muted ? 0.3 : 0.85,
        gain: detailGain,
        reverse,
        dpr,
      })
      if (drew) return
    }
    ctx.fillStyle = strokeColor
    ctx.globalAlpha = muted ? 0.3 : 0.78
    const mid = ch / 2
    const maxAmp = ch * 0.46
    const n = heights.length
    const cols = Math.min(cw, 2400)
    const colW = cw / cols
    for (let col = 0; col < cols; col++) {
      const px0 = fromPx + (col / cols) * drawW
      const px1 = fromPx + ((col + 1) / cols) * drawW
      const i0 = Math.max(0, Math.min(n - 1, Math.floor((px0 / boxWidth) * n)))
      const i1 = Math.max(i0, Math.min(n - 1, Math.floor((px1 / boxWidth) * n)))
      let peak = 0
      for (let i = i0; i <= i1; i++) {
        if (heights[i] > peak) peak = heights[i]
      }
      const amp = peak * maxAmp
      if (amp >= 0.4) {
        ctx.fillRect(col * colW, mid - amp, Math.max(colW, 1), amp * 2)
      }
    }
  }, [heights, boxWidth, fromPx, drawW, muted, color, detail, detailChannel, visStart, visEnd, detailGain, reverse])

  return (
    <canvas
      ref={ref}
      className={`pointer-events-none absolute top-0 h-full text-ok ${className}`}
      style={{ left: fromPx, width: drawW }}
    />
  )
}

export function WaveFill({
  clip,
  wave,
  gain = 1,
  stereo = false,
  color,
  boxWidth,
  viewFromPx,
  viewToPx,
}: {
  clip: ComposeClip
  wave: WaveData
  gain?: number
  stereo?: boolean
  color?: string
  boxWidth: number
  viewFromPx?: number
  viewToPx?: number
}) {
  const floor = useCompose((state) => state.waveFloor)
  const silent = gain <= 0 || clip.muted
  const axisStyle = color ? { background: hexRgba(color, silent ? 0.25 : 0.42) } : undefined
  const axisClass = color ? '' : silent ? 'bg-ok/30' : 'bg-ok/45'
  const stereoReady = Boolean(stereo && wave.left?.length && wave.right?.length)
  const speed = speedOf(clip)

  const fromPx = viewFromPx !== undefined ? Math.max(0, Math.floor(viewFromPx)) : 0
  const toPx = viewToPx !== undefined ? Math.min(Math.ceil(boxWidth), Math.ceil(viewToPx)) : Math.ceil(boxWidth)
  const drawW = Math.max(1, toPx - fromPx)
  const safeBox = Math.max(1, boxWidth)
  const share0 = Math.max(0, Math.min(1, fromPx / safeBox))
  const share1 = Math.max(share0, Math.min(1, toPx / safeBox))
  const clipSrcLen = clip.duration * speed
  const visSrcStart = clip.reverse
    ? clip.sourceIn + clipSrcLen - share1 * clipSrcLen
    : clip.sourceIn + share0 * clipSrcLen
  const visSrcEnd = clip.reverse
    ? clip.sourceIn + clipSrcLen - share0 * clipSrcLen
    : clip.sourceIn + share1 * clipSrcLen
  const srcDur = clip.sourceDuration || clip.duration
  const overviewDensity = (wave.totalBuckets ?? wave.peaks.length) / Math.max(0.1, srcDur)

  const detail = useWaveDetail({
    path: clip.source,
    enabled: !silent && Boolean(clip.source) && drawW >= 32,
    sourceStart: visSrcStart,
    sourceEnd: visSrcEnd,
    sourceDuration: srcDur,
    pixelWidth: drawW,
    overviewBucketsPerSec: overviewDensity,
    stereo: stereoReady,
    track: clip.audioTrack ?? 0,
  })
  // В детальном режиме усиление линейное (как в живой волне), а Ctrl+↑/↓
  // по-прежнему меняет вертикальный масштаб волны.
  const detailGain = gain * Math.pow(10, (-60 - floor) / 40)

  const { leftH, rightH, monoH } = useMemo(() => {
    if (stereoReady) {
      return {
        leftH: slicePeaks(clip, wave.left!, wave.totalBuckets).map((value) => scaledWaveHeight(value, gain, floor)),
        rightH: slicePeaks(clip, wave.right!, wave.totalBuckets).map((value) => scaledWaveHeight(value, gain, floor)),
        monoH: null,
      }
    }
    return {
      leftH: null,
      rightH: null,
      monoH: slicePeaks(clip, wave.peaks, wave.totalBuckets).map((value) => scaledWaveHeight(value, gain, floor)),
    }
  }, [stereoReady, wave, clip.sourceIn, clip.duration, clip.sourceDuration, speed, gain, floor])

  if (stereoReady && leftH && rightH) {
    if (!leftH.length && !rightH.length) return null
    const dLeft = detail?.left ?? detail?.samples ?? detail?.minmax ?? null
    const dRight = detail?.right ?? detail?.samples ?? detail?.minmax ?? null
    return (
      <div className="pointer-events-none absolute inset-0">
        <div className="absolute inset-x-0 top-0 h-1/2">
          <div className={`absolute inset-x-0 top-1/2 h-px ${axisClass}`} style={axisStyle} />
          <WaveCanvas
            heights={leftH}
            boxWidth={boxWidth}
            viewFromPx={viewFromPx}
            viewToPx={viewToPx}
            muted={clip.muted}
            color={color}
            detail={detail}
            detailChannel={dLeft}
            visStart={visSrcStart}
            visEnd={visSrcEnd}
            detailGain={detailGain}
            reverse={Boolean(clip.reverse)}
          />
        </div>
        <div className="absolute inset-x-0 top-1/2 h-px bg-black/25" />
        <div className="absolute inset-x-0 bottom-0 h-1/2">
          <div className={`absolute inset-x-0 top-1/2 h-px ${axisClass}`} style={axisStyle} />
          <WaveCanvas
            heights={rightH}
            boxWidth={boxWidth}
            viewFromPx={viewFromPx}
            viewToPx={viewToPx}
            muted={clip.muted}
            color={color}
            detail={detail}
            detailChannel={dRight}
            visStart={visSrcStart}
            visEnd={visSrcEnd}
            detailGain={detailGain}
            reverse={Boolean(clip.reverse)}
          />
        </div>
      </div>
    )
  }

  if (!monoH || !monoH.length) return null
  const dMono = detail?.samples ?? detail?.minmax ?? detail?.left ?? null
  return (
    <div className="pointer-events-none absolute inset-0">
      <div className={`absolute inset-x-0 top-1/2 h-px ${axisClass}`} style={axisStyle} />
      <WaveCanvas
        heights={monoH}
        boxWidth={boxWidth}
        viewFromPx={viewFromPx}
        viewToPx={viewToPx}
        muted={clip.muted}
        color={color}
        detail={detail}
        detailChannel={dMono}
        visStart={visSrcStart}
        visEnd={visSrcEnd}
        detailGain={detailGain}
        reverse={Boolean(clip.reverse)}
      />
    </div>
  )
}

/** Фон видеоклипа: подписка на кадры монтируется только у видимых видеоклипов. */
const VideoClipBg = memo(function VideoClipBg({
  clip,
  box,
  height,
  viewFromPx,
  viewToPx,
}: {
  clip: ComposeClip
  box: number
  height: number
  viewFromPx?: number
  viewToPx?: number
}) {
  const { frames: scenes, draft: draftScenes } = useFrames(clip.source, true, height > 110)
  const thumb = `/api/library/thumbnail?path=${encodeURIComponent(clip.source)}`
  if (scenes) {
    return (
      <>
        {scenes.partial && draftScenes ? (
          <SceneStrip
            info={draftScenes}
            from={clip.sourceIn}
            to={clip.sourceIn + clip.duration * speedOf(clip)}
            reverse={Boolean(clip.reverse)}
            width={box}
            height={height - 3}
            viewFromPx={viewFromPx}
            viewToPx={viewToPx}
          />
        ) : scenes.partial ? (
          <div
            className="absolute inset-0 bg-repeat-x bg-[length:auto_100%] opacity-50"
            style={{ backgroundImage: `url(${thumb})` }}
          />
        ) : null}
        <SceneStrip
          info={scenes}
          from={clip.sourceIn}
          to={clip.sourceIn + clip.duration * speedOf(clip)}
          reverse={Boolean(clip.reverse)}
          width={box}
          height={height - 3}
          viewFromPx={viewFromPx}
          viewToPx={viewToPx}
        />
      </>
    )
  }
  return (
    <div
      className="absolute inset-0 bg-repeat-x bg-[length:auto_100%] opacity-50"
      style={{ backgroundImage: `url(${thumb})` }}
    />
  )
})

/** Фон аудиоклипа: подписка на волну монтируется только у видимых аудиоклипов. */
const AudioClipBg = memo(function AudioClipBg({
  clip,
  trackLevel,
  color,
  box,
  viewFromPx,
  viewToPx,
}: {
  clip: ComposeClip
  trackLevel: number
  color?: string
  box: number
  viewFromPx?: number
  viewToPx?: number
}) {
  const stereoWave = useStereoWavePref()
  const wave = useWave(clip.source, true, clip.sourceDuration || clip.duration, stereoWave, clip.audioTrack ?? 0)
  if (!wave) return null
  return (
    <WaveFill
      clip={clip}
      wave={wave}
      gain={clip.volume * trackLevel}
      stereo={stereoWave}
      color={color}
      boxWidth={box}
      viewFromPx={viewFromPx}
      viewToPx={viewToPx}
    />
  )
})

/** Волна по готовым высотам 0..1 — у клипа и у идущей записи. */
export function WaveShape({ heights, className = 'fill-ok/70' }: { heights: number[]; className?: string }) {
  if (!heights.length) return null
  const step = 100 / Math.max(1, heights.length - 1)
  // Два знака после запятой: у длинного файла точек тысячи, и с полными
  // числами рисунок одного клипа весил сотни тысяч знаков.
  const at = (index: number) => (index * step).toFixed(2)
  const top = heights.map((value, index) => `${at(index)},${(50 - value * 46).toFixed(2)}`).join(' ')
  const bottom = heights
    .map((_, index) => {
      const back = heights.length - 1 - index
      return `${at(back)},${(50 + heights[back] * 46).toFixed(2)}`
    })
    .join(' ')

  return (
    <svg
      className="pointer-events-none absolute inset-0 h-full w-full"
      viewBox="0 0 100 100"
      preserveAspectRatio="none"
    >
      <polygon points={`${top} ${bottom}`} className={className} />
    </svg>
  )
}

/** Прямоугольник клипа: кадры или волна, название, уголки. */
export function ClipBox({
  clip,
  trackLevel = 1,
  trackColor,
  scale,
  height,
  active,
  viewFromPx,
  viewToPx,
  onGrab,
  onMute,
  onLevel,
  onMenu,
  onFadeMenu,
}: {
  clip: ComposeClip
  /** Уровень дорожки: волна звука рисуется с ним. */
  trackLevel?: number
  /** Цвет дорожки: аудиоклипы красятся в тон своей дорожки. */
  trackColor?: string
  scale: number
  height: number
  active: boolean
  viewFromPx?: number
  viewToPx?: number
  onGrab: (event: React.MouseEvent, where: 'move' | 'left' | 'right' | 'fadeIn' | 'fadeOut') => void
  onMute: () => void
  onLevel: (top: number, height: number) => void
  onMenu: (event: React.MouseEvent) => void
  /** Правая кнопка на уголке затухания — выбор его формы. */
  onFadeMenu: (event: React.MouseEvent, side: 'in' | 'out') => void
}) {
  const sound = clip.kind === 'audio'
  const solid = clip.kind === 'color'
  // Файла на месте нет: клип остаётся, но помечен — чтобы было видно, что
  // именно не соберётся, и можно было удалить его или указать новое место.
  const lost = useCompose((state) => Boolean(clip.source) && state.missing.includes(clip.source))
  // Сжатая дорожка: подписи и уголки в неё не помещаются.
  const short = height < TRACK_HEIGHT
  // У звука линия показывает громкость, у картинки — насколько она видна.
  // С ключами непрозрачность меняется по клипу: линия идёт кривой, а
  // тянется она там, где стоит игла.
  const fading = !sound && (clip.anim?.opacity?.length ?? 0) > 0
  const playhead = useCompose((state) => (fading ? state.playhead : 0))
  const local = Math.min(Math.max(playhead - clip.start, 0), clip.duration)
  const level = sound ? volumeShare(clip.volume) : fading ? valueAt(clip, 'opacity', local) : clip.opacity
  const box = Math.max(clip.duration * scale, 6)
  // Мелкому клипу лента кадров и волна не нужны — там нечего разглядывать,
  // а запрос стоит времени. При сильном отдалении (тысячи субтитров на
  // экране) не монтируем невидимые ручки и подписи в узких полосках.
  const detailed = box > 40
  const tiny = box < 20 && !active
  const thumb = !detailed && clip.kind === 'image' ? `/api/library/thumbnail?path=${encodeURIComponent(clip.source)}` : ''
  // Чьи ключи показывать — группа, выбранная в колонке справа.
  const focus = useCompose((state) => (active ? state.animFocus : null))
  const focusGroup = active ? groupOf(clip, focus) : null
  const chosenKeys = useCompose((state) => (active ? state.selectedKeys : null))
  const [keyMenu, setKeyMenu] = useState<{ x: number; y: number } | null>(null)

  /**
   * Ромбик ключа: нажатие выбирает его (Shift — добавляет к выбранным) и
   * ставит иглу на ключ; протяжка сдвигает выбранные ключи по времени —
   * по кадрам проекта.
   */
  const grabKey = (event: React.MouseEvent, t: number) => {
    if (event.button !== 0 || !focusGroup) return
    event.stopPropagation()
    event.preventDefault()
    // Фокус мог остаться в поле колонки (место маски, мягкость) — тогда
    // Delete уходил туда, и ключ не удалялся. Ромбик забирает фокус себе.
    ;(document.activeElement as HTMLElement | null)?.blur?.()
    const state = useCompose.getState()
    const current = state.selectedKeys
    const same = current?.clipId === clip.id && current.group === focusGroup.id
    const has = same && current.times.some((time) => Math.abs(time - t) < KEY_NEAR / 2)
    let times = event.shiftKey
      ? has
        ? current!.times.filter((time) => Math.abs(time - t) >= KEY_NEAR / 2)
        : [...(same ? current!.times : []), t]
      : has
        ? current!.times
        : [t]
    state.selectKeys({ clipId: clip.id, group: focusGroup.id, times })
    state.mark()
    const fromX = event.clientX
    const frame = 1 / (state.fps || 30)
    let applied = 0
    const move = (moved: MouseEvent) => {
      const now = useCompose.getState()
      const wanted = Math.round((moved.clientX - fromX) / now.scale / frame) * frame
      const step = wanted - applied
      if (Math.abs(step) < frame / 2) return
      // У края клипа ключи упираются: сдвиг бывает меньше просимого.
      const shifted = now.moveKeys(clip.id, focusGroup.id, times, step)
      if (!shifted) return
      times = times.map((time) => time + shifted)
      applied += shifted
      now.selectKeys({ clipId: clip.id, group: focusGroup.id, times })
    }
    const up = () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      // Не сдвинули — это было нажатие: игла встаёт на ключ.
      if (!applied && !event.shiftKey) useCompose.getState().setPlayhead(keyPlayhead(clip, t), true)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  const grip = Math.min(GRIP_PIXELS, Math.floor(box / 4))
  const fadeInWidth = (clip.fadeIn / clip.duration) * box
  const fadeOutWidth = (clip.fadeOut / clip.duration) * box
  // В сжатом режиме уголки затухания компактнее, чтобы оставлять место для
  // перетаскивания клипа и его краёв, но всё равно легко ловиться мышью.
  const corner = short ? Math.min(10, Math.floor(box / 3)) : FADE_CORNER
  const fadeInHit = clip.fadeIn > 0 ? corner : Math.min(short ? 8 : 12, corner)
  const fadeOutHit = clip.fadeOut > 0 ? corner : Math.min(short ? 8 : 12, corner)
  // Уголок затухания стоит там, где затухание кончается, и едет за ним, как
  // в монтажных программах. У края клипа — пока затухания нет.
  const inAt = Math.min(Math.max(fadeInWidth - fadeInHit / 2, 0), Math.max(box - fadeInHit, 0))
  const outAt = Math.min(Math.max(fadeOutWidth - fadeOutHit / 2, 0), Math.max(box - fadeOutHit, 0))
  const leftTrimTop = fadeInHit > 0 && inAt < grip ? fadeInHit : 0
  const rightTrimTop = fadeOutHit > 0 && outAt < grip ? fadeOutHit : 0

  const soundColor = trackColor || '#4a9c94'

  return (
    <div
      // Углы у клипа прямые: скруглённые съедают края, и при плотной
      // раскладке — особенно на сжатых дорожках — непонятно, где кончается
      // один клип и начинается соседний.
      // Клип — во всю высоту дорожки, без полей сверху и снизу: поля съедали
      // место, а на сжатых дорожках клипы от них сплющивались вдвое.
      // Выделенный клип поднимаем выше соседей (z-[4] против z-[1]), чтобы
      // при переходе внахлёст правый клип не перекрывал правую границу левого.
      className={`group absolute top-0 overflow-hidden border ${
        active ? 'z-[4] border-accent ring-1 ring-inset ring-accent/50' : 'z-[1] border-line-soft'
      }`}
      style={{
        left: clip.start * scale,
        width: box,
        height: height - 1,
        ...(!active && sound ? { borderColor: hexRgba(soundColor, 0.35) } : {}),
      }}
      onContextMenu={onMenu}
      onMouseDown={(event) => {
        if (event.button !== 0) return
        const area = event.currentTarget.getBoundingClientRect()
        const fromLeft = event.clientX - area.left
        const fromRight = area.right - event.clientX
        const fromTop = event.clientY - area.top
        // Сначала полосы краёв по всей рабочей высоте (ниже уголка, если он у самого края).
        if (fromLeft <= grip && fromTop >= leftTrimTop) return onGrab(event, 'left')
        if (fromRight <= grip && fromTop >= rightTrimTop) return onGrab(event, 'right')
        // Верхние углы отданы затуханию.
        if (fadeInHit > 0 && fromTop <= fadeInHit && fromLeft >= inAt && fromLeft <= inAt + fadeInHit) {
          return onGrab(event, 'fadeIn')
        }
        if (fadeOutHit > 0 && fromTop <= fadeOutHit && fromRight >= outAt && fromRight <= outAt + fadeOutHit) {
          return onGrab(event, 'fadeOut')
        }
        onGrab(event, 'move')
      }}
    >
      {solid ? (
        // У заливки нет ни кадров, ни файла — показываем её собственный цвет,
        // без затемнения сверху: по цвету её и находят среди других.
        <div className="absolute inset-0" style={{ background: clip.color }} />
      ) : clip.kind === 'text' ? (
        // Надпись — свой цвет, которого нет ни у дорожек, ни у заливки: иначе
        // тёмная надпись и тёмная заливка сливались, и было не понять, где что.
        <div className="absolute inset-0 bg-[#6b3fd1]/70" />
      ) : clip.kind === 'effect' ? (
        // Корректирующий клип: жёлто-оливковая основа с чёрной диагональной штриховкой
        // и яркой жёлтой окантовкой, чтобы сразу выделялся поверх видео.
        <div
          className="absolute inset-0"
          style={{
            backgroundColor: '#9b8d0e',
            backgroundImage:
              'repeating-linear-gradient(-45deg, rgba(0, 0, 0, 0.55) 0 1px, transparent 1px 7px)',
            boxShadow: 'inset 2px 0 0 #d9f218, inset 0 -2px 0 #d9f218',
          }}
        />
      ) : sound ? (
        <>
          <div className="absolute inset-0" style={{ background: hexRgba(soundColor, 0.14) }} />
          <div
            className="pointer-events-none absolute inset-x-0 top-0 z-[2] h-[2px]"
            style={{ background: hexRgba(soundColor, 0.75) }}
          />
          {detailed && (
            <AudioClipBg
              clip={clip}
              trackLevel={trackLevel}
              color={soundColor}
              box={box}
              viewFromPx={viewFromPx}
              viewToPx={viewToPx}
            />
          )}
        </>
      ) : clip.kind === 'video' && detailed ? (
        <VideoClipBg
          clip={clip}
          box={box}
          height={height}
          viewFromPx={viewFromPx}
          viewToPx={viewToPx}
        />
      ) : clip.source ? (
        <div
          className={`absolute inset-0 ${clip.kind === 'image' ? 'opacity-65' : 'bg-cover bg-center opacity-45'}`}
          style={{
            backgroundImage: `url(${thumb || `/api/library/thumbnail?path=${encodeURIComponent(clip.source)}`})`,
            ...(clip.kind === 'image'
              ? {
                  backgroundRepeat: 'repeat-x',
                  backgroundSize: 'auto 100%',
                  backgroundPosition: 'left center',
                }
              : {}),
          }}
        />
      ) : null}
      {/* Затемнение только под подписью сверху: сплошное поверх всего клипа
          глушило кадры, и склейки было не разглядеть. */}
      {!solid && clip.kind !== 'text' && (
        <div className="pointer-events-none absolute inset-x-0 top-0 h-[22px] bg-gradient-to-b from-black/70 to-transparent" />
      )}
      {/* Ключи — ромбиками внизу клипа, и только той группы, что выбрана в
          колонке справа (обрезка, положение, маска…): ключи всех групп разом
          сливались бы в кашу. Нажатие ставит иглу на ключ. */}
      {active && focusGroup &&
        keyTimes(clip, focusGroup)
          .filter((t) => t >= -1e-3 && t <= clip.duration + 1e-3)
          .map((t) => {
            const chosen =
              chosenKeys?.clipId === clip.id &&
              chosenKeys.group === focusGroup.id &&
              chosenKeys.times.some((time) => Math.abs(time - t) < KEY_NEAR / 2)
            return (
              <button
                key={t}
                type="button"
                data-key-diamond="1"
                title={`${focusGroup.label}: ключ на ${t.toFixed(2)} с. Нажатие — выбрать и поставить иглу, Shift — добавить к выбранным, протяжка — сдвинуть. Delete — удалить, Ctrl+C / Ctrl+V — скопировать и вставить от иглы`}
                onMouseDown={(event) => grabKey(event, t)}
                onContextMenu={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  // Нажали по невыбранному — меню про него одного.
                  if (!chosen) {
                    useCompose.getState().selectKeys({ clipId: clip.id, group: focusGroup.id, times: [t] })
                  }
                  setKeyMenu({ x: event.clientX, y: event.clientY })
                }}
                className="group/key absolute bottom-0 z-[15] flex h-4 w-4 -translate-x-1/2 cursor-pointer items-end justify-center pb-0.5"
                style={{ left: Math.min(Math.max(t * scale, 6), box - 6) }}
              >
                <span
                  className={`pointer-events-none block h-2.5 w-2.5 rotate-45 border group-hover/key:bg-white ${
                    chosen ? 'border-accent bg-white ring-2 ring-accent/60' : 'border-base bg-accent-soft'
                  }`}
                />
              </button>
            )
          })}
      {keyMenu && createPortal(<KeyMenu at={keyMenu} onClose={() => setKeyMenu(null)} />, document.body)}
      {/* Ключи за краем клипа — после обрезки или разреза они остаются на
          своих кадрах ролика. Сами не видны, поэтому у края — бледная
          пометка: иначе непонятно, откуда движение до первого ромбика. */}
      {active &&
        focusGroup &&
        (['left', 'right'] as const).map((side) => {
          const count = keyTimes(clip, focusGroup).filter((t) =>
            side === 'left' ? t < -1e-3 : t > clip.duration + 1e-3,
          ).length
          if (!count) return null
          return (
            <span
              key={side}
              title={`${focusGroup.label}: ${count} ${plural(count, ['ключ', 'ключа', 'ключей'])} за ${
                side === 'left' ? 'началом' : 'концом'
              } клипа — остались на своих кадрах после обрезки. Растяните клип в эту сторону, чтобы их увидеть и поправить`}
              className={`absolute bottom-0 z-10 px-0.5 font-mono text-[10px] leading-[14px] text-accent-soft/70 ${
                side === 'left' ? 'left-0' : 'right-0'
              }`}
            >
              {side === 'left' ? '◂◆' : '◆▸'}
            </span>
          )
        })}
      {lost && (
        <div
          className="absolute inset-0 bg-[repeating-linear-gradient(135deg,rgba(239,68,68,0.35)_0_6px,transparent_6px_12px)]"
          title={`Файл не найден: ${clip.source}`}
        />
      )}

      {/* Затухания: затемнение над кривой, как в монтажках. Кривая — его
          форма (правая кнопка на уголке). */}
      {clip.fadeIn > 0 && (
        <div
          className="pointer-events-none absolute inset-y-0 left-0 bg-black/80"
          style={{ width: fadeInWidth, clipPath: fadeClip(clip.fadeInCurve, 'in', sound) }}
        />
      )}
      {clip.fadeOut > 0 && (
        <div
          className="pointer-events-none absolute inset-y-0 right-0 bg-black/80"
          style={{ width: fadeOutWidth, clipPath: fadeClip(clip.fadeOutCurve, 'out', sound) }}
        />
      )}

      {/* Линия уровня, как на дорожке в медиатеке: у звука это громкость,
          у картинки — прозрачность. Тянется вверх-вниз. */}
      {/* Шторка приглушена, пока её не трогали: пока громкость обычная, она
          ничего не сообщает, а внимание забирает. Стоит увести её вниз — она
          проступает вместе с подписью. */}
      {fading && (
        <svg
          className="pointer-events-none absolute inset-0 z-10 h-full w-full"
          viewBox={`0 0 ${box} 100`}
          preserveAspectRatio="none"
        >
          <polyline
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            vectorEffect="non-scaling-stroke"
            className="text-accent-soft"
            points={Array.from({ length: Math.max(2, Math.ceil(box / 4)) + 1 }, (_, index) => {
              const x = Math.min(index * 4, box)
              const value = valueAt(clip, 'opacity', (x / box) * clip.duration)
              return `${x.toFixed(1)},${((1 - value) * 100).toFixed(2)}`
            }).join(' ')}
          />
        </svg>
      )}
      {!tiny && (
        <div
          className="group/level absolute z-10 cursor-ns-resize"
          style={{
            left: grip,
            right: grip,
            top: `${(1 - level) * 100}%`,
            height: short ? 6 : 9,
            marginTop: short ? (level >= 1 ? 0 : -3) : -4,
          }}
          title={
            sound
              ? `Громкость ${volumeLabel(clip.volume)} — тяните вверх или вниз`
              : fading
                ? `Непрозрачность под иглой ${Math.round(level * 100)}% — меняется по ключам. Тяните вверх или вниз: правка ляжет в ключ под иглой`
                : `Непрозрачность ${Math.round(level * 100)}% — тяните вверх или вниз`
          }
          onMouseDown={(event) => {
            if (event.button !== 0) return
            event.stopPropagation()
            const area = event.currentTarget.parentElement!.getBoundingClientRect()
            onLevel(area.top, area.height)
          }}
        >
          <div
            className={`${short ? 'mt-[2px] h-[2px]' : 'mt-[3px] h-[3px]'} w-full transition-opacity ${
              sound ? '' : 'bg-accent-soft/90'
            } ${
              fading
                ? 'opacity-0 group-hover/level:opacity-60'
                : level >= 1
                ? 'opacity-20 group-hover/level:opacity-90 group-hover:opacity-60'
                : 'opacity-100'
            }`}
            style={sound ? { background: hexRgba(soundColor, 0.9) } : undefined}
          />
          {box > 54 && level < 1 && (
            <span
              className={`pointer-events-none absolute right-1 -top-[1px] rounded bg-black/55 px-1 font-mono tabular-nums text-white/80 ${
                short ? 'text-[8.5px] leading-[10px]' : 'text-[9px] leading-[11px]'
              }`}
            >
              {sound ? volumeLabel(clip.volume) : `${Math.round(level * 100)}%`}
            </span>
          )}
        </div>
      )}

      {!tiny && (
      <div
        className={`relative flex h-full flex-col justify-between ${
          short ? 'px-1.5 py-0.5' : 'p-1.5'
        }`}
      >
        {/* Подпись с тенью: заливка бывает любого цвета, в том числе светлого,
            и без тени белые буквы на ней пропадали. */}
        <span className="flex items-center gap-1 truncate text-[10.5px] font-medium text-ink [text-shadow:0_1px_2px_rgba(0,0,0,0.75)]">
          {clip.kind === 'text' && (
            // Знак надписи: по нему её отличают от заливки и картинок.
            <Type size={11} className="shrink-0 text-white" />
          )}
          {sound && (
            <button
              type="button"
              onMouseDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation()
                onMute()
              }}
              title={clip.muted ? 'Включить звук клипа' : 'Заглушить клип'}
              className="shrink-0 hover:text-ink"
              style={{ color: soundColor }}
            >
              {clip.muted || clip.volume <= 0 ? <VolumeX size={11} /> : <Music2 size={11} />}
            </button>
          )}
          {clip.groupId && (
            // Знак группы: клип ходит не один. Без него группы работали, но
            // глазами их было не отличить от обычных клипов.
            <Link2 size={11} className="shrink-0 text-accent" />
          )}
          {/* Метка «fx»: у клипа есть включённые эффекты, отражение, поворот
              или он играет задом наперёд — иначе по таймлайну этого не видно. */}
          {((clip.effects ?? []).some((effect) => effect.on) ||
            clip.flipH ||
            clip.flipV ||
            Boolean(clip.rotate) ||
            isCropped(clip) ||
            Boolean(clip.mask?.on) ||
            hasKeys(clip) ||
            clip.reverse) && (
            <span className="shrink-0 rounded bg-accent/30 px-1 font-mono text-[9px] leading-[13px] text-white">
              fx
            </span>
          )}
          {Math.abs(speedOf(clip) - 1) > 1e-3 && (
            // Скорость видно прямо на клипе: растянутый Ctrl клип иначе ничем
            // не отличается от обрезанного.
            <span className="shrink-0 rounded bg-warn/40 px-1 font-mono text-[9px] leading-[13px] text-white">
              ×{Math.round(speedOf(clip) * 100) / 100}
            </span>
          )}
          <span className="truncate">{clip.name}</span>
        </span>
        {!short && (
          <span className="font-mono text-[9.5px] tabular-nums text-ink-faint">
            {timecode(clip.duration, true)}
          </span>
        )}
      </div>
      )}

      {/* Невидимые зоны затухания и краёв: работают и в обычном, и в сжатом режиме. */}
      {!tiny && fadeInHit > 0 && (
        <div
          className="absolute top-0 z-[12] cursor-nwse-resize"
          style={{ left: inAt, width: fadeInHit, height: fadeInHit }}
          title="Потяните вправо — плавное появление. Правая кнопка — его форма"
          onMouseDown={(event) => {
            if (event.button !== 0) return
            event.stopPropagation()
            onGrab(event, 'fadeIn')
          }}
          onContextMenu={(event) => onFadeMenu(event, 'in')}
        />
      )}
      {!tiny && fadeOutHit > 0 && (
        <div
          className="absolute top-0 z-[12] cursor-nesw-resize"
          style={{ right: outAt, width: fadeOutHit, height: fadeOutHit }}
          title="Потяните влево — плавный уход. Правая кнопка — его форма"
          onMouseDown={(event) => {
            if (event.button !== 0) return
            event.stopPropagation()
            onGrab(event, 'fadeOut')
          }}
          onContextMenu={(event) => onFadeMenu(event, 'out')}
        />
      )}
      {!tiny && grip > 0 && (
        <>
          <div
            className="absolute bottom-0 left-0 z-[12] cursor-ew-resize"
            style={{ top: leftTrimTop, width: grip }}
            onMouseDown={(event) => {
              if (event.button !== 0) return
              event.stopPropagation()
              onGrab(event, 'left')
            }}
          />
          <div
            className="absolute bottom-0 right-0 z-[12] cursor-ew-resize"
            style={{ top: rightTrimTop, width: grip }}
            onMouseDown={(event) => {
              if (event.button !== 0) return
              event.stopPropagation()
              onGrab(event, 'right')
            }}
          />
        </>
      )}
    </div>
  )
}

export type ClipGrab = 'move' | 'left' | 'right' | 'fadeIn' | 'fadeOut'

/** Что таймлайн делает по нажатиям на клип (см. `clipActions`). */
export interface ClipActions {
  grab: (event: React.MouseEvent, where: ClipGrab, clip: ComposeClip) => void
  mute: (clip: ComposeClip) => void
  level: (clip: ComposeClip, top: number, height: number) => void
  menu: (event: React.MouseEvent, clip: ComposeClip, trackId: string) => void
  fadeMenu: (event: React.MouseEvent, clip: ComposeClip, side: 'in' | 'out') => void
}

/**
 * Клип на дорожке, который перерисовывается только при своих изменениях:
 * сдвинули один клип — остальные сотни не рисуются заново со своими волнами
 * и лентами кадров.
 */
export const ClipSlot = memo(function ClipSlot({
  clip,
  trackId,
  trackLevel,
  trackColor,
  scale,
  height,
  active,
  viewFromPx,
  viewToPx,
  actions,
}: {
  clip: ComposeClip
  trackId: string
  trackLevel?: number
  trackColor?: string
  scale: number
  height: number
  active: boolean
  viewFromPx?: number
  viewToPx?: number
  actions: { readonly current: ClipActions }
}) {
  return (
    <ClipBox
      clip={clip}
      trackLevel={trackLevel}
      trackColor={trackColor}
      scale={scale}
      height={height}
      active={active}
      viewFromPx={viewFromPx}
      viewToPx={viewToPx}
      onGrab={(event, where) => actions.current.grab(event, where, clip)}
      onMute={() => actions.current.mute(clip)}
      onLevel={(top, size) => actions.current.level(clip, top, size)}
      onMenu={(event) => actions.current.menu(event, clip, trackId)}
      onFadeMenu={(event, side) => actions.current.fadeMenu(event, clip, side)}
    />
  )
})
