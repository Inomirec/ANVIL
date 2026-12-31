import { Fragment, useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import {
  ChevronDown,
  ChevronsDownUp,
  ChevronsUpDown,
  FlagTriangleLeft,
  FlagTriangleRight,
  Loader2,
  Magnet,
  Mic,
  PaintBucket,
  Pause,
  Pencil,
  Play as PlayIcon,
  Plus,
  Redo2,
  Repeat,
  Scan,
  Scissors,
  SkipBack,
  Square,
  Trash2,
  Type,
  Undo2,
  Wand2,
  X,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import { VolumeControl } from './VolumeControl'
import { PEAKS_PER_SECOND, type VoiceRecording } from '../hooks/useVoiceRecorder'
import { magnetOn, setMagnet, useMagnet } from '../lib/magnet'
import { plural, timecode } from '../lib/format'
import { fadeLine } from '../lib/fades'
import { frameCode } from '../lib/scenes'
import { groupOf } from '../composeAnim'
import { KeyBar } from './ComposeAnimUi'
import {
  clipEdges,
  type ComposeClip,
  type ComposeTrack,
  magnets,
  minClipSeconds,
  MAX_SCALE,
  MAX_SPEED,
  MIN_SPEED,
  shareToVolume,
  snap,
  snapFrame,
  speedOf,
  type TimelineMarker,
  trackAudible,
  trackColor,
  useCompose,
  WAVE_GAIN_DB_MAX,
  WAVE_GAIN_DB_MIN,
  WAVE_GAIN_DB_STEP,
  withGroups,
} from '../composeStore'
import { useStore } from '../store'
import { IconButton } from './ui'
import {
  clipsInside,
  copied,
  crossfadeAt,
  crossfades,
  DIVIDER,
  DRAG_START,
  editPoints,
  FOLLOW_EDGE,
  FOLLOW_MAX,
  GRIP_PIXELS,
  heightOf,
  MARKER_LANE_HEIGHT,
  PLAYHEAD_SNAP,
  rowAtOffset,
  RULER_HEIGHT,
  SNAP_PIXELS,
  TAIL_SECONDS,
  TOOL,
  TOOL_GAP,
} from './ComposeTimelineShared'
import { TrackHeads } from './ComposeTrackHeads'
import { ClipMenu, FadeMenuFor, TrackMenu } from './ComposeTimelineMenus'
import { MarkerLane, POINT_MARKER_COLOR, RANGE_MARKER_COLOR, Ruler } from './ComposeRuler'
import { type ClipActions, ClipSlot, WaveShape } from './ComposeClipBox'

type Drag =
  | {
      kind: 'move'
      ids: string[]
      grab: number
      row: number
      /** Где нажали — чтобы отличить нажатие от перетаскивания. */
      fromX: number
      fromY: number
      clickAt: number
      started: boolean
      /** Появилась призрачная дорожка сверху (видео) или снизу (звук). */
      ghostTop?: boolean
      ghostBottom?: boolean
    }
  | { kind: 'level'; id: string; top: number; height: number }
  | {
      kind: 'edge'
      id: string
      side: 'left' | 'right'
      clip: ComposeClip
      /** С Ctrl край меняет скорость, а не обрезает. */
      stretch?: boolean
    }
  | { kind: 'fade'; id: string; side: 'in' | 'out'; clip: ComposeClip }
  | {
      kind: 'playhead'
      fromX?: number
      clientX?: number
      clientY?: number
      shift?: boolean
      ctrl?: boolean
      started?: boolean
      ruler?: boolean
    }
  | {
      kind: 'marker'
      id: string
      part: 'point' | 'start' | 'end'
      fromX: number
      started: boolean
      anchorAt: number
      anchorEnd?: number
    }
  | { kind: 'marquee'; fromAt: number; fromY: number }
  /**
   * Нажали по пустому месту и ещё не понятно, чего хотят: короткое нажатие
   * ставит иглу, нажатие с протяжкой обводит клипы рамкой. Решаем по тому,
   * сдвинулась мышь или нет.
   */
  | { kind: 'pending'; fromAt: number; fromX: number; fromY: number }
  | null

/**
 * Таймлайн монтажа: дорожки с клипами, игла, метки отрезка, зум.
 *
 * Привычки из монтажных программ: прилипание к соседям и к игле, зум колесом,
 * выделение рамкой, затухания за уголок клипа, клавиши S (разрезать), I и O
 * (метки отрезка). Клипы не лежат друг на друге: когда один переносят на
 * занятое место, соседи расступаются.
 */
export function ComposeTimeline({
  onDropFile,
  adding,
  recording,
  onRecord,
  onRecordFolder,
  recordFolder,
  player,
}: {
  /** Запись голоса с микрофона: кнопка стоит на панели таймлайна. */
  recording: VoiceRecording
  /** Начать или остановить запись (при первой — спросить папку). */
  onRecord: () => void
  /** Сменить папку записей проекта. */
  onRecordFolder: () => void
  recordFolder: string
  /** Файл притащили из медиатеки: путь, секунда, дорожка и место броска. */
  onDropFile: (
    path: string,
    at: number,
    trackId: string,
    from: { x: number; y: number },
  ) => void
  /** Файл сейчас читается — показываем, что программа занята, а не висит. */
  adding: boolean
  /** Управление просмотром: кнопки стоят здесь, рядом с остальными. */
  player: {
    playing: boolean
    preparing: boolean
    loop: boolean
    setLoop: (value: boolean) => void
    volume: number
    setVolume: (value: number) => void
    start: (fromAt?: number) => void
    restart: () => void
    pause: () => void
    stop: () => void
  }
}) {
  const tracks = useCompose((state) => state.tracks)
  // Иглу таймлайн целиком не читает: она движется 25 раз в секунду во время
  // просмотра, и каждый шаг перерисовывал бы все дорожки со всеми клипами.
  // Иглы и время рисуют свои маленькие части (`PlayheadLine`, `PlayheadTime`),
  // а обработчики берут иглу из хранилища в момент события.
  const cue = useCompose((state) => state.cue)
  const selected = useCompose((state) => state.selected)
  const undoDepth = useCompose((state) => state.undoDepth)
  const redoDepth = useCompose((state) => state.redoDepth)
  const scale = useCompose((state) => state.scale)
  const fps = useCompose((state) => state.fps) || 30
  const toast = useStore((state) => state.toast)
  const renderIn = useCompose((state) => state.renderIn)
  const renderOut = useCompose((state) => state.renderOut)
  const setPlayhead = useCompose((state) => state.setPlayhead)
  const setScale = useCompose((state) => state.setScale)
  const select = useCompose((state) => state.select)
  const splitAtPlayhead = useCompose((state) => state.splitAtPlayhead)
  const removeClips = useCompose((state) => state.removeClips)
  const addColor = useCompose((state) => state.addColor)
  const addText = useCompose((state) => state.addText)
  const addEffectLayer = useCompose((state) => state.addEffectLayer)
  const addTrack = useCompose((state) => state.addTrack)
  const removeTrack = useCompose((state) => state.removeTrack)
  const removeTracks = useCompose((state) => state.removeTracks)
  const moveTrack = useCompose((state) => state.moveTrack)
  const renameTrack = useCompose((state) => state.renameTrack)
  const setTrackLevel = useCompose((state) => state.setTrackLevel)
  const updateClip = useCompose((state) => state.updateClip)
  const markIn = useCompose((state) => state.markIn)
  const markOut = useCompose((state) => state.markOut)
  const clearMarks = useCompose((state) => state.clearMarks)
  const markers = useCompose((state) => state.markers)
  const addPointMarker = useCompose((state) => state.addPointMarker)
  const addRangeMarker = useCompose((state) => state.addRangeMarker)
  const updateMarker = useCompose((state) => state.updateMarker)
  const removeMarker = useCompose((state) => state.removeMarker)
  const groupClips = useCompose((state) => state.groupClips)
  const ungroupClips = useCompose((state) => state.ungroupClips)
  const magnet = useMagnet()
  // Громкость до выключения звука значком — к ней и возвращаемся.
  const heardBefore = useRef(0.8)

  // Сжатые дорожки и ширина колонки с названиями — про то, как человеку
  // удобно смотреть, а не про сам монтаж: в файл проекта это не идёт, но
  // между запусками помнится.
  const compact = useCompose((state) => state.compact)
  const setCompact = useCompose((state) => state.setCompact)
  const headWidth = useCompose((state) => state.headWidth)
  const setHeadWidth = useCompose((state) => state.setHeadWidth)
  const heightFor = (track: ComposeTrack) => heightOf(track, compact)
  const waveGainDb = useCompose((state) => state.waveGainDb)

  const [dropAt, setDropAt] = useState<number | null>(null)
  const [activeTrackId, setActiveTrackId] = useState<string | null>(null)
  const [selectedTracks, setSelectedTracks] = useState<string[]>([])
  const selectedTracksRef = useRef<string[]>([])
  selectedTracksRef.current = selectedTracks
  const lastTrackAnchorRef = useRef<string | null>(null)
  const [menu, setMenu] = useState<{ x: number; y: number; id: string } | null>(null)
  // Выбор формы затухания: у одного клипа или у перехода между двумя.
  const [fadeMenu, setFadeMenu] = useState<
    | { x: number; y: number; id: string; side: 'in' | 'out' }
    | { x: number; y: number; lower: string; upper: string }
    | null
  >(null)
  // Меню дорожки: правая кнопка по пустому месту. Отдельной кнопки у дорожки
  // нет — она заняла бы место у самого начала таймлайна, где лежат клипы.
  // Меню дорожки бывает двух видов: по полотну — что положить в это место,
  // по колонке с названием — что сделать с самой дорожкой.
  /** Что копировали последним — ключи или клипы: от этого зависит Ctrl+V. */
  const [trackMenu, setTrackMenu] = useState<{
    x: number
    y: number
    id: string
    where: 'lane' | 'head' | 'empty'
    at: number
  } | null>(null)
  const [marquee, setMarquee] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null)
  const [snapGuide, setSnapGuide] = useState<{ at: number; fromRow: number; toRow: number } | null>(null)
  const [selectedMarkerId, setSelectedMarkerId] = useState<string | null>(null)
  const [editingMarkerId, setEditingMarkerId] = useState<string | null>(null)
  const [markerMenu, setMarkerMenu] = useState<{ id: string; x: number; y: number } | null>(null)
  const [addMenuOpen, setAddMenuOpen] = useState(false)
  const addMenuRef = useRef<HTMLDivElement>(null)
  const selectedKeys = useCompose((state) => state.selectedKeys)
  const selectedMarkerRef = useRef<string | null>(null)
  selectedMarkerRef.current = selectedMarkerId

  useEffect(() => {
    if (selected.length > 0 || selectedKeys !== null) {
      setSelectedMarkerId(null)
      setSelectedTracks([])
    }
  }, [selected, selectedKeys])

  useEffect(() => {
    if (selectedMarkerId) setSelectedTracks([])
  }, [selectedMarkerId])

  useEffect(() => {
    setSelectedTracks((was) => {
      if (!was.length) return was
      const live = new Set(tracks.map((track) => track.id))
      const next = was.filter((id) => live.has(id))
      return next.length === was.length ? was : next
    })
  }, [tracks])

  const startTrackSweep = useCallback(
    (startY: number) => {
      const boxEl = vscroll.current
      if (!boxEl) return
      select([])
      useCompose.getState().selectKeys(null)
      setSelectedMarkerId(null)
      setEditingMarkerId(null)
      setSelectedTracks([])
      const scrollBox = boxEl.getBoundingClientRect()
      const startContentY = startY - scrollBox.top + boxEl.scrollTop
      let lastClientY = startY
      let moved = false
      let scrollTimer: ReturnType<typeof setInterval> | null = null

      const pick = () => {
        const curBox = boxEl.getBoundingClientRect()
        const curContentY = lastClientY - curBox.top + boxEl.scrollTop
        const yMin = Math.min(startContentY, curContentY)
        const yMax = Math.max(startContentY, curContentY)
        const state = useCompose.getState()
        const picked: string[] = []
        let top = 0
        for (const track of state.tracks) {
          const bottom = top + heightOf(track, state.compact)
          if (bottom > yMin + 2 && top < yMax - 2) picked.push(track.id)
          top = bottom
        }
        setSelectedTracks(picked)
      }

      const stopScroll = () => {
        if (scrollTimer) clearInterval(scrollTimer)
        scrollTimer = null
      }

      const onMove = (event: MouseEvent) => {
        lastClientY = event.clientY
        if (!moved && Math.abs(event.clientY - startY) < 4) return
        moved = true
        pick()
        const curBox = boxEl.getBoundingClientRect()
        const needsScroll = event.clientY > curBox.bottom - 24 || event.clientY < curBox.top + 24
        if (needsScroll && !scrollTimer) {
          scrollTimer = setInterval(() => {
            const rect = boxEl.getBoundingClientRect()
            if (lastClientY > rect.bottom - 24) {
              boxEl.scrollTop += Math.min(24, Math.max(4, (lastClientY - (rect.bottom - 24)) * 0.4))
              pick()
            } else if (lastClientY < rect.top + 24) {
              boxEl.scrollTop -= Math.min(24, Math.max(4, (rect.top + 24 - lastClientY) * 0.4))
              pick()
            }
          }, 25)
        } else if (!needsScroll) {
          stopScroll()
        }
      }

      const onUp = () => {
        stopScroll()
        window.removeEventListener('mousemove', onMove)
        window.removeEventListener('mouseup', onUp)
      }

      window.addEventListener('mousemove', onMove)
      window.addEventListener('mouseup', onUp)
    },
    [select],
  )

  const handleTrackHeadSelect = useCallback(
    (id: string, event?: React.MouseEvent) => {
      setActiveTrackId(id)
      if (event && (event.ctrlKey || event.metaKey)) {
        select([])
        useCompose.getState().selectKeys(null)
        setSelectedMarkerId(null)
        lastTrackAnchorRef.current = id
        setSelectedTracks((was) =>
          was.includes(id) ? was.filter((item) => item !== id) : [...was, id],
        )
        return
      }
      if (event?.shiftKey) {
        select([])
        useCompose.getState().selectKeys(null)
        setSelectedMarkerId(null)
        const list = useCompose.getState().tracks
        const anchorId = lastTrackAnchorRef.current ?? activeTrackId ?? id
        const from = list.findIndex((track) => track.id === anchorId)
        const to = list.findIndex((track) => track.id === id)
        if (from >= 0 && to >= 0) {
          const lo = Math.min(from, to)
          const hi = Math.max(from, to)
          setSelectedTracks(list.slice(lo, hi + 1).map((track) => track.id))
        } else {
          setSelectedTracks([id])
        }
        return
      }
      lastTrackAnchorRef.current = id
      setSelectedTracks([])
    },
    [activeTrackId, select],
  )

  useEffect(() => {
    if (!addMenuOpen) return
    const onDown = (event: MouseEvent) => {
      if (addMenuRef.current?.contains(event.target as Node)) return
      setAddMenuOpen(false)
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setAddMenuOpen(false)
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [addMenuOpen])
  const canvas = useRef<HTMLDivElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  // Видимая часть полотна в секундах (а не в пикселях, иначе при быстром зуме
  // отложенный scroll со старым scrollLeft сбивает окно на тысячи пикселей).
  // Рисуем только клипы около неё: с полутысячей субтитров на дорожке
  // перерисовка всех клипов тормозила и при прокрутке, и при просмотре.
  const [view, setView] = useState({ from: 0, to: 200, width: 4000 })
  const prevScaleRef = useRef(scale)
  /** Куда поставить прокрутку, когда масштаб сменится: готовый отступ слева. */
  const pendingScroll = useRef<{ left: number } | null>(null)
  const lastScrollLeft = useRef(-1)
  const syncViewRaf = useRef<number | null>(null)
  const syncView = useCallback(() => {
    if (syncViewRaf.current !== null) return
    syncViewRaf.current = requestAnimationFrame(() => {
      syncViewRaf.current = null
      const element = scroller.current
      if (!element || pendingScroll.current) return
      const left = element.scrollLeft
      const width = element.clientWidth || 4000
      const s = Math.max(useCompose.getState().scale, 0.05)
      const from = left / s
      const to = (left + width) / s
      const spanSec = Math.max(to - from, 1e-3)
      setView((was) =>
        Math.abs(was.from - from) < spanSec / 4 &&
        Math.abs(was.to - to) < spanSec / 4 &&
        was.width === width
          ? was
          : { from, to, width },
      )
    })
  }, [])
  useEffect(() => {
    return () => {
      if (syncViewRaf.current !== null) cancelAnimationFrame(syncViewRaf.current)
    }
  }, [])
  useEffect(() => {
    syncView()
    window.addEventListener('resize', syncView)
    const element = scroller.current
    const observer = element ? new ResizeObserver(syncView) : null
    if (element && observer) observer.observe(element)
    return () => {
      window.removeEventListener('resize', syncView)
      observer?.disconnect()
    }
  }, [syncView])
  const vscroll = useRef<HTMLDivElement>(null)
  // Полоса прокрутки вбок — своя, у самого низа таймлайна. У полотна она
  // стояла сразу под последней дорожкой, и с каждой новой дорожкой уезжала
  // вниз, а под ней оставалась пустота.
  const hbar = useRef<HTMLDivElement>(null)
  // Линейка — своей строкой над дорожками: дорожки листаются вниз, а она
  // остаётся на месте. Вбок едет вместе с полотном.
  const rulerBox = useRef<HTMLDivElement>(null)
  // Ширина вертикальной полосы прокрутки: на неё нижняя полоса короче, иначе
  // их длины расходятся и прокрутка не доходит до конца.
  const [gutter, setGutter] = useState(0)
  useEffect(() => {
    const element = vscroll.current
    if (!element) return
    const measure = () => setGutter(element.offsetWidth - element.clientWidth)
    measure()
    const observer = new ResizeObserver(measure)
    observer.observe(element)
    return () => observer.disconnect()
  }, [])
  const drag = useRef<Drag>(null)

  const duration = tracks.reduce(
    (longest, track) =>
      track.clips.reduce((value, clip) => Math.max(value, clip.start + clip.duration), longest),
    0,
  )
  const farPlayhead = useCompose((state) =>
    state.playhead > duration ? Math.ceil(state.playhead / 5) * 5 : 0,
  )
  const farMarker = markers.reduce((farthest, item) => Math.max(farthest, item.end ?? item.at), 0)
  const span = Math.max(
    duration + TAIL_SECONDS,
    farPlayhead > 0 ? farPlayhead + TAIL_SECONDS : 0,
    farMarker > duration ? farMarker + TAIL_SECONDS : 0,
    cue !== null && cue > duration ? cue + TAIL_SECONDS : 0,
    20,
  )
  const width = span * scale
  const safeScale = Math.max(scale, 0.05)
  const screenSec = view.width / safeScale
  const activeFrom = pendingScroll.current ? pendingScroll.current.left / safeScale : view.from
  const activeTo = pendingScroll.current ? (pendingScroll.current.left + view.width) / safeScale : view.to
  const visFrom = Math.min(view.from, activeFrom) - screenSec
  const visTo = Math.max(view.to, activeTo) + screenSec
  // Для холстов волны и кадров держим компактное окно строго вокруг видимой
  // области (~1.9 экрана), иначе при резком зуме холст раздувался за предел GPU и пропадал.
  const drawWinFrom = activeFrom - screenSec * 0.45
  const drawWinTo = activeTo + screenSec * 0.45
  // Длина отрезка между флажками; второй край без флажка — начало или конец
  // монтажа, как и на линейке.
  const marked = renderIn !== null || renderOut !== null
  const markedSpan = Math.max(0, (renderOut ?? duration) - (renderIn ?? 0))

  /** Секунда под курсором.
   *
   * Прокрутку отдельно прибавлять не нужно: у прокрученного полотна левый
   * край и так уезжает влево, и разница до курсора уже посчитана правильно.
   */
  const secondsAt = useCallback(
    (clientX: number) => {
      const box = canvas.current?.getBoundingClientRect()
      if (!box) return 0
      return Math.max(0, (clientX - box.left) / scale)
    },
    [scale],
  )

  /** Номер дорожки под курсором. У каждой дорожки своя высота — складываем. */
  const rowAt = useCallback(
    (clientY: number) => {
      const box = canvas.current?.getBoundingClientRect()
      if (!box) return 0
      const state = useCompose.getState()
      return rowAtOffset(state.tracks, state.compact, clientY - box.top)
    },
    [],
  )

  /**
   * Файл, перетащенный из проводника прямо на таймлайн.
   *
   * Путь к нему знает только окно программы, поэтому он приходит отдельным
   * событием, а не вместе с броском. Точка броска у события своя — по ней и
   * находим дорожку со временем; если бросили мимо дорожек, кладём на первую
   * подходящую в конец монтажа, чтобы файл не пропал без следа.
   */
  useEffect(() => {
    const onExternal = (event: Event) => {
      const detail = (event as CustomEvent<{ paths: string[]; at: { x: number; y: number } }>)
        .detail
      const path = detail?.paths?.[0]
      if (!path) return
      const state = useCompose.getState()
      const row = rowAt(detail.at.y)
      const track = row >= 0 && row < state.tracks.length ? state.tracks[row] : undefined
      const box = scroller.current?.getBoundingClientRect()
      const overTimeline =
        box !== undefined &&
        detail.at.x >= box.left &&
        detail.at.x <= box.right &&
        detail.at.y >= box.top &&
        detail.at.y <= box.bottom
      const at = overTimeline
        ? snapFrame(
            secondsAt(detail.at.x),
            magnets(state.tracks, [], state.playhead),
            (SNAP_PIXELS * 2) / state.scale,
            state.fps,
          )
        : state.tracks
            .flatMap((item) => item.clips)
            .reduce((end, clip) => Math.max(end, clip.start + clip.duration), 0)
      onDropFile(path, Math.max(0, at), track?.id ?? '', detail.at)
      if (detail.paths.length > 1) {
        toast(`Положен первый файл из ${detail.paths.length} — остальные перетащите по одному`, 'info')
      }
    }
    window.addEventListener('sgh:drop-compose', onExternal)
    return () => window.removeEventListener('sgh:drop-compose', onExternal)
  }, [onDropFile, rowAt, secondsAt, toast])

  // Обработчики висят на окне, поэтому берут всё нужное из хранилища сами:
  // иначе они запомнили бы снимок из прошлого рендера, и клип прыгал бы к
  // старым координатам. На этих граблях программа стояла уже дважды.
  useEffect(() => {
    // Тащат клип, край, иглу или рамку к краю видимой части — таймлайн
    // сам едет следом, пока мышь у края: иначе дальше экрана ничего не
    // унести, приходилось прокручивать или отдалять таймлайн.
    let last: MouseEvent | null = null
    let follow: ReturnType<typeof setInterval> | null = null
    const stopFollow = () => {
      if (follow) clearInterval(follow)
      follow = null
    }
    const push = (x: number) => {
      const box = scroller.current?.getBoundingClientRect()
      if (!box) return 0
      if (x < box.left + FOLLOW_EDGE) return x - (box.left + FOLLOW_EDGE)
      if (x > box.right - FOLLOW_EDGE) return x - (box.right - FOLLOW_EDGE)
      return 0
    }
    const following = () => {
      const current = drag.current
      if (!current || current.kind === 'pending' || current.kind === 'level') return false
      return current.kind !== 'move' || current.started
    }
    const step = () => {
      const element = scroller.current
      const away = last ? push(last.clientX) : 0
      if (!element || !last || !away || !following()) {
        stopFollow()
        return
      }
      // Чем дальше мышь за край, тем быстрее едет.
      const shift = Math.sign(away) * Math.min(FOLLOW_MAX, 3 + Math.abs(away) * 0.4)
      const before = element.scrollLeft
      element.scrollLeft = before + shift
      if (element.scrollLeft === before) return
      // Мышь стоит, а таймлайн под ней уехал — клип должен ехать вместе с ним.
      onMove(last)
    }

    const onMove = (event: MouseEvent) => {
      const current = drag.current
      if (!current) return
      last = event
      if (!follow && push(event.clientX) && following()) follow = setInterval(step, 16)
      const state = useCompose.getState()
      const at = secondsAt(event.clientX)

      if (current.kind === 'playhead') {
        if (current.fromX !== undefined && !current.started) {
          if (Math.abs(event.clientX - current.fromX) < DRAG_START) return
          current.started = true
        }
        // Лёгкое прилипание к краям клипов: метки I и O чаще всего ставят
        // ровно по границе куска, а попасть в неё на глаз невозможно.
        const snapped = snap(at, clipEdges(state.tracks), PLAYHEAD_SNAP / state.scale)
        state.setPlayhead(snapped, snapped !== at)
        return
      }

      if (current.kind === 'marker') {
        if (!current.started) {
          if (Math.abs(event.clientX - current.fromX) < DRAG_START) return
          current.started = true
          state.mark()
        }
        const snapped = Math.max(
          0,
          snapFrame(at, clipEdges(state.tracks), PLAYHEAD_SNAP / state.scale, state.fps),
        )
        const activeMarker = state.markers.find((item) => item.id === current.id)
        if (!activeMarker) return
        if (current.part === 'point') {
          state.updateMarker(current.id, { at: snapped })
        } else if (current.part === 'start') {
          const endVal = activeMarker.end ?? current.anchorEnd ?? current.anchorAt
          state.updateMarker(current.id, { at: Math.min(snapped, Math.max(0, endVal)) })
        } else {
          state.updateMarker(current.id, { end: Math.max(activeMarker.at, snapped) })
        }
        return
      }

      if (current.kind === 'pending') {
        const away =
          Math.abs(event.clientX - current.fromX) + Math.abs(event.clientY - current.fromY)
        if (away < DRAG_START) return
        const box = canvas.current?.getBoundingClientRect()
        drag.current = {
          kind: 'marquee',
          fromAt: current.fromAt,
          fromY: current.fromY - (box?.top ?? 0),
        }
        state.select([])
        return
      }

      if (current.kind === 'marquee') {
        const box = canvas.current?.getBoundingClientRect()
        if (!box) return
        setMarquee({
          x1: current.fromAt * state.scale,
          y1: current.fromY,
          x2: at * state.scale,
          y2: event.clientY - box.top,
        })
        return
      }

      if (current.kind === 'level') {
        // Линия уровня: у звука это громкость, у картинки — прозрачность.
        // У звука шкала в децибелах, поэтому высота переводится не напрямую:
        // наверху шкалы есть запас на усиление.
        const share = Math.min(1, Math.max(0, 1 - (event.clientY - current.top) / current.height))
        const clip = state.findClip(current.id)?.clip
        if (clip) {
          // Непрозрачность бывает с ключами — тогда правка ложится в ключ
          // под иглой, как и в колонке справа.
          if (clip.kind === 'audio') state.updateClip(current.id, { volume: shareToVolume(share) })
          else state.applyValues(current.id, { opacity: share })
        }
        return
      }

      if (current.kind === 'fade') {
        const clip = current.clip
        // Появление и уход вместе — не длиннее клипа.
        const limit = Math.max(
          0,
          clip.duration - (current.side === 'in' ? clip.fadeOut : clip.fadeIn),
        )
        const value =
          current.side === 'in' ? at - clip.start : clip.start + clip.duration - at
        state.updateClip(clip.id, {
          [current.side === 'in' ? 'fadeIn' : 'fadeOut']: Math.min(Math.max(value, 0), limit),
        })
        return
      }

      if (current.kind === 'move') {
        // Пока мышь не отошла на несколько пикселей, это ещё нажатие, а не
        // перетаскивание: дрогнувшая рука не должна сдвигать клип на кадр.
        if (!current.started) {
          const away =
            Math.abs(event.clientX - current.fromX) + Math.abs(event.clientY - current.fromY)
          if (away < DRAG_START) return
          current.started = true
        }
        // Курсор ушёл на другую дорожку — переносим туда же и клипы. Дорожку
        // запоминаем не по клипу, а отдельно: если переехать не удалось
        // (внизу звук, а тащим картинку), клип должен остаться на месте, и
        // повторять попытку на каждое движение мыши незачем.
        let row = rowAt(event.clientY)
        const grabbedTrack = state.tracks.find((track) =>
          track.clips.some((clip) => clip.id === current.ids[0]),
        )
        // Выше верхней дорожки — над ней встаёт призрачная видеодорожка, и клип
        // едет туда. Ниже нижней — под ней встаёт призрачная звуковая дорожка.
        if (row < 0 && !current.ghostTop) {
          if (grabbedTrack?.kind === 'video' && state.openGhostTrack('video')) {
            current.ghostTop = true
            // Все дорожки съехали на одну вниз — и та, где клип сейчас.
            current.row += 1
          }
        }
        if (row >= state.tracks.length && !current.ghostBottom) {
          if (grabbedTrack?.kind === 'audio' && state.openGhostTrack('audio')) {
            current.ghostBottom = true
            requestAnimationFrame(() => {
              if (vscroll.current) vscroll.current.scrollTop = vscroll.current.scrollHeight
            })
          }
        }
        const trackCount = useCompose.getState().tracks.length
        if (row < 0 && current.ghostTop) row = 0
        if (row >= trackCount && current.ghostBottom) row = trackCount - 1
        if (row !== current.row) {
          state.shiftTracks(current.ids, row - current.row)
          const after = useCompose.getState()
          const moved = after.tracks.findIndex((track) =>
            track.clips.some((clip) => clip.id === current.ids[0]),
          )
          if (moved >= 0) current.row = moved
        }

        // Куда встаёт взятый клип — считаем от места нажатия, а не копим
        // сдвиги по движению мыши: иначе погрешность прилипания и кадров
        // накапливалась бы. Липнут оба края каждого клипа пачки (и звука
        // ролика, который едет следом) — к ближайшей точке; соседи по пачке
        // в точки не входят, иначе клип лип бы к собственному звуку и стоял
        // на месте. Ни к чему не прилип — встаёт на кадр.
        const anchor = state.findClip(current.ids[0])?.clip
        if (!anchor) return
        const family = withGroups(state.tracks, current.ids)
        const clips = family
          .map((id) => state.findClip(id)?.clip)
          .filter((clip): clip is ComposeClip => Boolean(clip))
        const clipRow = new Map<string, number>()
        state.tracks.forEach((track, index) => {
          for (const item of track.clips) clipRow.set(item.id, index)
        })
        const targets: { at: number; row: number }[] = [
          { at: 0, row: -1 },
          { at: state.playhead, row: -1 },
        ]
        state.tracks.forEach((track, index) => {
          for (const item of track.clips) {
            if (family.includes(item.id)) continue
            targets.push({ at: item.start, row: index })
            targets.push({ at: item.start + item.duration, row: index })
          }
        })
        let shift = at - current.grab - anchor.start
        let best = SNAP_PIXELS / state.scale
        let pull: number | null = null
        let matched: { at: number; targetRow: number; clipRow: number } | null = null
        if (magnetOn()) {
          for (const clip of clips) {
            const rowOfClip = clipRow.get(clip.id) ?? current.row
            for (const edge of [clip.start, clip.start + clip.duration]) {
              for (const target of targets) {
                const gap = target.at - (edge + shift)
                if (Math.abs(gap) < best) {
                  best = Math.abs(gap)
                  pull = gap
                  matched = { at: target.at, targetRow: target.row, clipRow: rowOfClip }
                }
              }
            }
          }
        }
        if (pull !== null) shift += pull
        else {
          const rate = state.fps || 30
          shift = Math.round((anchor.start + shift) * rate) / rate - anchor.start
        }
        if (matched && matched.targetRow >= 0) {
          const fromRow = Math.min(matched.clipRow, matched.targetRow)
          const toRow = Math.max(matched.clipRow, matched.targetRow)
          setSnapGuide((was) =>
            was && was.at === matched!.at && was.fromRow === fromRow && was.toRow === toRow
              ? was
              : { at: matched!.at, fromRow, toRow },
          )
        } else {
          setSnapGuide((was) => (was ? null : was))
        }
        if (Math.abs(shift) > 1e-6) state.moveClips(current.ids, shift)
        return
      }

      const origin = current.clip
      const found = state.findClip(current.id)
      if (!found) return
      const edgeRow = state.tracks.findIndex((track) => track.id === found.track.id)
      const skipIds = withGroups(state.tracks, [current.id])
      const points = magnets(state.tracks, skipIds, state.playhead)
      const targets: { at: number; row: number }[] = [
        { at: 0, row: -1 },
        { at: state.playhead, row: -1 },
      ]
      state.tracks.forEach((track, index) => {
        for (const item of track.clips) {
          if (skipIds.includes(item.id)) {
            // Если у связанной дорожки (например, звука) другой конец,
            // позволяем краю прилипать к нему, чтобы легко срезать хвост.
            if (current.side === 'right' && !current.stretch && item.id !== current.id) {
              const itemEnd = item.start + item.duration
              const originEnd = origin.start + origin.duration
              if (Math.abs(itemEnd - originEnd) > 1e-3) {
                points.push(itemEnd)
                targets.push({ at: itemEnd, row: index })
              }
            }
            continue
          }
          targets.push({ at: item.start, row: index })
          targets.push({ at: item.start + item.duration, row: index })
        }
      })
      const nearby = SNAP_PIXELS / state.scale
      let edgeMatch: { at: number; row: number } | null = null
      // Края тоже встают на кадр, если не прилипли ни к чему.
      const place = (value: number, list: number[], within: number) => {
        if (magnetOn()) {
          let best = within
          for (const target of targets) {
            const gap = Math.abs(value - target.at)
            if (gap < best) {
              best = gap
              edgeMatch = target
            }
          }
        }
        return snapFrame(value, list, within, state.fps)
      }
      const updateEdgeGuide = (finalEdge: number) => {
        if (edgeMatch && edgeMatch.row >= 0 && edgeRow >= 0 && Math.abs(finalEdge - edgeMatch.at) < 1e-3) {
          const fromRow = Math.min(edgeRow, edgeMatch.row)
          const toRow = Math.max(edgeRow, edgeMatch.row)
          setSnapGuide((was) =>
            was && was.at === edgeMatch!.at && was.fromRow === fromRow && was.toRow === toRow
              ? was
              : { at: edgeMatch!.at, fromRow, toRow },
          )
        } else {
          setSnapGuide((was) => (was ? null : was))
        }
      }

      // Секунда таймлайна у ускоренного клипа — это несколько секунд файла:
      // всё, что про файл, умножаем на скорость, всё, что про таймлайн, — делим.
      const speed = speedOf(origin)

      if (current.stretch) {
        // Ctrl + край: отрезок файла тот же, меняется только, за сколько он
        // проиграется. Тянешь длиннее — медленнее, короче — быстрее. Второй
        // край стоит на месте.
        const span = origin.duration * speed
        const end0 = origin.start + origin.duration
        const wanted =
          current.side === 'right'
            ? place(at, points, nearby) - origin.start
            : end0 - place(at, points, nearby)
        const next = Math.min(MAX_SPEED, Math.max(MIN_SPEED, span / Math.max(wanted, 0.05)))
        // Круглую скорость ставим точно: ×1, ×2, ×0.5 ловятся на глаз.
        const nice = [0.25, 0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4].find(
          (value) => Math.abs(value - next) / value < 0.03,
        )
        const chosen = Math.round((nice ?? next) * 1000) / 1000
        const length = span / chosen
        const startPos = current.side === 'right' ? origin.start : Math.max(0, end0 - length)
        state.resizeClip(
          current.id,
          startPos,
          length,
          origin.sourceIn,
          chosen,
        )
        updateEdgeGuide(current.side === 'right' ? startPos + length : startPos)
        return
      }

      if (origin.reverse && origin.kind !== 'image') {
        // Задом наперёд края меняются ролями: левый край клипа — это конец
        // отрезка файла, правый — его начало. Поэтому правый край двигает
        // точку, с которой читаем файл, а левый — нет.
        const tail =
          ((origin.sourceDuration || Infinity) - (origin.sourceIn + origin.duration * speed)) / speed
        if (current.side === 'right') {
          let end = place(at, points, nearby)
          end = Math.max(end, origin.start + minClipSeconds(state.fps))
          end = Math.min(end, origin.start + origin.duration + origin.sourceIn / speed)
          const length = end - origin.start
          state.resizeClip(
            current.id,
            origin.start,
            length,
            origin.sourceIn + (origin.duration - length) * speed,
          )
          updateEdgeGuide(end)
        } else {
          let begin = place(at, points, nearby)
          begin = Math.min(begin, origin.start + origin.duration - minClipSeconds(state.fps))
          begin = Math.max(begin, origin.start - tail, 0)
          state.resizeClip(current.id, begin, origin.duration - (begin - origin.start), origin.sourceIn)
          updateEdgeGuide(begin)
        }
        return
      }

      if (current.side === 'right') {
        let end = place(at, points, nearby)
        // У ролика нельзя взять больше, чем в нём есть.
        if (origin.sourceDuration) {
          end = Math.min(end, origin.start + (origin.sourceDuration - origin.sourceIn) / speed)
        }
        state.resizeClip(current.id, origin.start, end - origin.start, origin.sourceIn)
        updateEdgeGuide(end)
      } else {
        let begin = place(at, points, nearby)
        begin = Math.min(begin, origin.start + origin.duration - minClipSeconds(state.fps))
        const shift = begin - origin.start
        // Тянем за левый край — у ролика вместе с началом уезжает и точка,
        // с которой он играет: иначе кусок «съезжал» бы по содержимому.
        // У картинки, надписи и заливки нет файла с началом — их тянут влево
        // сколько угодно; упираться в «начало файла» может только ролик.
        const sourceless =
          origin.kind === 'image' ||
          origin.kind === 'text' ||
          origin.kind === 'color' ||
          origin.kind === 'effect'
        const sourceIn = sourceless ? 0 : Math.max(0, origin.sourceIn + shift * speed)
        const limited = sourceless ? begin : origin.start + (sourceIn - origin.sourceIn) / speed
        const clampedStart = Math.max(0, limited)
        state.resizeClip(
          current.id,
          clampedStart,
          origin.duration - (limited - origin.start),
          sourceIn,
        )
        updateEdgeGuide(clampedStart)
      }
    }

    const onUp = () => {
      stopFollow()
      last = null
      const current = drag.current
      // Перетащили клип — смотрим, не сошлись ли где-то трое. Проверяем
      // только здесь: во время перетаскивания клип должен свободно проходить
      // и через чужие переходы.
      if (current?.kind === 'move') {
        const state = useCompose.getState()
        // Бросили на призрачную — она остаётся обычной, ушли с неё — исчезает.
        if (current.ghostTop || current.ghostBottom) state.closeGhostTracks()
        if (current.started) {
          state.settleOverlaps(current.ids)
        } else {
          // Нажали по клипу, не сдвинув, — игла встаёт туда, где нажали, как
          // и на пустом месте дорожки. Выделение клипа при этом остаётся.
          const snapped = snap(current.clickAt, clipEdges(state.tracks), PLAYHEAD_SNAP / state.scale)
          state.setPlayhead(snapped, snapped !== current.clickAt)
        }
      }
      if (current?.kind === 'marker' && !current.started) {
        const state = useCompose.getState()
        const marker = state.markers.find((item) => item.id === current.id)
        if (marker) {
          state.select([])
          state.selectKeys(null)
          setSelectedMarkerId(current.id)
          state.setPlayhead(current.part === 'end' ? (marker.end ?? marker.at) : marker.at, true)
        }
      }
      if (current?.kind === 'playhead' && current.fromX !== undefined && !current.started) {
        const state = useCompose.getState()
        if (current.ruler) {
          state.select([])
          state.selectKeys(null)
          setSelectedMarkerId(null)
          setEditingMarkerId(null)
        } else {
          const at = secondsAt(current.clientX!)
          const row = rowAt(current.clientY!)
          const track = state.tracks[row]
          if (track) {
            setActiveTrackId(track.id)
            const hits = track.clips.filter((clip) => at >= clip.start && at <= clip.start + clip.duration)
            const hit =
              hits.find((clip) => state.selected.includes(clip.id)) ??
              [...hits].sort((a, b) => b.start - a.start)[0]
            if (hit) {
              ;(document.activeElement as HTMLElement | null)?.blur?.()
              if (current.ctrl && state.selected.includes(hit.id)) {
                const family = withGroups(state.tracks, [hit.id])
                state.select(state.selected.filter((id) => !family.includes(id)))
              } else if (current.ctrl || current.shift) {
                state.select([...new Set([...state.selected, hit.id])])
              } else {
                state.select([hit.id])
              }
              state.selectKeys(null)
              setSelectedMarkerId(null)
            }
          }
        }
      }
      if (current?.kind === 'edge') {
        useCompose.getState().trimOverlaps(current.id)
      }
      if (current?.kind === 'pending') {
        // Мышь не сдвинулась — это было обычное нажатие: ставим иглу.
        const state = useCompose.getState()
        state.select([])
        state.selectKeys(null)
        setSelectedMarkerId(null)
        setEditingMarkerId(null)
        const snapped = snap(current.fromAt, clipEdges(state.tracks), PLAYHEAD_SNAP / state.scale)
        state.setPlayhead(snapped, snapped !== current.fromAt)
      }
      if (current?.kind === 'marquee') {
        const area = marquee
        if (area) {
          const state = useCompose.getState()
          const from = Math.min(area.x1, area.x2) / state.scale
          const to = Math.max(area.x1, area.x2) / state.scale
          const top = Math.min(area.y1, area.y2)
          const bottom = Math.max(area.y1, area.y2)
          state.select(clipsInside(state.tracks, from, to, top, bottom, state.compact))
        }
      }
      setMarquee(null)
      setSnapGuide(null)
      drag.current = null
    }

    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
    return () => {
      stopFollow()
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
    }
  }, [secondsAt, marquee, rowAt])

  // Клавиши как в монтажных программах.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const tag = (event.target as HTMLElement | null)?.tagName
      // Надпись в кадре правят прямо там, в редактируемом поле: пока в нём
      // печатают, пробел, Delete и буквы — это текст, а не команды таймлайна.
      const editable = (event.target as HTMLElement | null)?.isContentEditable
      if (tag === 'INPUT' || tag === 'TEXTAREA' || editable) return
      const key = event.key.toLowerCase()

      // Стрелки — на кадр, со Shift — к соседней склейке или краю клипа,
      // Home и End — к началу и концу монтажа. Так и ставят иглу на
      // последний кадр сцены: Shift+→ к склейке, затем ← на кадр назад.
      if (!event.ctrlKey && !event.metaKey && !event.altKey) {
        const state = useCompose.getState()
        const frame = 1 / (state.fps || 30)
        if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
          event.preventDefault()
          const forward = event.key === 'ArrowRight'
          if (!event.shiftKey) {
            const rate = state.fps || 30
            const nextFrame = forward
              ? (Math.floor(state.playhead * rate + 1e-4) + 1) / rate
              : Math.max(0, (Math.ceil(state.playhead * rate - 1e-4) - 1) / rate)
            state.setPlayhead(nextFrame)
            return
          }
          const points = editPoints(state.tracks, state.fps || 30)
          const here = state.playhead
          const next = forward
            ? points.find((at) => at > here + 1e-3)
            : [...points].reverse().find((at) => at < here - 1e-3)
          if (next !== undefined) state.setPlayhead(next, true)
          return
        }
        if (event.key === 'Home') {
          event.preventDefault()
          state.setPlayhead(0)
          return
        }
        if (event.key === 'End') {
          event.preventDefault()
          state.setPlayhead(state.duration(), true)
          return
        }
      }

      // Shift+↑/↓ или Ctrl+↑/↓ — вертикальный масштаб звуковой волны.
      if (
        (event.ctrlKey || event.metaKey || event.shiftKey) &&
        (event.key === 'ArrowUp' || event.key === 'ArrowDown')
      ) {
        event.preventDefault()
        const state = useCompose.getState()
        const next = Math.min(
          WAVE_GAIN_DB_MAX,
          Math.max(
            WAVE_GAIN_DB_MIN,
            state.waveGainDb + (event.key === 'ArrowUp' ? WAVE_GAIN_DB_STEP : -WAVE_GAIN_DB_STEP),
          ),
        )
        state.setWaveGainDb(next)
        const mult = Math.pow(10, next / 20)
        const label = mult >= 1 ? `×${Math.round(mult * 10) / 10}` : `${Math.round(mult * 100)}%`
        toast(`Масштаб волны: ${label}`, 'info', 'wave-floor')
        return
      }

      // Ctrl+Z и Ctrl+A — то же, что и везде. Без своей обработки Ctrl+A
      // выделял всю страницу, а отменять правку было нечем.
      if (event.ctrlKey || event.metaKey) {
        if ((key === 'z' || key === 'я') && event.shiftKey) {
          event.preventDefault()
          useCompose.getState().redo()
        } else if (key === 'z' || key === 'я') {
          event.preventDefault()
          useCompose.getState().undo()
        } else if (key === 'y' || key === 'н') {
          event.preventDefault()
          useCompose.getState().redo()
        } else if (key === 'a' || key === 'ф') {
          event.preventDefault()
          useCompose.getState().selectAll()
        } else if (key === 'c' || key === 'с') {
          // Выделен текст (например, ошибка в окне просмотра) — это обычное
          // копирование текста, клипы тут ни при чём. Прежде Ctrl+C
          // перехватывался всегда, и выделенную ошибку скопировать было нельзя.
          if (window.getSelection()?.toString()) return
          // Копируем сами клипы со всеми их настройками. Системный буфер
          // сюда не годится: в нём был бы текст, а не кусок монтажа.
          event.preventDefault()
          const state = useCompose.getState()
          // Выбраны ромбики ключей — копируем ключи, а не клипы.
          if (state.selectedKeys) {
            const taken = state.copyKeys()
            copied.kind = 'keys'
            if (taken) toast(`Скопировано ключей: ${taken}`, 'info')
            return
          }
          copied.kind = 'clips'
          const taken = state.copyClips(state.selected)
          if (taken) toast(`Скопировано: ${taken} ${plural(taken, ['клип', 'клипа', 'клипов'])}`, 'info')
        } else if (key === 'x' || key === 'ч') {
          // Вырезать: скопировать и убрать — ключи, если выбраны ромбики,
          // иначе клипы.
          event.preventDefault()
          const state = useCompose.getState()
          if (state.selectedKeys) {
            if (state.copyKeys()) {
              copied.kind = 'keys'
              state.deleteKeys()
            }
            return
          }
          if (state.selected.length && state.copyClips(state.selected)) {
            copied.kind = 'clips'
            state.removeClips(state.selected)
          }
        } else if (key === 'v' || key === 'м') {
          event.preventDefault()
          // Последними копировали ключи — вставляем их от иглы в настройку
          // с включёнными часиками.
          if (copied.kind === 'keys') {
            if (!useCompose.getState().pasteKeys()) {
              toast('Ключи вставляются в ту же настройку: включите её часики у выбранного клипа', 'info')
            }
            return
          }
          useCompose.getState().pasteClips()
        }
        return
      }
      if (event.altKey) return
      if (key === 's' || key === 'ы') {
        event.preventDefault()
        splitAtPlayhead()
      } else if (key === 'i' || key === 'ш') {
        event.preventDefault()
        markIn()
      } else if (key === 'o' || key === 'щ') {
        event.preventDefault()
        markOut()
      } else if (key === 'm' || key === 'ь') {
        event.preventDefault()
        const id = addPointMarker()
        if (id) {
          useCompose.getState().select([])
          useCompose.getState().selectKeys(null)
          setSelectedMarkerId(id)
          setEditingMarkerId(null)
        }
      } else if (key === 'r' || key === 'к') {
        event.preventDefault()
        const id = addRangeMarker()
        if (id) {
          useCompose.getState().select([])
          useCompose.getState().selectKeys(null)
          setSelectedMarkerId(id)
          setEditingMarkerId(null)
        }
      } else if (key === 'g' || key === 'п') {
        event.preventDefault()
        groupClips(useCompose.getState().selected)
      } else if (key === 'u' || key === 'г') {
        event.preventDefault()
        ungroupClips(useCompose.getState().selected)
      } else if (event.code === 'Backquote') {
        // «Ё» сжимает дорожки: когда их много, важнее видеть все разом, чем
        // разглядывать кадры на каждой.
        event.preventDefault()
        setCompact(!useCompose.getState().compact)
      } else if (event.key === ' ') {
        event.preventDefault()
        // Space — воспроизведение / пауза на месте;
        // Shift+Space — во время просмотра сразу продолжает воспроизведение с белой иглы.
        if (player.playing || player.preparing) {
          if (event.shiftKey) {
            followPlayhead.current = true
            player.restart()
          } else {
            player.pause()
          }
        } else {
          player.start()
        }
      } else if ((key === 'j' || key === 'о' || key === 'l' || key === 'д') && !event.shiftKey) {
        // J / L — перемотка на 5 секунд назад и вперёд, зажатая — дальше.
        // Просмотр в обратную сторону не играет (куски собираются со звуком
        // вперёд), поэтому оба — прыжком. Шёл просмотр — продолжается с
        // нового места без мигания паузой. Вперёд — не дальше конца монтажа.
        event.preventDefault()
        const was = player.playing || player.preparing
        const state = useCompose.getState()
        const end = Math.max(0, ...state.tracks.flatMap((track) => track.clips.map((clip) => clip.start + clip.duration)))
        const step = key === 'j' || key === 'о' ? -5 : 5
        const target = Math.min(end, Math.max(0, state.playhead + step))
        const hitEnd = step > 0 && target >= end - 0.05
        followPlayhead.current = true
        if (was && !hitEnd) {
          player.start(target)
        } else {
          if (was) player.pause()
          state.setPlayhead(target, step > 0 && Math.abs(target - end) < 1e-4)
        }
      } else if (key === 'k' || key === 'л') {
        // K — ключ под иглой у настройки с включёнными часиками (Shift+K —
        // убрать ключ под иглой). Часиков нет — K, как в монтажных
        // программах, запускает и ставит на паузу просмотр (Shift+K — заново с белой иглы).
        event.preventDefault()
        const state = useCompose.getState()
        const focus = state.animFocus
        const clip = state.tracks
          .flatMap((track) => track.clips)
          .find((item) => state.selected.includes(item.id) && focus && groupOf(item, focus))
        if (!clip || !focus) {
          if (player.playing || player.preparing) {
            if (event.shiftKey) {
              followPlayhead.current = true
              player.restart()
            } else {
              player.pause()
            }
          } else {
            player.start()
          }
          return
        }
        if (event.shiftKey) state.unkeyHere(clip.id, focus)
        else state.keyHere(clip.id, focus)
      } else if (event.key === 'Delete') {
        const state = useCompose.getState()
        // Выбраны ромбики — удаляются они, а не клипы.
        if (state.selectedKeys) {
          state.deleteKeys()
          return
        }
        const ids = state.selected
        if (ids.length) {
          removeClips(ids)
          return
        }
        const markerId = selectedMarkerRef.current
        if (markerId && state.markers.some((item) => item.id === markerId)) {
          state.removeMarker(markerId)
          setSelectedMarkerId(null)
          setEditingMarkerId(null)
          return
        }
        const trackIds = selectedTracksRef.current
        if (trackIds.length) {
          state.removeTracks(trackIds)
          setSelectedTracks([])
        }
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [splitAtPlayhead, removeClips, markIn, markOut, addPointMarker, addRangeMarker, groupClips, ungroupClips, player, toast])

  /**
   * Колесо приближает и отдаляет — как в монтажных программах.
   *
   * Точка под курсором остаётся на месте: иначе на приближении нужный кусок
   * уезжает за край, и его приходится искать прокруткой.
   */
  /**
   * Держит иглу на месте при смене масштаба.
   *
   * Приближали к точке под курсором, и на сильном увеличении игла легко
   * уезжала за край: человек крутит колесо, чтобы разглядеть место у иглы, а
   * оно-то и пропадает. Теперь при любом приближении игла остаётся там же,
   * где была на экране, — а если её не видно, встаёт посередине.
   */
  /**
   * Насколько далеко можно отодвинуться.
   *
   * Предел был один на все монтажи — четыре пикселя в секунду, — и в окно
   * влезало около двух с половиной минут. Дальше отодвинуться было нельзя, и
   * длинный монтаж целиком не показывался вовсе. Теперь предел считается по
   * самому монтажу: отодвинуть можно ровно настолько, чтобы он поместился в
   * окно целиком, с небольшим запасом справа.
   */
  const fitScale = useCallback(() => {
    const el = scroller.current
    const full = useCompose.getState().duration()
    if (!el) return 20
    const usable = Math.max(60, el.clientWidth - 32)
    const spanSec = full > 0 ? full : 20
    return Math.min(MAX_SCALE, Math.max(0.05, usable / spanSec))
  }, [])

  const minScale = useCallback(() => {
    const el = scroller.current
    const full = useCompose.getState().duration()
    if (!el || full <= 0) return 4
    const fit = Math.max(60, el.clientWidth - 32) / full
    return Math.max(0.05, Math.min(4, fit))
  }, [])

  const maxScale = useCallback(() => {
    const full = useCompose.getState().duration()
    const liveSpan = Math.max(full + TAIL_SECONDS, 20)
    // Не выходим за безопасный предел координат GPU браузера (~4.5 млн px).
    return Math.min(MAX_SCALE, Math.max(1500, Math.floor(4_500_000 / liveSpan)))
  }, [])

  // Обработчики клипов — одним объектом в ссылке: каждый рендер кладёт туда
  // свежие (со свежими замыканиями), а сам объект-ссылка не меняется. Клип
  // завёрнут в `memo` и перерисовывается, только когда меняется он сам, —
  // новые функции на каждую отрисовку таймлайна сводили бы это на нет.
  const clipActions = useRef<ClipActions>(null!)
  clipActions.current = {
    grab: (event, where, clip) => {
      const state = useCompose.getState()
      const owner = state.tracks.find((item) => item.clips.some((c) => c.id === clip.id))
      if (owner) setActiveTrackId(owner.id)
      // Фокус из поля колонки — прочь, иначе Delete уйдёт в поле.
      ;(document.activeElement as HTMLElement | null)?.blur?.()
      // Запоминаем монтаж до правки: одно Ctrl+Z вернёт всё
      // перетаскивание целиком, а не по пикселю.
      state.mark()
      // Ctrl + нажатие по выбранному клипу снимает его из
      // выделения (вместе с группой) — без похода на пустое
      // место дорожки и обратно.
      if (where === 'move' && (event.ctrlKey || event.metaKey) && state.selected.includes(clip.id)) {
        const family = withGroups(state.tracks, [clip.id])
        select(state.selected.filter((id) => !family.includes(id)))
        return
      }
      const many = event.ctrlKey || event.shiftKey
      const rawIds = many
        ? [...new Set([...state.selected, clip.id])]
        : state.selected.includes(clip.id) && state.selected.length > 1
          ? state.selected
          : [clip.id]
      // Взятый курсором клип всегда первый: от него считаются дорожка и прилипание.
      const ids = [clip.id, ...rawIds.filter((id) => id !== clip.id)]
      select(ids)
      // Взяли клип — выбор ромбиков снимается: Delete и
      // Ctrl+C дальше относятся к клипам.
      state.selectKeys(null)
      const at = secondsAt(event.clientX)
      if (where === 'move') {
        drag.current = {
          kind: 'move',
          ids,
          grab: at - clip.start,
          row: rowAt(event.clientY),
          fromX: event.clientX,
          fromY: event.clientY,
          clickAt: at,
          started: false,
        }
      } else if (where === 'fadeIn' || where === 'fadeOut') {
        drag.current = {
          kind: 'fade',
          id: clip.id,
          side: where === 'fadeIn' ? 'in' : 'out',
          clip,
        }
      } else {
        drag.current = {
          kind: 'edge',
          id: clip.id,
          side: where,
          clip,
          // Ctrl + край — скорость, как в монтажных программах.
          stretch:
            (event.ctrlKey || event.metaKey) &&
            (clip.kind === 'video' || clip.kind === 'audio'),
        }
      }
    },
    mute: (clip) => updateClip(clip.id, { muted: !clip.muted }),
    level: (clip, top, height) => {
      useCompose.getState().mark()
      select([clip.id])
      drag.current = { kind: 'level', id: clip.id, top, height }
    },
    menu: (event, clip, trackId) => {
      event.preventDefault()
      // В зоне перехода — выбор его формы, как в монтажных
      // программах; в остальном клипе — обычное меню.
      const track = useCompose.getState().tracks.find((item) => item.id === trackId)
      const pair = track ? crossfadeAt(track, secondsAt(event.clientX)) : null
      if (pair) {
        setFadeMenu({ x: event.clientX, y: event.clientY, lower: pair.lower, upper: pair.upper })
        return
      }
      const state = useCompose.getState()
      if (!state.selected.includes(clip.id)) select([clip.id])
      setMenu({ x: event.clientX, y: event.clientY, id: clip.id })
    },
    fadeMenu: (event, clip, side) => {
      event.preventDefault()
      event.stopPropagation()
      setFadeMenu({ x: event.clientX, y: event.clientY, id: clip.id, side })
    },
  }

  /**
   * Просмотр идёт или иглу перемотали J/L — таймлайн листается за ней
   * страницами, как в монтажных программах: ушла за правый край — она
   * встаёт у левого, ушла за левый — тоже. Без этого на сильном приближении
   * игла за секунду уезжала за край и «пропадала». Пока просмотра нет, вид
   * не трогаем: человек мог отлистать в сторону нарочно.
   */
  const followPlayhead = useRef(false)
  useEffect(() => {
    // Подпиской, а не перерисовкой: на каждый шаг иглы — одна проверка.
    const follow = (playhead: number, prev?: number) => {
      const el = scroller.current
      if (!el || !(player.playing || followPlayhead.current)) return
      const forced = followPlayhead.current
      followPlayhead.current = false
      const s = useCompose.getState().scale
      const x = playhead * s
      const margin = Math.min(40, el.clientWidth / 10)
      const left = el.scrollLeft
      const right = left + el.clientWidth
      if (!forced && prev !== undefined) {
        const prevX = prev * s
        if (prevX < left - 2 || prevX > right + 2) return
      }
      if (x < left || x > right - margin) {
        el.scrollLeft = Math.max(0, x - margin)
        if (rulerBox.current) rulerBox.current.scrollLeft = el.scrollLeft
        if (hbar.current) hbar.current.scrollLeft = el.scrollLeft
        syncView()
      }
    }
    if (player.playing) follow(useCompose.getState().playhead)
    return useCompose.subscribe((state, before) => {
      if (state.playhead !== before.playhead) follow(state.playhead, before.playhead)
    })
  }, [player.playing, syncView])

  const keepPlayhead = (next: number) => {
    const el = scroller.current
    if (!el) return
    const state = useCompose.getState()
    const clamped = Math.min(maxScale(), Math.max(0.05, next))
    if (Math.abs(clamped - state.scale) < 1e-6) return
    const anchor = player.playing && state.cue !== null ? state.cue : state.playhead
    const viewWidth = el.clientWidth || 4000
    const currentLeft = pendingScroll.current ? pendingScroll.current.left : el.scrollLeft
    const wasAt = anchor * state.scale - currentLeft
    const center = viewWidth / 2
    const keep = wasAt < 0 || wasAt > viewWidth ? center : wasAt + (center - wasAt) * 0.35
    const liveDuration = state.duration()
    const liveFar = state.playhead > liveDuration ? Math.ceil(state.playhead / 5) * 5 : 0
    const liveMarker = (state.markers ?? []).reduce(
      (farthest, item) => Math.max(farthest, item.end ?? item.at),
      0,
    )
    const liveSpan = Math.max(
      liveDuration + TAIL_SECONDS,
      liveFar > 0 ? liveFar + TAIL_SECONDS : 0,
      liveMarker > liveDuration ? liveMarker + TAIL_SECONDS : 0,
      state.cue !== null && state.cue > liveDuration ? state.cue + TAIL_SECONDS : 0,
      20,
    )
    const nextWidth = Math.max(liveSpan * clamped, viewWidth)
    const maxScroll = Math.max(0, nextWidth - viewWidth)
    const targetLeft = Math.min(maxScroll, Math.max(0, anchor * clamped - keep))
    pendingScroll.current = { left: targetLeft }
    setView({
      from: targetLeft / clamped,
      to: (targetLeft + viewWidth) / clamped,
      width: viewWidth,
    })
    setScale(clamped)
  }

  // Прокрутку под новый масштаб, линейку и нижнюю полосу ставим до того, как
  // окно нарисует кадр, чтобы не было двоения и расхождения с полем видимости.
  useLayoutEffect(() => {
    const el = scroller.current
    if (!el) return
    const target = pendingScroll.current
    if (target) {
      pendingScroll.current = null
      el.scrollLeft = target.left
      lastScrollLeft.current = el.scrollLeft
      if (rulerBox.current) rulerBox.current.scrollLeft = el.scrollLeft
      if (hbar.current) hbar.current.scrollLeft = el.scrollLeft
      prevScaleRef.current = scale
      const actualLeft = el.scrollLeft
      const actualWidth = el.clientWidth || 4000
      const liveScale = Math.max(scale, 0.05)
      const actualFrom = actualLeft / liveScale
      const actualTo = (actualLeft + actualWidth) / liveScale
      const spanSec = Math.max(actualTo - actualFrom, 1e-3)
      setView((was) =>
        Math.abs(was.from - actualFrom) < spanSec * 0.05 &&
        Math.abs(was.to - actualTo) < spanSec * 0.05 &&
        was.width === actualWidth
          ? was
          : { from: actualFrom, to: actualTo, width: actualWidth },
      )
      return
    }
    if (prevScaleRef.current !== scale) {
      prevScaleRef.current = scale
      const liveScale = Math.max(scale, 0.05)
      const actualLeft = el.scrollLeft
      const actualWidth = el.clientWidth || 4000
      setView({
        from: actualLeft / liveScale,
        to: (actualLeft + actualWidth) / liveScale,
        width: actualWidth,
      })
    }
    const left = el.scrollLeft
    if (rulerBox.current && Math.abs(rulerBox.current.scrollLeft - left) > 0.5) {
      rulerBox.current.scrollLeft = left
    }
    if (hbar.current && Math.abs(hbar.current.scrollLeft - left) > 0.5) {
      hbar.current.scrollLeft = left
    }
  })

  const wheelFactor = useRef(1)
  const wheelRaf = useRef<number | null>(null)
  const onWheel = (event: WheelEvent) => {
    event.preventDefault()
    // С Ctrl колесо листает дорожки — и только: масштаб при этом не трогаем.
    if (event.ctrlKey || event.metaKey) {
      if (vscroll.current) vscroll.current.scrollTop += event.deltaY
      return
    }
    // Уже в упоре масштаба — лишние щелчки колеса в ту же сторону игнорируем.
    const curScale = useCompose.getState().scale
    const topScale = maxScale()
    if ((event.deltaY < 0 && curScale >= topScale - 1e-6) || (event.deltaY > 0 && curScale <= minScale() + 1e-6)) {
      return
    }
    // Складываем быстрые щелчки колеса в один пересчёт за кадр, чтобы на
    // большом проекте зум оставался плавным.
    wheelFactor.current *= event.deltaY < 0 ? 1.15 : 1 / 1.15
    if (wheelRaf.current !== null) return
    wheelRaf.current = requestAnimationFrame(() => {
      wheelRaf.current = null
      const factor = wheelFactor.current
      wheelFactor.current = 1
      const state = useCompose.getState()
      keepPlayhead(Math.min(maxScale(), Math.max(minScale(), state.scale * factor)))
    })
  }
  const wheelRef = useRef(onWheel)
  wheelRef.current = onWheel

  // Колесо слушаем напрямую, а не через React: там обработчик колеса только
  // «смотрит», и отменить обычную прокрутку из него нельзя. Так и было —
  // колесо приближало таймлайн и заодно листало дорожки вверх-вниз.
  useEffect(() => {
    // И над дорожками, и над линейкой — она теперь своей строкой.
    const elements = [vscroll.current, rulerBox.current].filter((item): item is HTMLDivElement => Boolean(item))
    const listener = (event: WheelEvent) => wheelRef.current(event)
    for (const element of elements) element.addEventListener('wheel', listener, { passive: false })
    return () => {
      for (const element of elements) element.removeEventListener('wheel', listener)
    }
  }, [])

  return (
    <div className="flex h-full flex-col">
      {/* Панель инструментов */}
      {/* Панель поделена на три части: слева — что делают с клипами,
          посередине — просмотр, справа — что делают со всем монтажом и с
          самим таймлайном. Середина держится по центру окна и не ездит,
          когда слева появляются надписи вроде «добавляю файл…». */}
      <div className="@container flex h-9 shrink-0 items-center justify-between gap-2 border-b border-line-soft px-2">
        {/* Слева: правка клипов, добавление слоёв (в меню) и запись голоса */}
        <div className={`flex shrink-0 items-center ${TOOL_GAP}`}>
          <IconButton className={TOOL}
            title="Отменить последнее действие (Ctrl+Z)"
            onClick={() => useCompose.getState().undo()}
            disabled={!undoDepth}
          >
            <Undo2 size={14} />
          </IconButton>
          <IconButton className={TOOL}
            title="Вернуть отменённое действие (Ctrl+Y / Ctrl+Shift+Z)"
            onClick={() => useCompose.getState().redo()}
            disabled={!redoDepth}
          >
            <Redo2 size={14} />
          </IconButton>

          <span className={DIVIDER} />

          <IconButton className={TOOL} title="Разрезать выбранный клип под иглой, или все, если ничего не выбрано (S)" onClick={() => splitAtPlayhead()}>
            <Scissors size={14} />
          </IconButton>
          <IconButton className={TOOL}
            title="Удалить выбранное (Delete)"
            onClick={() => {
              if (selected.length) removeClips(selected)
              else if (selectedMarkerId) {
                removeMarker(selectedMarkerId)
                setSelectedMarkerId(null)
                setEditingMarkerId(null)
              } else if (selectedTracks.length) {
                removeTracks(selectedTracks)
                setSelectedTracks([])
              }
            }}
            disabled={!selected.length && !selectedMarkerId && !selectedTracks.length}
          >
            <Trash2 size={14} />
          </IconButton>

          <span className={DIVIDER} />

          {/* Меню добавления: заливка, надпись или корректирующий клип */}
          <div ref={addMenuRef} className="relative shrink-0">
            <button
              type="button"
              onClick={() => setAddMenuOpen((open) => !open)}
              title="Добавить под иглу: заливку, надпись или корректирующий клип"
              className={`inline-flex h-7 items-center gap-0.5 rounded-md px-1.5 transition-colors ${
                addMenuOpen
                  ? 'bg-surface-3 text-ink'
                  : 'text-ink-dim hover:bg-surface-3 hover:text-ink'
              }`}
            >
              <Plus size={14} />
              <ChevronDown size={10} className="opacity-70" />
            </button>
            {addMenuOpen && (
              <div
                className="absolute left-0 top-full z-50 mt-1 w-[176px] rounded-xl border border-line bg-surface-2 p-1 shadow-xl"
                onMouseDown={(event) => event.stopPropagation()}
              >
                <button
                  type="button"
                  onClick={() => {
                    addColor('#000000')
                    setAddMenuOpen(false)
                  }}
                  title="Положить заливку под иглу: сплошной цвет под картинки с полями, под заставку или полосой поверх кадра"
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] text-ink transition-colors hover:bg-surface-3"
                >
                  <PaintBucket size={13} className="text-ink-dim" />
                  Заливка
                </button>
                <button
                  type="button"
                  onClick={() => {
                    addText()
                    setAddMenuOpen(false)
                  }}
                  title="Положить надпись под иглу: субтитр, заголовок или подпись поверх кадра"
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] text-ink transition-colors hover:bg-surface-3"
                >
                  <Type size={13} className="text-ink-dim" />
                  Надпись
                </button>
                <button
                  type="button"
                  onClick={() => {
                    addEffectLayer()
                    setAddMenuOpen(false)
                  }}
                  title="Накладывает эффекты на всё, что лежит на дорожках ниже"
                  className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] text-ink transition-colors hover:bg-surface-3"
                >
                  <Wand2 size={13} className="text-ink-dim" />
                  Корректирующий клип
                </button>
              </div>
            )}
          </div>

          <span className={DIVIDER} />
          {/* Запись голоса: красная, пока пишет, рядом — сколько записано. */}
          <button
            type="button"
            onClick={onRecord}
            disabled={recording.saving}
            title={
              recording.waiting
                ? 'Монтаж готовится играть — начинайте говорить, когда пойдёт время. Остановить — Enter или Ctrl+R'
                : recording.active
                ? 'Остановить запись — Enter, Ctrl+R или эта кнопка'
                : `Записать голос с микрофона (Ctrl+R). Запись начнётся с места иглы, монтаж будет играть под неё. Остановить — Enter.${
                    recordFolder ? ` Файлы WAV сохраняются в ${recordFolder}` : ''
                  }`
            }
            className={`inline-flex h-7 shrink-0 items-center gap-1 rounded-md px-1.5 transition-colors disabled:opacity-50 ${
              recording.waiting
                ? 'bg-danger/30 text-white'
                : recording.active
                ? 'bg-danger/85 text-white hover:bg-danger'
                : 'text-ink-dim hover:bg-surface-3 hover:text-ink'
            }`}
          >
            {recording.saving || recording.waiting ? (
              <Loader2 size={14} className="animate-spin" />
            ) : (
              <Mic size={14} />
            )}
            {recording.active && (
              <span className="font-mono text-[11px] tabular-nums">
                {recording.waiting ? 'готовлю…' : timecode(recording.seconds)}
              </span>
            )}
          </button>
          {!recording.active && (
            <button
              type="button"
              onClick={onRecordFolder}
              title={recordFolder ? `Папка записей проекта: ${recordFolder}. Нажмите, чтобы сменить` : 'Куда сохранять записи голоса'}
              className="-ml-0.5 flex h-7 w-3.5 shrink-0 items-center justify-center text-ink-faint hover:text-ink"
            >
              <ChevronDown size={11} />
            </button>
          )}
          <KeyBar />

          {/* Чтение файла занимает мгновение, но без этого окно выглядит
              зависшим: человек бросил файл, а на дорожке пока пусто. */}
          {adding && (
            <span className="ml-1 flex shrink-0 items-center gap-1.5 text-[11px] text-accent-soft">
              <Loader2 size={12} className="animate-spin" />
              добавляю файл…
            </span>
          )}
        </div>

        {/* Посередине: просмотр */}
        <div className={`flex shrink-0 items-center ${TOOL_GAP}`}>
          <IconButton className={TOOL}
            title="В начало монтажа"
            onClick={() => {
              player.stop()
              setPlayhead(0)
            }}
          >
            <SkipBack size={14} />
          </IconButton>
          <IconButton className={TOOL}
            title={
              player.preparing
                ? 'Готовлю просмотр… Нажмите, чтобы отменить'
                : player.playing
                  ? 'Пауза — остановиться на текущем месте (Space или K). Shift+Space — продолжить заново с белой иглы'
                  : 'Смотреть с иглы (Space или K). Shift+Space — заново с белой иглы, J и L — на 5 секунд назад и вперёд'
            }
            onClick={() => (player.playing || player.preparing ? player.pause() : player.start())}
            active={player.playing}
          >
            {player.preparing ? (
              <Loader2 size={14} className="animate-spin" />
            ) : player.playing ? (
              <Pause size={14} />
            ) : (
              <PlayIcon size={14} />
            )}
          </IconButton>
          <IconButton className={TOOL}
            title="Стоп — остановить и вернуть иглу туда, откуда начали смотреть"
            onClick={() => player.stop()}
            disabled={!player.playing && !player.preparing && cue === null}
          >
            <Square size={11} className="fill-current" />
          </IconButton>
          <IconButton className={TOOL}
            title="Повторять по кругу. Если отмечен отрезок (I и O), повторяется он: просмотр, дошедший до его конца, возвращается к началу отрезка"
            onClick={() => player.setLoop(!player.loop)}
            active={player.loop}
          >
            <Repeat size={14} />
          </IconButton>
          {/* Громкость прослушивания: на готовый файл не влияет, поэтому стоит
              здесь, рядом с кнопками просмотра. Значок один и тот же: нажатие
              глушит звук. Есть место — рядом с ним обычная полоска; тесно —
              ползунок всплывает над значком при наведении. */}
          <VolumeControl
            small
            volume={player.volume}
            muted={player.volume === 0}
            title={`Громкость прослушивания ${Math.round(player.volume * 100)}% — на готовый файл не влияет`}
            popupClassName="@[740px]:hidden"
            onMute={() => {
              if (player.volume > 0) {
                heardBefore.current = player.volume
                player.setVolume(0)
              } else player.setVolume(heardBefore.current || 0.8)
            }}
            onChange={player.setVolume}
          />
          <input
            type="range"
            min={0}
            max={100}
            value={Math.round(player.volume * 100)}
            onChange={(event) => player.setVolume(Number(event.target.value) / 100)}
            title={`Громкость прослушивания ${Math.round(player.volume * 100)}%`}
            className="ml-0.5 hidden w-[60px] shrink-0 @[740px]:block"
          />
        </div>

        {/* Справа: метки I/O/M/R, магнит и зум таймлайна */}
        <div className={`flex shrink-0 items-center ${TOOL_GAP}`}>

          <IconButton className={TOOL} title="Начало отрезка сборки (I)" onClick={markIn} active={renderIn !== null || renderOut !== null}>
            <FlagTriangleRight size={14} />
          </IconButton>
          <IconButton className={TOOL} title="Конец отрезка сборки (O)" onClick={markOut} active={renderIn !== null || renderOut !== null}>
            <FlagTriangleLeft size={14} />
          </IconButton>
          {(renderIn !== null || renderOut !== null) && (
            <IconButton className={TOOL} title="Собрать всё целиком" onClick={clearMarks}>
              <X size={14} />
            </IconButton>
          )}
          <IconButton
            className={TOOL}
            title="Поставить точечную метку (M)"
            onClick={() => {
              const id = addPointMarker()
              if (id) {
                select([])
                useCompose.getState().selectKeys(null)
                setSelectedMarkerId(id)
                setEditingMarkerId(null)
              }
            }}
          >
            <svg width="11" height="12" viewBox="0 0 11 12" fill="none">
              <line x1="2" y1="1" x2="2" y2="11" stroke={POINT_MARKER_COLOR} strokeWidth="1.5" strokeLinecap="round" />
              <polygon points="3,1.5 10,4.5 3,7.5" fill={POINT_MARKER_COLOR} />
            </svg>
          </IconButton>
          <IconButton
            className={TOOL}
            title="Поставить метку-отрезок (R)"
            onClick={() => {
              const id = addRangeMarker()
              if (id) {
                select([])
                useCompose.getState().selectKeys(null)
                setSelectedMarkerId(id)
                setEditingMarkerId(null)
              }
            }}
          >
            <svg width="14" height="12" viewBox="0 0 14 12" fill="none">
              <line x1="2" y1="1.5" x2="12" y2="1.5" stroke={RANGE_MARKER_COLOR} strokeWidth="1.3" />
              <line x1="2" y1="1.5" x2="2" y2="11" stroke={RANGE_MARKER_COLOR} strokeWidth="1.4" />
              <line x1="12" y1="1.5" x2="12" y2="11" stroke={RANGE_MARKER_COLOR} strokeWidth="1.4" />
              <polygon points="2.5,2 6.5,4.2 2.5,6.4" fill={RANGE_MARKER_COLOR} />
              <polygon points="11.5,2 7.5,4.2 11.5,6.4" fill={RANGE_MARKER_COLOR} />
            </svg>
          </IconButton>

          <span className={DIVIDER} />

          <IconButton className={TOOL}
            title={
              magnet
                ? 'Прилипание включено: клипы, игла и рамки в кадре липнут к краям, сетке и друг к другу. Нажмите, чтобы выключить'
                : 'Прилипание выключено: всё ставится точно по мыши. Нажмите, чтобы включить'
            }
            active={magnet}
            onClick={() => setMagnet(!magnet)}
          >
            <Magnet size={14} />
          </IconButton>
          <IconButton className={TOOL}
            title="Сжать дорожки, чтобы поместились все (`)"
            active={compact}
            onClick={() => setCompact(!compact)}
          >
            {compact ? <ChevronsUpDown size={14} /> : <ChevronsDownUp size={14} />}
          </IconButton>
          <IconButton className={TOOL}
            title="Отдалить (колесо мыши)"
            onClick={() => keepPlayhead(Math.max(minScale(), scale / 1.4))}
          >
            <ZoomOut size={14} />
          </IconButton>
          <IconButton className={TOOL}
            title="Приблизить (колесо мыши)"
            onClick={() => keepPlayhead(Math.min(maxScale(), scale * 1.4))}
          >
            <ZoomIn size={14} />
          </IconButton>
          <IconButton className={TOOL}
            title="Показать монтаж целиком"
            onClick={() => {
              // До этого же места доходит и колесо, только за полтора десятка
              // щелчков. Длинный монтаж хочется увидеть разом, а не искать
              // его край.
              const fit = fitScale()
              const viewWidth = scroller.current?.clientWidth || 4000
              const fitView = { from: 0, to: viewWidth / Math.max(fit, 0.05), width: viewWidth }
              if (Math.abs(fit - useCompose.getState().scale) < 1e-4) {
                if (scroller.current) scroller.current.scrollLeft = 0
                if (rulerBox.current) rulerBox.current.scrollLeft = 0
                if (hbar.current) hbar.current.scrollLeft = 0
                setView(fitView)
                return
              }
              pendingScroll.current = { left: 0 }
              setView(fitView)
              setScale(fit)
            }}
          >
            <Scan size={14} />
          </IconButton>
        </div>
      </div>

      {/* Слева названия дорожек, справа само полотно. Прокручиваются они
          вместе по высоте, а вбок — только полотно. `items-start` обязателен:
          иначе полотно растягивается лишь на видимую высоту, прокручивается
          по высоте само (вбок-прокрутка тянет за собой и вертикальную), и
          когда дорожки перестают влезать, названия и дорожки разъезжаются. */}
      <div className="flex shrink-0">
        {/* Угол над заголовками дорожек: здесь живёт время иглы (или длина
            отрезка I–O), чтобы не занимать место в панели кнопок выше. Когда
            колонку дорожек сильно сжимают, тайминг скрывается. */}
        <div
          className="flex shrink-0 items-center justify-center overflow-hidden border-b border-r border-line-soft bg-surface px-1.5"
          style={{ width: headWidth, height: MARKER_LANE_HEIGHT + RULER_HEIGHT }}
          onMouseDown={(event) => {
            if (event.button !== 0) return
            event.preventDefault()
            startTrackSweep(event.clientY)
          }}
          onContextMenu={(event) => {
            event.preventDefault()
            setTrackMenu({ x: event.clientX, y: event.clientY, id: '', where: 'empty', at: 0 })
          }}
        >
          {headWidth >= 88 && (
            marked ? (
              <span
                className="select-none truncate font-mono text-[11px] tabular-nums text-accent-soft"
                title="Длина отрезка между флажками: минуты, секунды и кадры"
              >
                ⟷ {frameCode(markedSpan, fps)}
              </span>
            ) : (
              <span
                className="select-none truncate font-mono text-[11px] tabular-nums text-ink-dim"
                title="Где стоит игла: минуты, секунды и номер кадра в секунде"
              >
                <PlayheadTime fps={fps} />
              </span>
            )
          )}
        </div>
        <div ref={rulerBox} className="relative min-w-0 flex-1 overflow-hidden">
          <div style={{ width, minWidth: '100%' }} className="relative select-none">
            <MarkerLane
              markers={markers}
              scale={scale}
              selectedId={selectedMarkerId}
              editingId={editingMarkerId}
              onSeek={(at) => {
                select([])
                useCompose.getState().selectKeys(null)
                setSelectedMarkerId(null)
                setEditingMarkerId(null)
                drag.current = { kind: 'playhead' }
                const now = useCompose.getState()
                const snapped = snap(at, clipEdges(now.tracks), PLAYHEAD_SNAP / now.scale)
                setPlayhead(snapped, snapped !== at)
              }}
              onMarkerDown={(event, marker, part) => {
                select([])
                useCompose.getState().selectKeys(null)
                setSelectedMarkerId(marker.id)
                if (editingMarkerId && editingMarkerId !== marker.id) {
                  setEditingMarkerId(null)
                }
                setMarkerMenu(null)
                drag.current = {
                  kind: 'marker',
                  id: marker.id,
                  part,
                  fromX: event.clientX,
                  started: false,
                  anchorAt: marker.at,
                  anchorEnd: marker.end,
                }
              }}
              onMarkerDoubleClick={(marker) => {
                select([])
                useCompose.getState().selectKeys(null)
                setSelectedMarkerId(marker.id)
                setEditingMarkerId(marker.id)
                setMarkerMenu(null)
              }}
              onMarkerContext={(event, marker) => {
                const box = rulerBox.current?.getBoundingClientRect()
                select([])
                useCompose.getState().selectKeys(null)
                setSelectedMarkerId(marker.id)
                setEditingMarkerId(null)
                setMarkerMenu({
                  id: marker.id,
                  x: event.clientX,
                  y: (box?.top !== undefined ? box.top + MARKER_LANE_HEIGHT + 4 : event.clientY + 4),
                })
              }}
              onCommitRename={(id, nextLabel) => {
                const current = markers.find((item) => item.id === id)
                if (current && current.label !== nextLabel) {
                  useCompose.getState().mark()
                  updateMarker(id, { label: nextLabel })
                }
                setEditingMarkerId(null)
              }}
              onCancelRename={() => setEditingMarkerId(null)}
            />
            <Ruler
              span={Math.max(span, Math.ceil(view.width / Math.max(scale, 0.05)))}
              scale={scale}
              fps={fps}
              renderIn={renderIn}
              renderOut={renderOut}
              duration={duration}
              visFrom={visFrom}
              visTo={visTo}
              onSeek={(at) => {
                // Нажатие по линейке заодно снимает выделение клипов: иначе
                // ради этого приходилось искать пустое место на дорожке.
                select([])
                useCompose.getState().selectKeys(null)
                setSelectedMarkerId(null)
                setEditingMarkerId(null)
                drag.current = { kind: 'playhead' }
                const now = useCompose.getState()
                const snapped = snap(at, clipEdges(now.tracks), PLAYHEAD_SNAP / now.scale)
                setPlayhead(snapped, snapped !== at)
              }}
            />
            {/* Головки игл — на линейке, сами иглы — по дорожкам ниже. */}
            <PlayheadLine
              scale={scale}
              head
              onGrab={(event) => {
                drag.current = {
                  kind: 'playhead',
                  fromX: event.clientX,
                  started: false,
                  ruler: true,
                }
              }}
            />
            {cue !== null && (
              <div
                className="pointer-events-none absolute top-0 z-20 h-full w-px bg-white/85"
                style={{ left: cue * scale }}
              >
                <div className="-ml-[5px] h-2.5 w-2.5 rounded-b-sm bg-white" />
              </div>
            )}
          </div>
        </div>
        {gutter > 0 && <div className="shrink-0 border-b border-line-soft bg-surface" style={{ width: gutter }} />}
      </div>

      <div ref={vscroll} className="flex min-h-0 flex-1 items-start overflow-y-auto">
        <TrackHeads
          tracks={tracks}
          width={headWidth}
          onWidth={setHeadWidth}
          onMoveTrack={moveTrack}
          compact={compact}
          activeTrackId={activeTrackId}
          selectedTracks={selectedTracks}
          onSelectTrack={handleTrackHeadSelect}
          onEmptyMouseDown={(event) => {
            event.preventDefault()
            startTrackSweep(event.clientY)
          }}
          onRename={renameTrack}
          onLevel={setTrackLevel}
          onMenu={(event, id) => {
            event.preventDefault()
            if (!selectedTracksRef.current.includes(id)) setSelectedTracks([])
            setTrackMenu({ x: event.clientX, y: event.clientY, id, where: 'head', at: 0 })
          }}
          onEmptyMenu={(event) => {
            event.preventDefault()
            setTrackMenu({ x: event.clientX, y: event.clientY, id: '', where: 'empty', at: 0 })
          }}
        />

      {/* Полотно — не ниже видимой части: под дорожками остаётся часть
          таймлайна, где их ещё нет. Там работает игла, рамка выделения и
          меню «добавить дорожку». Своя полоса прокрутки спрятана — вместо
          неё нижняя, у самого края. */}
      <div
        ref={scroller}
        className="flex min-h-full min-w-0 flex-1 flex-col overflow-x-auto"
        style={{ scrollbarWidth: 'none' }}
        onScroll={(event) => {
          if (pendingScroll.current) return
          const left = event.currentTarget.scrollLeft
          if (Math.abs(left - lastScrollLeft.current) < 0.5) return
          lastScrollLeft.current = left
          if (hbar.current && Math.abs(hbar.current.scrollLeft - left) > 0.5) hbar.current.scrollLeft = left
          if (rulerBox.current && Math.abs(rulerBox.current.scrollLeft - left) > 0.5) rulerBox.current.scrollLeft = left
          syncView()
        }}
      >
        {/* Полотно не уже видимой части: иначе справа остаётся пустое место,
            куда файл бросить нельзя, а выглядит оно так же, как дорожка. */}
        <div
          ref={canvas}
          style={{ width, minWidth: '100%' }}
          className="relative flex flex-1 select-none flex-col"
        >

          {tracks.map((track) => (
            <div
              key={track.id}
              className={`relative border-b border-line-soft ${
                track.ghost ? 'bg-accent/5 outline-dashed outline-1 -outline-offset-1 outline-accent/60' : ''
              } ${
                selectedTracks.includes(track.id) ? 'ring-1 ring-inset ring-accent/35' : ''
              }`}
              style={{ height: heightFor(track), contain: 'layout style' }}
              onMouseDown={(event) => {
                if (event.button !== 0) return
                setActiveTrackId(track.id)
                setSelectedTracks([])
                if (event.target !== event.currentTarget) return
                const box = canvas.current?.getBoundingClientRect()
                if (!box) return
                // Нажатие по любому пустому месту ставит иглу — и над клипом,
                // и под ним, и между ними: искать для этого узкую полоску
                // линейки не нужно. А если нажать и потянуть, получится рамка
                // выделения. Что человек хотел, видно по тому, сдвинулась ли
                // мышь, поэтому решаем не сразу.
                drag.current = {
                  kind: 'pending',
                  fromAt: secondsAt(event.clientX),
                  fromX: event.clientX,
                  fromY: event.clientY,
                }
              }}
              onContextMenu={(event) => {
                if (event.target !== event.currentTarget) return
                event.preventDefault()
                setTrackMenu({
                  x: event.clientX,
                  y: event.clientY,
                  id: track.id,
                  where: 'lane',
                  at: Math.max(0, secondsAt(event.clientX)),
                })
              }}
              onDragOver={(event) => {
                event.preventDefault()
                event.dataTransfer.dropEffect = 'copy'
                setDropAt(secondsAt(event.clientX))
              }}
              onDragLeave={() => setDropAt(null)}
              onDrop={(event) => {
                event.preventDefault()
                const path = event.dataTransfer.getData('application/x-sgh-path')
                setDropAt(null)
                if (!path) return
                // Брошенный файл липнет к началу и к краям соседей: попасть
                // мышью ровно встык невозможно, а щель в полсекунды на
                // готовом видео выглядит как чёрная вспышка.
                const at = secondsAt(event.clientX)
                onDropFile(
                  path,
                  snapFrame(at, magnets(tracks, [], useCompose.getState().playhead), (SNAP_PIXELS * 2) / scale, useCompose.getState().fps),
                  track.id,
                  { x: event.clientX, y: event.clientY },
                )
              }}
            >
              {/* Полотно покрашено целиком: это место, куда можно положить
                  файл, и обрывать краску там, где кончился монтаж, нельзя —
                  дальше дорожка выглядела бы чужой и мёртвой. Где кончается
                  монтаж, показывает отдельная черта. */}
              <div
                className="pointer-events-none absolute inset-0"
                style={{ background: `${trackColor(tracks, track.id)}1c` }}
              />
              {/* Выключенная дорожка (M или чужое S) — под тёмной вуалью:
                  клипы на ней в кадр и в файл не попадают. */}
              {!trackAudible(tracks, track) && (
                <div className="pointer-events-none absolute inset-0 z-[5] bg-black/45" />
              )}
              {duration > 0 && (
                <div
                  className="pointer-events-none absolute inset-y-0 w-px bg-line"
                  style={{ left: duration * scale }}
                  title="Здесь кончается монтаж"
                />
              )}

              {[...track.clips]
                // Только клипы около видимой части (с запасом в экран по
                // бокам) и выбранные — их могут тащить за край.
                .filter(
                  (clip) =>
                    selected.includes(clip.id) ||
                    (clip.start + clip.duration >= visFrom && clip.start <= visTo),
                )
                .sort((a, b) => a.start - b.start)
                .map((clip) => {
                  const wideClip = clip.duration * scale > view.width * 1.2
                  const clipLeft = clip.start * scale
                  return (
                    <ClipSlot
                      key={clip.id}
                      clip={clip}
                      trackId={track.id}
                      trackLevel={track.level}
                      trackColor={trackColor(tracks, track.id)}
                      scale={scale}
                      height={heightFor(track)}
                      active={selected.includes(clip.id)}
                      viewFromPx={wideClip ? drawWinFrom * scale - clipLeft : undefined}
                      viewToPx={wideClip ? drawWinTo * scale - clipLeft : undefined}
                      actions={clipActions}
                    />
                  )
                })}

              {/* Перекрестье в зоне наложения — знак перехода, как в
                  монтажных программах: видно, что клипы не просто налезли
                  друг на друга, а перетекают один в другой. */}
              {crossfades(track)
                .filter((zone) => zone.to >= visFrom && zone.from <= visTo)
                .map((zone) => {
                  const overlapPx = Math.max(0, (zone.to - zone.from) * scale)
                  const half = Math.min(GRIP_PIXELS, Math.max(2, Math.floor(overlapPx / 2)))
                  const upperStartPx = zone.upper.start * scale
                  const lowerEnd = zone.lower.start + zone.lower.duration
                  const upperEnd = zone.upper.start + zone.upper.duration
                  const lowerEndPx = lowerEnd * scale
                  const trackH = heightFor(track) - 1
                  const sound = track.kind === 'audio'
                  const zoomedIn = overlapPx >= 10
                  return (
                    <Fragment key={`${zone.lower.id}-${zone.upper.id}`}>
                      <div
                        className={`pointer-events-none absolute top-0 z-[5] overflow-hidden ring-1 ring-inset ${
                          zoomedIn
                            ? 'bg-accent/14 ring-accent/55'
                            : 'bg-accent/8 ring-accent/20'
                        }`}
                        style={{
                          left: zone.from * scale,
                          width: Math.max(overlapPx, 2),
                          height: trackH,
                        }}
                      >
                        {zoomedIn && (
                          <svg className="h-full w-full" viewBox="0 0 100 100" preserveAspectRatio="none">
                            <polyline
                              points={fadeLine(zone.upper.fadeInCurve ?? '', 'in', sound)}
                              fill="none"
                              className="stroke-accent-soft"
                              strokeWidth="1.5"
                              vectorEffect="non-scaling-stroke"
                            />
                            <polyline
                              points={fadeLine(zone.lower.fadeOutCurve ?? '', 'out', sound)}
                              fill="none"
                              className="stroke-accent-soft"
                              strokeWidth="1.5"
                              vectorEffect="non-scaling-stroke"
                            />
                          </svg>
                        )}
                      </div>
                      {/* Края перекрывающихся клипов вынесены поверх обоих, чтобы
                          границу левого клипа можно было тянуть без предварительного выделения. */}
                      <div
                        className="absolute top-0 z-[13] cursor-ew-resize"
                        style={{ left: upperStartPx - 2, width: half + 2, height: trackH }}
                        onMouseDown={(event) => {
                          if (event.button !== 0) return
                          event.stopPropagation()
                          clipActions.current.grab(event, 'left', zone.upper)
                        }}
                        onContextMenu={(event) => clipActions.current.menu(event, zone.upper, track.id)}
                      />
                      {lowerEnd <= upperEnd + 1e-6 && (
                        <div
                          className="absolute top-0 z-[13] cursor-ew-resize"
                          style={{ left: lowerEndPx - half, width: half + 2, height: trackH }}
                          onMouseDown={(event) => {
                            if (event.button !== 0) return
                            event.stopPropagation()
                            clipActions.current.grab(event, 'right', zone.lower)
                          }}
                          onContextMenu={(event) => clipActions.current.menu(event, zone.lower, track.id)}
                        />
                      )}
                    </Fragment>
                  )
                })}

              {dropAt !== null && (
                <div
                  className="pointer-events-none absolute top-0 h-full w-0.5 bg-accent"
                  style={{ left: dropAt * scale }}
                />
              )}

              {/* Идущая запись: растёт вправо вместе с волной, пока человек
                  говорит, — видно, что звук пишется и где он ляжет. */}
              {recording.live?.trackId === track.id && (
                <div
                  className="pointer-events-none absolute top-0 z-[6] overflow-hidden border border-danger/80 bg-danger/15"
                  style={{
                    left: recording.live.at * scale,
                    width: Math.max(recording.live.seconds * scale, 3),
                    height: heightFor(track) - 1,
                  }}
                >
                  <div
                    className="absolute inset-y-0 left-0"
                    style={{ width: (recording.live.peaks.length / PEAKS_PER_SECOND) * scale }}
                  >
                    <WaveShape
                      heights={recording.live.peaks.map((value) =>
                        Math.min(1, Math.max(0, value * Math.pow(10, waveGainDb / 20))),
                      )}
                      className="fill-danger/70"
                    />
                  </div>
                  <span className="absolute left-1.5 top-1 whitespace-nowrap text-[10.5px] font-medium text-white">
                    ● {recording.waiting ? 'жду просмотр…' : 'Запись'}
                  </span>
                </div>
              )}
            </div>
          ))}

          {/* Место, где дорожек ещё нет. Нажатие ставит иглу, протяжка — рамка
              выделения, бросок файла кладёт его на свободную дорожку, правая
              кнопка — меню с новыми дорожками. */}
          <div
            className="relative min-h-0 flex-1"
            onMouseDown={(event) => {
              if (event.button !== 0 || event.target !== event.currentTarget) return
              setSelectedTracks([])
              drag.current = {
                kind: 'pending',
                fromAt: secondsAt(event.clientX),
                fromX: event.clientX,
                fromY: event.clientY,
              }
            }}
            onContextMenu={(event) => {
              if (event.target !== event.currentTarget) return
              event.preventDefault()
              setTrackMenu({ x: event.clientX, y: event.clientY, id: '', where: 'empty', at: 0 })
            }}
            onDragOver={(event) => {
              event.preventDefault()
              event.dataTransfer.dropEffect = 'copy'
              setDropAt(secondsAt(event.clientX))
            }}
            onDragLeave={() => setDropAt(null)}
            onDrop={(event) => {
              event.preventDefault()
              const path = event.dataTransfer.getData('application/x-sgh-path')
              setDropAt(null)
              if (!path) return
              const at = secondsAt(event.clientX)
              const state = useCompose.getState()
              onDropFile(
                path,
                snapFrame(at, magnets(state.tracks, [], state.playhead), (SNAP_PIXELS * 2) / scale, state.fps),
                '',
                { x: event.clientX, y: event.clientY },
              )
            }}
          >
            {dropAt !== null && (
              <div
                className="pointer-events-none absolute top-0 h-full w-0.5 bg-accent"
                style={{ left: dropAt * scale }}
              />
            )}
          </div>

          {/* Рамка выделения */}
          {marquee && (
            <div
              className="pointer-events-none absolute z-10 rounded border border-accent bg-accent/15"
              style={{
                left: Math.min(marquee.x1, marquee.x2),
                top: Math.min(marquee.y1, marquee.y2),
                width: Math.abs(marquee.x2 - marquee.x1),
                height: Math.abs(marquee.y2 - marquee.y1),
              }}
            />
          )}

          {/* Вертикальные направляющие линий меток M и R поверх дорожек */}
          {markers
            .filter((marker) => (marker.end ?? marker.at) >= visFrom && marker.at <= visTo)
            .map((marker) => {
            if (marker.kind === 'point') {
              return (
                <div
                  key={`g-${marker.id}`}
                  className="pointer-events-none absolute top-0 z-[15] h-full w-px"
                  style={{ left: marker.at * scale, backgroundColor: 'rgba(204, 132, 75, 0.38)' }}
                />
              )
            }
            const end = Math.max(marker.at, marker.end ?? marker.at)
            const collapsed = Math.abs(end - marker.at) < 0.001
            return (
              <div key={`g-${marker.id}`} className="pointer-events-none">
                {!collapsed && (
                  <div
                    className="pointer-events-none absolute top-0 z-[14] h-full"
                    style={{
                      left: marker.at * scale,
                      width: Math.max((end - marker.at) * scale, 1),
                      backgroundColor: 'rgba(82, 150, 96, 0.045)',
                    }}
                  />
                )}
                <div
                  className="pointer-events-none absolute top-0 z-[15] h-full w-px"
                  style={{ left: marker.at * scale, backgroundColor: 'rgba(82, 150, 96, 0.38)' }}
                />
                {!collapsed && (
                  <div
                    className="pointer-events-none absolute top-0 z-[15] h-full w-px"
                    style={{ left: end * scale, backgroundColor: 'rgba(82, 150, 96, 0.38)' }}
                  />
                )}
              </div>
            )
          })}

          {/* Белая направляющая при совпадении краёв клипов на дорожках (как в монтажных программах) */}
          {snapGuide && (() => {
            let guideTop = 0
            let guideHeight = 0
            tracks.forEach((track, index) => {
              const h = heightFor(track)
              if (index < snapGuide.fromRow) guideTop += h
              if (index >= snapGuide.fromRow && index <= snapGuide.toRow) guideHeight += h
            })
            return guideHeight > 0 ? (
              <div
                className="pointer-events-none absolute z-[18] w-px bg-white/90 shadow-[0_0_4px_rgba(255,255,255,0.45)]"
                style={{ left: snapGuide.at * scale, top: guideTop, height: guideHeight }}
              />
            ) : null
          })()}

          {/* Игла поверх всего: короткое нажатие по красной линии выбирает клип под ней, протяжка — двигает иглу */}
          <PlayheadLine
            scale={scale}
            onGrab={(event) => {
              const hitTrack = useCompose.getState().tracks[rowAt(event.clientY)]
              if (hitTrack) setActiveTrackId(hitTrack.id)
              drag.current = {
                kind: 'playhead',
                fromX: event.clientX,
                clientX: event.clientX,
                clientY: event.clientY,
                shift: event.shiftKey,
                ctrl: event.ctrlKey || event.metaKey,
                started: false,
              }
            }}
            onContextMenu={(event) => {
              const state = useCompose.getState()
              const at = secondsAt(event.clientX)
              const row = rowAt(event.clientY)
              const track = state.tracks[row]
              if (!track) {
                setTrackMenu({ x: event.clientX, y: event.clientY, id: '', where: 'empty', at: 0 })
                return
              }
              const hits = track.clips.filter((clip) => at >= clip.start && at <= clip.start + clip.duration)
              const hit =
                hits.find((clip) => state.selected.includes(clip.id)) ??
                [...hits].sort((a, b) => b.start - a.start)[0]
              if (hit) {
                clipActions.current.menu(event, hit, track.id)
                return
              }
              setTrackMenu({
                x: event.clientX,
                y: event.clientY,
                id: track.id,
                where: 'lane',
                at: Math.max(0, at),
              })
            }}
          />
          {/* Белая игла — откуда начали смотреть; во время просмотра
              нажатия по таймлайну двигают её, а не красную. */}
          {cue !== null && (() => {
            const dpr = window.devicePixelRatio || 1
            return (
              <div
                className="pointer-events-none absolute top-0 z-20 h-full bg-white/85"
                style={{
                  left: Math.round(cue * scale * dpr) / dpr,
                  width: Math.max(1, Math.round(dpr)) / dpr,
                }}
                title="Отсюда начнётся просмотр после остановки"
              />
            )
          })()}
        </div>
      </div>
      </div>

      {/* Нижняя полоса прокрутки — всегда у края таймлайна. Слева отступ на
          колонку дорожек, справа — на вертикальную полосу. */}
      <div className="flex shrink-0 border-t border-line-soft">
        <div className="shrink-0 border-r border-line" style={{ width: headWidth }} />
        <div
          ref={hbar}
          className="min-w-0 flex-1 overflow-x-auto overflow-y-hidden"
          onScroll={(event) => {
            if (pendingScroll.current) return
            const left = event.currentTarget.scrollLeft
            if (Math.abs(left - lastScrollLeft.current) < 0.5) return
            lastScrollLeft.current = left
            if (scroller.current && Math.abs(scroller.current.scrollLeft - left) > 0.5) scroller.current.scrollLeft = left
            if (rulerBox.current && Math.abs(rulerBox.current.scrollLeft - left) > 0.5) rulerBox.current.scrollLeft = left
            syncView()
          }}
        >
          <div style={{ width, minWidth: '100%', height: 1 }} />
        </div>
        {gutter > 0 && <div className="shrink-0" style={{ width: gutter }} />}
      </div>

      {menu && (
        <ClipMenu
          at={menu}
          clipId={menu.id}
          onClose={() => setMenu(null)}
        />
      )}

      {fadeMenu && <FadeMenuFor menu={fadeMenu} onClose={() => setFadeMenu(null)} />}

      {trackMenu && (
        <TrackMenu
          at={trackMenu}
          where={trackMenu.where}
          trackId={trackMenu.id}
          selectedTracks={selectedTracks}
          onClose={() => setTrackMenu(null)}
          onRemove={() => {
            removeTrack(trackMenu.id)
            setSelectedTracks((was) => was.filter((id) => id !== trackMenu.id))
          }}
          onRemoveSelected={() => {
            removeTracks(selectedTracks)
            setSelectedTracks([])
          }}
          onAdd={addTrack}
          onFill={() => addColor('#000000', trackMenu.id, trackMenu.at)}
          onText={() => addText(trackMenu.id, trackMenu.at)}
          onEffect={() => addEffectLayer(trackMenu.id, trackMenu.at)}
          onPaste={
            useCompose.getState().hasCopy()
              ? () => useCompose.getState().pasteClips(trackMenu.at)
              : undefined
          }
          tracks={tracks}
        />
      )}

      {markerMenu && (
        <MarkerContextMenu
          id={markerMenu.id}
          x={markerMenu.x}
          y={markerMenu.y}
          onRename={(id) => {
            setMarkerMenu(null)
            setSelectedMarkerId(id)
            setEditingMarkerId(id)
          }}
          onRemove={(id) => {
            removeMarker(id)
            setMarkerMenu(null)
            setSelectedMarkerId(null)
            setEditingMarkerId(null)
          }}
          onClose={() => setMarkerMenu(null)}
        />
      )}
    </div>
  )
}

