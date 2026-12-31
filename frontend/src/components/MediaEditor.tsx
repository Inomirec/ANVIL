import { useCallback, useEffect, useRef, useState } from 'react'
import {
  AudioLines,
  ChevronDown,
  Contrast,
  FastForward,
  FlagTriangleLeft,
  FlagTriangleRight,
  HeadphoneOff,
  Headphones,
  Maximize2,
  Minimize2,
  Pause,
  Play,
  Repeat,
  Rewind,
  Scissors,
  SkipBack,
  Subtitles,
  Volume2,
  X,
} from 'lucide-react'
import JASSUB from 'jassub'
import { api, audioStreamUrl, fileStamp, mediaUrl, subtitleAssUrl, thumbUrl, videoFrameUrl } from '../lib/api'
import { useLiveVideoStream } from '../hooks/useLiveVideoStream'
import { humanSize, parentDir, timecode } from '../lib/format'
import { loadPrefs, onPrefs } from '../lib/prefs'
import { cutTimes, useFrames } from '../lib/scenes'
import type { FileInfo } from '../lib/types'
import { useStore } from '../store'
import { useZoomPan } from '../lib/zoomPan'
import { Timeline, type Fades, type LaneFade } from './Timeline'
import { fadeInGain, fadeOutGain } from '../lib/fades'
import { VolumeControl } from './VolumeControl'
import { Dropdown, IconButton, Spinner } from './ui'
import { ComposeGrid } from './ComposeFrameBox'
import { PreviewBar, useGridChoice } from './PreviewBar'
import { audioLabel, subtitleLabel } from './TracksSection'

export interface TrimState {
  in: number | null
  out: number | null
}

const VOLUME_KEY = 'sgh.volume'
const PLAYER_AUDIO_FILTER = [
  'Звук (*.mp3;*.wav;*.aac;*.m4a;*.opus;*.ogg;*.flac;*.eac3;*.ac3;*.dts;*.mka;*.wma)',
]
const PLAYER_SUB_FILTER = ['Субтитры (*.srt;*.ass;*.ssa;*.vtt)']
const baseName = (path: string) => path.split(/[\\/]/).pop() || path

/** Тип встроенного списка звуковых дорожек `<video>` (WebView2 с AudioVideoTracks). */
interface NativeAudioTrack {
  id: string
  kind: string
  label: string
  language: string
  enabled: boolean
}
interface NativeAudioTrackList {
  readonly length: number
  [index: number]: NativeAudioTrack
}
type VideoWithAudioTracks = HTMLVideoElement & { audioTracks?: NativeAudioTrackList }

function isLikelyNativeAudioCodec(codec?: string | null): boolean {
  const c = (codec ?? '').toLowerCase()
  return (
    c === 'aac' ||
    c === 'mp3' ||
    c === 'opus' ||
    c === 'vorbis' ||
    c === 'flac' ||
    c.startsWith('pcm_')
  )
}

/**
 * Сопоставляет дорожки из ffprobe с родными `video.audioTracks` окна.
 *
 * Возвращает `null`, если браузер вообще не поддерживает `video.audioTracks`
 * (например, обычный Chrome без флага). Если поддерживает, возвращает словарь
 * `{ номер_дорожки_ffprobe: индекс_в_video.audioTracks }`. Дорожки, которых нет
 * в словаре (например, AC-3 / DTS), проигрываются через кэш + быстрый поток.
 */
function mapNativeAudioTracks(
  video: HTMLVideoElement,
  probeTracks: NonNullable<NonNullable<FileInfo['media']>['audioTracks']>,
): Record<number, number> | null {
  const nativeList = (video as VideoWithAudioTracks).audioTracks
  if (!nativeList) return null
  const result: Record<number, number> = {}
  if (nativeList.length === 0 || probeTracks.length === 0) return result

  // Движок открыл ровно столько же дорожек, сколько есть в файле — 1-в-1.
  if (nativeList.length === probeTracks.length) {
    for (let i = 0; i < probeTracks.length; i++) {
      result[probeTracks[i].index] = i
    }
    return result
  }

  // Часть редких дорожек (AC-3/DTS) движок пропустил — сверяем стандартные.
  const likely = probeTracks.filter((item) => isLikelyNativeAudioCodec(item.codec))
  if (likely.length === nativeList.length) {
    let consistent = true
    for (let j = 0; j < nativeList.length; j++) {
      const pTitle = (likely[j].title ?? '').trim().toLowerCase()
      const nLabel = (nativeList[j].label ?? '').trim().toLowerCase()
      if (pTitle && nLabel && nLabel !== 'soundhandler' && pTitle !== nLabel) {
        consistent = false
        break
      }
    }
    if (consistent) {
      for (let j = 0; j < likely.length; j++) {
        result[likely[j].index] = j
      }
      return result
    }
  }

  // Неоднозначный случай — сопоставляем только по уникальному названию дорожки.
  const counts = new Map<string, number>()
  for (const item of probeTracks) {
    const title = (item.title ?? '').trim().toLowerCase()
    if (title) counts.set(title, (counts.get(title) ?? 0) + 1)
  }
  for (let j = 0; j < nativeList.length; j++) {
    const nLabel = (nativeList[j].label ?? '').trim().toLowerCase()
    if (!nLabel || nLabel === 'soundhandler' || counts.get(nLabel) !== 1) continue
    const matched = probeTracks.find((item) => (item.title ?? '').trim().toLowerCase() === nLabel)
    if (matched) result[matched.index] = j
  }
  return result
}

// Оповещение о нестандартном полном диапазоне цвета (PC) закрывается один раз
// за сеанс, чтобы не мелькало на каждом файле в папке с такими роликами.
let fullRangeNoticeDismissed = false

// О формате судим по тому, открылся ли файл, а не по расширению: MKV и MOV
// окно обычно показывает, а список «понятных» расширений их отбраковывал.
const UNPLAYABLE =
  'Этот файл не открывается в предпросмотре. Обработать его можно и так — или сначала перегнать пресетом «Конвертация в H.264».'

/**
 * Во сколько раз приглушить дорожку в конкретный момент.
 *
 * Возвращает 1 в середине отрезка и плавно уходит в 0 на краях. Кривая
 * четвертьсинусоидная — та же, что применяется при экспорте, поэтому
 * предпросмотр совпадает с результатом.
 */
function fadeGain(time: number, from: number, to: number, fade: LaneFade, sound: boolean): number {
  let gain = 1
  if (fade.in > 0 && time < from + fade.in) {
    gain = Math.min(gain, fadeInGain(fade.inCurve ?? '', (time - from) / fade.in, sound))
  }
  if (fade.out > 0 && time > to - fade.out) {
    gain = Math.min(gain, fadeOutGain(fade.outCurve ?? '', (to - time) / fade.out, sound))
  }
  return Math.min(Math.max(gain, 0), 1)
}

/** Время в формате M:SS.XX (или H:MM:SS.XX), где миллисекунды приглушены. */
function SplitTime({ seconds, dimClass = 'text-ink-faint/65' }: { seconds: number; dimClass?: string }) {
  const safe = Number.isFinite(seconds) && seconds > 0 ? seconds : 0
  const whole = Math.floor(safe)
  const cs = Math.min(99, Math.floor((safe - whole) * 100 + 1e-6))
  return (
    <>
      <span>{timecode(whole)}</span>
      <span className={dimClass}>.{String(cs).padStart(2, '0')}</span>
    </>
  )
}

