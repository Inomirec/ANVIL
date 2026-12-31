import { ComposeOcr } from './ComposeOcr'
import { ComposeSpeech } from './ComposeSpeech'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ChevronDown,
  Columns2,
  FolderOpen,
  Loader2,
  Move,
  MoveHorizontal,
  MoveVertical,
  Save,
  Play,
  RotateCw,
  Search,
  Eraser,
  X,
} from 'lucide-react'
import { api } from '../lib/api'
import { loadPrefs } from '../lib/prefs'
import { noStraySelection } from '../lib/noSelect'
import { parentDir, timecode } from '../lib/format'
import {
  DEFAULT_IMAGE_SECONDS,
  FRAME_QUALITY,
  FRAME_RATES,
  FRAME_SHAPES,
  fpsLabel,
  hasClipsIn,
  renderSpan,
  shownAt,
  sourceFrame,
  trackAudible,
  useCompose,
  type ComposeClip,
  type ComposeTrack,
} from '../composeStore'
import { useStore } from '../store'
import { ComposeTimeline } from './ComposeTimeline'
import { ComposeFrameBox, ComposeGrid } from './ComposeFrameBox'
import { PreviewBar, useGridChoice } from './PreviewBar'
import { setMoveAxis, useMoveAxis } from '../lib/moveAxis'
import { ComposeCropBox } from './ComposeCropBox'
import { ComposeDelogoBox, shownDelogos } from './ComposeDelogoBox'
import { ComposeMaskBox } from './ComposeMaskBox'
import { ComposeProjects } from './ComposeProjects'
import { ComposeMissing } from './ComposeMissing'
import { ComposeFrameAsk, type FrameQuestion } from './ComposeFrameAsk'
import { ComposeTextPanel } from './ComposeTextPanel'
import { ComposeFillPanel } from './ComposeFillPanel'
import { ClipAddBar, ComposeClipPanel, ComposeTrackFxPanel } from './ComposeClipPanel'
import { CROP_FIELDS, withoutGroup } from '../composeAnim'
import { ComposeTextOverlay } from './ComposeTextOverlay'
import {
  ComposeRenderPanel,
  DEFAULT_RENDER,
  bitrateForFrame,
  scaleFrame,
  type RenderSettings,
} from './ComposeRender'
import { FolderPicker } from './FolderPicker'
import { ComposeRecordFolder } from './ComposeRecordFolder'
import { MasterMeter, METER_DEFAULT } from './MasterMeter'
import { PREVIEW_QUALITIES, useComposePlayer, type PreviewQuality } from '../hooks/useComposePlayer'
import { useVoiceRecorder } from '../hooks/useVoiceRecorder'
import { Button, ColumnTabs, Dropdown, IconButton, QuietHints, Section, Segmented, SideColumn, Toggle, useColumnTab } from './ui'

/** Имя готового файла, если поле оставили пустым. */
const DEFAULT_NAME = 'Project'

function shortDirName(path: string | null): string {
  if (!path) return 'Папка'
  const parts = path.split(/[\\/]/).filter(Boolean)
  return parts.length ? parts[parts.length - 1] : path
}

/**
 * Значок занятости у курсора.
 *
 * Появляется там, куда бросили файл, и дальше едет за мышью. Начальное место
 * важно: во время перетаскивания мышь не шлёт обычных движений, и значок,
 * который ждёт первого из них, так и остаётся за краем экрана — человек видит
 * зависшее окно без единого признака работы.
 */
function BusyMark({ from, text }: { from: { x: number; y: number }; text: string }) {
  const [at, setAt] = useState(from)
  useEffect(() => {
    const move = (event: MouseEvent) => setAt({ x: event.clientX, y: event.clientY })
    window.addEventListener('mousemove', move)
    return () => window.removeEventListener('mousemove', move)
  }, [])
  return (
    <span
      className="pointer-events-none fixed z-50 flex items-center gap-1.5 rounded-lg bg-surface-3/95 px-2 py-1 text-[11px] text-ink shadow-lg ring-1 ring-line"
      style={{ left: at.x + 16, top: at.y + 16 }}
    >
      <Loader2 size={12} className="animate-spin text-accent-soft" />
      {text}
    </span>
  )
}

/**
 * Насколько увеличен экран просмотра.
 *
 * Это увеличительное стекло, а не правка монтажа: файлы остаются какими были,
 * просто кадр показан крупнее — чтобы выровнять картинку по сетке или
 * разглядеть край. Приближение самих файлов отсюда убрано: когда в кадре
 * несколько файлов, оно приближало каждый в его собственных границах, и
 * получался не наезд, а перекос.
 */
// Экран просмотра умеет и отдаляться: клип, вылезший за край кадра, иначе не
// ухватить за уголок — он оказывается за пределами окна.

/**
 * Поле размера кадра.
 *
 * Набранное держим строкой и применяем, только когда поле оставили или нажали
 * Enter. Иначе программа правит число на каждую нажатую цифру: набрал «1» —
 * превратилось в 16, и дальше вместо 1920 набирается что попало.
 */
function SizeField({
  axis,
  title,
  value,
  limit,
  onDone,
}: {
  axis: string
  title: string
  value: number
  limit: number
  onDone: (value: number) => void
}) {
  const [draft, setDraft] = useState<string | null>(null)

  const apply = () => {
    if (draft === null) return
    const next = Number(draft)
    setDraft(null)
    if (Number.isFinite(next) && next >= 16) onDone(Math.min(limit, next))
  }

  return (
    <label
      title={title}
      className="flex h-full min-w-0 flex-1 items-center gap-1.5 rounded-[9px] border border-line bg-surface-2 px-2.5 transition-colors focus-within:border-accent focus-within:shadow-[0_0_0_3px_color-mix(in_oklab,var(--color-accent)_22%,transparent)]"
    >
      <span className="shrink-0 font-mono text-[11px] font-semibold text-ink-faint">{axis}</span>
      <input
        type="number"
        className="min-w-0 flex-1 bg-transparent font-mono text-[12.5px] font-medium tabular-nums text-ink outline-none [appearance:textfield] [&::-webkit-inner-spin-button]:appearance-none [&::-webkit-outer-spin-button]:appearance-none"
        value={draft ?? value}
        min={16}
        max={limit}
        onChange={(event) => setDraft(event.target.value)}
        onBlur={apply}
        onKeyDown={(event) => {
          if (event.key === 'Enter') {
            apply()
            event.currentTarget.blur()
          }
          if (event.key === 'Escape') {
            setDraft(null)
            event.currentTarget.blur()
          }
        }}
      />
    </label>
  )
}

/**
 * Какие клипы приближает колесо и кнопки.
 *
 * Всё, что сейчас в кадре, и не важно, что выбрано на таймлайне. Приближение
 * относится к картинке целиком: когда на экране два файла, а приближается один
 * из них, получается не приближение, а перекос. Выделение тут ни при чём —
 * человек смотрит в окно просмотра, а не на дорожки.
 */
function zoomTargets(state: { tracks: ComposeTrack[]; playhead: number }): ComposeClip[] {
  return state.tracks
    .flatMap((track) => track.clips)
    .filter(
      (clip) =>
        clip.kind !== 'audio' &&
        clip.start <= state.playhead &&
        clip.start + clip.duration > state.playhead,
    )
}

/**
 * Вкладка «Монтаж».
 *
 * Сверху окно просмотра, снизу таймлайн, справа свойства выбранного клипа.
 * Файлы берутся из той же медиатеки слева — их перетаскивают на дорожку.
 */
/** Высота таймлайна: обычная, пределы и где она запоминается. */
const TIMELINE_DEFAULT = 300
const TIMELINE_MIN = 140
/** Окну просмотра оставляем хотя бы столько, сколько бы ни тянули таймлайн. */
const VIEWER_MIN = 260
/**
 * Частота монтажа под частоту файла: ближайшая из обычных, если файл от неё
 * отличается не больше чем на 6%, иначе — сама частота файла, округлённая.
 * У роликов с телефона и из мессенджеров частота «плавает» (средняя 29.87
 * вместо 30), и прежнее «почти точное совпадение» её молча отбрасывало:
 * монтаж брал размер файла, а частоту оставлял свою.
 */
function projectRate(fps: number): number | undefined {
  if (!(fps > 0)) return undefined
  const nearest = FRAME_RATES.reduce((best, item) =>
    Math.abs(item.value - fps) < Math.abs(best.value - fps) ? item : best,
  )
  if (Math.abs(nearest.value - fps) / nearest.value <= 0.06) return nearest.value
  return Math.min(120, Math.max(1, Math.round(fps)))
}

const TIMELINE_HEIGHT_KEY = 'sgh.timelineHeight'