/** Контекстное меню метки (ПКМ): только «Переименовать» и «Удалить». */
function MarkerContextMenu({
  id,
  x,
  y,
  onRename,
  onRemove,
  onClose,
}: {
  id: string
  x: number
  y: number
  onRename: (id: string) => void
  onRemove: (id: string) => void
  onClose: () => void
}) {
  const marker = useCompose((state) => state.markers.find((item) => item.id === id))
  const boxRef = useRef<HTMLDivElement>(null)

  useEffect(() => {
    const onDown = (event: MouseEvent) => {
      if (boxRef.current?.contains(event.target as Node)) return
      onClose()
    }
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('mousedown', onDown)
    window.addEventListener('keydown', onKey)
    return () => {
      window.removeEventListener('mousedown', onDown)
      window.removeEventListener('keydown', onKey)
    }
  }, [onClose])

  if (!marker) return null

  const left = Math.max(8, Math.min(x, window.innerWidth - 180))
  const top = Math.max(8, Math.min(y, window.innerHeight - 90))

  return (
    <div
      ref={boxRef}
      style={{ left, top }}
      className="fixed z-50 w-[168px] rounded-xl border border-line bg-surface-2 p-1 shadow-xl"
      onMouseDown={(event) => event.stopPropagation()}
      onContextMenu={(event) => event.preventDefault()}
    >
      <button
        type="button"
        onClick={() => onRename(marker.id)}
        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] text-ink transition-colors hover:bg-surface-3"
      >
        <Pencil size={12} className="text-ink-dim" />
        Переименовать
      </button>
      <button
        type="button"
        onClick={() => onRemove(marker.id)}
        className="flex w-full items-center gap-2 rounded-lg px-2.5 py-1.5 text-left text-[12px] text-danger/90 transition-colors hover:bg-danger/10 hover:text-danger"
      >
        <Trash2 size={12} />
        Удалить
      </button>
    </div>
  )
}