/** Плеер с таймлайном и метками In/Out для видео и аудио. */
export function MediaEditor({
  file,
  trim,
  onTrimChange,
  fades,
  onFadesChange,
  trackVolume,
  onTrackVolumeChange,
  streamCopy = false,
}: {
  file: FileInfo
  trim: TrimState
  onTrimChange: (trim: TrimState) => void
  fades: Fades
  onFadesChange: (fades: Fades) => void
  /** Громкость дорожки в результате — не громкость предпросмотра. */
  trackVolume: number
  onTrackVolumeChange: (volume: number) => void
  /** Выбран режим «Без сжатия» — показываем на таймлайне места ключевых кадров. */
  streamCopy?: boolean
}) {
  const mediaRef = useRef<HTMLVideoElement | HTMLAudioElement | null>(null)
  const liveVideoRef = useRef<HTMLVideoElement | null>(null)
  const holdCanvasRef = useRef<HTMLCanvasElement | null>(null)
  const videoWrapRef = useRef<HTMLDivElement | null>(null)
  const fadeOverlayRef = useRef<HTMLDivElement | null>(null)
  const altAudioRef = useRef<HTMLAudioElement | null>(null)
  const pendingSeekRef = useRef<number | null>(null)
  const seekFallbackRef = useRef<number | null>(null)
  const fallbackFrameTimerRef = useRef<number | null>(null)
  const liveTargetRef = useRef(0)
  const lastSeekTargetRef = useRef(0)
  const holdTargetRef = useRef<number | null>(null)
  const holdHasFrameRef = useRef(false)
  const clearHoldRafRef = useRef<number | null>(null)

  const [playing, setPlaying] = useState(false)
  const playingRef = useRef(false)
  playingRef.current = playing
  const [holdVisible, setHoldVisible] = useState(false)
  const holdVisibleRef = useRef(false)
  holdVisibleRef.current = holdVisible
  const [hevcBugDetected, setHevcBugDetected] = useState(false)
  const [nativeUnplayable, setNativeUnplayable] = useState(false)
  const [fallbackFrameAt, setFallbackFrameAt] = useState(0)
  const [isFullscreen, setIsFullscreen] = useState(false)
  const [fsHudVisible, setFsHudVisible] = useState(true)
  const [fsBarHover, setFsBarHover] = useState(false)
  const [fsScrubbing, setFsScrubbing] = useState(false)
  const fsHideTimerRef = useRef<number | null>(null)
  const fsTrackRef = useRef<HTMLDivElement | null>(null)
  const fsLastMouseRef = useRef<{ x: number; y: number } | null>(null)
  const [time, setTime] = useState(0)
  const [duration, setDuration] = useState(file.media?.duration ?? 0)
  const [volume, setVolume] = useState(() => Number(localStorage.getItem(VOLUME_KEY) ?? '1'))
  const [muted, setMuted] = useState(false)
  const [loopSelection, setLoopSelection] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [peaks, setPeaks] = useState<number[] | null>(null)
  const [peaksLeft, setPeaksLeft] = useState<number[] | null>(null)
  const [peaksRight, setPeaksRight] = useState<number[] | null>(null)
  const [peaksTotal, setPeaksTotal] = useState<number | undefined>(undefined)
  const [peaksLoading, setPeaksLoading] = useState(false)
  const [stereoWave, setStereoWave] = useState(() => loadPrefs().stereoWaveform === true)
  useEffect(() => onPrefs(() => setStereoWave(loadPrefs().stereoWaveform === true)), [])
  // Вертикальный масштаб волны (Shift+↑/↓ или Ctrl+↑/↓, как в «Монтаже»).
  const [waveGainDb, setWaveGainDb] = useState<number>(() => {
    try {
      const saved = Number(localStorage.getItem('sgh.mediaWaveGainDb'))
      return Number.isFinite(saved) ? Math.min(24, Math.max(-18, saved)) : 0
    } catch {
      return 0
    }
  })
  const waveGain = Math.pow(10, waveGainDb / 20)
  const [keyframes, setKeyframes] = useState<number[] | null>(null)
  const [grabbing, setGrabbing] = useState(false)
  const [rangeNoticeHidden, setRangeNoticeHidden] = useState(() => fullRangeNoticeDismissed)
  // Озвучка и субтитры самого плеера (не влияют на настройки экспорта справа).
  // Значение озвучки: 'track:0', 'track:1', ..., 'none' или 'file:<путь>'.
  const [playerAudio, setPlayerAudio] = useState<string>('track:0')
  const [pickedAudio, setPickedAudio] = useState<string[]>([])
  const [pickedSubs, setPickedSubs] = useState<string[]>([])
  const [metadataReady, setMetadataReady] = useState(false)
  const [nativeTrackMap, setNativeTrackMap] = useState<Record<number, number> | null>(null)
  const [altAudioLoading, setAltAudioLoading] = useState(false)
  const [altCachedUrl, setAltCachedUrl] = useState<string | null>(null)
  const [altStream, setAltStream] = useState<{ start: number; nonce: number } | null>(null)
  const [playerSub, setPlayerSub] = useState<string | null>(null)
  const playerSidRef = useRef(`p${Math.random().toString(36).slice(2, 10)}`)
  const altNonceRef = useRef(0)
  const altStreamStartRef = useRef(0)
  const altSeekTimerRef = useRef<number | null>(null)
  const altResumeGuardRef = useRef<number | null>(null)
  const lastAltSyncRef = useRef(0)
  const resumeAfterAltRef = useRef(false)
  const altCachedUrlRef = useRef<string | null>(null)
  altCachedUrlRef.current = altCachedUrl
  const altStreamRef = useRef<{ start: number; nonce: number } | null>(null)
  altStreamRef.current = altStream
  const jassubRef = useRef<JASSUB | null>(null)
  const zoomTransformRef = useRef('')
  // Насколько затемнить картинку прямо сейчас — показываем затухание вживую.

  const toast = useStore((state) => state.toast)
  const revealQueue = useStore((state) => state.revealQueue)

  const isVideo = file.kind === 'video'
  const builtInAudioTracks = file.media?.audioTracks ?? []
  const externalAudioPath = playerAudio.startsWith('file:') ? playerAudio.slice(5) : null
  const audioTrack =
    playerAudio.startsWith('track:') && Number(playerAudio.slice(6)) < builtInAudioTracks.length
      ? Number(playerAudio.slice(6))
      : 0
  const audioSourcePath = externalAudioPath ?? file.path
  const audioSourceTrack = externalAudioPath ? 0 : audioTrack
  const activePlayerAudio =
    externalAudioPath !== null
      ? playerAudio
      : builtInAudioTracks.length > 0
        ? `track:${audioTrack}`
        : 'none'
  // Для H.265 с глубокой перестановкой кадров (has_b_frames >= 3) системный
  // декодер Windows в WebView2 ломает метки времени после перемотки и роняет
  // воспроизведение в 4 FPS. Такие файлы (и форматы, которые WebView2 не
  // открывает вовсе — ProRes, 10-bit 4:2:2, AVI) играем через живой MSE H.264,
  // а на паузе и при листании стрелками показываем точный кадр нативного плеера.
  const isDeepHevc =
    isVideo &&
    (file.media?.videoCodec ?? '').toLowerCase() === 'hevc' &&
    (file.media?.videoBFrames ?? 0) >= 3
  const useLiveVideo = isVideo && (isDeepHevc || hevcBugDetected || nativeUnplayable)
  // Если WebView2 сам декодирует выбранную встроенную дорожку — играем её
  // нативно в <video> без второго плеера и без ffmpeg. В режиме живого MSE
  // встроенные дорожки (включая E-AC-3/DTS) идут прямо внутри потока, поэтому
  // отдельный аудиоплеер нужен только для внешнего файла озвучки.
  const nativeTrackIndex =
    externalAudioPath !== null || builtInAudioTracks.length === 0
      ? undefined
      : nativeTrackMap !== null
        ? nativeTrackMap[audioTrack]
        : audioTrack === 0
          ? 0
          : undefined
  const useAltAudio =
    isVideo &&
    (useLiveVideo
      ? externalAudioPath !== null
      : metadataReady &&
        (externalAudioPath !== null || (builtInAudioTracks.length > 0 && nativeTrackIndex === undefined)))

  // Доступные озвучки для просмотра в плеере: встроенные + файлы из папки + выбранные вручную.
  const previewAudioOptions = isVideo
    ? [
        ...(builtInAudioTracks.length > 0
          ? builtInAudioTracks.map((item) => ({
              value: `track:${item.index}`,
              label: audioLabel(item),
            }))
          : [{ value: 'none', label: 'Без звука', skipOnSearch: true }]),
        ...(file.nearbyAudio ?? []).map((item) => ({
          value: `file:${item.path}`,
          label: item.name,
        })),
        ...pickedAudio
          .filter((p) => !(file.nearbyAudio ?? []).some((item) => item.path === p))
          .map((p) => ({ value: `file:${p}`, label: baseName(p) })),
        { value: '__pick__', label: '+ Выбрать файл…', skipOnSearch: true },
      ]
    : []

  // Доступные субтитры для просмотра в плеере: встроенные текстовые + соседние файлы + выбранные вручную.
  const previewSubOptions = isVideo
    ? [
        ...(file.media?.subtitleTracks ?? [])
          .filter((item) => !item.bitmap)
          .map((item) => ({ value: `track:${item.index}`, label: subtitleLabel(item) })),
        ...(file.nearbySubtitles ?? []).map((item) => ({
          value: `file:${item.path}`,
          label: item.name,
        })),
        ...pickedSubs
          .filter((p) => !(file.nearbySubtitles ?? []).some((item) => item.path === p))
          .map((p) => ({ value: `file:${p}`, label: baseName(p) })),
      ]
    : []
  // Колесо над кадром приближает его, зажатое колесо таскает: мелкую надпись
  // или край кадра иначе не разглядеть. На готовый файл не влияет.
  const zoom = useZoomPan(file.path, isVideo ? 8 : 1, isVideo ? 0.4 : 1)
  zoomTransformRef.current = zoom.transform ?? ''
  // Синхронизируем масштаб/сдвиг с холстом libass-субтитров.
  // Отслеживаем выход/вход в полный экран, чтобы убрать зум окна в fullscreen
  // и пересчитать размер слоя субтитров.
  useEffect(() => {
    const onFs = () => {
      const active = Boolean(videoWrapRef.current && document.fullscreenElement === videoWrapRef.current)
      setIsFullscreen(active)
      setFsHudVisible(true)
      if (!active) {
        setFsBarHover(false)
        setFsScrubbing(false)
        fsLastMouseRef.current = null
      }
      if (jassubRef.current) {
        requestAnimationFrame(() => void jassubRef.current?.resize(true).catch(() => {}))
      }
    }
    document.addEventListener('fullscreenchange', onFs)
    return () => document.removeEventListener('fullscreenchange', onFs)
  }, [])

  // Автоскрытие нижней панели плеера в полном экране: на паузе, при наведении
  // на панель или при перетаскивании полосы она держится, во время просмотра
  // прячется через 2.4 с без движения мыши.
  const clearFsHideTimer = useCallback(() => {
    if (fsHideTimerRef.current !== null) {
      window.clearTimeout(fsHideTimerRef.current)
      fsHideTimerRef.current = null
    }
  }, [])

  const scheduleFsHide = useCallback(() => {
    clearFsHideTimer()
    fsHideTimerRef.current = window.setTimeout(() => {
      fsHideTimerRef.current = null
      setFsHudVisible(false)
    }, 2400)
  }, [clearFsHideTimer])

  useEffect(() => {
    clearFsHideTimer()
    if (!isFullscreen) return
    if (!playing || fsBarHover || fsScrubbing) {
      setFsHudVisible(true)
      return
    }
    scheduleFsHide()
    return clearFsHideTimer
  }, [isFullscreen, playing, fsBarHover, fsScrubbing, clearFsHideTimer, scheduleFsHide])

  const revealFsHud = useCallback(
    (clientX?: number, clientY?: number) => {
      if (!isFullscreen) return
      if (clientX !== undefined && clientY !== undefined) {
        const prev = fsLastMouseRef.current
        if (prev && prev.x === clientX && prev.y === clientY) return
        fsLastMouseRef.current = { x: clientX, y: clientY }
      }
      setFsHudVisible(true)
      clearFsHideTimer()
      if (playing && !fsBarHover && !fsScrubbing) {
        scheduleFsHide()
      }
    },
    [isFullscreen, playing, fsBarHover, fsScrubbing, clearFsHideTimer, scheduleFsHide],
  )

  const toggleFullscreen = useCallback(() => {
    if (!isVideo) return
    const element = videoWrapRef.current ?? mediaRef.current
    if (document.fullscreenElement) void document.exitFullscreen()
    else void element?.requestFullscreen?.()
  }, [isVideo])

  // Сетка поверх ролика — как в монтаже, со своим запомненным выбором.
  const grid = useGridChoice('sgh.mediaGrid')
  // Для отдельного аудиофайла редкого формата (.eac3, .ac3, .dts, .mka, .wma)
  // браузер не умеет играть его напрямую: пока кэш .m4a собирается в фоне,
  // звук сразу стартует через быстрый живой WAV-поток (~70 мс), а по готовности
  // кэша незаметно переходит на перематываемый .m4a.
  const [standaloneFallback, setStandaloneFallback] = useState(false)
  const [standaloneAudioUrl, setStandaloneAudioUrl] = useState<string | null>(null)
  const [standaloneAudioLoading, setStandaloneAudioLoading] = useState(false)
  const [standaloneLive, setStandaloneLive] = useState<{ start: number; nonce: number } | null>(null)
  const standaloneLiveStartRef = useRef(0)
  const standaloneTargetRef = useRef(0)
  const standaloneAutoPlayRef = useRef(false)
  const standaloneSeekTimerRef = useRef<number | null>(null)
  const standaloneHandoffRef = useRef<{ pos: number; play: boolean } | null>(null)
  const standaloneLiveRef = useRef<{ start: number; nonce: number } | null>(null)
  standaloneLiveRef.current = standaloneLive
  const standaloneAudioUrlRef = useRef<string | null>(null)
  standaloneAudioUrlRef.current = standaloneAudioUrl
  // Вписанный размер и точная позиция кадра под сцену: мелкие ролики (360p/144p)
  // на 100% масштабе занимают ту же площадь, что и HD, а координаты привязаны
  // к целым физическим пикселям экрана (на 125%/150% DPI не бывает 1-пиксельных
  // скачков между аппаратным видеооверлеем Windows и композитором).
  const [fitSize, setFitSize] = useState<{ left: number; top: number; width: number; height: number } | null>(null)
  const [naturalAspect, setNaturalAspect] = useState<number | null>(null)
  const [videoBox, setVideoBox] = useState<{ left: number; top: number; width: number; height: number } | null>(null)
  const measureVideo = useCallback(() => {
    const box = videoWrapRef.current
    if (!box) return
    setVideoBox({
      left: box.offsetLeft,
      top: box.offsetTop,
      width: box.offsetWidth,
      height: box.offsetHeight,
    })
    if (jassubRef.current) void jassubRef.current.resize(true).catch(() => {})
  }, [])
  useEffect(() => {
    if (!isVideo) {
      setFitSize(null)
      return
    }
    const shell = zoom.shell.current
    const aspect =
      naturalAspect ??
      (file.media?.width && file.media?.height ? file.media.width / file.media.height : null)
    if (!shell || !aspect || aspect <= 0) {
      setFitSize(null)
      return
    }
    const updateFit = () => {
      // Отступы сцены: 16 px по краям и снизу, 44 px сверху под плашку.
      // Все 4 координаты привязываем к целым физическим пикселям экрана
      // (по абсолютному rect.left/rect.top сцены), чтобы на дробном масштабе
      // Windows (125% / 150%) DirectComposition и Skia не расходились на 1 px.
      const dpr = window.devicePixelRatio || 1
      const snap = (px: number) => Math.round(px * dpr) / dpr
      const rect = shell.getBoundingClientRect()
      const padX = 16
      const padTop = 44
      const padBottom = 16
      const availW = Math.max(120, rect.width - padX * 2)
      const availH = Math.max(100, rect.height - padTop - padBottom)
      let width: number
      let height: number
      if (availW / availH > aspect) {
        height = snap(availH)
        width = snap(height * aspect)
      } else {
        width = snap(availW)
        height = snap(width / aspect)
      }
      const screenLeft = snap(rect.left + padX + (availW - width) / 2)
      const screenTop = snap(rect.top + padTop + (availH - height) / 2)
      const next = {
        left: screenLeft - rect.left,
        top: screenTop - rect.top,
        width,
        height,
      }
      setFitSize((prev) =>
        prev &&
        Math.abs(prev.left - next.left) < 0.001 &&
        Math.abs(prev.top - next.top) < 0.001 &&
        Math.abs(prev.width - next.width) < 0.001 &&
        Math.abs(prev.height - next.height) < 0.001
          ? prev
          : next,
      )
    }
    updateFit()
    const watch = new ResizeObserver(updateFit)
    watch.observe(shell)
    window.addEventListener('resize', updateFit)
    return () => {
      watch.disconnect()
      window.removeEventListener('resize', updateFit)
    }
  }, [isVideo, zoom.shell, naturalAspect, file.media?.width, file.media?.height, file.path])
  useEffect(() => {
    const element = videoWrapRef.current
    if (!isVideo || !element) return
    measureVideo()
    const watch = new ResizeObserver(measureVideo)
    watch.observe(element)
    window.addEventListener('resize', measureVideo)
    return () => {
      watch.disconnect()
      window.removeEventListener('resize', measureVideo)
    }
  }, [isVideo, file.path, fitSize, isFullscreen, measureVideo])

  /**
   * Метки должны существовать сразу, а не появляться после нажатия I/O:
   * как только известна длительность, ставим их на края файла — тогда
   * ползунки видно на таймлайне с первого кадра и их можно просто тянуть.
   */
  const ensureTrim = useCallback(
    (total: number) => {
      if (total > 0 && trim.in === null && trim.out === null) {
        onTrimChange({ in: 0, out: total })
      }
    },
    [trim.in, trim.out, onTrimChange],
  )

  // ensureTrim пересоздаётся при каждом изменении меток, и если держать его
  // в зависимостях эффекта ниже, тот срабатывает на любое движение границы
  // и сбрасывает время на ноль — игла прыгает в начало прямо во время
  // разметки. Держим функцию в ссылке: эффект должен реагировать только
  // на смену файла.
  const ensureTrimRef = useRef(ensureTrim)
  ensureTrimRef.current = ensureTrim

  /** Явно обрывает текущее HTTP-соединение `<audio>`, чтобы не забивать пул сокетов. */
  const abortAltElement = useCallback(() => {
    const el = altAudioRef.current
    if (!el) return
    el.pause()
    el.removeAttribute('src')
    el.load()
  }, [])

  const clearAltResumeGuard = useCallback(() => {
    if (altResumeGuardRef.current !== null) {
      window.clearTimeout(altResumeGuardRef.current)
      altResumeGuardRef.current = null
    }
  }, [])

  const armAltResumeGuard = useCallback(() => {
    clearAltResumeGuard()
    // Страховка: если альтернативный поток не ответил (например, дорожка короче
    // видео и уже кончилась на этой секунде), снимаем паузу, чтобы видео не висло.
    altResumeGuardRef.current = window.setTimeout(() => {
      altResumeGuardRef.current = null
      setAltAudioLoading(false)
      if (resumeAfterAltRef.current) {
        resumeAfterAltRef.current = false
        void mediaRef.current?.play().catch(() => {})
      }
    }, 1500)
  }, [clearAltResumeGuard])

  const startAltStream = useCallback(
    (at: number, immediate = false, holdVideo = false) => {
      if (altSeekTimerRef.current !== null) {
        window.clearTimeout(altSeekTimerRef.current)
        altSeekTimerRef.current = null
      }
      const launch = () => {
        altSeekTimerRef.current = null
        // Если за время ожидания кэш уже успел собраться — живой поток не нужен.
        if (altCachedUrlRef.current) return
        const videoEl = mediaRef.current
        const start = Math.max(0, videoEl ? videoEl.currentTime : at)
        abortAltElement()
        if (holdVideo && videoEl) {
          resumeAfterAltRef.current = true
          if (!videoEl.paused) videoEl.pause()
          videoEl.currentTime = start
          armAltResumeGuard()
        }
        altStreamStartRef.current = start
        lastAltSyncRef.current = performance.now()
        setAltAudioLoading(true)
        setAltStream({ start, nonce: ++altNonceRef.current })
      }
      if (immediate) {
        launch()
      } else {
        // Пока человек жмёт/держит стрелки или тянет ползунок, глушим старый
        // поток и даём видео свободно листаться, не плодя процессы ffmpeg.
        abortAltElement()
        setAltStream(null)
        altSeekTimerRef.current = window.setTimeout(launch, 220)
      }
    },
    [abortAltElement, armAltResumeGuard],
  )

  const stopAltStream = useCallback(() => {
    if (altSeekTimerRef.current !== null) {
      window.clearTimeout(altSeekTimerRef.current)
      altSeekTimerRef.current = null
    }
    clearAltResumeGuard()
    resumeAfterAltRef.current = false
    abortAltElement()
    setAltStream(null)
    setAltAudioLoading(false)
  }, [abortAltElement, clearAltResumeGuard])

  // При смене файла сбрасываем состояние плеера, но не трогаем метки:
  // ими управляет родитель, который сам обнуляет их при выборе другого файла.
  const stamp = fileStamp(file)
  const needsStandaloneCache =
    !isVideo &&
    (standaloneFallback ||
      ['eac3', 'ac3', 'dts', 'mka', 'wma'].includes((file.ext ?? '').toLowerCase()) ||
      Boolean(file.media?.audioCodec && !isLikelyNativeAudioCodec(file.media.audioCodec)))

  useEffect(() => {
    setTime(0)
    setPlaying(false)
    setError(null)
    setHevcBugDetected(false)
    setNativeUnplayable(false)
    setFallbackFrameAt(0)
    if (clearHoldRafRef.current !== null) {
      window.cancelAnimationFrame(clearHoldRafRef.current)
      clearHoldRafRef.current = null
    }
    holdTargetRef.current = null
    holdHasFrameRef.current = false
    holdVisibleRef.current = false
    if (holdCanvasRef.current) {
      holdCanvasRef.current.style.opacity = '0'
      holdCanvasRef.current.style.visibility = 'hidden'
    }
    setHoldVisible(false)
    liveTargetRef.current = 0
    lastSeekTargetRef.current = 0
    if (fallbackFrameTimerRef.current !== null) {
      window.clearTimeout(fallbackFrameTimerRef.current)
      fallbackFrameTimerRef.current = null
    }
    setPlayerAudio((file.media?.audioTracks?.length ?? 0) > 0 ? 'track:0' : 'none')
    setPickedAudio([])
    setPickedSubs([])
    setMetadataReady(false)
    setNativeTrackMap(null)
    setAltCachedUrl(null)
    setStandaloneFallback(false)
    setStandaloneAudioUrl(null)
    setStandaloneAudioLoading(false)
    setStandaloneLive(null)
    standaloneLiveStartRef.current = 0
    standaloneTargetRef.current = 0
    standaloneAutoPlayRef.current = false
    standaloneHandoffRef.current = null
    if (standaloneSeekTimerRef.current !== null) {
      window.clearTimeout(standaloneSeekTimerRef.current)
      standaloneSeekTimerRef.current = null
    }
    setNaturalAspect(null)
    setPlayerSub(null)
    stopAltStream()
    void api.stopAudioStream(playerSidRef.current).catch(() => {})
    void api.stopVideoStream(playerSidRef.current).catch(() => {})
    const media = mediaRef.current
    if (media) {
      media.pause()
    }
    if (fadeOverlayRef.current) {
      fadeOverlayRef.current.style.opacity = '0'
    }
    const total = file.media?.duration ?? 0
    setDuration(total)
    ensureTrimRef.current(total)
  }, [file.path, stamp, file.media?.duration, stopAltStream])

  const abortStandaloneElement = useCallback(() => {
    const el = mediaRef.current
    if (!(el instanceof HTMLAudioElement)) return
    el.pause()
    el.removeAttribute('src')
    el.load()
  }, [])

  const launchStandaloneLive = useCallback(
    (at: number, autoPlay: boolean, immediate = true) => {
      if (standaloneSeekTimerRef.current !== null) {
        window.clearTimeout(standaloneSeekTimerRef.current)
        standaloneSeekTimerRef.current = null
      }
      const start = Math.max(0, at)
      standaloneTargetRef.current = start
      const fire = () => {
        standaloneSeekTimerRef.current = null
        if (standaloneAudioUrlRef.current) return
        abortStandaloneElement()
        standaloneLiveStartRef.current = start
        standaloneAutoPlayRef.current = autoPlay
        setStandaloneAudioLoading(autoPlay)
        setStandaloneLive({ start, nonce: ++altNonceRef.current })
      }
      if (immediate) {
        fire()
      } else {
        abortStandaloneElement()
        setStandaloneLive(null)
        standaloneSeekTimerRef.current = window.setTimeout(fire, 180)
      }
    },
    [abortStandaloneElement],
  )

  // Отдельный аудиофайл редкого формата (.eac3/.ac3/.dts/.mka/.wma):
  // один раз готовим перематываемый .m4a в кэше в фоне, но не заставляем ждать
  // 20 секунд — пока кэш строится, звук стартует мгновенно через живой WAV-поток.
  useEffect(() => {
    if (!needsStandaloneCache) {
      setStandaloneAudioUrl(null)
      setStandaloneAudioLoading(false)
      setStandaloneLive(null)
      return
    }
    let cancelled = false
    let pollTimer: number | null = null
    const controller = new AbortController()
    const sid = playerSidRef.current
    setError(null)
    setStandaloneAudioUrl(null)
    setStandaloneLive(null)
    setStandaloneAudioLoading(false)

    const poll = async () => {
      try {
        const res = await api.prepareAudioTrack(file.path, 0, sid, controller.signal)
        if (cancelled) return
        if (res.state === 'ready' && res.url) {
          if (standaloneSeekTimerRef.current !== null) {
            window.clearTimeout(standaloneSeekTimerRef.current)
            standaloneSeekTimerRef.current = null
          }
          const el = mediaRef.current
          const wasLive = Boolean(standaloneLiveRef.current)
          const wasPlaying = Boolean(
            standaloneAutoPlayRef.current || (el instanceof HTMLAudioElement && !el.paused),
          )
          const pos =
            wasLive && el instanceof HTMLAudioElement && el.readyState >= 1
              ? standaloneLiveStartRef.current + el.currentTime
              : standaloneTargetRef.current
          if (wasLive || pos > 0 || wasPlaying) {
            standaloneHandoffRef.current = { pos, play: wasPlaying }
          }
          abortStandaloneElement()
          setStandaloneLive(null)
          void api.stopAudioStream(sid).catch(() => {})
          setStandaloneAudioUrl(res.url)
          setStandaloneAudioLoading(false)
          return
        }
        if (res.state === 'working') {
          pollTimer = window.setTimeout(() => void poll(), 650)
          return
        }
        // Если кэш не собрался, живой поток всё равно сможет играть.
        setStandaloneAudioLoading(false)
      } catch {
        if (!cancelled) setStandaloneAudioLoading(false)
      }
    }

    void poll()
    return () => {
      cancelled = true
      controller.abort()
      if (pollTimer !== null) window.clearTimeout(pollTimer)
      if (standaloneSeekTimerRef.current !== null) {
        window.clearTimeout(standaloneSeekTimerRef.current)
        standaloneSeekTimerRef.current = null
      }
      abortStandaloneElement()
      setStandaloneLive(null)
      void api.stopAudioStream(sid).catch(() => {})
    }
  }, [needsStandaloneCache, file.path, stamp, abortStandaloneElement])

  // Если сведения ffprobe пришли чуть позже onLoadedMetadata — пересчитываем карту дорожек.
  useEffect(() => {
    if (!isVideo || !metadataReady) return
    const videoEl = mediaRef.current
    if (videoEl instanceof HTMLVideoElement) {
      setNativeTrackMap(mapNativeAudioTracks(videoEl, builtInAudioTracks))
    }
  }, [isVideo, metadataReady, builtInAudioTracks])

  // Родное переключение звуковых дорожек внутри <video> (WebView2 с AudioVideoTracks).
  useEffect(() => {
    if (!isVideo || !metadataReady || nativeTrackIndex === undefined) return
    const videoEl = mediaRef.current
    if (!(videoEl instanceof HTMLVideoElement)) return
    const list = (videoEl as VideoWithAudioTracks).audioTracks
    if (!list || nativeTrackIndex >= list.length) return
    let changed = false
    for (let i = 0; i < list.length; i++) {
      const want = i === nativeTrackIndex
      if (list[i].enabled !== want) {
        list[i].enabled = want
        changed = true
      }
    }
    // Микро-seek сбрасывает остаток старой дорожки в буфере движка — смена
    // озвучки слышна за ~4 мс, а не через ~1 с.
    if (changed && videoEl.readyState >= 2) {
      videoEl.currentTime = videoEl.currentTime
    }
  }, [isVideo, metadataReady, nativeTrackIndex, file.path, stamp])

  // Рендер субтитров через настоящий libass (JASSUB) с сохранением всех авторских
  // шрифтов, обводок, цветов и координат + встроенных шрифтов MKV и папки Fonts.
  useEffect(() => {
    const dispose = () => {
      const inst = jassubRef.current
      jassubRef.current = null
      if (inst) void inst.destroy().catch(() => {})
    }
    if (!isVideo || !playerSub) {
      dispose()
      return
    }
    let cancelled = false
    const subFile = playerSub.startsWith('file:') ? playerSub.slice(5) : undefined
    const subUrl = subFile
      ? subtitleAssUrl({ file: subFile }, stamp)
      : subtitleAssUrl({ path: file.path, track: Number(playerSub.slice(6)) }, stamp)

    void (async () => {
      const { fonts } = await api.subtitleFonts(file.path, subFile).catch(() => ({ fonts: [] }))
      if (cancelled) return
      const liveEl = liveVideoRef.current
      const useLiveTarget = Boolean(useLiveVideo && liveEl && (nativeUnplayable || liveEl.readyState >= 2))
      const videoEl = useLiveTarget ? liveEl : mediaRef.current
      if (!(videoEl instanceof HTMLVideoElement)) return
      dispose()
      try {
        const instance = new JASSUB({
          video: videoEl,
          subUrl,
          fonts,
          queryFonts: 'local',
          timeOffset: useLiveTarget ? live.streamStartRef.current : 0,
        })
        jassubRef.current = instance
        await instance.ready
        if (cancelled || jassubRef.current !== instance) {
          void instance.destroy().catch(() => {})
          return
        }
        await instance.resize(true)
        if (videoEl.paused && videoEl.videoWidth > 0) {
          await instance.manualRender(
            {
              expectedDisplayTime: performance.now(),
              mediaTime: videoEl.currentTime,
              width: videoEl.videoWidth,
              height: videoEl.videoHeight,
            },
            true,
          )
        }
      } catch {
        /* если libass не завёлся, видео продолжает играть штатно */
      }
    })()

    return () => {
      cancelled = true
      dispose()
    }
  }, [isVideo, playerSub, file.path, stamp])

  // Осциллограмму считает бэкенд и кэширует в едином мастер-кэше: во второй раз
  // она появляется мгновенно, а на длинных файлах рисуется слева направо прямо
  // по мере чтения (с приоритетом перед разбором кадров видео). При смене файла
  // или озвучки старый незавершённый процесс сразу отменяется по `sid`.
  useEffect(() => {
    if (!externalAudioPath && !file.media?.hasAudio) {
      setPeaks(null)
      setPeaksLeft(null)
      setPeaksRight(null)
      setPeaksTotal(undefined)
      return
    }
    const sid = playerSidRef.current
    const controller = new AbortController()
    let cancelled = false
    setPeaks(null)
    setPeaksLeft(null)
    setPeaksRight(null)
    setPeaksTotal(undefined)
    setPeaksLoading(true)
    const buckets = Math.min(48000, Math.max(2000, Math.round((file.media?.duration || 60) * 60)))

    void (async () => {
      try {
        while (!cancelled) {
          const data = await api.waveformProgress(
            audioSourcePath,
            buckets,
            false,
            stereoWave,
            audioSourceTrack,
            sid,
            260,
            controller.signal,
          )
          if (cancelled) return
          if (data.ready) {
            setPeaks(data.peaks ?? null)
            setPeaksLeft(data.left ?? null)
            setPeaksRight(data.right ?? null)
            setPeaksTotal(data.peaks?.length || undefined)
            setPeaksLoading(false)
            return
          }
          if (data.canceled) {
            return
          }
          if (data.peaks && data.peaks.length >= 2) {
            setPeaks(data.peaks)
            setPeaksLeft(data.left ?? null)
            setPeaksRight(data.right ?? null)
            setPeaksTotal(data.totalBuckets || buckets)
          }
          await new Promise((resolve) => window.setTimeout(resolve, 220))
        }
      } catch {
        // Волна — украшение, а не функциональность: молча остаёмся без неё.
        if (!cancelled) {
          setPeaks(null)
          setPeaksLeft(null)
          setPeaksRight(null)
          setPeaksTotal(undefined)
          setPeaksLoading(false)
        }
      }
    })()

    return () => {
      cancelled = true
      controller.abort()
      void api.stopWaveform(sid, audioSourcePath, audioSourceTrack).catch(() => {})
    }
  }, [audioSourcePath, audioSourceTrack, externalAudioPath, stamp, file.media?.hasAudio, file.media?.duration, stereoWave])

  /** Держит громкость и затемнение в соответствии с шторкой громкости и затуханиями. */
  const applyFades = useCallback(
    (media: HTMLVideoElement | HTMLAudioElement, at: number) => {
      const from = trim.in ?? 0
      const to = trim.out ?? duration ?? 0
      // Те же формы, что у обработки: звук и картинка — каждый своей.
      const audioGain = fadeGain(at, from, to, fades.audio, true)
      const level = muted ? 0 : Math.min(1, Math.max(0, volume * trackVolume * audioGain))
      const alt = altAudioRef.current
      if (useAltAudio && alt) {
        if (!media.muted) media.muted = true
        if (alt.muted !== muted) alt.muted = muted
        if (Math.abs(alt.volume - level) > 0.002) alt.volume = level
      } else {
        if (media.muted !== muted) media.muted = muted
        if (Math.abs(media.volume - level) > 0.002) media.volume = level
      }
      // Затемнение — через прозрачность чёрного слоя поверх видео вместо
      // CSS filter: brightness() на <video>. Фильтр на аппаратном <video> в
      // WebView2 сбрасывает аппаратный оверлей и вызывает тормоза на каждом
      // кадре и перемотке, а opacity на обычном слое крутится на GPU бесплатно.
      if (media instanceof HTMLVideoElement && fadeOverlayRef.current) {
        const dim = 1 - fadeGain(at, from, to, fades.video, false)
        const nextOpacity = dim > 0.001 ? dim.toFixed(3) : '0'
        if (fadeOverlayRef.current.style.opacity !== nextOpacity) {
          fadeOverlayRef.current.style.opacity = nextOpacity
        }
      }
    },
    [trim.in, trim.out, duration, fades, volume, trackVolume, muted, useAltAudio],
  )

  const syncJassubToLive = useCallback((streamStart: number) => {
    const inst = jassubRef.current
    const liveEl = liveVideoRef.current
    if (!inst || !liveEl) return
    inst.timeOffset = streamStart
    if (inst._video !== liveEl) {
      void inst.setVideo(liveEl).then(() => inst.resize(true)).catch(() => {})
    }
  }, [])

  const syncJassubToNative = useCallback((at: number) => {
    const inst = jassubRef.current
    const nativeEl = mediaRef.current
    if (!inst || !(nativeEl instanceof HTMLVideoElement) || nativeUnplayable) return
    inst.timeOffset = 0
    const render = () => {
      if (nativeEl.videoWidth > 0) {
        void inst.manualRender(
          {
            expectedDisplayTime: performance.now(),
            mediaTime: at,
            width: nativeEl.videoWidth,
            height: nativeEl.videoHeight,
          },
          true,
        ).catch(() => {})
      }
    }
    if (inst._video !== nativeEl) {
      void inst.setVideo(nativeEl).then(() => inst.resize(true)).then(render).catch(() => {})
    } else {
      void inst.ready.then(render).catch(() => {})
    }
  }, [nativeUnplayable])

  const cancelClearHoldRaf = useCallback(() => {
    if (clearHoldRafRef.current !== null) {
      window.cancelAnimationFrame(clearHoldRafRef.current)
      clearHoldRafRef.current = null
    }
  }, [])

  const clearHoldFrame = useCallback(() => {
    cancelClearHoldRaf()
    holdTargetRef.current = null
    holdVisibleRef.current = false
    if (holdCanvasRef.current) {
      holdCanvasRef.current.style.opacity = '0'
      holdCanvasRef.current.style.visibility = 'hidden'
    }
    setHoldVisible(false)
  }, [cancelClearHoldRaf])

  const live = useLiveVideoStream({
    enabled: useLiveVideo,
    path: file.path,
    stamp,
    sid: playerSidRef.current,
    audioTrack,
    muteAudio: externalAudioPath !== null,
    hasAudio: builtInAudioTracks.length > 0,
    duration,
    videoRef: liveVideoRef,
    onPreparePlay: (video, realTime) => {
      if (mediaRef.current) mediaRef.current.muted = true
      applyFades(video, realTime)
    },
    onShow: (streamStart) => {
      // Живой слой стоит выше holdCanvas (z-[6] > z-[5]): снимаем заморозку
      // только через 2 кадра отрисовки, когда DirectComposition точно вывел
      // liveVideo поверх, и только если за это время не начался новый клик.
      cancelClearHoldRaf()
      clearHoldRafRef.current = window.requestAnimationFrame(() => {
        clearHoldRafRef.current = window.requestAnimationFrame(() => {
          clearHoldRafRef.current = null
          const liveEl = liveVideoRef.current
          if (liveEl && liveEl.readyState >= 2 && liveEl.videoWidth > 0) {
            clearHoldFrame()
          }
        })
      })
      syncJassubToLive(streamStart)
      if (useAltAudio) {
        const liveEl = liveVideoRef.current
        const realTime = streamStart + (liveEl?.currentTime ?? 0)
        const alt = altAudioRef.current
        if (altCachedUrlRef.current && alt) {
          alt.playbackRate = 1
          const pastEnd = Number.isFinite(alt.duration) && alt.duration > 0 && realTime >= alt.duration - 0.05
          if (!pastEnd) {
            if (alt.readyState >= 1) alt.currentTime = Math.min(realTime, alt.duration || realTime)
            if (liveEl) applyFades(liveEl, realTime)
            void alt.play().catch(() => {})
          }
        } else if (!altCachedUrlRef.current) {
          startAltStream(realTime, true, false)
        }
      }
    },
    onError: () => {
      setPlaying(false)
      if (nativeUnplayable) setError(UNPLAYABLE)
    },
  })

  // Если при воспроизведении другого H.265 поймали баг с меткой 0:00 —
  // мгновенно подхватываем воспроизведение живым потоком с той же секунды.
  useEffect(() => {
    if (!hevcBugDetected || !playingRef.current) return
    live.playFrom(liveTargetRef.current, true)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [hevcBugDetected])

  // Смена озвучки в режиме живого видеопотока: пересобираем поток с новой дорожкой.
  const prevLiveAudioRef = useRef<string | null>(null)
  useEffect(() => {
    const key = `${file.path}|${stamp}|${audioTrack}|${externalAudioPath ? 'ext' : 'int'}`
    if (!useLiveVideo) {
      prevLiveAudioRef.current = key
      return
    }
    if (prevLiveAudioRef.current !== null && prevLiveAudioRef.current !== key) {
      const wasPlaying = playingRef.current
      const pos = live.getCurrentTime() ?? liveTargetRef.current
      live.teardown(true)
      if (wasPlaying) {
        live.playFrom(pos, true)
      }
    }
    prevLiveAudioRef.current = key
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [useLiveVideo, audioTrack, externalAudioPath, file.path, stamp])

  const isStandaloneLive = needsStandaloneCache && !standaloneAudioUrl

  const hasActiveFades =
    fades.audio.in > 0 || fades.audio.out > 0 || fades.video.in > 0 || fades.video.out > 0

  // Пока играет — затухание пересчитываем на кадрах отрисовки, а мелкий
  // рассинхрон альтернативной озвучки плавно гасим микро-подстройкой
  // playbackRate. Если ни затуханий, ни альтернативной озвучки нет — лишний
  // цикл вообще не гоняем.
  useEffect(() => {
    if (!playing || (!hasActiveFades && !useAltAudio)) return
    let rafId = 0
    const step = () => {
      const media = useLiveVideo ? liveVideoRef.current : mediaRef.current
      if (media && !media.paused) {
        const pos = useLiveVideo
          ? live.streamStartRef.current + media.currentTime
          : isStandaloneLive
            ? standaloneLiveStartRef.current + media.currentTime
            : media.currentTime
        if (hasActiveFades) applyFades(media, pos)
        const alt = altAudioRef.current
        if (useAltAudio && alt && !alt.paused && alt.readyState >= 3) {
          if (altCachedUrlRef.current) {
            const drift = pos - alt.currentTime
            if (Math.abs(drift) > 0.35) {
              alt.currentTime = Math.min(pos, alt.duration || pos)
              alt.playbackRate = 1
            } else if (Math.abs(drift) > 0.05) {
              alt.playbackRate = Math.max(0.94, Math.min(1.06, 1 + drift * 0.3))
            } else if (alt.playbackRate !== 1) {
              alt.playbackRate = 1
            }
          } else {
            const audioPos = altStreamStartRef.current + alt.currentTime
            const drift = pos - audioPos
            if (Math.abs(drift) > 1.5 && performance.now() - lastAltSyncRef.current > 3000) {
              startAltStream(pos, true, !useLiveVideo)
            } else if (Math.abs(drift) > 0.06) {
              alt.playbackRate = Math.max(0.92, Math.min(1.08, 1 + drift * 0.3))
            } else if (alt.playbackRate !== 1) {
              alt.playbackRate = 1
            }
          }
        }
      }
      rafId = requestAnimationFrame(step)
    }
    rafId = requestAnimationFrame(step)
    return () => cancelAnimationFrame(rafId)
  }, [playing, hasActiveFades, applyFades, useAltAudio, startAltStream, isStandaloneLive, useLiveVideo, live.streamStartRef])

  // Альтернативная озвучка (если движок окна не открыл дорожку нативно):
  // один раз готовим перематываемый файл в кэше; если файл большой и сборка
  // идёт дольше ~0.35 с, сразу запускаем быстрый живой WAV-поток, а по
  // готовности кэша незаметно переходим на него.
  useEffect(() => {
    const sid = playerSidRef.current
    if (!useAltAudio) {
      const shouldResume = resumeAfterAltRef.current
      setAltCachedUrl(null)
      stopAltStream()
      void api.stopAudioStream(sid).catch(() => {})
      if (shouldResume && !useLiveVideo && mediaRef.current?.paused) {
        void mediaRef.current.play().catch(() => {})
      }
      return
    }

    let cancelled = false
    let pollTimer: number | null = null
    let liveStarted = false
    const controller = new AbortController()

    setAltCachedUrl(null)
    stopAltStream()
    setAltAudioLoading(true)

    const activeVideo = () => (useLiveVideo ? liveVideoRef.current : mediaRef.current)
    const activeTime = () =>
      useLiveVideo ? (live.getCurrentTime() ?? liveTargetRef.current) : (mediaRef.current?.currentTime ?? 0)

    const poll = async () => {
      try {
        const res = await api.prepareAudioTrack(audioSourcePath, audioSourceTrack, sid, controller.signal)
        if (cancelled) return
        if (res.state === 'ready' && res.url) {
          if (altSeekTimerRef.current !== null) {
            window.clearTimeout(altSeekTimerRef.current)
            altSeekTimerRef.current = null
          }
          abortAltElement()
          setAltStream(null)
          void api.stopAudioStream(sid).catch(() => {})
          setAltCachedUrl(res.url)
          const media = activeVideo()
          if (!media || media.paused) setAltAudioLoading(false)
          return
        }
        if (res.state === 'working') {
          const media = activeVideo()
          if (
            !liveStarted &&
            !altStreamRef.current &&
            altSeekTimerRef.current === null &&
            media &&
            (!media.paused || resumeAfterAltRef.current)
          ) {
            liveStarted = true
            startAltStream(activeTime(), true, !useLiveVideo)
          }
          pollTimer = window.setTimeout(() => void poll(), 650)
          return
        }
        // Ошибка сборки кэша — остаёмся на живом потоке.
        setAltAudioLoading(false)
        const media = activeVideo()
        if (!liveStarted && media && (!media.paused || resumeAfterAltRef.current)) {
          liveStarted = true
          startAltStream(activeTime(), true, !useLiveVideo)
        }
      } catch {
        if (cancelled) return
        setAltAudioLoading(false)
        const media = activeVideo()
        if (!liveStarted && media && (!media.paused || resumeAfterAltRef.current)) {
          liveStarted = true
          startAltStream(activeTime(), true, !useLiveVideo)
        }
      }
    }

    void poll()

    return () => {
      cancelled = true
      controller.abort()
      if (pollTimer !== null) window.clearTimeout(pollTimer)
      stopAltStream()
      void api.stopAudioStream(sid).catch(() => {})
    }
  }, [audioSourcePath, audioSourceTrack, stamp, useAltAudio, useLiveVideo, live.getCurrentTime, startAltStream, stopAltStream, abortAltElement])

  // Очищаем таймер перемотки и серверный поток при размонтировании.
  useEffect(() => {
    const sid = playerSidRef.current
    return () => {
      if (altSeekTimerRef.current !== null) window.clearTimeout(altSeekTimerRef.current)
      if (altResumeGuardRef.current !== null) window.clearTimeout(altResumeGuardRef.current)
      if (seekFallbackRef.current !== null) window.clearTimeout(seekFallbackRef.current)
      if (fallbackFrameTimerRef.current !== null) window.clearTimeout(fallbackFrameTimerRef.current)
      void api.stopAudioStream(sid).catch(() => {})
      void api.stopVideoStream(sid).catch(() => {})
    }
  }, [])

  // Изменение громкости/мута/затуханий не трогает поток аудио.
  useEffect(() => {
    const nativeEl = mediaRef.current
    const liveEl = liveVideoRef.current
    if (useLiveVideo) {
      if (nativeEl) nativeEl.muted = true
      if (liveEl) {
        liveEl.muted = useAltAudio ? true : muted
        const pos = live.getCurrentTime() ?? liveTargetRef.current
        applyFades(liveEl, pos)
      }
      if (useAltAudio && altAudioRef.current) {
        altAudioRef.current.muted = muted
      }
      return
    }
    if (!nativeEl) return
    nativeEl.muted = useAltAudio ? true : muted
    if (useAltAudio && altAudioRef.current) {
      altAudioRef.current.muted = muted
    }
    const pos = isStandaloneLive ? standaloneLiveStartRef.current + nativeEl.currentTime : nativeEl.currentTime
    applyFades(nativeEl, pos)
  }, [volume, muted, useAltAudio, useLiveVideo, applyFades, isStandaloneLive, standaloneLive, standaloneAudioUrl, videoBox, live])

  // Игла стоит на кадре, а не между кадрами: так можно попасть ровно в
  // последний кадр сцены. Плееру отдаём чуть позже начала кадра — ровно на
  // границе он иногда показывает предыдущий.
  const currentPos = useCallback((): number => {
    if (useLiveVideo) {
      if (live.visible) {
        const t = live.getCurrentTime()
        if (t !== null) return t
      }
      return liveTargetRef.current
    }
    const media = mediaRef.current
    if (isStandaloneLive) {
      if (media && standaloneLiveRef.current && media.readyState >= 1) {
        return standaloneLiveStartRef.current + media.currentTime
      }
      return standaloneTargetRef.current
    }
    return pendingSeekRef.current ?? media?.currentTime ?? 0
  }, [isStandaloneLive, useLiveVideo, live])

  const fps = isVideo ? file.media?.fps || 30 : 100
  const frameOf = useCallback((value: number) => Math.floor(value * fps + 1e-3) / fps, [fps])
  const commitMediaSeek = useCallback(
    (media: HTMLVideoElement | HTMLAudioElement, at: number) => {
      pendingSeekRef.current = null
      if (seekFallbackRef.current !== null) {
        window.clearTimeout(seekFallbackRef.current)
        seekFallbackRef.current = null
      }
      lastSeekTargetRef.current = at
      media.currentTime = at
      if (!useLiveVideo) {
        applyFades(media, at)
      } else if (media instanceof HTMLVideoElement && fadeOverlayRef.current) {
        const from = trim.in ?? 0
        const to = trim.out ?? duration ?? 0
        const dim = 1 - fadeGain(at, from, to, fades.video, false)
        const nextOpacity = dim > 0.001 ? dim.toFixed(3) : '0'
        if (fadeOverlayRef.current.style.opacity !== nextOpacity) {
          fadeOverlayRef.current.style.opacity = nextOpacity
        }
      }
      // Страховка для любых H.265: если системный декодер Windows вдруг отдал
      // битый кадр 0:00 после перемотки во время воспроизведения — переключаем
      // файл на живой MSE H.264-поток без потери точности.
      if (
        !useLiveVideo &&
        media instanceof HTMLVideoElement &&
        !media.paused &&
        at > 0.5 &&
        (file.media?.videoCodec ?? '').toLowerCase() === 'hevc' &&
        typeof media.requestVideoFrameCallback === 'function'
      ) {
        const expected = at
        media.requestVideoFrameCallback((_, meta) => {
          if (
            !media.paused &&
            Math.abs(lastSeekTargetRef.current - expected) < 0.01 &&
            meta.mediaTime < 0.05
          ) {
            media.pause()
            liveTargetRef.current = expected
            setHevcBugDetected(true)
          }
        })
      }
      if (!useLiveVideo && useAltAudio) {
        if (altCachedUrlRef.current) {
          const alt = altAudioRef.current
          if (alt && alt.readyState >= 1) {
            alt.currentTime = Math.min(at, alt.duration || at)
          }
        } else if (!media.paused || resumeAfterAltRef.current) {
          startAltStream(at, false, true)
        } else {
          stopAltStream()
        }
      }
      if (media instanceof HTMLVideoElement && media.paused && jassubRef.current && media.videoWidth > 0) {
        syncJassubToNative(at)
      }
    },
    [applyFades, useAltAudio, useLiveVideo, startAltStream, stopAltStream, file.media?.videoCodec, syncJassubToNative, trim.in, trim.out, duration, fades.video],
  )
  const flushPendingSeek = useCallback(() => {
    const at = pendingSeekRef.current
    const media = mediaRef.current
    if (at === null || !media) return
    commitMediaSeek(media, at)
  }, [commitMediaSeek])
  const captureHoldFrame = useCallback(
    (targetAt: number, allowNativeFallback = true) => {
      cancelClearHoldRaf()
      holdTargetRef.current = targetAt
      const canvas = holdCanvasRef.current
      if (!canvas) return
      // Если уже держим прошлый чистый кадр в ожидании перемотки — не затираем
      // его пустым/полуперемотанным <video>.
      if (holdVisibleRef.current) {
        canvas.style.visibility = 'visible'
        canvas.style.opacity = '1'
        return
      }
      const liveEl = liveVideoRef.current
      const liveReady = Boolean(live.visible && liveEl && liveEl.readyState >= 2 && liveEl.videoWidth > 0)
      const nativeEl = mediaRef.current instanceof HTMLVideoElement ? mediaRef.current : null
      const nativeReady = Boolean(
        allowNativeFallback && nativeEl && nativeEl.readyState >= 2 && nativeEl.videoWidth > 0,
      )
      const source: HTMLVideoElement | null = liveReady ? liveEl : nativeReady ? nativeEl : null
      if (!source) {
        // Во время воспроизведения никогда не откатываемся к нативному <video>
        // (он стоит на 0:00): если на canvas уже есть последний живой кадр,
        // просто снова показываем его.
        if (holdHasFrameRef.current) {
          canvas.style.visibility = 'visible'
          canvas.style.opacity = '1'
          holdVisibleRef.current = true
          setHoldVisible(true)
        }
        return
      }
      if (canvas.width !== source.videoWidth || canvas.height !== source.videoHeight) {
        canvas.width = source.videoWidth
        canvas.height = source.videoHeight
      }
      const ctx = canvas.getContext('2d')
      if (!ctx) return
      try {
        ctx.drawImage(source, 0, 0, canvas.width, canvas.height)
        holdHasFrameRef.current = true
        // Синхронно поднимаем opacity прямо на DOM-узле до скрытия liveVideo,
        // чтобы между ними не было даже однокадрового просвета.
        canvas.style.visibility = 'visible'
        canvas.style.opacity = '1'
        holdVisibleRef.current = true
        setHoldVisible(true)
      } catch {
        /* игнорируем, если кадр ещё не готов к копированию */
      }
    },
    [live.visible, cancelClearHoldRaf],
  )

  const handleNativeSeeked = useCallback(() => {
    if (pendingSeekRef.current !== null) {
      flushPendingSeek()
      return
    }
    // Во время воспроизведения гибридного плеера НЕ открываем нативный <video> —
    // держим заморозку до первого реального кадра liveVideo (onShow), чтобы
    // системный декодер Windows HEVC не мог просунуть битый или старый кадр.
    if (useLiveVideo && playingRef.current) return
    const videoEl = mediaRef.current
    const wanted = holdTargetRef.current
    if (!holdVisibleRef.current || wanted === null || !(videoEl instanceof HTMLVideoElement)) return
    if (Math.abs(videoEl.currentTime - wanted) < 0.35) {
      let cleared = false
      const release = () => {
        if (cleared) return
        cleared = true
        if (
          !playingRef.current &&
          !videoEl.seeking &&
          pendingSeekRef.current === null &&
          holdTargetRef.current !== null &&
          Math.abs(videoEl.currentTime - holdTargetRef.current) < 0.35
        ) {
          clearHoldFrame()
        }
      }
      // На паузе ждём реальной выдачи нового кадра композитору (rVFC),
      // а не просто события seeked, которое приходит на кадр раньше перерисовки DXVA.
      if (typeof videoEl.requestVideoFrameCallback === 'function') {
        videoEl.requestVideoFrameCallback(() => release())
        window.setTimeout(release, 180)
      } else {
        window.requestAnimationFrame(() => window.requestAnimationFrame(release))
      }
    }
  }, [flushPendingSeek, clearHoldFrame, useLiveVideo])

  const seek = useCallback(
    (value: number) => {
      if (isStandaloneLive) {
        const end = duration || value
        const target = Math.min(Math.max(Math.round(value * fps) / fps, 0), end)
        standaloneTargetRef.current = target
        setTime(target)
        const media = mediaRef.current
        const active = Boolean(standaloneAutoPlayRef.current || (media && !media.paused))
        if (active) {
          launchStandaloneLive(target, true, false)
        } else {
          abortStandaloneElement()
          setStandaloneLive(null)
        }
        return
      }
      if (useLiveVideo) {
        const end = duration || value
        const target = Math.min(Math.max(Math.round(value * fps) / fps, 0), end)
        const at = Math.min(target + 0.25 / fps, end)
        liveTargetRef.current = target
        setTime(target)
        if (fadeOverlayRef.current) {
          const from = trim.in ?? 0
          const to = trim.out ?? duration ?? 0
          const dim = 1 - fadeGain(at, from, to, fades.video, false)
          const nextOpacity = dim > 0.001 ? dim.toFixed(3) : '0'
          if (fadeOverlayRef.current.style.opacity !== nextOpacity) {
            fadeOverlayRef.current.style.opacity = nextOpacity
          }
        }
        // Прыжок внутри уже набранного буфера MSE: 0 мс, без скрытия живого слоя
        // и без лишней перемотки нативного <video>.
        if (playingRef.current && live.trySeekInBuffer(target, true)) {
          clearHoldFrame()
          if (useAltAudio) {
            if (altCachedUrlRef.current && altAudioRef.current && altAudioRef.current.readyState >= 1) {
              altAudioRef.current.currentTime = Math.min(target, altAudioRef.current.duration || target)
            } else if (!altCachedUrlRef.current) {
              startAltStream(target, false, false)
            }
          }
          return
        }
        if (playingRef.current) {
          // Во время воспроизведения держим замороженный текущий кадр на holdCanvas
          // и запускаем сразу живой MSE-поток — нативный <video> не дёргаем и
          // не копируем (он стоит на 0:00), поэтому первый кадр не может проскочить.
          if (!nativeUnplayable) {
            captureHoldFrame(at, !holdHasFrameRef.current && !live.visible)
          } else {
            if (fallbackFrameTimerRef.current !== null) window.clearTimeout(fallbackFrameTimerRef.current)
            fallbackFrameTimerRef.current = window.setTimeout(() => {
              fallbackFrameTimerRef.current = null
              setFallbackFrameAt(target)
            }, 120)
          }
          live.playFrom(target, true)
          if (useAltAudio) {
            if (altCachedUrlRef.current && altAudioRef.current && altAudioRef.current.readyState >= 1) {
              altAudioRef.current.currentTime = Math.min(target, altAudioRef.current.duration || target)
            } else if (!altCachedUrlRef.current) {
              startAltStream(target, false, false)
            }
          }
          return
        }
        // На паузе показываем точный стоп-кадр (из нативного <video> или JPEG-запаса),
        // прикрывая перемотку заморозкой holdCanvas до фактической отрисовки нового кадра.
        const nativeElForHold = mediaRef.current
        const nativeAlreadyAtTarget =
          !live.visible &&
          !holdVisibleRef.current &&
          nativeElForHold instanceof HTMLVideoElement &&
          !nativeElForHold.seeking &&
          Math.abs(nativeElForHold.currentTime - at) < 0.05
        if (!nativeUnplayable && !nativeAlreadyAtTarget) {
          captureHoldFrame(at)
        }
        if (nativeUnplayable) {
          if (fallbackFrameTimerRef.current !== null) window.clearTimeout(fallbackFrameTimerRef.current)
          fallbackFrameTimerRef.current = window.setTimeout(() => {
            fallbackFrameTimerRef.current = null
            setFallbackFrameAt(target)
          }, 60)
        } else {
          const nativeEl = mediaRef.current
          if (nativeEl instanceof HTMLVideoElement) {
            if (!nativeEl.paused) nativeEl.pause()
            if (nativeEl.seeking) {
              pendingSeekRef.current = at
              if (seekFallbackRef.current === null) {
                seekFallbackRef.current = window.setTimeout(() => {
                  seekFallbackRef.current = null
                  flushPendingSeek()
                }, 120)
              }
            } else {
              commitMediaSeek(nativeEl, at)
            }
          }
        }
        live.hideForNative()
        syncJassubToNative(at)
        if (useAltAudio && !altCachedUrlRef.current) stopAltStream()
        return
      }
      const media = mediaRef.current
      if (!media) return
      const end = media.duration || value
      const target = Math.min(Math.max(Math.round(value * fps) / fps, 0), end)
      const at = Math.min(target + 0.25 / fps, end)
      setTime(target)
      applyFades(media, at)
      // Пока видеодекодер ещё перематывается на предыдущий кадр — не
      // сбиваем его на каждом пикселе мыши: запоминаем последнюю цель и
      // применяем её, как только текущий seek завершится.
      if (media instanceof HTMLVideoElement && media.seeking) {
        pendingSeekRef.current = at
        if (seekFallbackRef.current === null) {
          seekFallbackRef.current = window.setTimeout(() => {
            seekFallbackRef.current = null
            flushPendingSeek()
          }, 120)
        }
        return
      }
      commitMediaSeek(media, at)
    },
    [
      fps, duration, isStandaloneLive, useLiveVideo, nativeUnplayable,
      launchStandaloneLive, abortStandaloneElement, applyFades,
      commitMediaSeek, flushPendingSeek, captureHoldFrame, clearHoldFrame, live, useAltAudio,
      startAltStream, stopAltStream, syncJassubToNative, trim.in, trim.out, fades.video,
    ],
  )

  const togglePlay = useCallback(() => {
    if (isStandaloneLive) {
      const media = mediaRef.current
      if (standaloneAutoPlayRef.current || (media && !media.paused)) {
        standaloneAutoPlayRef.current = false
        standaloneTargetRef.current = currentPos()
        media?.pause()
        setPlaying(false)
        setStandaloneAudioLoading(false)
        return
      }
      let startAt = currentPos()
      if (loopSelection && trim.in !== null && (startAt < trim.in || (trim.out !== null && startAt >= trim.out))) {
        startAt = trim.in
        standaloneTargetRef.current = startAt
        setTime(startAt)
      }
      if (
        media &&
        standaloneLiveRef.current &&
        media.readyState >= 2 &&
        Math.abs(standaloneLiveStartRef.current + media.currentTime - startAt) < 0.25
      ) {
        applyFades(media, startAt)
        void media.play().catch(() => {})
        return
      }
      setPlaying(true)
      launchStandaloneLive(startAt, true, true)
      return
    }
    if (useLiveVideo) {
      if (playingRef.current) {
        const pos = currentPos()
        live.pause()
        altAudioRef.current?.pause()
        liveTargetRef.current = pos
        setTime(frameOf(pos))
        setPlaying(false)
        // Тихо подгоняем нативное видео на место паузы, чтобы шаг стрелками был мгновенным.
        // Если паузу нажали ещё во время буферизации (пока держится holdCanvas),
        // обновляем цель заморозки — нативный кадр раскроется сразу после seeked.
        const nativeEl = mediaRef.current
        if (!nativeUnplayable && nativeEl instanceof HTMLVideoElement) {
          const pauseAt = Math.min(pos + 0.25 / fps, duration || pos)
          if (holdVisibleRef.current) {
            holdTargetRef.current = pauseAt
          }
          nativeEl.pause()
          nativeEl.currentTime = pauseAt
        }
        return
      }
      let startAt = currentPos()
      if (loopSelection && trim.in !== null && (startAt < trim.in || (trim.out !== null && startAt >= trim.out))) {
        startAt = trim.in
        liveTargetRef.current = startAt
        setTime(startAt)
      } else if (duration > 0 && startAt >= duration - 0.05) {
        startAt = 0
        liveTargetRef.current = 0
        setTime(0)
      }
      setPlaying(true)
      // Фиксируем текущий кадр перед стартом живого потока, пока nativeEl
      // уходит в opacity-0 на время воспроизведения — исключает чёрную вспышку.
      if (!nativeUnplayable && !live.visible) {
        captureHoldFrame(startAt, true)
      }
      live.resumeFrom(startAt)
      return
    }
    const media = mediaRef.current
    if (!media) return
    if (resumeAfterAltRef.current) {
      resumeAfterAltRef.current = false
      stopAltStream()
      setPlaying(false)
      return
    }
    if (media.paused) {
      // Зацикленный предпросмотр всегда стартует с точки In.
      if (loopSelection && trim.in !== null && (media.currentTime < trim.in || (trim.out !== null && media.currentTime >= trim.out))) {
        media.currentTime = trim.in
      }
      if (useAltAudio) {
        const alt = altAudioRef.current
        if (altCachedUrlRef.current) {
          if (alt && alt.readyState >= 1) {
            alt.currentTime = Math.min(media.currentTime, alt.duration || media.currentTime)
          }
        } else {
          const synced =
            altStream &&
            alt &&
            alt.readyState >= 2 &&
            Math.abs(altStreamStartRef.current + alt.currentTime - media.currentTime) < 0.25
          if (!synced) {
            setPlaying(true)
            startAltStream(media.currentTime, true, true)
            return
          }
        }
      }
      void media.play().catch((err) => {
        // AbortError — не поломка: так плеер отвечает, когда воспроизведение
        // прервали раньше, чем оно успело начаться (переключили файл, нажали
        // паузу). Показывать это человеку незачем.
        if ((err as Error)?.name === 'AbortError') return
        setError(String(err))
      })
    } else {
      media.pause()
    }
  }, [
    isStandaloneLive, useLiveVideo, nativeUnplayable, currentPos, frameOf, fps, duration,
    launchStandaloneLive, applyFades, captureHoldFrame, loopSelection, trim.in, trim.out,
    useAltAudio, altStream, startAltStream, stopAltStream, live,
  ])

  const nudge = useCallback(
    (delta: number) => {
      if (!isStandaloneLive && !useLiveVideo && !mediaRef.current) return
      seek(frameOf(currentPos()) + delta)
    },
    [seek, frameOf, currentPos, isStandaloneLive, useLiveVideo],
  )

  // Склейки ролика: Shift со стрелкой шагает к соседней смене сцены.
  // Кадры на дорожке — по настройке «Кадры на таймлайне», общей с монтажом.
  const { frames: scenes, draft: draftScenes, mode: framesMode } = useFrames(isVideo ? file.path : null, isVideo, false, stamp)

  // В режиме «Без сжатия» запрашиваем времена опорных кадров, чтобы показать
  // белые границы реального реза прямо на видеодорожке.
  useEffect(() => {
    if (!isVideo || !streamCopy) {
      setKeyframes(null)
      return
    }
    let cancelled = false
    api
      .keyframes(file.path)
      .then((data) => {
        if (!cancelled) setKeyframes(data.keyframes ?? null)
      })
      .catch(() => {
        if (!cancelled) setKeyframes(null)
      })
    return () => {
      cancelled = true
    }
  }, [file.path, stamp, isVideo, streamCopy])
  const toScene = useCallback(
    (forward: boolean) => {
      if (!useLiveVideo && !mediaRef.current) return
      const here = frameOf(currentPos())
      const half = 0.5 / fps
      const total = (mediaRef.current && Number.isFinite(mediaRef.current.duration) ? mediaRef.current.duration : 0) || duration
      const points = [
        0,
        ...(scenes ? cutTimes(scenes) : []).map((at) => Math.ceil(at * fps - 1e-3) / fps),
        ...(trim.in !== null ? [trim.in] : []),
        ...(trim.out !== null ? [trim.out] : []),
        total,
      ].sort((a, b) => a - b)
      const next = forward
        ? points.find((at) => at > here + half)
        : [...points].reverse().find((at) => at < here - half)
      if (next !== undefined) seek(next)
    },
    [scenes, fps, frameOf, seek, trim.in, trim.out, duration, currentPos, useLiveVideo],
  )

  const setIn = useCallback(() => {
    if (!isStandaloneLive && !useLiveVideo && !mediaRef.current) return
    const value = frameOf(currentPos())
    const total = (mediaRef.current && Number.isFinite(mediaRef.current.duration) ? mediaRef.current.duration : 0) || duration
    // Если новая метка начала оказалась правее конца — отодвигаем конец в хвост,
    // иначе выделение схлопнулось бы в ноль.
    const end = trim.out !== null && trim.out <= value ? total : trim.out
    onTrimChange({ in: value, out: end ?? total })
  }, [onTrimChange, trim.out, duration, frameOf, currentPos, isStandaloneLive, useLiveVideo])

  const setOut = useCallback(() => {
    if (!isStandaloneLive && !useLiveVideo && !mediaRef.current) return
    const value = frameOf(currentPos())
    const start = trim.in !== null && trim.in >= value ? 0 : trim.in
    onTrimChange({ in: start ?? 0, out: value })
  }, [onTrimChange, trim.in, frameOf, currentPos, isStandaloneLive, useLiveVideo])

  /** Сохраняет текущий кадр картинкой как есть — для вопросов-угадаек. */
  const grabFrame = useCallback(async () => {
    if (!isVideo) return
    setGrabbing(true)
    try {
      await api.exportFrame({ source: file.path, time: currentPos() })
      toast('Кадр сохранён — без сжатия, в том же качестве, что в видео', 'ok')
      revealQueue()
    } catch (error) {
      toast((error as Error).message, 'error')
    } finally {
      setGrabbing(false)
    }
  }, [file.path, isVideo, toast, revealQueue, currentPos])

  // Горячие клавиши работают, пока фокус не в поле ввода.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null
      if (target && /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName)) return
      // Shift+↑/↓ (или Ctrl+↑/↓) — увеличить/уменьшить высоту звуковой волны на таймлайне.
      if (
        (event.shiftKey || event.ctrlKey || event.metaKey) &&
        !event.altKey &&
        (event.code === 'ArrowUp' || event.code === 'ArrowDown')
      ) {
        event.preventDefault()
        setWaveGainDb((was) => {
          const next = Math.min(24, Math.max(-18, was + (event.code === 'ArrowUp' ? 6 : -6)))
          try {
            localStorage.setItem('sgh.mediaWaveGainDb', String(next))
          } catch {
            // Без памяти сохранится до перезапуска.
          }
          const mult = Math.pow(10, next / 20)
          const label = mult >= 1 ? `×${Math.round(mult * 10) / 10}` : `${Math.round(mult * 100)}%`
          toast(`Масштаб волны: ${label}`, 'info', 'media-wave-gain')
          return next
        })
        return
      }
      // Стрелки: в обычном окне — покадрово (Shift — к склейке/метке, Ctrl — ±5 с);
      // в полном экране — пролистывание по ±5 с (Ctrl — ±15 с, Shift — к склейке/метке).
      if ((event.code === 'ArrowLeft' || event.code === 'ArrowRight') && !event.altKey && !event.metaKey) {
        event.preventDefault()
        const forward = event.code === 'ArrowRight'
        if (isFullscreen) {
          if (event.ctrlKey) nudge(forward ? 15 : -15)
          else if (event.shiftKey) toScene(forward)
          else nudge(forward ? 5 : -5)
          revealFsHud()
        } else {
          if (event.ctrlKey) nudge(forward ? 5 : -5)
          else if (event.shiftKey) toScene(forward)
          else nudge((forward ? 1 : -1) / fps)
        }
        return
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return

      switch (event.code) {
        case 'Space':
          event.preventDefault()
          togglePlay()
          if (isFullscreen) revealFsHud()
          break
        case 'Comma':
          if (isFullscreen) {
            event.preventDefault()
            nudge(-1 / fps)
            revealFsHud()
          }
          break
        case 'Period':
          if (isFullscreen) {
            event.preventDefault()
            nudge(1 / fps)
            revealFsHud()
          }
          break
        case 'KeyI':
          event.preventDefault()
          setIn()
          break
        case 'KeyO':
          event.preventDefault()
          setOut()
          break
        case 'KeyL':
          setLoopSelection((value) => !value)
          if (isFullscreen) revealFsHud()
          break
        case 'KeyS':
          event.preventDefault()
          void grabFrame()
          break
        case 'KeyM':
          setMuted((value) => !value)
          if (isFullscreen) revealFsHud()
          break
        case 'KeyF':
          if (isVideo) {
            event.preventDefault()
            toggleFullscreen()
          }
          break
        case 'Home':
          seek(0)
          if (isFullscreen) revealFsHud()
          break
        case 'End':
          seek(duration)
          if (isFullscreen) revealFsHud()
          break
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [togglePlay, toggleFullscreen, isVideo, isFullscreen, revealFsHud, setIn, setOut, nudge, seek, duration, grabFrame, toScene, fps, toast])

  const onTimeUpdate = () => {
    if (useLiveVideo) return
    const media = mediaRef.current
    if (!media) return
    // Пока декодер дотягивает перемотку или в очереди уже ждёт новая цель,
    // не откатываем ползунок на старый кадр — иначе при быстром пролистывании
    // стрелками точка двоится и прыгает назад-вперёд.
    if (media.seeking || pendingSeekRef.current !== null) return
    const pos = isStandaloneLive ? standaloneLiveStartRef.current + media.currentTime : media.currentTime
    // Зацикливание выделенного отрезка — предпросмотр будущего среза.
    if (loopSelection && trim.out !== null && pos >= trim.out) {
      const back = trim.in ?? 0
      if (isStandaloneLive) {
        launchStandaloneLive(back, true, true)
        return
      }
      media.currentTime = back
      if (useAltAudio) {
        if (altCachedUrlRef.current && altAudioRef.current) {
          altAudioRef.current.currentTime = Math.min(back, altAudioRef.current.duration || back)
        } else {
          startAltStream(back, true, true)
        }
      }
      return
    }
    if (isStandaloneLive) standaloneTargetRef.current = pos
    setTime(frameOf(pos))
    applyFades(media, pos)
  }

  const onLiveTimeUpdate = () => {
    const liveEl = liveVideoRef.current
    if (!liveEl || !useLiveVideo || !live.hasBufferRef.current || liveEl.seeking) return
    live.checkBufferTail()
    const pos = live.streamStartRef.current + liveEl.currentTime
    if (loopSelection && trim.out !== null && pos >= trim.out) {
      const back = trim.in ?? 0
      liveTargetRef.current = back
      setTime(frameOf(back))
      live.playFrom(back, true)
      if (useAltAudio) {
        if (altCachedUrlRef.current && altAudioRef.current) {
          altAudioRef.current.currentTime = Math.min(back, altAudioRef.current.duration || back)
        } else {
          startAltStream(back, true, false)
        }
      }
      return
    }
    liveTargetRef.current = pos
    setTime(frameOf(pos))
    applyFades(liveEl, pos)
  }

  const media = file.media
  const selectionLength =
    trim.in !== null || trim.out !== null
      ? (trim.out ?? duration) - (trim.in ?? 0)
      : null

  // Сведения о файле делятся на два угла над кадром: слева сам файл, справа
  // его дорожки.
  // У звука — только вес, кодек и битрейт, справа. У MP3 с обложкой ffprobe
  // видит обложку отдельным потоком «видео», и её размер выдавался за
  // сведения о самом файле.
  // Сведения — вариантами от полного к короткому: в угол встаёт самый
  // длинный, что влезает (`FitLine`). Обрезка многоточием посреди слова
  // («Видео … Звук AA…») ничего не говорила, а места рядом хватало.
  // Каналы пишем только у объёмного звука: стерео — обычное, моно — тоже
  // стоит знать.
  const audioRate = media?.audioBitRate || (!isVideo && media?.duration ? (file.size * 8) / media.duration : 0)
  const channels = media?.audioChannels ? channelsName(media.audioChannels) : ''
  const containerText = file.ext ? file.ext.toUpperCase() : ''
  const fpsText = media?.fps ? `${media.fps.toFixed(media.fps % 1 ? 2 : 0)} FPS` : ''
  const sizeText = media?.width ? `${media.width}×${media.height}` : ''
  const leftVariants = isVideo
    ? [
        [humanSize(file.size), sizeText, fpsText],
        [humanSize(file.size), sizeText],
        [sizeText],
      ].map((parts) => parts.filter(Boolean).join(' · '))
    : [humanSize(file.size)]
  const videoName = media?.videoCodec ? codecName(media.videoCodec) : ''
  const audioName = media?.audioCodec ? codecName(media.audioCodec) : !isVideo ? file.ext.toUpperCase() : ''
  const withRate = (name: string, rate?: number | null) => (name && rate ? `${name} ${kbps(rate)}` : name)
  const noSound = isVideo && !media?.audioCodec ? 'без звука' : ''
  const rightContainer = isVideo || (containerText && containerText !== audioName.toUpperCase()) ? containerText : ''
  const rightVariants = [
    [rightContainer, withRate(videoName, media?.videoBitRate), withRate(audioName, audioRate), channels, noSound],
    [rightContainer, withRate(videoName, media?.videoBitRate), withRate(audioName, audioRate), noSound],
    [withRate(videoName, media?.videoBitRate), withRate(audioName, audioRate), noSound],
    [rightContainer, videoName, audioName, channels, noSound],
    [rightContainer, videoName, audioName, noSound],
    [videoName, audioName, noSound],
  ].map((parts) => parts.filter(Boolean).join(' · '))

  // Панель плеера — над таймлайном и устроена как в монтаже: слева время и
  // длина отрезка, посередине просмотр (стоит по центру и не ездит), справа —
  // флажки I/O (с кнопкой сброса), магнит, масштаб и полный экран.
  const cutting =
    (trim.in !== null && trim.in > 0.05) || (trim.out !== null && duration > 0 && trim.out < duration - 0.05)
  const left = (
    <>
      <span className="shrink-0 cursor-text select-text font-mono text-[11px] tabular-nums text-ink-dim">
        <SplitTime seconds={time} />
        <span className="text-ink-faint"> / {timecode(duration)}</span>
      </span>

      {cutting && selectionLength !== null && (
        <>
          <span className="mx-0.5 h-4 w-px shrink-0 bg-line-soft" />
          <button
            type="button"
            onClick={() => onTrimChange({ in: 0, out: duration })}
            title={`Отрезок ${timecode(trim.in ?? 0, true)} → ${timecode(trim.out ?? duration, true)}. Нажмите, чтобы вернуть метки на края файла`}
            className="flex h-7 shrink-0 items-center gap-1 rounded-md bg-accent/15 px-2 font-mono text-[11px] tabular-nums text-accent-soft transition-colors hover:bg-accent/25"
          >
            <Scissors size={11} className="shrink-0" />
            <span>
              <SplitTime seconds={Math.max(selectionLength, 0)} dimClass="opacity-60" />
            </span>
          </button>
        </>
      )}
    </>
  )

  const shownVolume = muted ? 0 : volume
  const changeVolume = (value: number) => {
    setVolume(value)
    setMuted(value === 0)
    localStorage.setItem(VOLUME_KEY, String(value))
  }
  const center = (
    <>
      <IconButton className="h-7 w-7" onClick={() => seek(trim.in ?? 0)} title="К началу отрезка (Home — к началу файла)">
        <SkipBack size={14} />
      </IconButton>
      <IconButton className="h-7 w-7" onClick={togglePlay} active={playing} title="Воспроизведение / пауза (Space)">
        {playing ? <Pause size={14} /> : <Play size={14} />}
      </IconButton>
      <IconButton className="h-7 w-7"
        onClick={() => setLoopSelection((value) => !value)}
        active={loopSelection}
        title="Повторять отрезок по кругу (L)"
      >
        <Repeat size={14} />
      </IconButton>
      {/* Громкость просмотра — как в монтаже: есть место — обычная полоска
          рядом со значком, тесно — ползунок всплывает над значком. */}
      <VolumeControl
        small
        volume={volume}
        muted={muted}
        popupClassName="@[700px]:hidden"
        onMute={() => setMuted((value) => !value)}
        onChange={changeVolume}
      />
      <input
        type="range"
        min={0}
        max={100}
        value={Math.round(shownVolume * 100)}
        onChange={(event) => changeVolume(Number(event.target.value) / 100)}
        title={`Громкость просмотра ${Math.round(shownVolume * 100)}% — на файл не влияет`}
        className="ml-0.5 hidden w-[72px] @[700px]:block"
      />
    </>
  )

  const right = (
    <>
      <IconButton
        className="h-7 w-7"
        onClick={setIn}
        active={cutting}
        title={`Начало отрезка (I)${trim.in !== null ? ` — сейчас ${timecode(trim.in, true)}` : ''}`}
      >
        <FlagTriangleRight size={14} />
      </IconButton>
      <IconButton
        className="h-7 w-7"
        onClick={setOut}
        active={cutting}
        title={`Конец отрезка (O)${trim.out !== null ? ` — сейчас ${timecode(trim.out, true)}` : ''}`}
      >
        <FlagTriangleLeft size={14} />
      </IconButton>
      {cutting && (
        <IconButton
          className="h-7 w-7"
          onClick={() => onTrimChange({ in: 0, out: duration })}
          title="Сбросить отрезок — обработать файл целиком"
        >
          <X size={14} />
        </IconButton>
      )}
    </>
  )

  const farRight = isVideo ? (
    <IconButton
      className="h-7 w-7"
      onClick={toggleFullscreen}
      title="Полный экран (F)"
    >
      <Maximize2 size={14} />
    </IconButton>
  ) : null

  const scrubFsAt = (clientX: number) => {
    const track = fsTrackRef.current
    if (!track || duration <= 0) return
    const rect = track.getBoundingClientRect()
    if (rect.width <= 0) return
    const ratio = Math.min(1, Math.max(0, (clientX - rect.left) / rect.width))
    seek(ratio * duration)
  }
  const fsProgress = duration > 0 ? Math.min(100, Math.max(0, (time / duration) * 100)) : 0
  const fsTrimInPct = duration > 0 && trim.in !== null ? Math.min(100, Math.max(0, (trim.in / duration) * 100)) : 0
  const fsTrimOutPct = duration > 0 && trim.out !== null ? Math.min(100, Math.max(0, (trim.out / duration) * 100)) : 100

  return (
    <div className="flex h-full min-h-0 flex-col">
      {/* Область просмотра — без рамок и скруглений, как в монтаже. */}
      <div
        ref={zoom.shell}
        onMouseDown={zoom.onMouseDown}
        // Вокруг кадра — сцена с сеткой, у самого кадра — чёрный фон и рамка:
        // иначе у вертикального ролика не понять, где кончается видео, а где
        // поле. Сверху отступ под плашку и сведения о файле — с тем же зазором,
        // что в монтаже.
        className="stage relative flex min-h-0 flex-1 items-center justify-center overflow-hidden p-4 pt-11"
      >
        {/* Плашка над кадром — та же, что в монтаже: увеличение, сетка,
            снимок кадра. Сравнения с эффектами здесь нет — эффектов нет. */}
        {isVideo && (
          <PreviewBar
            view={zoom.view}
            changed={zoom.changed}
            onReset={zoom.reset}
            onView={zoom.zoomTo}
            grid={grid}
            onSnap={() => void grabFrame()}
            snapping={grabbing}
            snapTitle="Сохранить текущий кадр картинкой (S)"
          >
            <Dropdown
              value={activePlayerAudio}
              searchable
              title="Звуковая дорожка в плеере (можно выбрать встроенную или подгрузить внешний файл — на настройки обработки не влияет)"
              options={previewAudioOptions}
              onChange={(next) => {
                if (next === '__pick__') {
                  void api.pickFile(parentDir(file.path), PLAYER_AUDIO_FILTER).then((res) => {
                    if (!res.path) return
                    const picked = res.path
                    setPickedAudio((prev) => (prev.includes(picked) ? prev : [...prev, picked]))
                    setPlayerAudio(`file:${picked}`)
                  })
                  return
                }
                setPlayerAudio(next)
              }}
              className={`inline-flex h-6 items-center gap-0.5 rounded-md px-1 transition-colors ${
                externalAudioPath || (builtInAudioTracks.length >= 2 && audioTrack !== 0)
                  ? 'bg-accent/20 text-accent-soft hover:bg-accent/30'
                  : 'text-ink-faint hover:bg-surface-3/70 hover:text-ink'
              }`}
            >
              {altAudioLoading ? <Spinner size={12} /> : <AudioLines size={13} />}
              <ChevronDown size={11} />
            </Dropdown>

            <Dropdown
              value={playerSub ?? '__off__'}
              searchable
              title="Субтитры в плеере (встроенные, из папки или выбрать внешний файл — на настройки обработки не влияет)"
              options={[
                { value: '__off__', label: 'Выкл', skipOnSearch: true },
                ...previewSubOptions,
                { value: '__pick__', label: '+ Выбрать файл…', skipOnSearch: true },
              ]}
              onChange={(next) => {
                if (next === '__pick__') {
                  void api.pickFile(parentDir(file.path), PLAYER_SUB_FILTER).then((res) => {
                    if (!res.path) return
                    const picked = res.path
                    setPickedSubs((prev) => (prev.includes(picked) ? prev : [...prev, picked]))
                    setPlayerSub(`file:${picked}`)
                  })
                  return
                }
                setPlayerSub(next === '__off__' ? null : next)
              }}
              className={`inline-flex h-6 items-center gap-0.5 rounded-md px-1 transition-colors ${
                playerSub !== null
                  ? 'bg-accent/20 text-accent-soft hover:bg-accent/30'
                  : 'text-ink-faint hover:bg-surface-3/70 hover:text-ink'
              }`}
            >
              <Subtitles size={13} />
              <ChevronDown size={11} />
            </Dropdown>
          </PreviewBar>
        )}
        {!isVideo && zoom.changed && (
          <button
            type="button"
            onClick={zoom.reset}
            title="Масштаб просмотра — на готовый файл не влияет. Нажмите, чтобы вернуть обычный размер."
            className="absolute bottom-3 right-3 z-10 bg-accent/25 px-2 py-1 font-mono text-[11px] tabular-nums text-accent-soft backdrop-blur hover:bg-accent/35"
          >
            {Math.round(zoom.view * 100)}%
          </button>
        )}

        {isVideo ? (
          <>
          {/* Общая обёртка видео и слоя затухания: в полный экран уходит она,
              поэтому фейд картинки и субтитры работают и в полноэкранном режиме. */}
          <div
            ref={videoWrapRef}
            onMouseMove={isFullscreen ? (event) => revealFsHud(event.clientX, event.clientY) : undefined}
            onMouseDown={isFullscreen ? () => revealFsHud() : undefined}
            className={`flex items-center justify-center bg-black ${
              isFullscreen
                ? `relative h-full w-full${!fsHudVisible ? ' cursor-none' : ''}`
                : `${fitSize ? 'absolute' : 'relative max-h-full max-w-full'} shadow-xl ring-1 ring-line`
            }`}
            style={
              isFullscreen
                ? undefined
                : {
                    ...(fitSize
                      ? { left: fitSize.left, top: fitSize.top, width: fitSize.width, height: fitSize.height }
                      : {}),
                    transform: zoom.transform,
                  }
            }
          >
            <video
              ref={mediaRef as React.RefObject<HTMLVideoElement>}
              src={mediaUrl(file.path, stamp)}
              preload="auto"
              className={`h-full w-full ${isFullscreen || !fitSize ? 'object-contain' : 'object-fill'}${nativeUnplayable || (useLiveVideo && (live.visible || holdVisible)) ? ' opacity-0 pointer-events-none' : ''}`}
              onLoadedMetadata={(event) => {
                const videoEl = event.currentTarget
                const total = videoEl.duration || 0
                setDuration(total)
                ensureTrim(total)
                if (videoEl.videoWidth > 0 && videoEl.videoHeight > 0) {
                  setNaturalAspect(videoEl.videoWidth / videoEl.videoHeight)
                }
                measureVideo()
                setNativeTrackMap(mapNativeAudioTracks(videoEl, builtInAudioTracks))
                setMetadataReady(true)
              }}
              onTimeUpdate={onTimeUpdate}
              onSeeked={handleNativeSeeked}
              onPlay={() => {
                if (useLiveVideo) {
                  mediaRef.current?.pause()
                  return
                }
                setPlaying(true)
                const videoEl = mediaRef.current
                if (!useAltAudio || !videoEl) return
                const alt = altAudioRef.current
                if (altCachedUrlRef.current) {
                  if (alt) {
                    alt.playbackRate = 1
                    const pastEnd = Number.isFinite(alt.duration) && alt.duration > 0 && videoEl.currentTime >= alt.duration - 0.05
                    if (!pastEnd) {
                      if (alt.readyState >= 1) {
                        alt.currentTime = Math.min(videoEl.currentTime, alt.duration || videoEl.currentTime)
                      }
                      applyFades(videoEl, videoEl.currentTime)
                      void alt.play().catch(() => {})
                    }
                  }
                  return
                }
                if (
                  altStream &&
                  alt &&
                  alt.readyState >= 2 &&
                  Math.abs(altStreamStartRef.current + alt.currentTime - videoEl.currentTime) < 0.25
                ) {
                  alt.playbackRate = 1
                  applyFades(videoEl, videoEl.currentTime)
                  void alt.play().catch(() => {})
                } else {
                  startAltStream(videoEl.currentTime, true, true)
                }
              }}
              onPause={() => {
                if (useLiveVideo) return
                // Микропауза на ~70 мс пока буферизуется живой поток — не гасим кнопку Play.
                if (!resumeAfterAltRef.current) {
                  setPlaying(false)
                }
                altAudioRef.current?.pause()
              }}
              onError={() => {
                // Если WebView2 не умеет открывать формат напрямую (ProRes,
                // 10-bit 4:2:2, старый AVI), подхватываем живым MSE H.264-потоком.
                if (file.media?.videoCodec) {
                  setNativeUnplayable(true)
                  setError(null)
                } else {
                  setError(UNPLAYABLE)
                }
              }}
              onClick={togglePlay}
              playsInline
            />
            {/* Запасной стоп-кадр на паузе для форматов, которые WebView2 не открывает сам. */}
            {nativeUnplayable && (
              <img
                src={videoFrameUrl(file.path, fallbackFrameAt, stamp)}
                alt=""
                draggable={false}
                onClick={togglePlay}
                className={`absolute inset-0 ${isFullscreen ? 'h-full w-full object-contain' : 'h-full w-full object-contain'} ${live.visible ? 'opacity-0 pointer-events-none' : 'opacity-100'}`}
              />
            )}
            {/* Заморозка текущего кадра на время перемотки нативного <video>,
                чтобы при клике по таймлайну никогда не проскакивал старый кадр. */}
            {useLiveVideo && !nativeUnplayable && (
              <canvas
                ref={holdCanvasRef}
                aria-hidden
                style={{ opacity: holdVisible ? 1 : 0, visibility: holdVisible ? 'visible' : 'hidden' }}
                className={`pointer-events-none absolute inset-0 z-[5] h-full w-full ${
                  isFullscreen || !fitSize ? 'object-contain' : 'object-fill'
                }`}
              />
            )}
            {/* Живой H.264-поток (MSE) поверх нативного кадра: включается только для
                проблемного H.265 и неподдерживаемых форматов — 60 FPS без фризов. */}
            {useLiveVideo && (
              <video
                ref={liveVideoRef}
                playsInline
                onClick={togglePlay}
                onTimeUpdate={onLiveTimeUpdate}
                onEnded={() => {
                  if (loopSelection) {
                    const back = trim.in ?? 0
                    liveTargetRef.current = back
                    setTime(frameOf(back))
                    live.playFrom(back, true)
                    return
                  }
                  setPlaying(false)
                  altAudioRef.current?.pause()
                  if (duration > 0) {
                    liveTargetRef.current = duration
                    setTime(duration)
                  }
                }}
                style={{ opacity: live.visible ? 1 : 0 }}
                className={`absolute inset-0 z-[6] h-full w-full ${isFullscreen || !fitSize ? 'object-contain' : 'object-fill'} ${live.visible ? '' : 'pointer-events-none'}`}
              />
            )}
            {/* Чёрный слой затухания поверх кадра (GPU opacity, работает и в полном экране). */}
            <div
              ref={fadeOverlayRef}
              className="pointer-events-none absolute inset-0 z-10 bg-black will-change-[opacity]"
              style={{ opacity: 0 }}
            />
            {/* Панель управления плеером в полном экране: в fullscreen уходит обёртка
                (ради субтитров и затухания), поэтому встроенная панель <video> не
                показывается — рисуем свою, синхронизированную со звуком и перемоткой. */}
            {isFullscreen && (
              <div
                data-fs-controls
                onClick={(event) => event.stopPropagation()}
                onMouseDown={(event) => event.stopPropagation()}
                onMouseEnter={() => setFsBarHover(true)}
                onMouseLeave={() => setFsBarHover(false)}
                className={`absolute inset-x-0 bottom-0 z-30 select-none bg-gradient-to-t from-black/85 via-black/55 to-transparent px-5 pb-4 pt-12 transition-opacity duration-200 ${
                  fsHudVisible ? 'opacity-100' : 'pointer-events-none opacity-0'
                }`}
              >
                {/* Полоса перемотки */}
                <div
                  ref={fsTrackRef}
                  data-fs-seek
                  role="slider"
                  aria-label="Перемотка"
                  aria-valuemin={0}
                  aria-valuemax={Math.round(duration)}
                  aria-valuenow={Math.round(time)}
                  className="group/fsbar mb-2.5 flex h-5 cursor-pointer items-center"
                  onPointerDown={(event) => {
                    event.stopPropagation()
                    event.currentTarget.setPointerCapture(event.pointerId)
                    setFsScrubbing(true)
                    scrubFsAt(event.clientX)
                  }}
                  onPointerMove={(event) => {
                    if (fsScrubbing) scrubFsAt(event.clientX)
                  }}
                  onPointerUp={() => setFsScrubbing(false)}
                  onLostPointerCapture={() => setFsScrubbing(false)}
                >
                  <div
                    className={`relative w-full rounded-full bg-white/25 transition-[height] duration-100 ${
                      fsScrubbing ? 'h-1.5' : 'h-1 group-hover/fsbar:h-1.5'
                    }`}
                  >
                    {cutting && (
                      <div
                        className="absolute inset-y-0 rounded-full bg-accent/40"
                        style={{
                          left: `${fsTrimInPct}%`,
                          width: `${Math.max(0, fsTrimOutPct - fsTrimInPct)}%`,
                        }}
                      />
                    )}
                    <div
                      className="absolute inset-y-0 left-0 rounded-full bg-accent"
                      style={{ width: `${fsProgress}%` }}
                    />
                    <div
                      className={`absolute top-1/2 h-3.5 w-3.5 -translate-x-1/2 -translate-y-1/2 rounded-full border-2 border-black/80 bg-ink shadow transition-transform ${
                        fsScrubbing ? 'scale-110' : 'scale-90 group-hover/fsbar:scale-110'
                      }`}
                      style={{ left: `${fsProgress}%` }}
                    />
                  </div>
                </div>

                {/* Кнопки плеера и звук */}
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    data-fs-back
                    onClick={() => nudge(-5)}
                    title="Назад на 5 секунд (←)"
                    className="flex h-8 w-8 items-center justify-center rounded-lg text-ink-dim transition-colors hover:bg-white/15 hover:text-ink"
                  >
                    <Rewind size={16} />
                  </button>

                  <button
                    type="button"
                    data-fs-play
                    onClick={togglePlay}
                    title="Воспроизведение / пауза (Space)"
                    className="flex h-8 w-8 items-center justify-center rounded-lg text-ink transition-colors hover:bg-white/15"
                  >
                    {playing ? <Pause size={17} /> : <Play size={17} />}
                  </button>

                  <button
                    type="button"
                    data-fs-forward
                    onClick={() => nudge(5)}
                    title="Вперёд на 5 секунд (→)"
                    className="flex h-8 w-8 items-center justify-center rounded-lg text-ink-dim transition-colors hover:bg-white/15 hover:text-ink"
                  >
                    <FastForward size={16} />
                  </button>

                  <div className="ml-1 flex items-center gap-1.5">
                    <button
                      type="button"
                      data-fs-mute
                      onClick={() => setMuted((value) => !value)}
                      title={`Громкость просмотра ${Math.round(shownVolume * 100)}% — на файл не влияет. Нажмите, чтобы ${muted ? 'включить' : 'выключить'} (M)`}
                      className="flex h-8 w-8 items-center justify-center rounded-lg text-ink transition-colors hover:bg-white/15"
                    >
                      {shownVolume === 0 ? <HeadphoneOff size={16} /> : <Headphones size={16} />}
                    </button>
                    <input
                      type="range"
                      data-fs-volume
                      min={0}
                      max={100}
                      value={Math.round(shownVolume * 100)}
                      onChange={(event) => changeVolume(Number(event.target.value) / 100)}
                      onPointerUp={(event) => event.currentTarget.blur()}
                      onMouseUp={(event) => event.currentTarget.blur()}
                      title={`Громкость просмотра ${Math.round(shownVolume * 100)}% — на файл не влияет`}
                      className="w-24"
                    />
                  </div>

                  <span data-fs-time className="ml-1.5 font-mono text-[12px] tabular-nums text-ink">
                    {timecode(time)}
                    <span className="text-ink-dim"> / {timecode(duration)}</span>
                  </span>

                  <div className="flex-1" />

                  <button
                    type="button"
                    onClick={() => setLoopSelection((value) => !value)}
                    title="Повторять отрезок по кругу (L)"
                    className={`flex h-8 w-8 items-center justify-center rounded-lg transition-colors ${
                      loopSelection
                        ? 'bg-accent/30 text-accent-soft hover:bg-accent/40'
                        : 'text-ink-dim hover:bg-white/15 hover:text-ink'
                    }`}
                  >
                    <Repeat size={15} />
                  </button>

                  <button
                    type="button"
                    data-fs-exit
                    onClick={toggleFullscreen}
                    title="Выйти из полного экрана (Esc / F)"
                    className="flex h-8 w-8 items-center justify-center rounded-lg text-ink transition-colors hover:bg-white/15"
                  >
                    <Minimize2 size={16} />
                  </button>
                </div>
              </div>
            )}
          </div>
          {useAltAudio && altCachedUrl && (
            <audio
              key={`cached:${altCachedUrl}`}
              ref={altAudioRef}
              src={altCachedUrl}
              preload="auto"
              onLoadedMetadata={(event) => {
                const videoEl = useLiveVideo ? liveVideoRef.current : mediaRef.current
                const alt = event.currentTarget
                if (!videoEl) return
                const pos = currentPos()
                alt.currentTime = Math.min(pos, alt.duration || pos)
                applyFades(videoEl, pos)
              }}
              onCanPlay={(event) => {
                clearAltResumeGuard()
                setAltAudioLoading(false)
                const videoEl = useLiveVideo ? liveVideoRef.current : mediaRef.current
                const alt = event.currentTarget
                if (!videoEl) return
                const pos = currentPos()
                alt.playbackRate = 1
                applyFades(videoEl, pos)
                const pastEnd = Number.isFinite(alt.duration) && alt.duration > 0 && pos >= alt.duration - 0.05
                if (resumeAfterAltRef.current) {
                  resumeAfterAltRef.current = false
                  if (!pastEnd) {
                    alt.currentTime = Math.min(pos, alt.duration || pos)
                    void alt.play().catch(() => {})
                  }
                  if (!useLiveVideo) void videoEl.play().catch(() => {})
                } else if (!videoEl.paused && alt.paused && !pastEnd) {
                  alt.currentTime = Math.min(pos, alt.duration || pos)
                  void alt.play().catch(() => {})
                }
              }}
              onError={() => {
                clearAltResumeGuard()
                setAltAudioLoading(false)
                setAltCachedUrl(null)
                if (resumeAfterAltRef.current) {
                  resumeAfterAltRef.current = false
                  if (!useLiveVideo) void mediaRef.current?.play().catch(() => {})
                }
              }}
            />
          )}
          {useAltAudio && !altCachedUrl && altStream && (
            <audio
              key={`live:${audioSourcePath}:${audioSourceTrack}:${altStream.nonce}`}
              ref={altAudioRef}
              src={audioStreamUrl(audioSourcePath, audioSourceTrack, altStream.start, altStream.nonce, playerSidRef.current, stamp)}
              preload="auto"
              onCanPlay={(event) => {
                clearAltResumeGuard()
                setAltAudioLoading(false)
                const videoEl = useLiveVideo ? liveVideoRef.current : mediaRef.current
                const alt = event.currentTarget
                if (!videoEl) return
                const pos = currentPos()
                alt.playbackRate = 1
                applyFades(videoEl, pos)
                if (resumeAfterAltRef.current) {
                  resumeAfterAltRef.current = false
                  if (!useLiveVideo) {
                    videoEl.currentTime = altStreamStartRef.current
                    void videoEl.play().catch(() => {})
                  }
                  void alt.play().catch(() => {})
                } else if (!videoEl.paused && alt.paused) {
                  void alt.play().catch(() => {})
                }
              }}
              onEnded={() => {
                clearAltResumeGuard()
                setAltAudioLoading(false)
                if (resumeAfterAltRef.current) {
                  resumeAfterAltRef.current = false
                  if (!useLiveVideo) void mediaRef.current?.play().catch(() => {})
                }
              }}
              onError={() => {
                clearAltResumeGuard()
                setAltAudioLoading(false)
                if (resumeAfterAltRef.current) {
                  resumeAfterAltRef.current = false
                  if (!useLiveVideo) void mediaRef.current?.play().catch(() => {})
                }
              }}
            />
          )}
          </>
        ) : (
          <div className="flex w-full max-w-lg flex-col items-center gap-6 px-8">
            <div className="flex h-28 w-28 items-center justify-center rounded-full bg-accent/12 ring-1 ring-accent/25">
              {standaloneAudioLoading ? (
                <Spinner size={32} />
              ) : (
                <Volume2 size={40} className="text-accent-soft" />
              )}
            </div>
            <p className="max-w-full truncate text-center text-[14px] text-ink-dim">{file.name}</p>
            {(!needsStandaloneCache || standaloneAudioUrl) && (
              <audio
                key={standaloneAudioUrl ?? `${file.path}:${stamp}`}
                ref={mediaRef as React.RefObject<HTMLAudioElement>}
                src={standaloneAudioUrl ?? mediaUrl(file.path, stamp)}
                preload="auto"
                onLoadedMetadata={(event) => {
                  const el = event.currentTarget
                  const total = el.duration || file.media?.duration || 0
                  setDuration(total)
                  ensureTrim(total)
                  const handoff = standaloneHandoffRef.current
                  if (handoff) {
                    standaloneHandoffRef.current = null
                    el.currentTime = Math.min(handoff.pos, total || handoff.pos)
                    applyFades(el, el.currentTime)
                    if (handoff.play) {
                      void el.play().catch(() => {})
                    }
                  }
                }}
                onTimeUpdate={onTimeUpdate}
                onPlay={() => setPlaying(true)}
                onPause={() => setPlaying(false)}
                onError={() => {
                  if (!needsStandaloneCache) {
                    setStandaloneFallback(true)
                  } else {
                    setError(UNPLAYABLE)
                  }
                }}
              />
            )}
            {isStandaloneLive && standaloneLive && (
              <audio
                key={`slive:${file.path}:${standaloneLive.nonce}`}
                ref={mediaRef as React.RefObject<HTMLAudioElement>}
                src={audioStreamUrl(file.path, 0, standaloneLive.start, standaloneLive.nonce, playerSidRef.current, stamp)}
                preload="auto"
                onCanPlay={(event) => {
                  setStandaloneAudioLoading(false)
                  const el = event.currentTarget
                  applyFades(el, standaloneLiveStartRef.current)
                  if (standaloneAutoPlayRef.current) {
                    standaloneAutoPlayRef.current = false
                    void el.play().catch(() => {})
                  }
                }}
                onTimeUpdate={onTimeUpdate}
                onPlay={() => setPlaying(true)}
                onPause={() => {
                  if (!standaloneAutoPlayRef.current) setPlaying(false)
                }}
                onEnded={() => setPlaying(false)}
                onError={() => {
                  standaloneAutoPlayRef.current = false
                  setStandaloneAudioLoading(false)
                  setPlaying(false)
                }}
              />
            )}
          </div>
        )}

        {/* Сведения о файле — мелко по углам над кадром, как у картинок:
            отдельная строка под плеером съедала место, а на самом кадре они
            мешали смотреть. */}
        {isVideo && grid.shown !== 'none' && videoBox && (
          <div
            className="pointer-events-none absolute"
            style={{ ...videoBox, transform: zoom.transform }}
          >
            <ComposeGrid kind={grid.shown} />
          </div>
        )}

        {/* По бокам от плашки: середина верха — её. */}
        <FitLine
          variants={leftVariants}
          className="left-2"
        />
        <FitLine
          variants={rightVariants}
          className="right-2 justify-end"
          warn={isVideo && !media?.audioCodec}
        />

        {isVideo && !error && file.media?.fullRange && !rangeNoticeHidden && (
          <div
            onMouseDown={(event) => event.stopPropagation()}
            className="absolute inset-x-4 bottom-2.5 z-10 mx-auto flex w-fit max-w-[calc(100%-2rem)] items-center gap-2 rounded-lg bg-surface-2/92 px-3 py-1.5 text-[11px] leading-snug text-ink-dim shadow-lg ring-1 ring-warn/35 backdrop-blur"
          >
            <Contrast size={13} className="shrink-0 text-warn" />
            <span>
              У видео нестандартный диапазон цвета (PC) — в предпросмотре и браузерах оно может выглядеть контрастнее, чем на самом деле. В «Доп настройках» есть переключатель «Привести цвет к TV (BT.709)».
            </span>
            <button
              type="button"
              title="Скрыть подсказку"
              onClick={() => {
                fullRangeNoticeDismissed = true
                setRangeNoticeHidden(true)
              }}
              className="ml-0.5 shrink-0 rounded p-0.5 text-ink-faint hover:bg-surface-3 hover:text-ink"
            >
              <X size={12} />
            </button>
          </div>
        )}

        {error && (
          <div className="absolute inset-x-0 bottom-0 bg-danger/20 px-4 py-2 text-center text-[12px] text-danger">
            {error}
          </div>
        )}
      </div>

      <Timeline
        toolbar={{ left, center, right, farRight }}
        framesOff={framesMode === 'off'}
        duration={duration}
        currentTime={time}
        inPoint={trim.in}
        outPoint={trim.out}
        onSeek={seek}
        onChangeIn={(value) => onTrimChange({ ...trim, in: value })}
        onChangeOut={(value) => onTrimChange({ ...trim, out: value })}
        peaks={peaks}
        peaksLeft={peaksLeft}
        peaksRight={peaksRight}
        peaksTotal={peaksTotal}
        peaksLoading={peaksLoading}
        audioPath={audioSourcePath}
        audioTrack={audioSourceTrack}
        waveGain={waveGain}
        stripLoading={isVideo && framesMode !== 'off' && !scenes}
        scenes={scenes}
        draftScenes={draftScenes}
        thumbUrl={isVideo ? thumbUrl(file.path, stamp) : undefined}
        keyframes={streamCopy ? keyframes : null}
        fps={isVideo ? fps : undefined}
        hasVideo={isVideo}
        hasAudio={Boolean(externalAudioPath) || (file.media?.hasAudio ?? !isVideo)}
        fades={fades}
        volume={trackVolume}
        onVolumeChange={onTrackVolumeChange}
        onFadesChange={onFadesChange}
        playing={playing}
      />
    </div>
  )
}

/** Имя кодека так, как его пишут люди, а не как ffmpeg. */
function codecName(codec: string): string {
  const names: Record<string, string> = {
    h264: 'H.264',
    hevc: 'H.265',
    av1: 'AV1',
    vp9: 'VP9',
    vp8: 'VP8',
    mpeg4: 'MPEG-4',
    aac: 'AAC',
    opus: 'Opus',
    mp3: 'MP3',
    vorbis: 'Vorbis',
    flac: 'FLAC',
    ac3: 'AC-3',
    eac3: 'E-AC-3',
  }
  return names[codec] ?? codec.toUpperCase()
}

/** Битрейт в кбит/с, с пробелом в тысячах. */
function kbps(bits: number): string {
  return `${Math.round(bits / 1000).toLocaleString('ru-RU')} кбит/с`
}

function channelsName(count: number): string {
  if (count === 6) return '5.1'
  if (count === 8) return '7.1'
  return count === 1 ? 'моно' : count === 2 ? 'стерео' : `${count} ${count < 5 ? 'канала' : 'каналов'}`
}

/**
 * Строка сведений в углу над кадром: из вариантов от полного к короткому
 * показывает самый длинный, что влезает в отведённую половину (минус плашка
 * посередине). Ширину меряет шрифтом самой строки, без перерисовок.
 */
function FitLine({ variants, className, warn }: { variants: string[]; className: string; warn?: boolean }) {
  const box = useRef<HTMLDivElement>(null)
  const [chosen, setChosen] = useState(0)
  const [room, setRoom] = useState<number | null>(null)
  const key = variants.join('|')
  useEffect(() => {
    const element = box.current
    const parent = element?.parentElement
    if (!element || !parent) return
    const canvas = document.createElement('canvas')
    const pick = () => {
      const context = canvas.getContext('2d')
      if (!context) return
      const style = getComputedStyle(element)
      context.font = `${style.fontWeight} ${style.fontSize} ${style.fontFamily}`
      // Место — от края до плашки над кадром с зазором: её ширина своя у
      // каждой вкладки, гадать её числом значило бы отдать лишнее.
      const bar = parent.querySelector('[data-preview-bar]')
      const barWidth = bar ? bar.getBoundingClientRect().width : 260
      const space = Math.max(0, (parent.clientWidth - barWidth) / 2 - 8 - 4)
      const index = variants.findIndex((text) => context.measureText(text).width <= space)
      setRoom(space)
      setChosen(index < 0 ? variants.length - 1 : index)
    }
    pick()
    const observer = new ResizeObserver(pick)
    observer.observe(parent)
    // Шрифт мог ещё не загрузиться — перемерить, когда придёт.
    void document.fonts?.ready.then(pick)
    return () => observer.disconnect()
    // Варианты сравниваем по тексту: массив новый на каждую отрисовку.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key])
  const text = variants[Math.min(chosen, variants.length - 1)] ?? ''
  return (
    <div
      ref={box}
      title={variants[0] !== text ? variants[0] : undefined}
      style={room !== null ? { maxWidth: room } : undefined}
      className={`absolute top-2.5 z-10 flex items-center overflow-hidden whitespace-nowrap text-[11px] text-ink-faint ${className}`}
    >
      {warn && text.endsWith('без звука') ? (
        <span className="truncate">
          {text.slice(0, -'без звука'.length)}
          <span className="text-warn">без звука</span>
        </span>
      ) : (
        text
      )}
    </div>
  )
}