export function ComposeTab() {
  const width = useCompose((state) => state.width)
  const height = useCompose((state) => state.height)
  const tracks = useCompose((state) => state.tracks)
  // Во время просмотра игла движется 25 раз в секунду, а вкладке она нужна
  // только на паузе: кадр под иглой, рамки и надпись в кадре во время
  // просмотра не показываются. Поэтому, пока идёт просмотр, вкладка держит
  // последнее значение и не перерисовывается вся — вместе с таймлайном и
  // правой колонкой — на каждый шаг иглы.
  const livePlayhead = useCompose((state) => (state.playbackActive ? null : state.playhead))
  const pausedAt = useRef(0)
  if (livePlayhead !== null) pausedAt.current = livePlayhead
  const playhead = livePlayhead ?? pausedAt.current
  const selected = useCompose((state) => state.selected)
  const quality = useCompose((state) => state.quality)
  const shape = useCompose((state) => state.shape)
  const turned = useCompose((state) => state.turned)
  const custom = useCompose((state) => state.custom)
  const setQuality = useCompose((state) => state.setQuality)
  const setShape = useCompose((state) => state.setShape)
  const setTurned = useCompose((state) => state.setTurned)
  const fps = useCompose((state) => state.fps)
  const setFps = useCompose((state) => state.setFps)
  const setCustomSize = useCompose((state) => state.setCustomSize)
  const useCustom = useCompose((state) => state.useCustom)
  const addClip = useCompose((state) => state.addClip)
  const addPair = useCompose((state) => state.addPair)
  const addAudioTracks = useCompose((state) => state.addAudioTracks)
  const clearAll = useCompose((state) => state.clearAll)
  const masterVolume = useCompose((state) => state.masterVolume)
  const loudnorm = useCompose((state) => state.loudnorm)
  const setLoudnorm = useCompose((state) => state.setLoudnorm)
  const setMasterVolume = useCompose((state) => state.setMasterVolume)

  const toast = useStore((state) => state.toast)
  const revealQueue = useStore((state) => state.revealQueue)
  const settings = useStore((state) => state.settings)

  const [frameUrl, setFrameUrl] = useState<string | null>(null)
  const [renderedForLiveId, setRenderedForLiveId] = useState<string | null>(null)
  const prevLiveIdRef = useRef<string | null>(null)
  // Сравнение: левая половина кадра — без эффектов, правая — с ними. Тот же
  // кадр под иглой, собранный второй раз без эффектов клипов и дорожек.
  const [compare, setCompare] = useState(() => localStorage.getItem('sgh.composeCompare') === '1')
  const [rawUrl, setRawUrl] = useState<string | null>(null)
  const [frameError, setFrameError] = useState<string | null>(null)
  const [missingOpen, setMissingOpen] = useState(false)
  const opened = useCompose((state) => state.opened)
  const refresh = useCompose((state) => state.refresh)
  const masking = useCompose((state) => state.masking)
  // Рамка обрезки или маски — у выбранного клипа, пока горят их часики:
  // сменили выделение — рамка переходит на новый клип.
  const animFocus = useCompose((state) => state.animFocus)
  useEffect(() => {
    if (animFocus === 'crop' || animFocus === 'mask') useCompose.getState().setAnimFocus(animFocus)
  }, [animFocus, selected])
  const cropping = useCompose((state) => state.cropping)
  // Выделение ушло с клипа — и обрезка его закончена: рамка обрезки без
  // выделенного клипа только путала бы.

  const missingAlert = useCompose((state) => state.missingAlert)
  useEffect(() => {
    if (missingAlert) setMissingOpen(true)
  }, [missingAlert])
  const [busy, setBusy] = useState(false)
  // Чем кодировать готовый файл. Запоминаем: настраивают это редко, а
  // собирают часто.
  const [render, setRender] = useState<RenderSettings>(() => {
    try {
      const saved = localStorage.getItem('sgh.composeRender')
      return saved ? { ...DEFAULT_RENDER, ...JSON.parse(saved) } : DEFAULT_RENDER
    } catch {
      return DEFAULT_RENDER
    }
  })
  // Сменили размер кадра (480p, 720p, 1080p, форма) — битрейт переезжает
  // следом: подписи шкалы считаются от кадра, и «обычно» для 1080p на 480p
  // было бы втрое больше нужного. У «Своего» размера шкала как у 1080p
  // (`scaleFrame`), и туда битрейт переезжает так же.
  const lastFrame = useRef<{ width: number; height: number } | null>(null)
  useLayoutEffect(() => {
    const now = scaleFrame({ width, height }, custom)
    const was = lastFrame.current
    lastFrame.current = now
    if (!was || (was.width === now.width && was.height === now.height)) return
    setRender((current) => {
      if (current.bitrateKbps <= 0) return current
      const next = { ...current, bitrateKbps: bitrateForFrame(current.bitrateKbps, current.videoCodec, was, now) }
      localStorage.setItem('sgh.composeRender', JSON.stringify(next))
      return next
    })
  }, [width, height, custom])

  const updateRender = (next: RenderSettings) => {
    setRender(next)
    localStorage.setItem('sgh.composeRender', JSON.stringify(next))
  }
  // Куда и под каким именем сохранять. Папку запоминаем: готовое обычно
  // складывают в одно и то же место, и выбирать его каждый раз заново незачем.
  const [outputName, setOutputName] = useState('')
  const [outputDir, setOutputDir] = useState<string | null>(
    () => localStorage.getItem('sgh.composeOut') || null,
  )
  const [pickingFolder, setPickingFolder] = useState(false)
  // Окно сохранённых монтажей: программа сама помнит только последний.
  const [projectsOpen, setProjectsOpen] = useState(false)
  const [clearConfirm, setClearConfirm] = useState(false)
  const clearBoxRef = useRef<HTMLDivElement>(null)
  const videoRef = useRef<HTMLVideoElement>(null)
  const spareRef = useRef<HTMLVideoElement>(null)
  const videoPair = useRef<[typeof videoRef, typeof videoRef]>([videoRef, spareRef]).current
  const frameBox = useRef<HTMLDivElement>(null)
  const stageBox = useRef<HTMLDivElement>(null)
  const [stageRect, setStageRect] = useState<{ left: number; top: number; width: number; height: number } | null>(null)
  const [dpr, setDpr] = useState(() => window.devicePixelRatio || 1)
  const player = useComposePlayer(videoPair, compare)
  // Чтение файла занимает мгновение, но окно без этого выглядит зависшим.
  // Держим и место, откуда началась работа: значок должен появиться под
  // курсором сразу, а не после первого движения мыши.
  const [adding, setAdding] = useState<{ x: number; y: number } | null>(null)

  // Запись голоса: ложится на звуковую дорожку с места иглы и растёт на
  // ней, пока человек говорит.
  const recordFolder = useCompose((state) => state.recordFolder)
  const recording = useVoiceRecorder(player, {
    folder: () => useCompose.getState().recordFolder,
    pickTrack: (at) => {
      // Дорожка, свободная от иглы и до конца: длина записи заранее не
      // известна. Такой нет — заводим новую.
      const free = (track: ComposeTrack) =>
        track.kind === 'audio' && !track.clips.some((clip) => clip.start + clip.duration > at)
      const found = useCompose.getState().tracks.find(free)
      if (found) return found.id
      useCompose.getState().addTrack('audio')
      return useCompose.getState().tracks.filter((track) => track.kind === 'audio').at(-1)?.id ?? null
    },
    onSaved: (path, at, trackId) => void placeRecording(path, at, trackId),
    onError: (text) => toast(text, 'error'),
  })
  // Окно «куда сохранять записи»: при первой записи проекта и по стрелке
  // рядом с кнопкой. ``then`` — начать ли запись после ответа.
  const [folderAsk, setFolderAsk] = useState<{ then: boolean } | null>(null)
  const recordingRef = useRef(recording)
  recordingRef.current = recording
  const toggleRecording = () => {
    const now = recordingRef.current
    if (now.active) now.stop()
    else if (!useCompose.getState().recordFolder) setFolderAsk({ then: true })
    else now.start()
  }
  const toggleRef = useRef(toggleRecording)
  toggleRef.current = toggleRecording
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      // Ctrl+R — начать или остановить запись. Без перехвата окно
      // перезагрузило бы страницу.
      if ((event.ctrlKey || event.metaKey) && !event.altKey && event.code === 'KeyR') {
        event.preventDefault()
        toggleRef.current()
        return
      }
      // Enter — остановить идущую запись: попасть в кнопку посреди фразы
      // неудобно.
      if (event.key === 'Enter' && recordingRef.current.active) {
        event.preventDefault()
        recordingRef.current.stop()
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])

  /** Готовая запись — туда, где она росла во время записи. */
  async function placeRecording(path: string, at: number, trackId: string) {
    const exists = useCompose.getState().tracks.some((track) => track.id === trackId)
    let target = trackId
    if (!exists) {
      // Дорожку убрали, пока шла запись, — кладём на новую.
      useCompose.getState().addTrack('audio')
      target = useCompose.getState().tracks.filter((track) => track.kind === 'audio').at(-1)?.id ?? ''
    }
    if (!target) return
    await dropFile(path, at, target, { x: window.innerWidth / 2, y: window.innerHeight - 120 })
  }
  // Вопрос о размере кадра по первому файлу. Отметка нужна, когда бросили
  // сразу несколько файлов: первым считается только один.
  const [frameQuestion, setFrameQuestion] = useState<FrameQuestion | null>(null)
  const framePending = useRef(false)
  // Кадр под иглой иногда считается заметно дольше обычного — на длинном
  // монтаже это выглядит как зависание. Показываем то же, что и при чтении.
  const [slowFrame, setSlowFrame] = useState(false)
  // Сетка поверх кадра, как в медиатеке: по ней видно, попадает ли важное в
  // середину. Выбор запоминается — включают её обычно надолго.
  // Сетку часто включают и выключают, поэтому у неё отдельная кнопка, а вид
  // выбирается списком рядом. Выключенная сетка помнит свой вид: включил —
  // вернулась та же.
  const gridChoice = useGridChoice('sgh.composeGrid')
  const axis = useMoveAxis()
  const grid = gridChoice.shown
  const [snapping, setSnapping] = useState(false)
  // Увеличительное стекло над кадром: во сколько раз и насколько сдвинут.
  // Сдвиг в пикселях от середины — так кадр можно и таскать зажатым колесом,
  // и приближать к точке под курсором.
  const [view, setView] = useState(1)
  const [pan, setPan] = useState({ x: 0, y: 0 })
  // Ширина шины громкости: её тянут за границу, и от ширины зависит, что на
  // ней помещается. Запоминаем — настраивают это один раз и надолго.
  const [meterWidth, setMeterWidth] = useState(() => {
    const saved = Number(localStorage.getItem('sgh.composeMeter'))
    return Number.isFinite(saved) && saved > 0 ? saved : METER_DEFAULT
  })

  const duration = tracks.reduce(
    (longest, track) =>
      track.clips.reduce((value, clip) => Math.max(value, clip.start + clip.duration), longest),
    0,
  )
  const clips = tracks.reduce((count, track) => count + track.clips.length, 0)

  useEffect(() => {
    if (!clips) setClearConfirm(false)
  }, [clips])

  useEffect(() => {
    if (!clearConfirm) return
    const onDown = (event: MouseEvent) => {
      if (clearBoxRef.current?.contains(event.target as Node)) return
      setClearConfirm(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setClearConfirm(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [clearConfirm])

  // Какую надпись сейчас правят прямо в кадре — её эффект кадра пропустит.
  // Правило то же, что у рамки ниже: выделена ровно одна видимая надпись
  // на невыключенной дорожке (M/S скрывают и живой слой в кадре).
  const liveTextId = (() => {
    const rate = fps || 30
    const frameIdx = Math.round(playhead * rate)
    const visible = tracks
      .filter((track) => trackAudible(tracks, track))
      .flatMap((track) => track.clips)
      .filter((clip) => {
        if (!selected.includes(clip.id) || clip.kind === 'audio') return false
        const f0 = Math.round(clip.start * rate)
        const f1 = Math.max(f0 + 1, Math.round((clip.start + clip.duration) * rate))
        return f0 <= frameIdx && frameIdx < f1
      })
    return visible.length === 1 && visible[0].kind === 'text' ? visible[0].id : null
  })()

  // Кадр под иглой. Просчёт занимает около десятой доли секунды, но запросы
  // всё равно гасим: игла ходит непрерывно, и без этого мы бы отправляли по
  // запросу на каждый пиксель её пути.
  const pending = useRef<AbortController | null>(null)
  const inFlightRef = useRef(false)
  const dirtyRef = useRef(false)
  const lastPlayheadRef = useRef(playhead)
  const lastNonPlayheadKeyRef = useRef<unknown[]>([])
  const lastScrubAtRef = useRef(0)
  const lastRenderedWidthRef = useRef(0)
  const frameAtRef = useRef<number | null>(null)
  const wasPlayingRef = useRef(false)
  const [holdVideo, setHoldVideo] = useState(false)
  const settleTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const editTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const decodedFrameRef = useRef<HTMLImageElement | null>(null)
  const decodedRawRef = useRef<HTMLImageElement | null>(null)
  const frameParamsRef = useRef({
    clips,
    playing: player.playing,
    quality: player.quality,
    liveTextId,
    compare,
  })
  frameParamsRef.current = {
    clips,
    playing: player.playing,
    quality: player.quality,
    liveTextId,
    compare,
  }

  useEffect(() => {
    return () => {
      if (settleTimerRef.current) clearTimeout(settleTimerRef.current)
      if (editTimerRef.current) clearTimeout(editTimerRef.current)
      pending.current?.abort()
    }
  }, [])

  useEffect(() => {
    const liveSwitched = liveTextId !== prevLiveIdRef.current
    prevLiveIdRef.current = liveTextId
    const stoppedPlayback = wasPlayingRef.current && !player.playing
    wasPlayingRef.current = player.playing
    const now = performance.now()
    const nonPlayhead = [clips, tracks, player.playing, player.quality, liveTextId, width, height, fps, refresh, cropping, masking, compare]
    const otherChanged =
      lastNonPlayheadKeyRef.current.length !== nonPlayhead.length ||
      nonPlayhead.some((val, idx) => val !== lastNonPlayheadKeyRef.current[idx])
    lastNonPlayheadKeyRef.current = nonPlayhead
    const playheadOnly = !otherChanged && Math.abs(playhead - lastPlayheadRef.current) > 1e-6
    lastPlayheadRef.current = playhead
    if (playheadOnly) {
      lastScrubAtRef.current = now
    }

    if (settleTimerRef.current) {
      clearTimeout(settleTimerRef.current)
      settleTimerRef.current = null
    }
    if (editTimerRef.current) {
      clearTimeout(editTimerRef.current)
      editTimerRef.current = null
    }

    if (!clips || player.playing) {
      pending.current?.abort()
      inFlightRef.current = false
      dirtyRef.current = false
      if (player.playing) {
        // Пока идёт видео, статичный кадр `frameUrl` устаревает — держим
        // последний кадр видео после паузы/конца ролика, пока не придёт новый
        // кадр для новой позиции иглы, чтобы старый кадр не мелькал.
        setHoldVideo(true)
      } else {
        setHoldVideo(false)
        frameAtRef.current = null
        setFrameUrl(null)
        setRenderedForLiveId(null)
      }
      return
    }

    if (
      stoppedPlayback &&
      frameAtRef.current !== null &&
      Math.abs(frameAtRef.current - playhead) < 1e-3
    ) {
      // Нажали «Стоп» с откатом на исходную точку: `frameUrl` уже от неё.
      setHoldVideo(false)
    }

    const requestFrame = (forceFullQuality: boolean) => {
      const { clips: curClips, playing: curPlaying, quality: curQuality, liveTextId: curLiveId, compare: curCompare } =
        frameParamsRef.current
      if (!curClips || curPlaying) return
      const view = useCompose.getState()
      const at = view.playhead
      const fullWidth = (() => {
        if (curQuality === 'auto') return Math.min(view.width, 960)
        const targetShort = view.custom ? curQuality : Math.min(curQuality, view.quality)
        const targetH = Math.max(2, Math.round(((targetShort * view.height) / Math.min(view.width, view.height)) / 2) * 2)
        return Math.min(3840, Math.max(160, Math.round(((targetH * view.width) / view.height) / 2) * 2))
      })()
      // Пока человек активно водит иглой — берём качество из настройки
      // «Качество кадра при ведении иглы» (по умолчанию 480p), чтобы кадры
      // живо сменялись в динамике; после остановки иглы сразу подтягиваем
      // чёткий кадр в выбранном качестве просмотра (вплоть до Full HD).
      const scrubbing = !forceFullQuality && performance.now() - lastScrubAtRef.current < 140
      const scrubPref = loadPrefs().composeScrubHeight ?? 480
      const scrubCapWidth =
        scrubPref === 0
          ? fullWidth
          : Math.min(
              fullWidth,
              Math.max(160, Math.round((scrubPref * view.width) / Math.min(view.width, view.height))),
            )
      const stillWidth = scrubbing ? scrubCapWidth : fullWidth

      const shownTracks = view.tracks.map((track) => ({
        ...track,
        clips: track.clips
          .filter(
            (clip) =>
              clip.id !== curLiveId &&
              clip.start <= at + 1 &&
              clip.start + clip.duration >= at - 1,
          )
          .map((clip) => {
            if (clip.id === view.cropping) {
              return {
                ...clip,
                cropLeft: 0,
                cropTop: 0,
                cropRight: 0,
                cropBottom: 0,
                anim: withoutGroup(clip.anim, CROP_FIELDS),
              }
            }
            if (clip.id === view.masking && clip.mask?.on) {
              const shownMask = shownAt(clip, at).mask ?? clip.mask
              const drawingCustom = shownMask.shape === 'custom' && (shownMask.points?.length ?? 0) < 3
              if (drawingCustom) {
                return { ...clip, mask: { ...clip.mask, on: false } }
              }
              if (!(clip.mask.showInside && clip.mask.showOutside)) {
                return { ...clip, mask: { ...clip.mask, showInside: true, showOutside: true } }
              }
            }
            return clip
          }),
      }))

      if (!shownTracks.some((track) => track.clips.length)) {
        pending.current?.abort()
        inFlightRef.current = false
        dirtyRef.current = false
        setSlowFrame(false)
        frameAtRef.current = at
        setHoldVideo(false)
        setFrameUrl((old) => {
          if (old) URL.revokeObjectURL(old)
          return null
        })
        setRenderedForLiveId(curLiveId)
        setFrameError(null)
        return
      }

      const control = new AbortController()
      pending.current = control
      inFlightRef.current = true
      dirtyRef.current = false
      const slow = setTimeout(() => {
        if (!control.signal.aborted) setSlowFrame(true)
      }, 400)

      const frameOf = (list: typeof shownTracks) =>
        api.composeFrame(
          {
            project: {
              width: view.width,
              height: view.height,
              fps: view.fps,
              tracks: list,
            },
            at,
            preview_width: stillWidth,
          },
          control.signal,
        )

      const withEffects = shownTracks.some(
        (track) => (track.effects ?? []).length || track.clips.some((clip) => (clip.effects ?? []).length),
      )
      const framing = (effects: typeof shownTracks[number]['effects']) =>
        (effects ?? []).filter((effect) => effect.type === 'stabilize')
      const raw =
        curCompare && withEffects
          ? frameOf(
              shownTracks.map((track) => ({
                ...track,
                effects: framing(track.effects),
                clips: track.clips.map((clip) => ({ ...clip, effects: framing(clip.effects) })),
              })),
            )
          : Promise.resolve(null)

      Promise.all([frameOf(shownTracks), raw])
        .then(async ([{ blob, missing }, plain]) => {
          const nextUrl = URL.createObjectURL(blob)
          const nextRawUrl = plain ? URL.createObjectURL(plain.blob) : null
          const predecode = (url: string) =>
            new Promise<HTMLImageElement | null>((resolve) => {
              const img = new Image()
              img.decoding = 'sync'
              img.src = url
              img.decode().then(() => resolve(img)).catch(() => resolve(null))
            })
          const [decodedMain, decodedPlain] = await Promise.all([
            predecode(nextUrl),
            nextRawUrl ? predecode(nextRawUrl) : Promise.resolve(null),
          ])
          if (control.signal.aborted) {
            URL.revokeObjectURL(nextUrl)
            if (nextRawUrl) URL.revokeObjectURL(nextRawUrl)
            return
          }
          decodedFrameRef.current = decodedMain
          decodedRawRef.current = decodedPlain
          lastRenderedWidthRef.current = stillWidth
          frameAtRef.current = at
          setHoldVideo(false)
          setFrameUrl((old) => {
            if (old) requestAnimationFrame(() => requestAnimationFrame(() => URL.revokeObjectURL(old)))
            return nextUrl
          })
          setRenderedForLiveId(curLiveId)
          setRawUrl((old) => {
            if (old) requestAnimationFrame(() => requestAnimationFrame(() => URL.revokeObjectURL(old)))
            return nextRawUrl
          })
          setFrameError(null)
          if (missing.length) useCompose.getState().reportMissing(missing)
        })
        .catch((error: Error) => {
          if (error.name === 'AbortError') return
          setHoldVideo(false)
          setFrameError(error.message)
        })
        .finally(() => {
          clearTimeout(slow)
          setSlowFrame(false)
          if (pending.current === control) {
            inFlightRef.current = false
          }
          // Пока шёл запрос, игла сдвинулась — сразу забираем свежий кадр
          // без лишней паузы: при ведении иглы видео плавно листается.
          if (dirtyRef.current && !frameParamsRef.current.playing && frameParamsRef.current.clips) {
            dirtyRef.current = false
            requestFrame(false)
          } else if (
            stillWidth < fullWidth &&
            !frameParamsRef.current.playing &&
            frameParamsRef.current.clips
          ) {
            if (settleTimerRef.current) clearTimeout(settleTimerRef.current)
            settleTimerRef.current = setTimeout(() => {
              settleTimerRef.current = null
              if (!inFlightRef.current && lastRenderedWidthRef.current < fullWidth) {
                requestFrame(true)
              }
            }, 130)
          }
        })
    }

    if (playheadOnly && !liveSwitched) {
      // Движение иглы: если запрос не идёт — шлём кадр немедленно; если идёт —
      // не обрываем его, а ставим флаг, чтобы свежий кадр ушёл сразу по приходу.
      if (inFlightRef.current) {
        dirtyRef.current = true
      } else {
        requestFrame(false)
      }
      // После остановки иглы дорисовываем чёткий кадр в полном качестве просмотра.
      settleTimerRef.current = setTimeout(() => {
        settleTimerRef.current = null
        if (!inFlightRef.current) requestFrame(true)
        else dirtyRef.current = true
      }, 150)
    } else {
      // Правки клипов, эффектов, масок или выход из воспроизведения:
      // сбрасываем устаревший запрос и просим свежий кадр полного качества.
      editTimerRef.current = setTimeout(() => {
        editTimerRef.current = null
        pending.current?.abort()
        inFlightRef.current = false
        dirtyRef.current = false
        requestFrame(true)
      }, liveSwitched || stoppedPlayback ? 0 : 40)
    }
    // Размер кадра тоже: без него после смены формы окно показывало кадр
    // прежней формы, пока не сдвинешь иглу.
  }, [playhead, clips, tracks, player.playing, player.quality, liveTextId, width, height, fps, refresh, cropping, masking, compare])

  // Открыли проект (или программа подняла прошлый монтаж) — сразу чёрный
  // кадр вместо кадра прежнего проекта: иначе ошибку о пропавшем файле
  // человек читал поверх чужой картинки и думал, что речь о ней. Потом
  // проверяем файлы: пропавшие — окно со старыми путями, найденные вне
  // рабочих папок — добавляем папку сами, как при перетаскивании.
  useEffect(() => {
    decodedFrameRef.current = null
    decodedRawRef.current = null
    frameAtRef.current = null
    setHoldVideo(false)
    setFrameUrl((old) => {
      if (old) URL.revokeObjectURL(old)
      return null
    })
    setRenderedForLiveId(null)
    setFrameError(null)
    if (opened) player.stop()
    const sources = [
      ...new Set(
        useCompose
          .getState()
          .tracks.flatMap((track) => track.clips)
          .filter((clip) => clip.kind !== 'color' && clip.kind !== 'text' && clip.kind !== 'effect' && clip.source)
          .map((clip) => clip.source),
      ),
    ]
    if (!sources.length) {
      useCompose.getState().setMissing([])
      return
    }
    let alive = true
    void (async () => {
      try {
        const check = await api.composeCheck(sources)
        const folders = [...new Set(check.outside.map(parentDir))]
        for (const folder of folders) await api.addWorkspace(folder)
        if (folders.length) await useStore.getState().refreshSettings()
        if (!alive) return
        useCompose.getState().setMissing(check.missing)
        if (check.missing.length) setMissingOpen(true)
      } catch {
        /* проверка не удалась — ошибки покажет сам кадр */
      }
    })()
    return () => {
      alive = false
    }
    // Только на открытие проекта и первый показ вкладки, не на каждую правку.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened])

  // Картинку держим ровно до следующей: иначе браузер копит их в памяти.
  useEffect(() => () => {
    if (frameUrl) URL.revokeObjectURL(frameUrl)
  }, [frameUrl])
  useEffect(() => () => {
    if (rawUrl) URL.revokeObjectURL(rawUrl)
  }, [rawUrl])

  /** Файл притащили из медиатеки — добавляем клип на дорожку. */
  async function dropFile(
    path: string,
    at: number,
    trackId: string,
    from: { x: number; y: number },
  ) {
    setAdding(from)
    let claimed = false
    try {
      // Файл может лежать где угодно, а программа работает только внутри
      // рабочих папок. Раньше такой файл просто отбивался ошибкой, и человек
      // шёл добавлять папку в медиатеку руками — при том что он уже сказал,
      // чего хочет, перетащив файл сюда. Добавляем папку сами.
      let info = await api.fileInfo(path).catch(() => null)
      if (!info) {
        const folder = parentDir(path)
        await api.addWorkspace(folder)
        info = await api.fileInfo(path)
        // Медиатеку переводим на эту же папку: файл оттуда человек только что
        // взял, значит и остальные, скорее всего, возьмёт оттуда же. Делаем
        // это после того, как клип лёг на дорожку, — обход большой папки
        // занимает время, и ждать его незачем.
        void (async () => {
          await useStore.getState().refreshSettings()
          useStore.getState().openFolder(folder)
        })()
      }
      if (info.kind === 'other') {
        toast('Такой файл на таймлайн не положить', 'error')
        return
      }
      // Первый файл с картинкой на пустом таймлайне — спросим, не взять ли
      // кадр по нему. Смотрим до того, как клип ляжет: после он уже не первый.
      // Надписи и заливки не считаются: у них своего размера нет.
      const firstPicture =
        (info.kind === 'image' || info.kind === 'video') &&
        !framePending.current &&
        !useCompose
          .getState()
          .tracks.some((track) => track.clips.some((item) => item.kind === 'image' || item.kind === 'video'))
      if (firstPicture) {
        framePending.current = true
        claimed = true
      }
      const length =
        info.kind === 'video'
          ? (info.media?.videoDuration ?? info.media?.duration ?? 0)
          : info.kind === 'audio'
            ? (info.media?.audioTracks?.[0]?.duration ?? info.media?.duration ?? 0)
            : (info.media?.duration ?? 0)
      const clip: Omit<ComposeClip, 'id'> = {
        source: info.path,
        name: info.name,
        kind: info.kind === 'audio' ? 'audio' : info.kind === 'image' ? 'image' : 'video',
        start: Math.max(0, Math.round(at * 100) / 100),
        // Картинка висит столько, сколько скажут; у ролика берём его длину.
        duration: info.kind === 'image' ? DEFAULT_IMAGE_SECONDS : Math.max(0.2, length),
        sourceIn: 0,
        sourceDuration: info.kind === 'image' ? 0 : length,
        hasAudio: Boolean(info.media?.hasAudio),
        volume: 1,
        fadeIn: 0,
        fadeOut: 0,
        muted: false,
        opacity: 1,
        zoom: 1,
        size: 1,
        sizeY: 0,
        // Форма файла нужна, чтобы рамка в окне просмотра совпадала с самой
        // картинкой: у квадратной картинки в широком кадре рамка иначе была
        // бы шире её, и выравнивать по краям было бы не по чему.
        ratio:
          info.media?.width && info.media?.height
            ? info.media.width / info.media.height
            : 0,
        x: 0.5,
        y: 0.5,
      }
      const embeddedAudio = (info.media?.audioTracks ?? []).map((track, pos) => {
        const title = track.title?.trim()
        const lang = track.language?.trim()
        const label =
          title && lang && !title.toLowerCase().includes(lang.toLowerCase())
            ? `${lang.toUpperCase()} · ${title}`
            : title || (lang ? lang.toUpperCase() : `Дорожка ${pos + 1}`)
        return { index: track.index, label, duration: track.duration ?? undefined }
      })
      if (clip.kind === 'video' && clip.hasAudio) {
        // У ролика со звуком на таймлайне картинка и все его встроенные
        // звуковые дорожки: видно каждую озвучку и можно отдельно убавить или убрать.
        addPair(clip, trackId, embeddedAudio)
      } else if (clip.kind === 'audio' && embeddedAudio.length > 1) {
        addAudioTracks(clip, embeddedAudio, trackId)
      } else {
        addClip(clip, trackId)
      }
      // Игла переезжает на положенный клип: иначе она осталась бы на пустом
      // месте, и окно просмотра показало бы чёрный кадр — как будто файл
      // не добавился вовсе.
      useCompose.getState().setPlayhead(clip.start + Math.min(0.2, clip.duration / 2))

      const source = { width: info.media?.width ?? 0, height: info.media?.height ?? 0 }
      // Частота кадров ролика. У картинки её нет.
      const rate = clip.kind === 'video' && info.media?.fps ? projectRate(info.media.fps) : undefined
      if (firstPicture && source.width && source.height) {
        const state = useCompose.getState()
        const wanted = sourceFrame(source.width, source.height)
        // Кадр и частота уже такие же — спрашивать не о чем.
        if (
          wanted.width !== state.width ||
          wanted.height !== state.height ||
          (rate !== undefined && Math.abs(rate - state.fps) > 1e-3)
        ) {
          setFrameQuestion({ name: info.name, ...source, fps: rate })
          // Вопрос висит — отметку снимет ответ на него.
          claimed = false
        }
      }
    } catch (error) {
      toast((error as Error).message, 'error')
    } finally {
      if (claimed) framePending.current = false
      setAdding(null)
    }
  }

  async function build() {
    // Пустое имя — обычное «Project»: для черновых роликов придумывать имя
    // каждый раз незачем. Что будет вместо имени, видно в самом поле.
    const state = useCompose.getState()
    // Отрезок без единого файла дал бы чёрный экран нужной длины — такое
    // никому не нужно, а метку за концом монтажа легко не заметить.
    const span = renderSpan(state)
    if (!hasClipsIn(state.tracks, span.from, span.to)) {
      toast(
        state.renderIn !== null || state.renderOut !== null
          ? 'Между метками I и O нет ни одного файла — рендерить нечего. Передвиньте метки или уберите их крестиком'
          : 'На таймлайне пусто — рендерить нечего',
        'error',
      )
      return
    }
    setBusy(true)
    try {
      await api.composeBuild({
        project: {
          width: state.width,
          height: state.height,
          fps: state.fps,
          masterVolume: state.masterVolume,
          loudnorm: state.loudnorm,
          tracks: state.tracks,
        },
        output_dir: outputDir,
        output_name: outputName.trim() || DEFAULT_NAME,
        render,
        start: state.renderIn,
        end: state.renderOut,
      })
      revealQueue()
    } catch (error) {
      toast((error as Error).message, 'error')
    } finally {
      setBusy(false)
    }
  }


  /** Сохраняет то, что сейчас в окне просмотра, картинкой. */
  async function grabFrame() {
    setSnapping(true)
    try {
      const view = useCompose.getState()
      await api.composeSnapshot({
        project: {
          width: view.width,
          height: view.height,
          fps: view.fps,
          tracks: view.tracks,
        },
        at: view.playhead,
        outputDir: outputDir,
        outputName: outputName.trim() || DEFAULT_NAME,
      })
      toast('Кадр сохранён — в полном размере кадра проекта, без сжатия', 'ok')
      revealQueue()
    } catch (error) {
      toast((error as Error).message, 'error')
    } finally {
      setSnapping(false)
    }
  }

  // Высоту таймлайна задаёт человек: тянет за верхний край, и она
  // запоминается. Число дорожек и их высота её не меняют — лишние дорожки
  // прокручиваются внутри. Прежде таймлайн рос с каждой новой дорожкой и
  // ломал уже настроенный вид.
  const [timelineHeight, setTimelineHeight] = useState(() => {
    const saved = Number(localStorage.getItem(TIMELINE_HEIGHT_KEY))
    return Number.isFinite(saved) && saved > 0 ? saved : TIMELINE_DEFAULT
  })
  // Окно сжали — таймлайн не должен съесть окно просмотра целиком.
  const [windowHeight, setWindowHeight] = useState(window.innerHeight)
  useEffect(() => {
    const onResize = () => setWindowHeight(window.innerHeight)
    window.addEventListener('resize', onResize)
    return () => window.removeEventListener('resize', onResize)
  }, [])
  const timelineMax = Math.max(TIMELINE_MIN, windowHeight - VIEWER_MIN)
  const shownTimeline = Math.min(Math.max(timelineHeight, TIMELINE_MIN), timelineMax)
  const resizeTimeline = (event: React.MouseEvent) => {
    if (event.button !== 0) return
    event.preventDefault()
    const from = event.clientY
    const was = shownTimeline
    let next = was
    const move = (moving: MouseEvent) => {
      next = Math.min(Math.max(was - (moving.clientY - from), TIMELINE_MIN), timelineMax)
      setTimelineHeight(next)
    }
    const drop = () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', drop)
      document.body.style.cursor = ''
      try {
        localStorage.setItem(TIMELINE_HEIGHT_KEY, String(Math.round(next)))
      } catch {
        // Без памяти высота проживёт до перезапуска.
      }
    }
    document.body.style.cursor = 'ns-resize'
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', drop)
  }

  // Клип, который сейчас двигают по кадру: рамка появляется, когда среди
  // выбранного ровно одна картинка и она в этот момент видна. Звук в счёт не
  // идёт — иначе у ролика со звуком, где выбирается сразу пара, рамки не было
  // вовсе. На нескольких картинках сразу рамка врала бы: размер и место у
  // каждой свои, — а двигать то, чего в кадре нет, значит вслепую.
  const shown = tracks
    .filter((track) => trackAudible(tracks, track))
    .flatMap((track) => track.clips)
    .filter(
      (clip) =>
        selected.includes(clip.id) &&
        clip.kind !== 'audio' &&
        clip.start <= playhead &&
        clip.start + clip.duration > playhead,
    )
  const placing = shown.length === 1 ? shown[0] : undefined
  // Надпись, выделенная на таймлайне: справа вместо настроек кадра — её
  // настройки. Звук в счёт не идёт, как и у рамки.
  const pickedVisual = tracks
    .flatMap((track) => track.clips)
    .filter((clip) => selected.includes(clip.id) && clip.kind !== 'audio')
  const textClip =
    pickedVisual.length === 1 && pickedVisual[0].kind === 'text' ? pickedVisual[0] : undefined
  // То же для заливки: её цвет, скругление, рамка и тень.
  const fillClip =
    pickedVisual.length === 1 && pickedVisual[0].kind === 'color' ? pickedVisual[0] : undefined
  // Выбран один файл — справа его эффекты. Ролик со звуком — это два клипа,
  // картинка и звук; выбор такой пары тоже считается одним файлом.
  const picked = useCompose((state) => state.picked)
  const partnerOf = useCompose((state) => state.partnerOf)
  // Нажали Fx у дорожки — колонка показывает её эффекты.
  const trackFx = useCompose((state) => state.trackFx)
  const mediaClip = (() => {
    const all = tracks.flatMap((track) => track.clips)
    const chosen = all.filter((clip) => selected.includes(clip.id))
    const media = (clip?: ComposeClip) =>
      clip && (clip.kind === 'video' || clip.kind === 'image' || clip.kind === 'audio' || clip.kind === 'effect')
        ? clip
        : undefined
    if (chosen.length === 1) return media(chosen[0])
    const sameBundle =
      chosen.length >= 2 &&
      Boolean(chosen[0].groupId) &&
      chosen.every((item) => item.groupId === chosen[0].groupId && item.source === chosen[0].source)
    if (sameBundle || (chosen.length === 2 && partnerOf(chosen[0].id)?.id === chosen[1].id)) {
      // Показываем ту часть, по которой нажали, — важно лишь для подписи.
      const first = all.find((clip) => clip.id === picked[0])
      return media(first && chosen.includes(first) ? first : chosen.find((clip) => clip.kind !== 'audio'))
    }
    return undefined
  })()
  // Колонка про весь монтаж (ничего не выбрано) — у неё две вкладки.
  const wholeMontage = !textClip && !fillClip && !mediaClip && !trackFx
  const [columnTab, setColumnTab] = useColumnTab('compose')

  // Надпись, которую прямо сейчас видно и можно править в кадре. Её рисует
  // окно, поэтому из собранного программой кадра она убирается — иначе на
  // экране было бы две одинаковые надписи.
  const liveText = placing?.kind === 'text' ? placing : undefined
  const passiveLiveText =
    !player.playing && renderedForLiveId && renderedForLiveId !== liveText?.id
      ? tracks
          .filter((track) => trackAudible(tracks, track))
          .flatMap((track) => track.clips)
          .find(
            (clip) =>
              clip.id === renderedForLiveId &&
              clip.kind === 'text' &&
              clip.start <= playhead &&
              clip.start + clip.duration > playhead,
          )
      : undefined

  // Выделили надпись, а игла стоит вне её — переводим иглу на надпись. Иначе
  // справа открылись бы её настройки, а в кадре её нет: ни написать, ни
  // увидеть, что меняют. Только при смене выделения: двигать иглу дальше
  // человек волен сам.
  const textClipId = textClip?.id
  // Зажата ли кнопка мыши. Надпись выделяют и нажатием по таймлайну, а там
  // игла сама встаёт на место нажатия, когда кнопку отпустят; переводить её
  // в середину надписи до этого значит показать лишний прыжок.
  const mouseHeld = useRef(false)
  useEffect(() => {
    const down = () => (mouseHeld.current = true)
    const up = () => (mouseHeld.current = false)
    window.addEventListener('mousedown', down, true)
    window.addEventListener('mouseup', up, true)
    return () => {
      window.removeEventListener('mousedown', down, true)
      window.removeEventListener('mouseup', up, true)
    }
  }, [])
  useEffect(() => {
    if (!textClipId) return
    const settle = () => {
      const state = useCompose.getState()
      const clip = state.tracks.flatMap((track) => track.clips).find((item) => item.id === textClipId)
      if (!clip || !state.selected.includes(clip.id)) return
      if (state.playhead >= clip.start && state.playhead < clip.start + clip.duration) return
      // В середину, а не в начало: у начала надпись часто ещё проявляется, и
      // видно её не целиком.
      state.setPlayhead(clip.start + clip.duration / 2)
    }
    if (!mouseHeld.current) {
      settle()
      return
    }
    // Ждём, пока отпустят кнопку и таймлайн поставит иглу сам; после этого
    // игла уже на надписи, и проверка ничего не тронет.
    let timer = 0
    const release = () => {
      timer = window.setTimeout(settle, 0)
    }
    window.addEventListener('mouseup', release, { once: true })
    return () => {
      window.removeEventListener('mouseup', release)
      window.clearTimeout(timer)
    }
  }, [textClipId])

  // Куда ляжет файл, если папку не выбирали: та же, что выберет сервер.
  // Раньше это была папка первого клипа — и она менялась сама, стоило
  // собрать монтаж из другого материала: готовое уходило туда, откуда
  // случайно взялся первый файл. Теперь умолчание одно и то же — «Загрузки».
  const defaultOut = settings?.downloadsDir ?? null
  // Ищем по списку дорожек, а не через getState(): иначе панель справа не
  // узнает, что клип подвинули или растянули, — снимок хранилища не
  // подписывает компонент на изменения.
  const current =
    selected.length === 1
      ? tracks.flatMap((track) => track.clips).find((clip) => clip.id === selected[0])
      : undefined

  // Отслеживаем смену масштаба монитора (например, перетаскивание окна между
  // мониторами 100% и 125%), чтобы `frameLayout` сразу перепривязался к целым
  // физическим пикселям нового монитора.
  useEffect(() => {
    const syncDpr = () => setDpr(window.devicePixelRatio || 1)
    const mq = window.matchMedia?.(`(resolution: ${dpr}dppx)`)
    mq?.addEventListener('change', syncDpr)
    window.addEventListener('resize', syncDpr)
    return () => {
      mq?.removeEventListener('change', syncDpr)
      window.removeEventListener('resize', syncDpr)
    }
  }, [dpr])

  // Меряем сцену просмотра, чтобы привязать контейнер кадра (и <img>, и <video>)
  // строго к целым физическим пикселям экрана на любом масштабе (view/pan и DPI):
  // без этого Chromium привязывает текстуру <video> к целым пикселям, а <img>
  // рисует с дробным смещением — при старте/паузе кадр прыгает на 1 px.
  useLayoutEffect(() => {
    const el = stageBox.current
    if (!el) return
    const measure = () => {
      const r = el.getBoundingClientRect()
      if (r.width <= 0 || r.height <= 0) return
      setStageRect((prev) =>
        prev &&
        Math.abs(prev.left - r.left) < 0.001 &&
        Math.abs(prev.top - r.top) < 0.001 &&
        Math.abs(prev.width - r.width) < 0.001 &&
        Math.abs(prev.height - r.height) < 0.001
          ? prev
          : { left: r.left, top: r.top, width: r.width, height: r.height },
      )
    }
    measure()
    const watch = new ResizeObserver(measure)
    watch.observe(el)
    window.addEventListener('resize', measure)
    return () => {
      watch.disconnect()
      window.removeEventListener('resize', measure)
    }
  }, [clips, width, height, shownTimeline, meterWidth, dpr])

  // Базовый размер вписанного кадра (при view=1, pan=0) и его итоговые
  // координаты в целых физических пикселях экрана (без CSS scale() поверх видео).
  const frameLayout = (() => {
    if (!stageRect || !clips || width <= 0 || height <= 0) return null
    const padTop = 34
    const availW = Math.max(1, stageRect.width)
    const availH = Math.max(1, stageRect.height - padTop)
    const aspect = width / height
    const baseW = Math.min(availW, availH * aspect)
    const baseH = baseW / aspect
    const baseCenterX = availW / 2
    const baseCenterY = padTop + availH / 2
    const rawW = baseW * view
    const rawH = baseH * view
    const rawLeft = baseCenterX + pan.x - rawW / 2
    const rawTop = baseCenterY + pan.y - rawH / 2
    // Шаг в CSS-пикселях, дающий одновременно целые CSS-пиксели (без 1/64
    // погрешности Blink LayoutUnit) и целые физические пиксели монитора:
    // 100%/200% → 1px, 150% → 2px, 125%/175% → 4px.
    const cssStep = [1, 2, 4, 5, 8].find((k) => Math.abs(k * dpr - Math.round(k * dpr)) < 1e-3) ?? 1 / dpr
    const snap = (px: number) => Math.round(px / cssStep) * cssStep
    const absLeft = snap(stageRect.left + rawLeft)
    const absTop = snap(stageRect.top + rawTop)
    const absRight = snap(stageRect.left + rawLeft + rawW)
    const absBottom = snap(stageRect.top + rawTop + rawH)
    return {
      baseW,
      baseH,
      screenCenterX: stageRect.left + baseCenterX,
      screenCenterY: stageRect.top + baseCenterY,
      left: absLeft - stageRect.left,
      top: absTop - stageRect.top,
      width: Math.max(1, absRight - absLeft),
      height: Math.max(1, absBottom - absTop),
    }
  })()

  return (
    // Пока файл читается, у курсора висит подпись: файл ложится на дорожку не
    // мгновенно, и без этого кажется, что окно зависло. Одного вида курсора
    // мало — его смену легко не заметить.
    // Подписи «собираю кадр» у курсора нет: она всплывала на каждое нажатие
    // по таймлайну и раздражала — сборку кадра видно по курсору.
    <div className={`relative flex h-full ${adding || slowFrame ? 'cursor-progress' : ''}`}>
      {adding && <BusyMark from={adding} text="читаю файл…" />}
      <div className="flex min-w-0 flex-1 flex-col">
        {/* Окно просмотра.

            Фон не чёрный, и у кадра есть рамка: иначе чёрные поля вокруг
            вертикального видео сливались с фоном, и понять, какой формы
            получится кадр, было невозможно — всё выглядело прямоугольником. */}
        <div className="flex min-h-0 min-w-0 flex-1 overflow-hidden">
          <div
            // `overflow-clip`, а не `hidden`: обрезанный так блок нельзя
            // прокрутить, а браузер прокручивал его к курсору в надписи, и
            // кадр уезжал, пока в ней печатают.
            className={`stage relative flex min-h-0 min-w-0 flex-1 flex-col overflow-clip p-2.5 ${noStraySelection.className}`}
            onMouseDownCapture={noStraySelection.onMouseDownCapture}
            onDragStart={noStraySelection.onDragStart}
            onWheel={(event) => {
              // Колесо увеличивает сам экран просмотра, а не файлы на нём.
              // Точка под курсором остаётся на месте: иначе на приближении
              // нужный кусок кадра уезжает неизвестно куда.
              if (!clips) return
              event.preventDefault()
              // Отдалять можно до половины: клип, вылезший за край кадра,
              // иначе не ухватить за уголок — он оказывается за пределами окна.
              const next = Math.min(
                6,
                Math.max(0.5, Number((view * (event.deltaY < 0 ? 1.15 : 1 / 1.15)).toFixed(3))),
              )
              if (frameLayout) {
                const toX = event.clientX - frameLayout.screenCenterX
                const toY = event.clientY - frameLayout.screenCenterY
                const keep = next / view
                const x = toX - (toX - pan.x) * keep
                const y = toY - (toY - pan.y) * keep
                // Отдалённый кадр уходит от середины не дальше 20% своего
                // размера — как и при перетаскивании, иначе первое же
                // движение мыши прыжком вернуло бы его к краю запаса.
                const edgeX = next < 1 ? frameLayout.baseW * 0.2 : Infinity
                const edgeY = next < 1 ? frameLayout.baseH * 0.2 : Infinity
                setPan({
                  x: Math.max(-edgeX, Math.min(edgeX, x)),
                  y: Math.max(-edgeY, Math.min(edgeY, y)),
                })
              }
              setView(next)
            }}
            // Зажатое колесо таскает кадр: при большом увеличении иначе не
            // добраться до нужного угла. Отдалённый тоже таскается, но не
            // дальше 20% размера кадра: немного подвинуть, чтобы ухватить
            // клип у края, а не потерять кадр за пределами окна.
            onMouseDown={(event) => {
              if (event.button !== 1) return
              event.preventDefault()
              const from = { x: event.clientX, y: event.clientY }
              const was = { ...pan }
              const reach =
                view <= 1 && frameLayout
                  ? { x: frameLayout.baseW * 0.2, y: frameLayout.baseH * 0.2 }
                  : null
              const limit = (value: number, edge: number | undefined) =>
                edge === undefined ? value : Math.max(-edge, Math.min(edge, value))
              const move = (moved: MouseEvent) => {
                setPan({
                  x: limit(was.x + (moved.clientX - from.x), reach?.x),
                  y: limit(was.y + (moved.clientY - from.y), reach?.y),
                })
              }
              const drop = () => {
                window.removeEventListener('mousemove', move)
                window.removeEventListener('mouseup', drop)
              }
              window.addEventListener('mousemove', move)
              window.addEventListener('mouseup', drop)
            }}
          >
            {/* Панель над кадром: сетка, приближение, качество и снимок.
                Маленькой плашкой поверх сцены, а не своей строкой: строка
                отнимала у кадра высоту, и сверху кадра оставалось много
                пустого места, а снизу — почти ничего. Кадр может заходить
                под плашку; плашка небольшая и стоит у самого верха. */}
            {clips > 0 && (
              <PreviewBar
                view={view}
                changed={view !== 1 || pan.x !== 0 || pan.y !== 0}
                onReset={() => {
                  setView(1)
                  setPan({ x: 0, y: 0 })
                }}
                onView={(item) => {
                  setView(item)
                  setPan({ x: 0, y: 0 })
                }}
                grid={gridChoice}
                gridTitle="Сетка поверх кадра. К её линиям, к краям кадра и к его середине клип прилипает, когда его двигают."
                onSnap={() => void grabFrame()}
                snapping={snapping}
              >
                {/* Замок направления: двигать клип и надпись во все стороны,
                    только по горизонтали или только по вертикали. */}
                <IconButton
                  className="h-6 w-6"
                  title={
                    axis === 'x'
                      ? 'Клипы двигаются только по горизонтали. Нажмите — только по вертикали'
                      : axis === 'y'
                        ? 'Клипы двигаются только по вертикали. Нажмите — во все стороны'
                        : 'Клипы двигаются во все стороны. Нажмите — только по горизонтали'
                  }
                  active={axis !== 'both'}
                  onClick={() => setMoveAxis(axis === 'both' ? 'x' : axis === 'x' ? 'y' : 'both')}
                >
                  {axis === 'x' ? <MoveHorizontal size={13} /> : axis === 'y' ? <MoveVertical size={13} /> : <Move size={13} />}
                </IconButton>
                <IconButton
                  className="h-6 w-6"
                  title="Сравнить: слева кадр без эффектов, справа — с ними. Работает и на паузе, и во время воспроизведения"
                  active={compare}
                  onClick={() => {
                    setCompare((on) => {
                      localStorage.setItem('sgh.composeCompare', on ? '0' : '1')
                      return !on
                    })
                  }}
                >
                  <Columns2 size={13} />
                </IconButton>

                <Dropdown
                  value={String(player.quality)}
                  title="Качество просмотра. На готовый файл не влияет — только на то, что видно здесь."
                  className="flex h-6 items-center gap-1 rounded-md px-1.5 text-[10.5px] text-ink-dim hover:bg-surface-3 hover:text-ink"
                  options={[
                    { value: 'auto', label: 'Качество просмотра: авто' },
                    // Выше качества самого проекта просмотр не собирается,
                    // поэтому и выбирать его нечего. У «Своего» размера
                    // доступно всё: размер там бывает любым.
                    ...PREVIEW_QUALITIES.filter((value) => custom || value <= quality).map((value) => ({
                      value: String(value),
                      label: `Качество просмотра: ${value}p`,
                    })),
                  ]}
                  onChange={(value) =>
                    player.setQuality(value === 'auto' ? 'auto' : (Number(value) as PreviewQuality))
                  }
                >
                  {player.quality === 'auto'
                    ? 'авто'
                    : `${custom ? player.quality : Math.min(player.quality, quality)}p`}
                  <ChevronDown size={11} className="text-ink-faint" />
                </Dropdown>
              </PreviewBar>
            )}

            {/* Размер кадра считается от этого места: «containerType: size»
                позволяет внутри мерить его ширину и высоту прямо в CSS.
                Отступ сверху — под плашку с кнопками: в обычном размере кадр
                стоит под ней, а не заходит под неё. Под плашку уходит только
                увеличенный кадр. */}
            <div
              ref={stageBox}
              className={`relative flex min-h-0 min-w-0 flex-1 items-center justify-center ${
                clips > 0 ? 'pt-[34px]' : ''
              }`}
              style={{ containerType: 'size' }}
            >
            {/* Пустой проект — пустая сцена, без подсказок посередине. */}
            {!clips ? null : (
              <div
                ref={frameBox}
                // Чёрный фон и рамка принадлежат самому кадру, а не месту под
                // него: при отдалении вокруг уменьшенного кадра оставались
                // чёрные поля, и у видео с тёмным началом край было не
                // отличить от пустоты. Само место прозрачное — сквозь него
                // видна сцена с сеткой; серая подложка торчала при отдалении
                // прямоугольником поверх сцены.
                // Без обрезки по своему краю: увеличенный кадр выходит на всю
                // сцену, а не остаётся в окошке обычного размера с пустыми
                // полями по бокам. Обрезает сам кадр (ниже) и сцена.
                // Координаты и размер с учётом view/pan привязаны к целым
                // физическим пикселям без CSS scale(), чтобы <img> и <video>
                // не расходились на 1 px при воспроизведении и паузе.
                className={frameLayout ? 'absolute' : 'relative'}
                style={
                  frameLayout
                    ? {
                        left: frameLayout.left,
                        top: frameLayout.top,
                        width: frameLayout.width,
                        height: frameLayout.height,
                        containerType: 'size',
                      }
                    : {
                        aspectRatio: `${width} / ${height}`,
                        width: `min(100cqw, calc(100cqh * ${width} / ${height}))`,
                        containerType: 'size',
                      }
                }
              >
                {/* Обрезается по краю кадра только сама картинка. Рамки клипов
                    и надпись лежат поверх и выходят на сцену: за краем кадра
                    их видно и за них можно взяться, а в файле лишнее всё равно
                    обрежется. Прежде всё лежало в одном обрезанном блоке —
                    рамки за краем пропадали, а надпись, в которой печатают,
                    прокручивала его и сдвигала кадр. */}
                <div className="absolute inset-0 overflow-clip bg-black shadow-xl ring-1 ring-line">
                {/* Пока смотрим — играет собранный кусок, иначе показываем
                    кадр под иглой. Снаружи разницы нет: то же окно. Видео два
                    и играют по очереди: следующий кусок уже загружен во
                    второе, и на стыке нет пустого кадра. Звук у видео
                    выключен — он идёт отдельно (см. useComposePlayer). */}
                {[videoRef, spareRef].map((ref, index) => (
                  <video
                    key={index}
                    ref={ref}
                    className={`absolute inset-0 h-full w-full object-fill ${
                      (player.playing || holdVideo) && player.shown === index
                        ? ''
                        : 'pointer-events-none opacity-0'
                    }`}
                    muted
                    playsInline
                    onError={() => {
                      if (player.playing && !player.preparing && player.shown === index) player.stop()
                    }}
                  />
                ))}
                {!player.playing && !holdVideo && frameUrl && (
                  // Во весь кадр без полей: те же absolute inset-0, что у <video>,
                  // чтобы <img> и <video> делили идентичный прямоугольник.
                  <img src={frameUrl} alt="" decoding="sync" className="absolute inset-0 block h-full w-full object-fill" />
                )}
                {/* Сравнение: левая половина — без эффектов, правая — с ними
                    (и на остановленном кадре, и во время воспроизведения). */}
                {!player.playing && !holdVideo && compare && frameUrl && rawUrl && (
                  <>
                    <img
                      src={rawUrl}
                      alt=""
                      decoding="sync"
                      className="absolute inset-0 h-full w-full object-fill"
                      style={{ clipPath: 'inset(0 50% 0 0)' }}
                    />
                    <div className="pointer-events-none absolute inset-y-0 left-1/2 w-px bg-white/70" />
                    <span className="pointer-events-none absolute bottom-1.5 left-1.5 rounded bg-black/65 px-1.5 py-0.5 text-[10px] text-white/85">
                      Без эффектов
                    </span>
                    <span className="pointer-events-none absolute bottom-1.5 right-1.5 rounded bg-black/65 px-1.5 py-0.5 text-[10px] text-white/85">
                      С эффектами
                    </span>
                  </>
                )}
                {player.playing &&
                  compare &&
                  tracks.some(
                    (track) =>
                      trackAudible(tracks, track) &&
                      ((track.effects ?? []).some((ef) => ef.on && ef.type !== 'stabilize') ||
                        track.clips.some(
                          (clip) =>
                            clip.kind === 'effect' ||
                            (clip.effects ?? []).some((ef) => ef.on && ef.type !== 'stabilize'),
                        )),
                  ) && (
                    <>
                      <div className="pointer-events-none absolute inset-y-0 left-1/2 w-px bg-white/70" />
                      <span className="pointer-events-none absolute bottom-1.5 left-1.5 rounded bg-black/65 px-1.5 py-0.5 text-[10px] text-white/85">
                        Без эффектов
                      </span>
                      <span className="pointer-events-none absolute bottom-1.5 right-1.5 rounded bg-black/65 px-1.5 py-0.5 text-[10px] text-white/85">
                        С эффектами
                      </span>
                    </>
                  )}
                {/* Ошибка — в одном месте, посреди кадра: и кадра, и просмотра.
                    Прежде ошибка просмотра повторялась ещё и полосой внизу. Текст
                    выделяется и копируется: его переписывают или ищут по нему. */}
                {!player.playing && (player.error || frameError) && (
                  <div className="absolute inset-0 flex items-center justify-center p-4">
                    <p className="cursor-text select-text whitespace-pre-line break-all text-center text-[12px] leading-snug text-danger">
                      {player.error || frameError}
                    </p>
                  </div>
                )}

                {/* Рамка выбранного клипа: за неё его двигают и меняют
                    размер прямо в кадре. Пока клип не выбран, рамки нет —
                    иначе она мешала бы просто смотреть. */}
                <ComposeGrid kind={grid} />
                </div>

                {/* Рамки получают клип таким, каким он стоит под иглой: у
                    анимированного место и размер берутся из ключей. */}
                {!player.playing && placing && placing.kind !== 'text' && (
                  cropping === placing.id ? (
                    <ComposeCropBox clip={shownAt(placing, playhead)} />
                  ) : masking === placing.id ? (
                    <ComposeMaskBox clip={shownAt(placing, playhead)} />
                  ) : (() => {
                    const shownClip = shownAt(placing, playhead)
                    return (
                      <>
                        <ComposeFrameBox clip={shownClip} grid={grid} />
                        {/* Область ретуши — поверх рамки клипа: её
                            тянут прямо в кадре, а не ползунками. */}
                        {shownDelogos(shownClip, animFocus).map((effect) => (
                          <ComposeDelogoBox
                            key={effect.id}
                            clip={shownClip}
                            effect={effect}
                          />
                        ))}
                      </>
                    )
                  })()
                )}
                {!player.playing &&
                  [
                    ...(passiveLiveText ? [{ clip: passiveLiveText, passive: true, hideInk: false }] : []),
                    ...(liveText ? [{ clip: liveText, passive: false, hideInk: renderedForLiveId !== liveText.id }] : []),
                  ].map((item) => (
                    <ComposeTextOverlay
                      key={item.clip.id}
                      clip={shownAt(item.clip, playhead)}
                      grid={grid}
                      passive={item.passive}
                      hideInk={item.hideInk}
                    />
                  ))}
              </div>
            )}
            </div>
          </div>

          <MasterMeter
            master={masterVolume}
            onMaster={setMasterVolume}
            active={player.playing}
            width={meterWidth}
            onWidth={(value) => {
              setMeterWidth(value)
              localStorage.setItem('sgh.composeMeter', String(value))
            }}
          />
        </div>

        {/* Таймлайн. Верхний край тянут мышью — так человек сам решает,
            сколько дорожек видно разом. */}
        <div
          className="relative shrink-0 border-t border-line-soft bg-surface"
          style={{ height: shownTimeline }}
        >
          <div
            onMouseDown={resizeTimeline}
            onDoubleClick={() => {
              setTimelineHeight(TIMELINE_DEFAULT)
              localStorage.removeItem(TIMELINE_HEIGHT_KEY)
            }}
            title="Потяните, чтобы сделать таймлайн выше или ниже. Двойное нажатие — обычная высота"
            className="absolute inset-x-0 -top-1 z-30 h-2 cursor-ns-resize hover:bg-accent/30"
          />
          <ComposeTimeline
            adding={adding !== null}
            recording={recording}
            onRecord={toggleRecording}
            onRecordFolder={() => setFolderAsk({ then: false })}
            recordFolder={recordFolder}
            player={player}
            onDropFile={(path, at, trackId, from) => void dropFile(path, at, trackId, from)}
          />
        </div>
      </div>

      {/* Правая панель */}
      {/* Описания настроек в колонке — при наведении, как и в панелях
          обработки: текстом под каждой галочкой они занимали место. */}
      <QuietHints>
      <SideColumn side="right" min={260} max={340} className="flex shrink-0 flex-col border-l border-line-soft bg-surface">
        {/* «Настройки / Инструменты» — когда ничего не выбрано: инструменты
            (субтитры, поиск по речи) про весь монтаж, а не про клип. */}
        {wholeMontage && <ColumnTabs value={columnTab} onChange={setColumnTab} />}
        <div className="side-scroll min-h-0 flex-1 space-y-6 overflow-y-auto overflow-x-hidden py-4">
          {/* Пока выделена надпись, здесь её настройки, а не кадра: так их
              не надо искать, и экран просмотра остаётся открытым — цвет и
              тень подбирают, глядя на кадр. */}
          {textClip ? (
            <ComposeTextPanel clip={textClip} />
          ) : fillClip ? (
            <ComposeFillPanel clip={fillClip} />
          ) : mediaClip ? (
            <ComposeClipPanel clip={mediaClip} />
          ) : trackFx ? (
            <ComposeTrackFxPanel trackId={trackFx} />
          ) : columnTab === 'tools' ? (
            <>
              {/* Речь и текст в кадре — инструменты про весь монтаж: субтитры, перекрытия и поиск. */}
              <ComposeSpeech directory={outputDir ?? defaultOut} name={outputName.trim() || DEFAULT_NAME} />
              <ComposeOcr directory={outputDir ?? defaultOut} name={outputName.trim() || DEFAULT_NAME} />
            </>
          ) : (
          <>
          {/* Кадр проекта. Без заголовка и без лишних чисел: что выбрано,
              видно по самим кнопкам, а форму кадра показывает рамка в окне
              просмотра. Раздел «Клип» тоже убран — имя файла, громкость и
              затухания живут на самом таймлайне. */}
          {/* Качество и форма — одним разделом: друг без друга они кадр не
              задают, а порознь занимали вдвое больше места. Подсказок у
              кнопок нет — подписи и так понятны. */}
          <Section
            title="Кадр"
            id="compose.frame"
            summary={
              custom
                ? `${width}×${height}`
                : `${quality}p · ${turned ? shape.split(':').reverse().join(':') : shape}`
            }
            action={
              <div className="flex items-center gap-1.5">
              {!custom && (
                // Поворот не объясняем словами: подписи форм сами
                // переворачиваются, и сразу видно, что получится.
                <button
                  type="button"
                  disabled={shape === '1:1'}
                  onClick={() => setTurned(!turned)}
                  title="Повернуть кадр: из 16:9 получится 9:16"
                  className={`flex h-[22px] w-[22px] items-center justify-center rounded-md transition-colors disabled:opacity-35 ${
                    turned ? 'bg-accent/20 text-accent-soft' : 'text-ink-faint hover:bg-surface-3'
                  }`}
                >
                  <RotateCw size={12} />
                </button>
              )}
              {/* Частота кадров — тоже свойство кадра: по ней собираются и
                  просмотр, и готовый файл, к её сетке прилипают игла и клипы. */}
              <FpsField value={fps} onChange={setFps} />
              </div>
            }
          >
            <Segmented
              columns={4}
              value={custom ? 'custom' : String(quality)}
              onChange={(value) => {
                if (value === 'custom') useCustom(true)
                else setQuality(Number(value))
              }}
              options={[
                ...FRAME_QUALITY.map((value) => ({ value: String(value), label: `${value}p` })),
                { value: 'custom', label: 'Свой' },
              ]}
            />
            {custom ? (
              <div className="flex h-[38px] items-center gap-1.5">
                <SizeField
                  axis="X"
                  title="Ширина кадра в пикселях"
                  value={width}
                  limit={7680}
                  onDone={(next) => setCustomSize(next, height)}
                />
                <span className="shrink-0 text-[12px] text-ink-faint">×</span>
                <SizeField
                  axis="Y"
                  title="Высота кадра в пикселях"
                  value={height}
                  limit={4320}
                  onDone={(next) => setCustomSize(width, next)}
                />
              </div>
            ) : (
              <Segmented
                columns={4}
                value={shape}
                onChange={setShape}
                options={FRAME_SHAPES.map((item) => ({
                  value: item.value,
                  label: turned ? item.label.split(':').reverse().join(':') : item.label,
                }))}
              />
            )}
          </Section>

          {/* Сборка — тут же, когда ничего не выбрано: колонка пустовала ровно
              тогда, когда пора собирать, а отдельное окно было лишним шагом.
              Выравнивание громкости — про весь монтаж, оно тоже здесь. */}
          <ComposeRenderPanel
            value={render}
            onChange={updateRender}
            loudnorm={loudnorm}
            onLoudnorm={setLoudnorm}
          />
          </>
          )}

        </div>

        {/* Всё про готовый файл собрано в одном месте, над кнопкой сборки:
            чем кодировать, как назвать и куда положить. Раньше это лежало
            вперемешку с настройками кадра и читалось как чужое. */}
        <div className="space-y-2 border-t border-line-soft bg-surface px-4 py-3">
          {/* Добавить эффект, обрезку, маску — неброско, над сборкой: большая
              кнопка наверху колонки забирала на себя всё внимание. */}
          {mediaClip && !textClip && !fillClip && <ClipAddBar clip={mediaClip} />}
          {/* Имя и папка в одно поле: папка слева, имя файла и расширение справа */}
          {(() => {
            const targetDir = outputDir ?? defaultOut
            return (
              <div className="field flex items-center p-0 overflow-hidden focus-within:border-accent hover:border-line">
                <button
                  type="button"
                  onClick={() => setPickingFolder(true)}
                  title={`Куда сохранить: ${targetDir ?? 'папка по умолчанию'}. Нажмите, чтобы выбрать другую`}
                  className="flex max-w-[50%] shrink-0 items-center gap-1.5 px-2.5 py-1.5 text-ink-dim hover:bg-surface-3 hover:text-ink transition-colors"
                >
                  <FolderOpen size={14} className="shrink-0 text-accent-soft" />
                  <span className="truncate text-[11.5px]">
                    {shortDirName(targetDir)}
                  </span>
                </button>
                <span className="h-4 w-px bg-line-soft shrink-0" />
                <input
                  className="min-w-0 flex-1 bg-transparent px-2.5 py-1.5 text-[12.5px] text-ink outline-none"
                  value={outputName}
                  onChange={(event) => setOutputName(event.target.value)}
                  placeholder={DEFAULT_NAME}
                  title={`Имя готового файла. Пустое — «${DEFAULT_NAME}»`}
                />
                <span className="pr-2.5 select-none font-mono text-[11px] text-ink-faint">
                  .{render.container}
                </span>
              </div>
            )
          })()}
          <div className="flex items-stretch gap-2">
          {/* Работа запоминается сама, но только последняя: чтобы вести
              несколько, их сохраняют под именами. */}
          <Button
            className="w-[42px] shrink-0 px-0"
            title="Мои проекты: сохранить нынешний или открыть прежний"
            onClick={() => setProjectsOpen(true)}
          >
            <Save size={15} />
          </Button>
          <Button
            tone="primary"
            className="min-w-0 flex-1 py-2.5"
            disabled={busy || !clips}
            onClick={() => void build()}
            title="Собрать готовое видео — от метки I до метки O, а без меток весь монтаж"
          >
            <Play size={15} />
            Рендер
          </Button>
          <div ref={clearBoxRef} className="relative flex shrink-0">
            <Button
              className={`w-[42px] px-0 ${clearConfirm ? 'border-danger/60 bg-danger/10 text-danger' : ''}`}
              title="Очистить таймлайн: убрать все клипы. Сохранённые проекты и сами файлы остаются"
              disabled={!clips}
              onClick={() => setClearConfirm((open) => !open)}
            >
              <Eraser size={15} />
            </Button>
            {clearConfirm && clips && (
              <div
                onMouseDown={(event) => event.stopPropagation()}
                className="absolute bottom-full right-0 z-40 mb-2 w-[204px] rounded-xl border border-line bg-surface-2 p-2.5 shadow-xl"
              >
                <div className="mb-2 text-[12px] font-medium text-ink">Очистить таймлайн?</div>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      clearAll()
                      setClearConfirm(false)
                    }}
                    className="flex-1 rounded-lg bg-danger/90 py-1.5 text-[12px] font-medium text-white transition-colors hover:bg-danger"
                  >
                    Да
                  </button>
                  <button
                    type="button"
                    onClick={() => setClearConfirm(false)}
                    className="flex-1 rounded-lg border border-line bg-surface-3/70 py-1.5 text-[12px] text-ink transition-colors hover:bg-surface-3"
                  >
                    Нет
                  </button>
                </div>
                <span className="pointer-events-none absolute -bottom-[6px] right-[15px] h-3 w-3 rotate-45 border-b border-r border-line bg-surface-2" />
              </div>
            )}
          </div>
        </div>
      </div>
      </SideColumn>
      </QuietHints>

      <ComposeProjects open={projectsOpen} onClose={() => setProjectsOpen(false)} />
      <ComposeMissing open={missingOpen} onClose={() => setMissingOpen(false)} />

      <ComposeFrameAsk
        question={frameQuestion}
        current={{ width, height, fps }}
        onSource={() => {
          if (frameQuestion) useCompose.getState().fitToSource(frameQuestion.width, frameQuestion.height)
          if (frameQuestion?.fps) setFps(frameQuestion.fps)
          setFrameQuestion(null)
          framePending.current = false
        }}
        onKeep={() => {
          setFrameQuestion(null)
          framePending.current = false
        }}
      />



      <ComposeRecordFolder
        open={folderAsk !== null}
        current={recordFolder}
        startAfter={folderAsk?.then ?? false}
        onClose={() => setFolderAsk(null)}
        onChoose={(folder) => {
          const then = folderAsk?.then
          useCompose.getState().setRecordFolder(folder)
          setFolderAsk(null)
          if (then) recordingRef.current.start()
        }}
      />

      <FolderPicker
        open={pickingFolder}
        onClose={() => setPickingFolder(false)}
        title="Куда сохранить готовое видео"
        onPick={(path) => {
          setOutputDir(path)
          localStorage.setItem('sgh.composeOut', path)
        }}
      />
    </div>
  )
}

/** Частота кадров: «FPS: 60» и список одних чисел. */
function FpsField({ value, onChange }: { value: number; onChange: (fps: number) => void }) {
  const picked = FRAME_RATES.find((item) => Math.abs(item.value - value) < 1e-3)
  return (
    <Dropdown
      value={picked ? String(picked.value) : ''}
      align="right"
      options={FRAME_RATES.map((item) => ({ value: String(item.value), label: item.label }))}
      onChange={(next) => onChange(Number(next))}
      className="flex items-center gap-1 rounded-md border border-line-soft bg-surface-2 px-1.5 py-0.5 text-[11px] text-ink-dim hover:text-ink"
    >
      <span className="text-ink-faint">FPS:</span>
      <span className="font-mono tabular-nums text-ink">{fpsLabel(value)}</span>
      <ChevronDown size={12} className="text-ink-faint" />
    </Dropdown>
  )
}