/**
 * Красная игла — отдельной частью: перерисовывается только она сама, а не
 * весь таймлайн. ``head`` — с головкой, для линейки. Если передан ``onGrab``,
 * за красную линию можно взяться прямо поверх дорожек.
 */
function PlayheadLine({
  scale,
  head = false,
  onGrab,
  onContextMenu,
}: {
  scale: number
  head?: boolean
  onGrab?: (event: React.MouseEvent) => void
  onContextMenu?: (event: React.MouseEvent) => void
}) {
  const playhead = useCompose((state) => state.playhead)
  const [overKey, setOverKey] = useState(false)

  const keyDiamondAt = (x: number, y: number): HTMLElement | null => {
    const hits = document.elementsFromPoint(x, y)
    for (const el of hits) {
      if (el instanceof HTMLElement && el.dataset.keyDiamond === '1') return el
    }
    return null
  }

  const dpr = window.devicePixelRatio || 1
  const left = Math.round(playhead * scale * dpr) / dpr
  const lineWidth = Math.max(1, Math.round(dpr)) / dpr

  return (
    <div
      className="pointer-events-none absolute top-0 z-20 h-full bg-danger"
      style={{ left, width: lineWidth }}
    >
      {head && <div className="-ml-[4px] h-2.5 w-[9px] rounded-b-sm bg-danger" />}
      {onGrab && (
        <div
          onMouseMove={(event) => {
            if (head) return
            const hit = Boolean(keyDiamondAt(event.clientX, event.clientY))
            setOverKey((was) => (was === hit ? was : hit))
          }}
          onMouseLeave={() => {
            if (!head && overKey) setOverKey(false)
          }}
          onMouseDown={(event) => {
            if (event.button !== 0) return
            if (!head) {
              const diamond = keyDiamondAt(event.clientX, event.clientY)
              if (diamond) {
                event.preventDefault()
                event.stopPropagation()
                diamond.dispatchEvent(
                  new MouseEvent('mousedown', {
                    bubbles: true,
                    cancelable: true,
                    button: event.button,
                    buttons: event.buttons,
                    clientX: event.clientX,
                    clientY: event.clientY,
                    shiftKey: event.shiftKey,
                    ctrlKey: event.ctrlKey,
                    metaKey: event.metaKey,
                    altKey: event.altKey,
                  }),
                )
                return
              }
            }
            event.preventDefault()
            event.stopPropagation()
            onGrab(event)
          }}
          onContextMenu={(event) => {
            if (!head) {
              const diamond = keyDiamondAt(event.clientX, event.clientY)
              if (diamond) {
                event.preventDefault()
                event.stopPropagation()
                diamond.dispatchEvent(
                  new MouseEvent('contextmenu', {
                    bubbles: true,
                    cancelable: true,
                    button: 2,
                    clientX: event.clientX,
                    clientY: event.clientY,
                  }),
                )
                return
              }
            }
            if (!onContextMenu) return
            event.preventDefault()
            event.stopPropagation()
            onContextMenu(event)
          }}
          title={
            head
              ? 'Нажмите — снять выделение · потяните — сдвинуть иглу без сброса выделения'
              : 'Нажмите — выбрать клип под иглой · потяните — сдвинуть иглу'
          }
          className={`pointer-events-auto absolute inset-y-0 -left-[5px] w-[11px] ${
            !head && overKey ? 'cursor-pointer' : 'cursor-ew-resize'
          }`}
        />
      )}
    </div>
  )
}

/** Время иглы на панели — тоже само по себе, по той же причине. */
function PlayheadTime({ fps }: { fps: number }) {
  const playhead = useCompose((state) => state.playhead)
  return <>{frameCode(playhead, fps)}</>
}
