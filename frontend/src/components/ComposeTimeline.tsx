import { timeBySpeech, useSpeech } from '../lib/speech'
import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import {
  ChevronDown,
  ChevronRight,
  FlagTriangleLeft,
  FlagTriangleRight,
  ChevronsDownUp,
  ChevronsUpDown,
  Layers,
  Mic,
  Link2,
  Loader2,
  Magnet,
  Music2 as MusicTrack,
  PaintBucket,
  Type,
  Music2,
  Pause,
  Play as PlayIcon,
  Repeat,
  Scissors,
  SkipBack,
  Trash2,
  Undo2,
  VolumeX,
  X,
  Scan,
  ZoomIn,
  ZoomOut,
} from 'lucide-react'
import { VolumeControl } from './VolumeControl'
import { usePreviewReady } from '../hooks/useComposePlayer'
import { PEAKS_PER_SECOND, type VoiceRecording } from '../hooks/useVoiceRecorder'
import { setMagnet, useMagnet } from '../lib/magnet'
import { api } from '../lib/api'
import { plural, timecode } from '../lib/format'
import { cutTimes, frameCode, scenesOf, useFrames } from '../lib/scenes'
import { EASES, groupOf, hasKeys, hasPlaceKeys, KEY_NEAR, keyTimes, valueAt } from '../composeAnim'
import { KeyBar } from './ComposeAnimUi'
import { SceneStrip } from './SceneStrip'
import {
  clipEdges,
  magnets,
  withGroups,
  dbToGain,
  gainToDb,
  MAX_DB,
  MAX_SCALE,
  MAX_TRACKS,
  MIN_CLIP_SECONDS,
  MIN_DB,
  shareToVolume,
  snap,
  snapFrame,
  trackAudible,
  trackColor,
  waveHeight,
  WAVE_FLOOR_MAX,
  WAVE_FLOOR_MIN,
  trackNumber,
  volumeLabel,
  volumeShare,
  useCompose,
  MAX_SPEED,
  MIN_SPEED,
  isCropped,
  newMask,
  speedOf,
  type ComposeClip,
  type ComposeTrack,
} from '../composeStore'
import { useStore } from '../store'
import { EFFECTS, effectParams, targetOf } from '../composeEffects'
import { IconButton } from './ui'
import { CrossFadeMenu, FadeCurveMenu } from './FadeCurveMenu'
import { fadeClip, shownCurve } from '../lib/fades'

/** Радиус прилипания и ширина уголка для растягивания, в пикселях. */
const SNAP_PIXELS = 8
/** Полоса у края клипа, за которую тянут длину. Шире — мешала двигать сам клип. */
const GRIP_PIXELS = 7

/**
 * Что копировали последним — ключи или клипы: от этого зависит, что вставит
 * Ctrl+V. Общее на весь таймлайн: копируют и клавишами, и из меню ключа.
 */
const copied: { kind: 'keys' | 'clips' } = { kind: 'clips' }
/**
 * Уголок затухания. Заметно крупнее края растягивания и живёт только в
 * верхней части клипа: попадать в него мышью с точностью до пикселя не
 * придётся, а тянуть длину можно всей остальной высотой.
 */
const FADE_CORNER = 18
/** Игла липнет к краям клипов, но слабее, чем клипы друг к другу. */
const PLAYHEAD_SNAP = 6
/** Сдвиг, после которого нажатие считается протяжкой, а не щелчком. */
const DRAG_START = 4
/** Ближе этого к краю видимой части таймлайн едет за перетаскиваемым. */
const FOLLOW_EDGE = 40
/**
 * Кнопки панели таймлайна сужаются плавно вместе с панелью: от 28 точек при
 * ширине панели 720 и больше до 20 при 474 (окно 1150 с растянутыми
 * колонками). Уже 720 прячутся разделители и время иглы (оно видно на самом
 * таймлайне). Так видны все кнопки, а не обрезаются и не налезают друг на
 * друга; ступенями кнопки заметно прыгали.
 */
const TOOL = 'h-7 w-[clamp(20px,calc(4.6px_+_3.25cqw),28px)]'
/** Зазор между кнопками — тоже плавно, от нуля до двух точек. */
const TOOL_GAP = 'gap-[clamp(0px,calc((100cqw_-_474px)/43),2px)]'
const DIVIDER = 'mx-0.5 hidden h-4 w-px bg-line-soft @[720px]:block'
/** Быстрее этого (точек за шаг в 16 мс) он не едет. */
const FOLLOW_MAX = 30
/** Обычная высота дорожек. Одинаковая: при монтаже звук не менее важен картинки. */
export const TRACK_HEIGHT = 74
/** Сжатые дорожки: когда их много, а места мало. Клавиша «Ё». */
export const COMPACT_HEIGHT = 26
/** Пределы своей высоты дорожки: её тянут за верхний или нижний край колонки. */
export const TRACK_MIN = 40
export const TRACK_MAX = 260

/** Высота дорожки: своя, если задана, а в сжатом виде — у всех одна. */
export function heightOf(track: ComposeTrack, compact: boolean): number {
  if (compact) return COMPACT_HEIGHT
  return Math.min(TRACK_MAX, Math.max(TRACK_MIN, track.height ?? TRACK_HEIGHT))
}

/** Номер дорожки по высоте от верха первой дорожки; −1 — выше всех. */
function rowAtOffset(tracks: ComposeTrack[], compact: boolean, offset: number): number {
  if (offset < 0) return -1
  let top = 0
  for (let index = 0; index < tracks.length; index++) {
    top += heightOf(tracks[index], compact)
    if (offset < top) return index
  }
  return tracks.length
}
/** Ширина колонки с названиями дорожек по умолчанию и её пределы. */
export const HEAD_DEFAULT = 150
const HEAD_MIN = 24
const HEAD_MAX = 320
/** С этой ширины в колонке помещается название. */
const NAME_FROM = 58
/** А с этой — и ползунок уровня. Прятался он раньше, при 118 пикселях: места
 *  под ним оставалось ещё на треть колонки. */
const LEVEL_FROM = 80
/** В сжатых дорожках ползунок стоит в ряд с названием — ему нужно больше. */
const LEVEL_NARROW_FROM = 150
/** Линейка времени над дорожками. */
export const RULER_HEIGHT = 24
/** Панель кнопок над таймлайном. */
export const TOOLBAR_HEIGHT = 36
/** Пустой запас справа, чтобы было куда тащить клипы. */
const TAIL_SECONDS = 8
/** Дальше половины клипа затухание не тянется — оно съело бы весь кусок. */
const MAX_FADE_RATIO = 0.5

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
      /** Над верхней дорожкой появилась призрачная — для этого клипа. */
      ghost?: boolean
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
  | { kind: 'playhead' }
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
    start: () => void
    stop: () => void
  }
}) {
  const tracks = useCompose((state) => state.tracks)
  const playhead = useCompose((state) => state.playhead)
  const cue = useCompose((state) => state.cue)
  const selected = useCompose((state) => state.selected)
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
  const addTrack = useCompose((state) => state.addTrack)
  const removeTrack = useCompose((state) => state.removeTrack)
  const moveTrack = useCompose((state) => state.moveTrack)
  const renameTrack = useCompose((state) => state.renameTrack)
  const setTrackLevel = useCompose((state) => state.setTrackLevel)
  const updateClip = useCompose((state) => state.updateClip)
  const markIn = useCompose((state) => state.markIn)
  const markOut = useCompose((state) => state.markOut)
  const clearMarks = useCompose((state) => state.clearMarks)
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
  const waveFloor = useCompose((state) => state.waveFloor)

  const [dropAt, setDropAt] = useState<number | null>(null)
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
  const canvas = useRef<HTMLDivElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  // Видимая часть полотна — рисуем только клипы около неё. Игла двигается
  // каждые 40 мс, и таймлайн каждый раз перерисовывался со всеми клипами:
  // с полутысячей субтитров на дорожке он тормозил и при прокрутке, и при
  // просмотре, а куски просмотра не успевали загрузиться.
  const [view, setView] = useState({ left: 0, width: 4000 })
  const syncView = useCallback(() => {
    const element = scroller.current
    if (!element) return
    const left = element.scrollLeft
    const width = element.clientWidth || 4000
    setView((was) =>
      Math.abs(was.left - left) < width / 4 && was.width === width ? was : { left, width },
    )
  }, [])
  useEffect(() => {
    syncView()
    window.addEventListener('resize', syncView)
    return () => window.removeEventListener('resize', syncView)
  }, [syncView])
  /** Куда поставить прокрутку, когда масштаб сменится: игла и её место на экране. */
  const pendingScroll = useRef<{ playhead: number; keep: number } | null>(null)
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
  const span = Math.max(duration + TAIL_SECONDS, 20)
  const width = span * scale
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
      const track = state.tracks[row] ?? state.tracks.find((item) => item.kind === 'video')
      if (!track) return
      const inside = row >= 0 && row < state.tracks.length
      const at = inside
        ? snap(
            secondsAt(detail.at.x),
            magnets(state.tracks, [], state.playhead),
            (SNAP_PIXELS * 2) / state.scale,
          )
        : state.tracks
            .flatMap((item) => item.clips)
            .reduce((end, clip) => Math.max(end, clip.start + clip.duration), 0)
      onDropFile(path, Math.max(0, at), track.id, detail.at)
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
        // Лёгкое прилипание к краям клипов: метки I и O чаще всего ставят
        // ровно по границе куска, а попасть в неё на глаз невозможно.
        state.setPlayhead(snap(at, clipEdges(state.tracks), PLAYHEAD_SNAP / state.scale))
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
        const limit = clip.duration * MAX_FADE_RATIO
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
        // Выше верхней дорожки — над ней встаёт призрачная, и клип едет туда.
        // Только картинка: звук живёт внизу, над видео ему места нет.
        if (row < 0 && !current.ghost) {
          const video = state.tracks.some(
            (track) => track.kind === 'video' && track.clips.some((clip) => current.ids.includes(clip.id)),
          )
          if (video && state.openGhostTrack()) {
            current.ghost = true
            // Все дорожки съехали на одну вниз — и та, где клип сейчас.
            current.row += 1
          }
        }
        if (row < 0 && current.ghost) row = 0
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
        const points = magnets(state.tracks, family, state.playhead)
        let shift = at - current.grab - anchor.start
        let best = SNAP_PIXELS / state.scale
        let pull: number | null = null
        for (const clip of clips) {
          for (const edge of [clip.start, clip.start + clip.duration]) {
            for (const point of points) {
              const gap = point - (edge + shift)
              if (Math.abs(gap) < best) {
                best = Math.abs(gap)
                pull = gap
              }
            }
          }
        }
        if (pull !== null) shift += pull
        else {
          const rate = state.fps || 30
          shift = Math.round((anchor.start + shift) * rate) / rate - anchor.start
        }
        if (Math.abs(shift) > 1e-6) state.moveClips(current.ids, shift)
        return
      }

      const origin = current.clip
      const found = state.findClip(current.id)
      if (!found) return
      const points = magnets(state.tracks, withGroups(state.tracks, [current.id]), state.playhead)
      const nearby = SNAP_PIXELS / state.scale
      // Края тоже встают на кадр, если не прилипли ни к чему.
      const place = (value: number, list: number[], within: number) =>
        snapFrame(value, list, within, state.fps)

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
        state.resizeClip(
          current.id,
          current.side === 'right' ? origin.start : Math.max(0, end0 - length),
          length,
          origin.sourceIn,
          chosen,
        )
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
          end = Math.max(end, origin.start + MIN_CLIP_SECONDS)
          end = Math.min(end, origin.start + origin.duration + origin.sourceIn / speed)
          const length = end - origin.start
          state.resizeClip(
            current.id,
            origin.start,
            length,
            origin.sourceIn + (origin.duration - length) * speed,
          )
        } else {
          let begin = place(at, points, nearby)
          begin = Math.min(begin, origin.start + origin.duration - MIN_CLIP_SECONDS)
          begin = Math.max(begin, origin.start - tail, 0)
          state.resizeClip(current.id, begin, origin.duration - (begin - origin.start), origin.sourceIn)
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
      } else {
        let begin = place(at, points, nearby)
        begin = Math.min(begin, origin.start + origin.duration - MIN_CLIP_SECONDS)
        const shift = begin - origin.start
        // Тянем за левый край — у ролика вместе с началом уезжает и точка,
        // с которой он играет: иначе кусок «съезжал» бы по содержимому.
        // У картинки, надписи и заливки нет файла с началом — их тянут влево
        // сколько угодно; упираться в «начало файла» может только ролик.
        const sourceless = origin.kind === 'image' || origin.kind === 'text' || origin.kind === 'color'
        const sourceIn = sourceless ? 0 : Math.max(0, origin.sourceIn + shift * speed)
        const limited = sourceless ? begin : origin.start + (sourceIn - origin.sourceIn) / speed
        state.resizeClip(
          current.id,
          Math.max(0, limited),
          origin.duration - (limited - origin.start),
          sourceIn,
        )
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
        if (current.ghost) state.closeGhostTracks()
        if (current.started) {
          state.settleOverlaps(current.ids)
        } else {
          // Нажали по клипу, не сдвинув, — игла встаёт туда, где нажали, как
          // и на пустом месте дорожки. Выделение клипа при этом остаётся.
          state.setPlayhead(
            snap(current.clickAt, clipEdges(state.tracks), PLAYHEAD_SNAP / state.scale),
          )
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
        state.setPlayhead(
          snap(current.fromAt, clipEdges(state.tracks), PLAYHEAD_SNAP / state.scale),
        )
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
            state.setPlayhead(state.playhead + (forward ? frame : -frame))
            return
          }
          const points = editPoints(state.tracks, state.fps || 30)
          const here = state.playhead
          const next = forward
            ? points.find((at) => at > here + frame / 2)
            : [...points].reverse().find((at) => at < here - frame / 2)
          if (next !== undefined) state.setPlayhead(next)
          return
        }
        if (event.key === 'Home') {
          event.preventDefault()
          state.setPlayhead(0)
          return
        }
        if (event.key === 'End') {
          event.preventDefault()
          state.setPlayhead(state.duration())
          return
        }
      }

      // Ctrl+↑ (или Shift+↑) — волна крупнее (видны тихие места), ↓ — мельче
      // (видны только громкие). Шаг — 6 дБ, вдвое по громкости. Shift — потому
      // что так же Shift+←/→ ходят по склейкам: его и пробуют первым.
      if (
        (event.ctrlKey || event.metaKey || event.shiftKey) &&
        (event.key === 'ArrowUp' || event.key === 'ArrowDown')
      ) {
        event.preventDefault()
        const state = useCompose.getState()
        const next = state.waveFloor + (event.key === 'ArrowUp' ? -6 : 6)
        state.setWaveFloor(next)
        const shown = Math.min(WAVE_FLOOR_MAX, Math.max(WAVE_FLOOR_MIN, next))
        toast(`Волна звука: видно всё громче ${String(shown).replace('-', '−')} дБ`, 'info', 'wave-floor')
        return
      }

      // Ctrl+Z и Ctrl+A — то же, что и везде. Без своей обработки Ctrl+A
      // выделял всю страницу, а отменять правку было нечем.
      if (event.ctrlKey || event.metaKey) {
        if (key === 'z' || key === 'я') {
          event.preventDefault()
          useCompose.getState().undo()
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
        // Пока кусок готовится, пробел тоже останавливает: передумали
        // смотреть — ждать сборки незачем.
        if (player.playing || player.preparing) player.stop()
        else player.start()
      } else if ((key === 'j' || key === 'о' || key === 'l' || key === 'д') && !event.shiftKey) {
        // J / L — перемотка на 5 секунд назад и вперёд, зажатая — дальше.
        // Просмотр в обратную сторону не играет (куски собираются со звуком
        // вперёд), поэтому оба — прыжком. Шёл просмотр — продолжается с
        // нового места. Вперёд — не дальше конца монтажа.
        event.preventDefault()
        const was = player.playing || player.preparing
        if (was) player.stop()
        const state = useCompose.getState()
        const end = Math.max(0, ...state.tracks.flatMap((track) => track.clips.map((clip) => clip.start + clip.duration)))
        const step = key === 'j' || key === 'о' ? -5 : 5
        followPlayhead.current = true
        state.setPlayhead(Math.min(end, Math.max(0, state.playhead + step)))
        if (was) player.start()
      } else if (key === 'k' || key === 'л') {
        // K — ключ под иглой у настройки с включёнными часиками (Shift+K —
        // убрать ключ под иглой). Часиков нет — K, как в монтажных
        // программах, запускает и останавливает просмотр.
        event.preventDefault()
        const state = useCompose.getState()
        const focus = state.animFocus
        const clip = state.tracks
          .flatMap((track) => track.clips)
          .find((item) => state.selected.includes(item.id) && focus && groupOf(item, focus))
        if (!clip || !focus) {
          if (player.playing || player.preparing) player.stop()
          else player.start()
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
        if (ids.length) removeClips(ids)
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [splitAtPlayhead, removeClips, markIn, markOut, groupClips, ungroupClips, player, toast])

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
  const minScale = useCallback(() => {
    const view = scroller.current
    const full = useCompose.getState().duration()
    if (!view || full <= 0) return 4
    const fit = (view.clientWidth - 24) / full
    return Math.max(0.05, Math.min(4, fit))
  }, [])

  /**
   * Просмотр идёт или иглу перемотали J/L — таймлайн листается за ней
   * страницами, как в монтажных программах: ушла за правый край — она
   * встаёт у левого, ушла за левый — тоже. Без этого на сильном приближении
   * игла за секунду уезжала за край и «пропадала». Пока просмотра нет, вид
   * не трогаем: человек мог отлистать в сторону нарочно.
   */
  const followPlayhead = useRef(false)
  useEffect(() => {
    const view = scroller.current
    if (!view || !(player.playing || followPlayhead.current)) return
    followPlayhead.current = false
    const x = playhead * scale
    const margin = Math.min(40, view.clientWidth / 10)
    if (x < view.scrollLeft || x > view.scrollLeft + view.clientWidth - margin) {
      view.scrollLeft = Math.max(0, x - margin)
      if (rulerBox.current) rulerBox.current.scrollLeft = view.scrollLeft
      if (hbar.current) hbar.current.scrollLeft = view.scrollLeft
    }
  }, [playhead, scale, player.playing])

  const keepPlayhead = (next: number) => {
    const view = scroller.current
    if (!view) return
    const state = useCompose.getState()
    const wasAt = state.playhead * state.scale - view.scrollLeft
    const inside = wasAt >= 0 && wasAt <= view.clientWidth
    const keep = inside ? wasAt : view.clientWidth / 2
    // Масштаб упёрся в предел — перерисовки не будет, и поправка ждала бы
    // следующего щелчка с устаревшими числами.
    if (next === state.scale) return
    pendingScroll.current = { playhead: state.playhead, keep }
    setScale(next)
  }

  // Прокрутку под новый масштаб правим до того, как окно нарисует кадр.
  // Прежде её правили таймером уже после отрисовки, и каждый щелчок колеса
  // давал два кадра подряд — дорожка в новом масштабе на старом месте, потом
  // на новом, — что читалось как двоение всего, что лежит на таймлайне. Кадры
  // отрисовки тут не нужны, поэтому и в свёрнутом окне это работает.
  useLayoutEffect(() => {
    const target = pendingScroll.current
    const view = scroller.current
    if (!target || !view) return
    pendingScroll.current = null
    view.scrollLeft = Math.max(0, target.playhead * scale - target.keep)
  }, [scale])

  // Линейка и нижняя полоса прокрутки идут за дорожками по событию
  // прокрутки, а когда прокрутку ставит сама программа (смена масштаба,
  // перемотка), события порой нет — линейка оставалась на прежнем месте:
  // время на ней врало, а головка иглы уезжала за край. Сверяем их после
  // каждой отрисовки — это одно сравнение чисел.
  useLayoutEffect(() => {
    const left = scroller.current?.scrollLeft
    if (left === undefined) return
    if (rulerBox.current && rulerBox.current.scrollLeft !== left) rulerBox.current.scrollLeft = left
    if (hbar.current && hbar.current.scrollLeft !== left) hbar.current.scrollLeft = left
  })

  const onWheel = (event: WheelEvent) => {
    event.preventDefault()
    // С Ctrl колесо листает дорожки — и только: масштаб при этом не трогаем.
    if (event.ctrlKey || event.metaKey) {
      if (vscroll.current) vscroll.current.scrollTop += event.deltaY
      return
    }
    const state = useCompose.getState()
    keepPlayhead(
      Math.min(MAX_SCALE, Math.max(minScale(), state.scale * (event.deltaY < 0 ? 1.15 : 1 / 1.15))),
    )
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
      <div className="@container flex h-9 shrink-0 items-center gap-1 border-b border-line-soft px-1.5 @[720px]:gap-2 @[720px]:px-2">
        {/* Слева: что делают с клипами и дорожками */}
        <div className={`flex min-w-0 flex-auto items-center overflow-hidden ${TOOL_GAP}`}>
          <IconButton className={TOOL}
            title="Отменить последнее действие (Ctrl+Z)"
            onClick={() => useCompose.getState().undo()}
          >
            <Undo2 size={14} />
          </IconButton>

          <span className={DIVIDER} />

          <IconButton className={TOOL} title="Разрезать клип под иглой (S)" onClick={() => splitAtPlayhead()}>
            <Scissors size={14} />
          </IconButton>
          <IconButton className={TOOL}
            title="Удалить выбранное (Delete)"
            onClick={() => selected.length && removeClips(selected)}
            disabled={!selected.length}
          >
            <Trash2 size={14} />
          </IconButton>

          <span className={DIVIDER} />

          <IconButton className={TOOL}
            title="Добавить видеодорожку — она ляжет верхним слоем"
            onClick={() => addTrack('video')}
            disabled={tracks.length >= MAX_TRACKS}
          >
            <Layers size={14} />
          </IconButton>
          <IconButton className={TOOL}
            title="Добавить звуковую дорожку"
            onClick={() => addTrack('audio')}
            disabled={tracks.length >= MAX_TRACKS}
          >
            <MusicTrack size={14} />
          </IconButton>

          <span className={DIVIDER} />

          <IconButton className={TOOL}
            title="Положить заливку под иглу: сплошной цвет под картинки с полями, под заставку или полосой поверх кадра"
            onClick={() => addColor('#101018')}
          >
            <PaintBucket size={14} />
          </IconButton>
          <IconButton className={TOOL}
            title="Положить надпись под иглу: субтитр, заголовок или подпись поверх кадра"
            onClick={() => addText()}
          >
            <Type size={14} />
          </IconButton>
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
                  ? 'Пауза (пробел или K)'
                  : 'Смотреть с иглы (пробел или K). J и L — на 5 секунд назад и вперёд'
            }
            onClick={() => (player.playing || player.preparing ? player.stop() : player.start())}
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
            popupClassName="@[800px]:hidden"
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
            className="ml-0.5 hidden w-[64px] @[800px]:block"
          />
        </div>

        {/* Справа: как выглядит сам таймлайн. Где стоит игла и что уйдёт в
            файл, видно на самом таймлайне — метками и её чертой, поэтому
            словами это здесь не повторяем: место на панели дороже. */}
        <div className={`flex min-w-0 flex-auto items-center justify-end overflow-hidden ${TOOL_GAP}`}>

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
            title="Сжать дорожки, чтобы поместились все (Ё)"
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
            onClick={() => keepPlayhead(Math.min(MAX_SCALE, scale * 1.4))}
          >
            <ZoomIn size={14} />
          </IconButton>
          <IconButton className={TOOL}
            title="Показать монтаж целиком"
            onClick={() => {
              // До этого же места доходит и колесо, только за полтора десятка
              // щелчков. Длинный монтаж хочется увидеть разом, а не искать
              // его край.
              const fit = minScale()
              if (fit === useCompose.getState().scale) {
                if (scroller.current) scroller.current.scrollLeft = 0
                return
              }
              pendingScroll.current = { playhead: 0, keep: 0 }
              setScale(fit)
            }}
          >
            <Scan size={14} />
          </IconButton>
          {/* Где стоит игла — у самого края панели. Текст можно выделить и
              скопировать: остальное окно выделять запрещено, чтобы не мешать
              перетаскиванию, и время вместе с ним не копировалось. */}
          {/* Поставлены флажки — здесь длина отрезка между ними: по ней
              выверяют тайминги. Нет флажков — где стоит игла. */}
          {marked ? (
            <span
              className="hidden shrink-0 cursor-text select-text font-mono text-[11px] tabular-nums text-accent-soft @[720px]:inline"
              title="Длина отрезка между флажками: минуты, секунды и кадры"
            >
              ⟷ {frameCode(markedSpan, fps)}
            </span>
          ) : (
            <span
              className="hidden shrink-0 cursor-text select-text font-mono text-[11px] tabular-nums text-ink-dim @[720px]:inline"
              title="Где стоит игла: минуты, секунды и номер кадра в секунде"
            >
              {frameCode(playhead, fps)}
            </span>
          )}
        </div>
      </div>

      {/* Слева названия дорожек, справа само полотно. Прокручиваются они
          вместе по высоте, а вбок — только полотно. `items-start` обязателен:
          иначе полотно растягивается лишь на видимую высоту, прокручивается
          по высоте само (вбок-прокрутка тянет за собой и вертикальную), и
          когда дорожки перестают влезать, названия и дорожки разъезжаются. */}
      <div className="flex shrink-0">
        <div
          className="shrink-0 border-b border-r border-line-soft bg-surface"
          style={{ width: headWidth, height: RULER_HEIGHT }}
        />
        <div ref={rulerBox} className="relative min-w-0 flex-1 overflow-hidden">
          <div style={{ width, minWidth: '100%' }} className="relative select-none">
            <Ruler
              span={span}
              scale={scale}
              fps={fps}
              renderIn={renderIn}
              renderOut={renderOut}
              duration={duration}
              onSeek={(at) => {
                // Нажатие по линейке заодно снимает выделение клипов: иначе
                // ради этого приходилось искать пустое место на дорожке.
                select([])
                drag.current = { kind: 'playhead' }
                setPlayhead(at)
              }}
            />
            {/* Головки игл — на линейке, сами иглы — по дорожкам ниже. */}
            <div
              className="pointer-events-none absolute top-0 z-20 h-full w-px bg-danger"
              style={{ left: playhead * scale }}
            >
              <div className="-ml-[5px] h-2.5 w-2.5 rounded-b-sm bg-danger" />
            </div>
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
          onRename={renameTrack}
          onLevel={setTrackLevel}
          onMenu={(event, id) => {
            event.preventDefault()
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
          const left = event.currentTarget.scrollLeft
          if (hbar.current && hbar.current.scrollLeft !== left) hbar.current.scrollLeft = left
          if (rulerBox.current) rulerBox.current.scrollLeft = left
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
              }`}
              style={{ height: heightFor(track) }}
              onMouseDown={(event) => {
                if (event.button !== 0 || event.target !== event.currentTarget) return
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
                  snapFrame(at, magnets(tracks, [], playhead), (SNAP_PIXELS * 2) / scale, useCompose.getState().fps),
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
                    ((clip.start + clip.duration) * scale >= view.left - view.width &&
                      clip.start * scale <= view.left + 2 * view.width),
                )
                .sort((a, b) => a.start - b.start)
                .map((clip) => (
                <ClipBox
                  key={clip.id}
                  clip={clip}
                  trackLevel={track.level}
                  scale={scale}
                  height={heightFor(track)}
                  active={selected.includes(clip.id)}
                  onGrab={(event, where) => {
                    const state = useCompose.getState()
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
                    const ids = many
                      ? [...new Set([...state.selected, clip.id])]
                      : state.selected.includes(clip.id) && state.selected.length > 1
                        ? state.selected
                        : [clip.id]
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
                  }}
                  onMute={() => updateClip(clip.id, { muted: !clip.muted })}
                  onLevel={(top, height) => {
                    useCompose.getState().mark()
                    select([clip.id])
                    drag.current = { kind: 'level', id: clip.id, top, height }
                  }}
                  onMenu={(event) => {
                    event.preventDefault()
                    // В зоне перехода — выбор его формы, как в монтажных
                    // программах; в остальном клипе — обычное меню.
                    const pair = crossfadeAt(track, secondsAt(event.clientX))
                    if (pair) {
                      setFadeMenu({ x: event.clientX, y: event.clientY, lower: pair.lower, upper: pair.upper })
                      return
                    }
                    const state = useCompose.getState()
                    if (!state.selected.includes(clip.id)) select([clip.id])
                    setMenu({ x: event.clientX, y: event.clientY, id: clip.id })
                  }}
                  onFadeMenu={(event, side) => {
                    event.preventDefault()
                    event.stopPropagation()
                    setFadeMenu({ x: event.clientX, y: event.clientY, id: clip.id, side })
                  }}
                />
              ))}

              {/* Перекрестье в зоне наложения — знак перехода, как в
                  монтажных программах: видно, что клипы не просто налезли
                  друг на друга, а перетекают один в другой. */}
              {crossfades(track).map((zone) => (
                <div
                  key={`${zone.from}-${zone.to}`}
                  className="pointer-events-none absolute top-0 overflow-hidden bg-accent/10 ring-1 ring-inset ring-accent/40"
                  style={{
                    left: zone.from * scale,
                    width: Math.max((zone.to - zone.from) * scale, 2),
                    height: heightFor(track) - 1,
                  }}
                >
                  <svg className="h-full w-full" viewBox="0 0 100 100" preserveAspectRatio="none">
                    <line x1="0" y1="100" x2="100" y2="0" className="stroke-accent-soft" strokeWidth="1" vectorEffect="non-scaling-stroke" />
                    <line x1="0" y1="0" x2="100" y2="100" className="stroke-accent-soft" strokeWidth="1" vectorEffect="non-scaling-stroke" />
                  </svg>
                </div>
              ))}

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
                      heights={recording.live.peaks.map((value) => waveHeight(value, waveFloor))}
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
              выделения, правая кнопка — меню с новыми дорожками. */}
          <div
            className="min-h-0 flex-1"
            onMouseDown={(event) => {
              if (event.button !== 0 || event.target !== event.currentTarget) return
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
          />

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

          {/* Игла поверх всего */}
          <div
            className="pointer-events-none absolute top-0 z-20 h-full w-px bg-danger"
            style={{ left: playhead * scale }}
          />
          {/* Белая игла — откуда начали смотреть; во время просмотра
              нажатия по таймлайну двигают её, а не красную. */}
          {cue !== null && (
            <div
              className="pointer-events-none absolute top-0 z-20 h-full w-px bg-white/85"
              style={{ left: cue * scale }}
              title="Отсюда начнётся просмотр после остановки"
            />
          )}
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
            const left = event.currentTarget.scrollLeft
            if (scroller.current && scroller.current.scrollLeft !== left) scroller.current.scrollLeft = left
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
          onClose={() => setTrackMenu(null)}
          onRemove={() => removeTrack(trackMenu.id)}
          onAdd={addTrack}
          onFill={() => addColor('#101018', trackMenu.id, trackMenu.at)}
          onText={() => addText(trackMenu.id, trackMenu.at)}
          onPaste={
            useCompose.getState().hasCopy()
              ? () => useCompose.getState().pasteClips(trackMenu.at)
              : undefined
          }
          tracks={tracks}
        />
      )}
    </div>
  )
}

/**
 * Колонка с названиями дорожек — слева от полотна.
 *
 * У каждой дорожки свой цвет и номер: когда дорожек много, только по ним и
 * понятно, где что. Название человек задаёт сам, по умолчанию его нет —
 * пустая дорожка не должна кричать о себе. Ползунок задаёт уровень всей
 * дорожки разом: у звука это громкость, у видео — насколько видно то, что на
 * ней лежит.
 *
 * Колонку тянут за правую границу. Чем она уже, тем меньше в ней остаётся:
 * сначала уходит ползунок, потом название, и остаются цвет с номером.
 */
function TrackHeads({
  tracks,
  width,
  onWidth,
  onRename,
  onLevel,
  onMenu,
  onEmptyMenu,
  onMoveTrack,
  compact,
}: {
  tracks: ComposeTrack[]
  width: number
  onWidth: (value: number) => void
  compact: boolean
  onRename: (id: string, name: string) => void
  onLevel: (id: string, level: number) => void
  onMenu: (event: React.MouseEvent, id: string) => void
  onEmptyMenu: (event: React.MouseEvent) => void
  onMoveTrack: (id: string, to: number) => void
}) {
  const updateTrack = useCompose((state) => state.updateTrack)
  const trackFx = useCompose((state) => state.trackFx)
  const setTrackFx = useCompose((state) => state.setTrackFx)
  const grab = useRef<{ from: number; width: number } | null>(null)
  // Дорожку переставляют, потянув её за колонку с названием. Строки одной
  // высоты, поэтому место под курсором считается делением.
  const carry = useRef<{ id: string; kind: 'video' | 'audio'; top: number } | null>(null)
  const [dragging, setDragging] = useState<string | null>(null)
  const [dropRow, setDropRow] = useState<number | null>(null)

  useEffect(() => {
    const move = (event: MouseEvent) => {
      if (!grab.current) return
      const next = grab.current.width + (event.clientX - grab.current.from)
      onWidth(Math.round(Math.min(HEAD_MAX, Math.max(HEAD_MIN, next))))
    }
    const drop = () => {
      grab.current = null
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', drop)
    return () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', drop)
    }
  }, [onWidth])

  // Нажали на колонку дорожки — это может быть и правка названия, и
  // перетаскивание. Решаем по ходу мыши: сдвинулась по вертикали — тащим.
  const pending = useRef<{ id: string; kind: 'video' | 'audio'; top: number; y: number } | null>(null)
  useEffect(() => {
    const move = (event: MouseEvent) => {
      const held = pending.current
      if (!held || Math.abs(event.clientY - held.y) < DRAG_START) return
      pending.current = null
      // Если нажимали в поле названия, оно успело получить фокус и начать
      // выделение текста — снимаем и то, и другое.
      ;(document.activeElement as HTMLElement | null)?.blur?.()
      window.getSelection()?.removeAllRanges()
      carry.current = { id: held.id, kind: held.kind, top: held.top }
      setDragging(held.id)
      setDropRow(tracks.findIndex((track) => track.id === held.id))
    }
    const up = () => {
      pending.current = null
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
    return () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
    }
  }, [tracks])

  // Перетаскивание самой дорожки — отдельно от растягивания колонки.
  useEffect(() => {
    if (!dragging) return
    const move = (event: MouseEvent) => {
      const held = carry.current
      if (!held) return
      const row = rowAtOffset(tracks, compact, event.clientY - held.top)
      setDropRow(Math.min(tracks.length - 1, Math.max(0, row)))
    }
    const drop = () => {
      const held = carry.current
      if (held && dropRow !== null) onMoveTrack(held.id, dropRow)
      carry.current = null
      setDragging(null)
      setDropRow(null)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', drop)
    return () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', drop)
    }
  }, [dragging, dropRow, compact, tracks, onMoveTrack])

  const roomy = width >= NAME_FROM

  // Высоту дорожки тянут за верхний или нижний край её колонки: вверх за
  // верхний — дорожка выше, вниз — ниже; за нижний — наоборот. Двойное
  // нажатие по краю возвращает обычную высоту.
  const resize = useRef<{ id: string; from: number; height: number; side: 'top' | 'bottom' } | null>(null)
  useEffect(() => {
    const move = (event: MouseEvent) => {
      const held = resize.current
      if (!held) return
      const moved = event.clientY - held.from
      const next = held.side === 'top' ? held.height - moved : held.height + moved
      useCompose
        .getState()
        .setTrackHeight(held.id, Math.round(Math.min(TRACK_MAX, Math.max(TRACK_MIN, next))))
    }
    const drop = () => {
      resize.current = null
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', drop)
    return () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', drop)
    }
  }, [])
  const edge = (track: ComposeTrack, side: 'top' | 'bottom') =>
    compact ? null : (
      <div
        className={`absolute inset-x-0 z-10 h-[5px] cursor-ns-resize hover:bg-accent/40 ${
          side === 'top' ? 'top-0' : 'bottom-0'
        }`}
        title="Потяните, чтобы сделать дорожку выше или ниже. Двойное нажатие — обычная высота"
        onMouseDown={(event) => {
          if (event.button !== 0) return
          event.preventDefault()
          event.stopPropagation()
          if (event.detail >= 2) {
            useCompose.getState().setTrackHeight(track.id, undefined)
            return
          }
          resize.current = { id: track.id, from: event.clientY, height: heightOf(track, false), side }
        }}
      />
    )

  return (
    <div
      className="relative min-h-full shrink-0 border-r border-line bg-surface"
      style={{ width }}
      onContextMenu={(event) => {
        // Пустое место под дорожками — меню новых дорожек.
        if (event.target === event.currentTarget) onEmptyMenu(event)
      }}
    >

      {tracks.map((track) => {
        const colour = trackColor(tracks, track.id)
        const sound = track.kind === 'audio'
        // В низких дорожках ползунок встаёт рядом с названием, поэтому места
        // ему нужно больше: иначе от названия остаётся пара букв.
        const narrow = heightOf(track, compact) < 56
        const withLevel = width >= (narrow ? LEVEL_NARROW_FROM : LEVEL_FROM)
        return (
          <div
            key={track.id}
            className={`relative flex cursor-grab items-center gap-1.5 overflow-hidden border-b border-line-soft pr-1.5 active:cursor-grabbing ${
              dragging === track.id || track.ghost ? 'opacity-50' : ''
            } ${
              dropRow === tracks.indexOf(track) && dragging && dragging !== track.id
                ? 'ring-1 ring-inset ring-accent'
                : ''
            }`}
            style={{ height: heightOf(track, compact) }}
            onContextMenu={(event) => onMenu(event, track.id)}
            // Переставляют дорожку, потянув за любое место колонки: за номер,
            // за название, за пустоту рядом. Ползунок уровня — не в счёт.
            title="Потяните вверх или вниз, чтобы переставить дорожку"
            onMouseDown={(event) => {
              if (event.button !== 0) return
              const target = event.target as HTMLElement
              if (target instanceof HTMLInputElement && target.type === 'range') return
              if (!(target instanceof HTMLInputElement)) event.preventDefault()
              const box = event.currentTarget.parentElement?.getBoundingClientRect()
              pending.current = {
                id: track.id,
                kind: track.kind,
                top: box?.top ?? 0,
                y: event.clientY,
              }
            }}
          >
            {/* Цветная полоса с номером — то, что остаётся при любой ширине.
                За неё же дорожку и переставляют: потянул вверх или вниз —
                она встала на новое место. Видео и звук не смешиваются: слои
                считаются сверху вниз, и звук между картинками сбил бы
                порядок. */}
            <span
              className="flex h-full w-[18px] shrink-0 items-center justify-center font-mono text-[10px] font-semibold text-black/70"
              style={{ background: colour }}
            >
              {trackNumber(tracks, track.id)}
            </span>
            {edge(track, 'top')}
            {edge(track, 'bottom')}

            {roomy && (
              /* В обычной высоте название и ползунок стоят друг под другом, а
                 в сжатой — в один ряд: на двадцать шесть пикселей два ряда не
                 помещаются. */
              <div
                className={`flex min-w-0 flex-1 gap-1.5 ${
                  narrow ? 'items-center' : 'flex-col justify-center py-1'
                }`}
              >
                <div className={`flex min-w-0 items-center gap-1 ${narrow ? 'flex-1' : 'w-full'}`}>
                  <input
                    value={track.name ?? ''}
                    onChange={(event) => onRename(track.id, event.target.value)}
                    placeholder={track.kind === 'audio' ? 'Звук' : 'Видео'}
                    title="Название дорожки — нажмите, чтобы переименовать; потяните, чтобы переставить"
                    className="min-w-0 flex-1 cursor-grab truncate bg-transparent text-[11.5px] text-ink outline-none placeholder:text-ink-faint/60 focus:cursor-text"
                  />
                  {width >= BUTTONS_FROM && (
                    <TrackButtons
                      track={track}
                      fxOpen={trackFx === track.id}
                      onMute={() => updateTrack(track.id, { muted: !track.muted })}
                      onSolo={() => updateTrack(track.id, { solo: !track.solo })}
                      onFx={() => setTrackFx(trackFx === track.id ? null : track.id)}
                    />
                  )}
                </div>
                {withLevel && sound && (
                  // Число стоит под ползунком, а не рядом: в узкой колонке
                  // подпись съедала половину его длины, и попасть в нужное
                  // значение было нечем.
                  <div
                    className={`flex gap-1.5 ${
                      narrow ? 'w-[92px] shrink-0 items-center' : 'flex-col'
                    }`}
                  >
                    <input
                      type="range"
                      min={sound ? MIN_DB : 0}
                      max={sound ? MAX_DB : 100}
                      step={sound ? 0.5 : 1}
                      value={sound ? gainToDb(track.level) : Math.round(track.level * 100)}
                      onChange={(event) => {
                        const value = Number(event.target.value)
                        onLevel(track.id, sound ? dbToGain(value) : value / 100)
                      }}
                      // Двойное нажатие возвращает обычный уровень: задеть
                      // ползунок легко, а вспомнить, каким он был, — нет.
                      // Перехватываем до прыжка ползунка под курсор.
                      onMouseDown={(event) => {
                        if (event.detail < 2) return
                        event.preventDefault()
                        onLevel(track.id, 1)
                      }}
                      onDoubleClick={() => onLevel(track.id, 1)}
                      title={
                        sound
                          ? `Громкость дорожки ${volumeLabel(track.level)}`
                          : `Насколько видно эту дорожку: ${Math.round(track.level * 100)}%`
                      }
                      className="min-w-0 flex-1"
                    />
                    <span
                      className={`shrink-0 font-mono text-[9.5px] leading-none tabular-nums text-ink-faint ${
                        narrow ? 'w-[46px] text-right' : 'w-full text-center'
                      }`}
                    >
                      {volumeLabel(track.level)}
                    </span>
                  </div>
                )}
              </div>
            )}
          </div>
        )
      })}

      {/* Граница, за которую колонку тянут. */}
      <div
        className="absolute inset-y-0 right-0 z-10 w-[5px] cursor-col-resize hover:bg-accent/30"
        title="Потяните, чтобы сделать колонку шире или уже"
        onMouseDown={(event) => {
          event.preventDefault()
          grab.current = { from: event.clientX, width }
        }}
        onDoubleClick={() => onWidth(width > HEAD_MIN ? HEAD_MIN : HEAD_DEFAULT)}
      />
    </div>
  )
}

/** С какой ширины колонки у дорожки видны кнопки M, S и Fx. */
const BUTTONS_FROM = 120

/**
 * Кнопки дорожки, как в монтажных программах: M — выключить дорожку, S —
 * оставить только её (среди дорожек того же вида), Fx — эффекты на всю
 * дорожку. Подсвечены, когда включены; у Fx — когда эффекты есть.
 */
function TrackButtons({
  track,
  fxOpen,
  onMute,
  onSolo,
  onFx,
}: {
  track: ComposeTrack
  fxOpen: boolean
  onMute: () => void
  onSolo: () => void
  onFx: () => void
}) {
  const sound = track.kind === 'audio'
  const hasFx = (track.effects ?? []).some((effect) => effect.on)
  const base =
    'flex h-[18px] shrink-0 items-center justify-center rounded font-caps text-[9px] font-bold leading-none transition-colors'
  const idle = 'bg-surface-3/70 text-ink-faint hover:bg-surface-3 hover:text-ink'
  // Нажатие по кнопке не должно начинать перетаскивание дорожки.
  const stop = (event: React.MouseEvent) => {
    event.stopPropagation()
    event.preventDefault()
  }
  return (
    <div className="flex shrink-0 items-center gap-0.5" onMouseDown={stop}>
      <button
        type="button"
        onClick={onMute}
        title={
          sound
            ? 'Заглушить дорожку: её звук не слышно ни при просмотре, ни в готовом файле'
            : 'Скрыть дорожку: всё, что на ней лежит, пропадёт из кадра и из готового файла'
        }
        className={`${base} w-[18px] ${track.muted ? 'bg-danger/85 text-white' : idle}`}
      >
        M
      </button>
      <button
        type="button"
        onClick={onSolo}
        title={
          sound
            ? 'Только эта дорожка: остальные звуковые дорожки замолкают. Можно включить у нескольких'
            : 'Только эта дорожка: остальные видеодорожки пропадают из кадра. Можно включить у нескольких'
        }
        className={`${base} w-[18px] ${track.solo ? 'bg-accent-strong text-white' : idle}`}
      >
        S
      </button>
      <button
        type="button"
        onClick={onFx}
        title={
          sound
            ? 'Эффекты звука на всю дорожку — откроются в колонке справа'
            : 'Эффекты картинки на всю дорожку — откроются в колонке справа'
        }
        className={`${base} w-[22px] ${
          fxOpen
            ? 'bg-accent-strong text-white'
            : hasFx
              ? 'bg-accent/25 text-accent-soft hover:bg-accent/35'
              : idle
        }`}
      >
        Fx
      </button>
    </div>
  )
}

/**
 * Держит меню в пределах окна.
 *
 * Меню открывается под курсором, а у нижней дорожки курсор стоит у самого
 * низа окна — половина пунктов оказывалась за краем экрана. Поэтому после
 * появления меню сдвигается вверх или влево ровно настолько, чтобы влезть.
 */
function useMenuPlace(at: { x: number; y: number }) {
  const box = useRef<HTMLDivElement>(null)
  const [place, setPlace] = useState({ left: at.x, top: at.y })

  useLayoutEffect(() => {
    const size = box.current?.getBoundingClientRect()
    if (!size) return
    const gap = 8
    setPlace({
      left: Math.max(gap, Math.min(at.x, window.innerWidth - size.width - gap)),
      top: Math.max(gap, Math.min(at.y, window.innerHeight - size.height - gap)),
    })
  }, [at.x, at.y])

  return { box, place }
}

/**
 * Меню ключа по правой кнопке: вырезать, удалить, копировать, вставить и вид
 * перехода к следующему ключу. Всё — с выбранными ключами; нажали по
 * невыбранному — он и выбирается.
 */
function KeyMenu({ at, onClose }: { at: { x: number; y: number }; onClose: () => void }) {
  const { box, place } = useMenuPlace(at)
  const chosen = useCompose((state) => state.selectedKeys)
  const tracks = useCompose((state) => state.tracks)
  const [sub, setSub] = useState(false)
  const leave = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    const close = () => onClose()
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', close)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', close)
    }
  }, [onClose])

  // Какой вид перехода у выбранных — если у всех один, он отмечен.
  const clip = chosen && tracks.flatMap((track) => track.clips).find((item) => item.id === chosen.clipId)
  const group = clip && chosen ? groupOf(clip, chosen.group) : null
  const kinds = new Set<string>()
  if (clip && group && chosen) {
    for (const field of group.fields) {
      for (const key of clip.anim?.[field] ?? []) {
        if (chosen.times.some((time) => Math.abs(time - key.t) < KEY_NEAR / 2)) kinds.add(key.e ?? 'smooth')
      }
    }
  }
  const current = kinds.size === 1 ? [...kinds][0] : null
  // У правого края окна подменю раскрывается влево.
  const toLeft = place.left + 420 > window.innerWidth
  // У нижнего края — вверх: иначе подменю уходило за край окна.
  const upward = place.top + 280 > window.innerHeight

  const item = (label: string, hint: string, action: () => void, disabled = false) => (
    <button
      type="button"
      disabled={disabled}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={() => {
        action()
        onClose()
      }}
      className="flex w-full items-center justify-between gap-6 rounded-md px-2.5 py-1.5 text-left text-[12px] text-ink-dim transition-colors enabled:hover:bg-surface-3 enabled:hover:text-ink disabled:opacity-35"
    >
      {label}
      <span className="font-mono text-[10px] text-ink-faint">{hint}</span>
    </button>
  )
  const state = useCompose.getState()

  return (
    <div
      ref={box}
      className="fixed z-50 min-w-[200px] rounded-xl border border-line bg-surface-2 p-1 shadow-xl"
      style={place}
      onContextMenu={(event) => event.preventDefault()}
    >
      {item('Вырезать', 'Ctrl+X', () => {
        if (state.copyKeys()) {
          copied.kind = 'keys'
          state.deleteKeys()
        }
      })}
      {item('Удалить', 'Del', () => state.deleteKeys())}
      {item('Копировать', 'Ctrl+C', () => {
        if (state.copyKeys()) copied.kind = 'keys'
      })}
      {item('Вставить', 'Ctrl+V', () => state.pasteKeys(), !state.hasKeyCopy())}
      <div className="my-1 h-px bg-line-soft" />
      <div
        className="relative"
        onMouseEnter={() => {
          if (leave.current) clearTimeout(leave.current)
          setSub(true)
        }}
        onMouseLeave={() => {
          leave.current = setTimeout(() => setSub(false), 350)
        }}
      >
        <button
          type="button"
          onMouseDown={(event) => event.stopPropagation()}
          onClick={() => setSub(true)}
          className="flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left text-[12px] text-ink-dim transition-colors hover:bg-surface-3 hover:text-ink"
        >
          Тип анимации
          <span className="text-[10px] text-ink-faint">
            {current ? EASES.find((ease) => ease.value === current)?.label : '…'} ▸
          </span>
        </button>
        {sub && (
          <div className={`absolute ${upward ? 'bottom-0' : 'top-0'} ${toLeft ? 'right-full pr-1' : 'left-full pl-1'}`}>
            <div className="min-w-[150px] rounded-xl border border-line bg-surface-2 p-1 shadow-xl">
              {EASES.map((ease) => (
                <button
                  key={ease.value}
                  type="button"
                  title={ease.hint}
                  onMouseDown={(event) => event.stopPropagation()}
                  onClick={() => {
                    state.setKeysEase(ease.value)
                    onClose()
                  }}
                  className={`flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[12px] transition-colors ${
                    current === ease.value ? 'bg-accent/20 text-accent-soft' : 'text-ink-dim hover:bg-surface-3 hover:text-ink'
                  }`}
                >
                  <EaseCurve kind={ease.value} />
                  {ease.label}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

/** Маленький рисунок кривой перехода — чтобы было видно, чем виды отличаются. */
function EaseCurve({ kind }: { kind: (typeof EASES)[number]['value'] }) {
  const points = Array.from({ length: 21 }, (_, index) => {
    const s = index / 20
    const v =
      kind === 'linear' ? s
      : kind === 'fast' ? 1 - (1 - s) * (1 - s)
      : kind === 'slow' ? s * s
      : kind === 'sharp' ? (s < 0.5 ? 4 * s * s * s : 1 - Math.pow(2 - 2 * s, 3) / 2)
      : kind === 'hold' ? (s < 1 ? 0 : 1)
      : s * s * (3 - 2 * s)
    return `${(2 + s * 12).toFixed(1)},${(14 - v * 12).toFixed(1)}`
  })
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" className="shrink-0">
      <polyline points={points.join(' ')} fill="none" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  )
}

/**
 * Меню дорожки.
 *
 * По полотну — что положить туда, где нажали: надпись и заливку. По колонке
 * с названием — что сделать с самой дорожкой: добавить соседнюю или убрать
 * эту. Прежде всё было одним меню, и «Удалить дорожку и всё на ней» лежало в
 * одном щелчке от «Добавить надпись» — промахнуться было легко.
 */
function TrackMenu({
  at,
  where,
  trackId,
  tracks,
  onClose,
  onRemove,
  onAdd,
  onFill,
  onText,
  onPaste,
}: {
  at: { x: number; y: number }
  where: 'lane' | 'head' | 'empty'
  trackId: string
  tracks: ComposeTrack[]
  onClose: () => void
  onRemove: () => void
  onAdd: (kind: 'video' | 'audio') => void
  onFill: () => void
  onText: () => void
  /** Вставить скопированное туда, где нажали; нет — буфер пуст. */
  onPaste?: () => void
}) {
  useEffect(() => {
    const close = () => onClose()
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', close)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', close)
    }
  }, [onClose])

  const { box, place } = useMenuPlace(at)

  const track = tracks.find((item) => item.id === trackId)
  if (!track && where !== 'empty') return null
  // Последнюю дорожку своего вида убрать нельзя: класть файлы стало бы некуда.
  // Не даём снять самую последнюю дорожку: на пустом таймлайне некуда было бы
  // положить файл. Последнюю звуковую или последнюю видео — можно: бывает
  // монтаж из одного только видео или одного только звука.
  const alone = tracks.length <= 1

  const item = (label: string, action: () => void, disabled = false) => (
    <button
      type="button"
      disabled={disabled}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={() => {
        action()
        onClose()
      }}
      className="flex w-full items-center rounded-md px-2.5 py-1.5 text-left text-[12px] text-ink-dim transition-colors enabled:hover:bg-surface-3 enabled:hover:text-ink disabled:opacity-35"
    >
      {label}
    </button>
  )

  return (
    <div
      ref={box}
      className="fixed z-50 min-w-[210px] rounded-xl border border-line bg-surface-2 p-1 shadow-xl"
      style={place}
      onContextMenu={(event) => event.preventDefault()}
    >
      {where === 'empty' || !track ? (
        // Пустое место под дорожками: новую дорожку заводят прямо там, где
        // её не хватает.
        <>
          {item('Добавить видеодорожку', () => onAdd('video'), tracks.length >= MAX_TRACKS)}
          {item('Добавить звуковую дорожку', () => onAdd('audio'), tracks.length >= MAX_TRACKS)}
        </>
      ) : where === 'lane' ? (
        <>
          {/* На звуковой дорожке надписи и заливке не место — они лягут на
              видеодорожку, в то же время. */}
          {item('Вставить', () => onPaste?.(), !onPaste)}
          {/* Всё, что идёт от иглы и дальше, на всех дорожках, — чтобы
              разом подвинуть хвост монтажа. Клип, на котором стоит игла,
              тоже: он часть этого хвоста. */}
          {item('Выделить всё после иглы', () => {
            const state = useCompose.getState()
            const after = state.tracks
              .flatMap((item) => item.clips)
              .filter((clip) => clip.start + clip.duration > state.playhead + 1e-3)
              .map((clip) => clip.id)
            state.select(after)
          })}
          <div className="my-1 h-px bg-line-soft" />
          {item('Добавить надпись сюда', onText)}
          {item('Добавить заливку сюда', onFill)}
        </>
      ) : (
        <>
          {item('Добавить видеодорожку', () => onAdd('video'), tracks.length >= MAX_TRACKS)}
          {item('Добавить звуковую дорожку', () => onAdd('audio'), tracks.length >= MAX_TRACKS)}
          <div className="my-1 h-px bg-line-soft" />
          {item(
            track.clips.length
              ? `Удалить дорожку и всё на ней (${track.clips.length})`
              : 'Удалить дорожку',
            onRemove,
            alone,
          )}
        </>
      )}
    </div>
  )
}

/**
 * Меню по правой кнопке: всё, что можно сделать с клипом, в одном месте.
 *
 * Клавиши помнить необязательно — они подписаны рядом с пунктами.
 */
function ClipMenu({
  at,
  clipId,
  onClose,
}: {
  at: { x: number; y: number }
  clipId: string
  onClose: () => void
}) {
  const state = useCompose()
  const { box, place } = useMenuPlace(at)
  const clip = state.tracks.flatMap((track) => track.clips).find((item) => item.id === clipId)
  const many = state.selected.length > 1
  const speech = useSpeech()

  useEffect(() => {
    const close = () => onClose()
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', close)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', close)
    }
  }, [onClose])

  if (!clip) return null

  const item = (label: string, hint: string, action: () => void, disabled = false) => (
    <button
      type="button"
      disabled={disabled}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={() => {
        action()
        onClose()
      }}
      className="flex w-full items-center justify-between gap-6 rounded-md px-2.5 py-1.5 text-left text-[12px] text-ink-dim transition-colors enabled:hover:bg-surface-3 enabled:hover:text-ink disabled:opacity-35"
    >
      {label}
      <span className="font-mono text-[10px] text-ink-faint">{hint}</span>
    </button>
  )

  return (
    <div
      ref={box}
      className="fixed z-50 min-w-[210px] rounded-xl border border-line bg-surface-2 p-1 shadow-xl"
      style={place}
      onContextMenu={(event) => event.preventDefault()}
    >
      {item('Разрезать под иглой', 'S', () => state.splitAtPlayhead())}
      {item(
        many ? `Удалить выбранное (${state.selected.length})` : 'Удалить клип',
        'Del',
        () => state.removeClips(state.selected.length ? state.selected : [clipId]),
      )}
      <div className="my-1 h-px bg-line-soft" />
      {item('Копировать', 'Ctrl+C', () => state.copyClips(state.selected.length ? state.selected : [clipId]))}
      {clip.groupId
        ? item('Убрать группу', 'U', () => state.ungroupClips(state.selected, clipId))
        : item('Сгруппировать', 'G', () => state.groupClips(state.selected), !many)}
      <div className="my-1 h-px bg-line-soft" />
      {clip.kind === 'audio' &&
        item(clip.muted ? 'Вернуть звук' : 'Заглушить', '', () =>
          state.updateClip(clipId, { muted: !clip.muted }),
        )}

      {clip.kind === 'text' &&
        item(
          many ? `Вставить вид надписи (${state.selected.length})` : 'Вставить вид надписи',
          '',
          () => {
            const ids = state.selected.length ? state.selected : [clipId]
            state.pasteTextStyle(ids)
            // У образца время слов — по речи: у целей его тоже расставляем
            // по речи, каждой по своему звуку.
            if (state.textStyleSpeech() && speech.status?.ready) void timeBySpeech(ids)
          },
          !state.hasTextStyleCopy(),
        )}
      {clip.kind === 'text' &&
        speech.status?.ready &&
        item(
          many ? `Время слов по речи (${state.selected.length})` : 'Время слов по речи',
          '',
          () => void timeBySpeech(state.selected.length ? state.selected : [clipId]),
          speech.busy,
        )}
      {clip.kind === 'text' &&
        item(
          many ? `Вставить позицию надписи (${state.selected.length})` : 'Вставить позицию надписи',
          '',
          () => state.pasteTextPlace(state.selected.length ? state.selected : [clipId]),
          !state.hasTextStyleCopy(),
        )}
      {(clip.kind === 'video' || clip.kind === 'image' || clip.kind === 'audio') && (
        <>
          <div className="my-1 h-px bg-line-soft" />
          <EffectsSubmenu clipId={clipId} onClose={onClose} />
          {item(
            many ? `Вставить эффекты (${state.selected.length})` : 'Вставить эффекты',
            '',
            () => state.pasteEffects(state.selected.length ? state.selected : [clipId]),
            !state.hasEffectCopy(),
          )}
          {clip.kind !== 'audio' && (
            <>
              {item('Отразить по горизонтали', '', () => state.flipClips(pick(state, clipId), 'h'))}
              {item('Отразить по вертикали', '', () => state.flipClips(pick(state, clipId), 'v'))}
              {item('Повернуть на 90°', '', () => state.rotateClips(pick(state, clipId)))}
              {item('Обрезать…', '', () => {
                state.select([clipId])
                state.setCropping(clipId)
              })}
              {item('Маска…', '', () => {
                state.select([clipId])
                if (!clip.mask) {
                  state.mark()
                  state.updateClip(clipId, { mask: newMask(clip) })
                }
                state.setMasking(clipId)
              })}
            </>
          )}
          {clip.kind !== 'image' &&
            item(
              clip.reverse ? 'Играть как обычно' : 'Задом наперёд',
              '',
              () => state.reverseClips(pick(state, clipId)),
            )}
        </>
      )}

      {/* Размер и место в кадре задаются рамкой прямо в окне просмотра —
          выбранный клип можно взять и перетащить. Здесь остаётся только
          быстрый возврат: наигравшись, человек хочет вернуть как было. */}
      {clip.kind !== 'audio' && (
        <>
          <div className="my-1 h-px bg-line-soft" />
          {item(
            'Вернуть в исходную позицию',
            '',
            () => {
              for (const id of pick(state, clipId)) state.resetPlace(id)
            },
            clip.size === 1 && clip.x === 0.5 && clip.y === 0.5 && !clip.sizeY && !hasPlaceKeys(clip),
          )}
        </>
      )}
    </div>
  )
}

/**
 * Пункт «Эффекты» с подменю сбоку.
 *
 * Все эффекты сразу в основном меню были бы перегрузом — поэтому они
 * раскрываются при наведении, как в обычных программах. У ролика со звуком
 * в подменю и эффекты картинки, и эффекты звука: каждый ляжет на свою
 * половину. Добавленный эффект сразу видно справа — клип выделяется.
 */
function EffectsSubmenu({ clipId, onClose }: { clipId: string; onClose: () => void }) {
  const state = useCompose()
  const [open, setOpen] = useState(false)
  const [left, setLeft] = useState(false)
  const row = useRef<HTMLDivElement>(null)
  const closing = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => {
    if (closing.current) clearTimeout(closing.current)
  }, [])
  const clip = state.findClip(clipId)?.clip
  if (!clip) return null
  const partner = state.partnerOf(clipId)
  const parts = [clip, partner].filter(Boolean) as ComposeClip[]

  const groups = (['video', 'audio'] as const)
    .map((target) => ({
      target,
      clip: parts.find((item) => targetOf(item.kind) === target),
    }))
    .filter((group) => group.clip)

  return (
    <div
      ref={row}
      className="relative"
      onMouseEnter={() => {
        if (closing.current) clearTimeout(closing.current)
        // У правого края окна подменю раскрывается влево, иначе уйдёт за экран.
        const box = row.current?.getBoundingClientRect()
        setLeft(Boolean(box && box.right + 240 > window.innerWidth))
        setOpen(true)
      }}
      // Закрываем не сразу: курсор, уходящий к подменю наискосок, успевает
      // задеть соседний пункт — и подменю пропадало, не дав себя выбрать.
      onMouseLeave={() => {
        closing.current = setTimeout(() => setOpen(false), 350)
      }}
    >
      <div
        className={`flex w-full items-center justify-between gap-6 rounded-md px-2.5 py-2 text-left text-[12px] ${
          open ? 'bg-surface-3 text-ink' : 'text-ink-dim'
        }`}
      >
        Эффекты
        <ChevronRight size={12} className="text-ink-faint" />
      </div>
      {open && (
        // Подменю стоит вплотную, а зазор между ним и строкой — прозрачный
        // отступ самого подменю: курсор по пути не выходит «в пустоту», и
        // подменю не закрывается.
        <div
          className={`absolute top-[-8px] z-10 ${left ? 'right-full pr-1' : 'left-full pl-1'}`}
        >
        <div className="min-w-[220px] rounded-xl border border-line bg-surface-2 p-1 shadow-xl">
          {groups.map((group, index) => {
            const taken = new Set((group.clip!.effects ?? []).map((effect) => effect.type))
            return (
              <div key={group.target}>
                {groups.length > 1 && (
                  <div
                    className={`px-2.5 pb-0.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-ink-faint ${
                      index ? 'mt-1 border-t border-line-soft pt-1.5' : 'pt-1'
                    }`}
                  >
                    {group.target === 'video' ? 'Картинка' : 'Звук'}
                  </div>
                )}
                {EFFECTS.filter((effect) => effect.target === group.target).map((effect) => (
                  <button
                    key={effect.type}
                    type="button"
                    disabled={taken.has(effect.type)}
                    title={taken.has(effect.type) ? 'Уже добавлен' : effect.hint}
                    onMouseDown={(event) => event.stopPropagation()}
                    onClick={() => {
                      state.addEffect(group.clip!.id, effect.type, effectParams(effect.type))
                      // Выделяем клип: его эффекты откроются справа, где их и
                      // настраивают.
                      state.select([clipId])
                      onClose()
                    }}
                    className="flex w-full items-center rounded-md px-2.5 py-1.5 text-left text-[12px] text-ink-dim transition-colors enabled:hover:bg-surface-3 enabled:hover:text-ink disabled:opacity-35"
                  >
                    {effect.name}
                  </button>
                ))}
              </div>
            )
          })}
        </div>
        </div>
      )}
    </div>
  )
}

/**
 * К каким клипам относится правка из меню.
 *
 * Если выбрано несколько, правим все — человек обвёл их рамкой именно
 * затем. Если выбран другой клип, правим тот, по которому щёлкнули.
 */
function pick(state: { selected: string[] }, clipId: string): string[] {
  return state.selected.includes(clipId) ? state.selected : [clipId]
}

/**
 * Зоны, где соседние клипы наложились друг на друга.
 *
 * Каждая такая зона — переход: верхний клип в ней проявляется, нижний уходит.
 * Считается ровно так же, как на сервере при сборке, поэтому нарисованное
 * совпадает с тем, что окажется в файле.
 */
/** Переход под секундой ``at``: какой клип уходит и какой появляется. */
function crossfadeAt(track: ComposeTrack, at: number): { lower: string; upper: string } | null {
  const clips = [...track.clips].sort((a, b) => a.start - b.start)
  for (let index = 0; index < clips.length - 1; index++) {
    const lower = clips[index]
    const upper = clips[index + 1]
    const end = Math.min(lower.start + lower.duration, upper.start + upper.duration)
    if (end > upper.start && at >= upper.start && at <= end) return { lower: lower.id, upper: upper.id }
  }
  return null
}

/** Меню формы: у уголка затухания — столбик, у перехода — сетка. */
function FadeMenuFor({
  menu,
  onClose,
}: {
  menu: { x: number; y: number; id: string; side: 'in' | 'out' } | { x: number; y: number; lower: string; upper: string }
  onClose: () => void
}) {
  const state = useCompose.getState()
  if ('side' in menu) {
    const found = state.findClip(menu.id)?.clip
    if (!found) return null
    const field = menu.side === 'in' ? 'fadeInCurve' : 'fadeOutCurve'
    return (
      <FadeCurveMenu
        at={menu}
        side={menu.side}
        current={shownCurve(found[field], menu.side, found.kind === 'audio')}
        onPick={(curve) => {
          const now = useCompose.getState()
          now.mark()
          now.updateClip(menu.id, { [field]: curve })
        }}
        onClose={onClose}
      />
    )
  }
  const lower = state.findClip(menu.lower)?.clip
  const upper = state.findClip(menu.upper)?.clip
  if (!lower || !upper) return null
  return (
    <CrossFadeMenu
      at={menu}
      out={shownCurve(lower.fadeOutCurve, 'out', lower.kind === 'audio')}
      into={shownCurve(upper.fadeInCurve, 'in', upper.kind === 'audio')}
      onPick={(out, into) => {
        const now = useCompose.getState()
        now.mark()
        now.updateClip(menu.lower, { fadeOutCurve: out })
        now.updateClip(menu.upper, { fadeInCurve: into })
      }}
      onClose={onClose}
    />
  )
}

function crossfades(track: ComposeTrack): { from: number; to: number }[] {
  const clips = [...track.clips].sort((a, b) => a.start - b.start)
  const zones: { from: number; to: number }[] = []
  for (let index = 0; index < clips.length - 1; index++) {
    const lower = clips[index]
    const upper = clips[index + 1]
    const end = lower.start + lower.duration
    if (end > upper.start) zones.push({ from: upper.start, to: Math.min(end, upper.start + upper.duration) })
  }
  return zones
}

/** Какие клипы попали в рамку выделения. */
function clipsInside(
  tracks: ComposeTrack[],
  from: number,
  to: number,
  top: number,
  bottom: number,
  compact: boolean,
): string[] {
  const caught: string[] = []
  // Дорожки идут от верха полотна — каждая своей высоты.
  let offset = 0
  for (const track of tracks) {
    const height = heightOf(track, compact)
    const crossed = offset < bottom && offset + height > top
    if (crossed) {
      for (const clip of track.clips) {
        if (clip.start < to && clip.start + clip.duration > from) caught.push(clip.id)
      }
    }
    offset += height
  }
  return caught
}

/**
 * Куда шагает Shift со стрелкой: края клипов и склейки внутри роликов, по
 * возрастанию. Склейка файла переводится во время монтажа с учётом обрезки,
 * скорости и «задом наперёд»; известны они, когда лента кадров уже пришла.
 */
function editPoints(tracks: ComposeTrack[], fps: number): number[] {
  const points = new Set<number>(clipEdges(tracks))
  for (const track of tracks) {
    for (const clip of track.clips) {
      if (clip.kind !== 'video') continue
      const info = scenesOf(clip.source)
      if (!info) continue
      const speed = speedOf(clip)
      const from = clip.sourceIn
      const to = clip.sourceIn + clip.duration * speed
      for (const cut of cutTimes(info)) {
        if (cut <= from || cut >= to) continue
        // Кадр монтажа, с которого в готовом файле уже новая сцена: сборка
        // ставит кадр ролика на ближайший кадр монтажа.
        const at = clip.start + (clip.reverse ? to - cut : cut - from) / speed
        points.add(Math.round(at * fps) / fps)
      }
    }
  }
  return [...points].sort((a, b) => a - b)
}

/** Линейка с делениями и метками отрезка сборки. */
function Ruler({
  span,
  scale,
  fps,
  renderIn,
  renderOut,
  duration,
  onSeek,
}: {
  span: number
  scale: number
  fps: number
  renderIn: number | null
  renderOut: number | null
  duration: number
  onSeek: (at: number) => void
}) {
  // На сильном приближении деления идут кадрами: 1, 2, 5, 10 кадров.
  const frame = 1 / fps
  const steps = [frame, 2 * frame, 5 * frame, 10 * frame, 0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600]
  const step = steps.find((value) => value * scale >= 70) ?? 900
  const inFrames = step < 1
  const marks: number[] = []
  for (let index = 0; index * step <= span; index++) marks.push(index * step)
  // Черта на каждом кадре — когда кадр шире нескольких пикселей. Рисуется
  // фоном, а не тысячей делений.
  const frameWidth = scale / fps

  const from = renderIn ?? 0
  const to = renderOut ?? duration
  const marked = renderIn !== null || renderOut !== null
  const ready = usePreviewReady((state) => state.ranges)

  return (
    <div
      className="relative h-6 cursor-pointer border-b border-line-soft bg-surface"
      onMouseDown={(event) => {
        const box = event.currentTarget.getBoundingClientRect()
        onSeek(Math.max(0, (event.clientX - box.left) / scale))
      }}
    >
      {marked && (
        <div
          className="pointer-events-none absolute top-0 h-full bg-accent/20 ring-1 ring-inset ring-accent/50"
          style={{ left: from * scale, width: Math.max((to - from) * scale, 2) }}
        />
      )}
      {/* Оба края отрезка — флажками, даже если поставлен только один:
          второй край тогда — начало или конец монтажа, и отрезок кончается
          там, а не «нигде». */}
      {marked &&
        [
          { at: from, side: 'in' as const },
          { at: to, side: 'out' as const },
        ].map((flag) => (
          <div
            key={flag.side}
            className="pointer-events-none absolute top-0 h-full w-0.5 bg-accent-soft"
            style={{ left: flag.at * scale - (flag.side === 'out' ? 2 : 0) }}
          >
            <div
              className={`absolute top-0 h-0 w-0 border-y-[4px] border-y-transparent ${
                flag.side === 'in' ? 'left-0.5 border-l-[6px] border-l-accent-soft' : 'right-0.5 border-r-[6px] border-r-accent-soft'
              }`}
            />
          </div>
        ))}
      {frameWidth >= 5 && (
        <div
          className="pointer-events-none absolute bottom-0 left-0 h-1.5"
          style={{
            width: span * scale,
            backgroundImage: `repeating-linear-gradient(to right, rgba(255,255,255,0.22) 0 1px, transparent 1px ${frameWidth}px)`,
          }}
        />
      )}
      {/* Собранные для просмотра куски — тонкой полоской по верху линейки
          (по низу она закрывала подписи времени):
          здесь просмотр пойдёт без ожидания. Правка монтажа её сбрасывает. */}
      {ready.map((range) => (
        <div
          key={range.at}
          className="pointer-events-none absolute top-0 h-[2px] bg-ok/80"
          style={{ left: range.at * scale, width: Math.max(range.span * scale, 1) }}
          title="Собрано для просмотра — сыграет без ожидания"
        />
      ))}
      {/* Деление сверху, подпись под ним — чуть приподнята, чтобы не
          налезать на первую дорожку. */}
      {marks.map((at) => (
        <div key={at} className="absolute top-0 h-full" style={{ left: at * scale }}>
          <div className="h-2 w-px bg-line" />
          <span className="ml-1 block -translate-y-[3px] whitespace-nowrap font-mono text-[9.5px] tabular-nums text-ink-faint">
            {inFrames ? frameCode(at, fps) : timecode(at)}
          </span>
        </div>
      ))}
    </div>
  )
}

// --- содержимое клипов ----------------------------------------------------
//
// Ленты кадров и звуковые волны берём у тех же адресов, что и медиатека, и
// держим в памяти: один файл на таймлайне встречается несколько раз (разрезали
// ролик — стало три клипа), и запрашивать одно и то же по разу на клип незачем.

const waveCache = new Map<string, number[] | null>()

/**
 * Точек волны просим по длине файла, а не поровну на все.
 *
 * Одно и то же число точек на тридцатисекундный ролик и на десятиминутную
 * запись даёт совсем разную подробность: у длинного файла волна вырождается в
 * несколько ступенек. Считаем примерно по сорок точек на секунду.
 */
function wavePoints(seconds: number): number {
  return Math.min(12000, Math.max(900, Math.round((seconds || 30) * 40)))
}

function useWave(path: string, enabled: boolean, seconds: number): number[] | null {
  const [peaks, setPeaks] = useState<number[] | null>(() => waveCache.get(path) ?? null)
  useEffect(() => {
    if (!enabled || waveCache.has(path)) {
      setPeaks(waveCache.get(path) ?? null)
      return
    }
    let alive = true
    // Пики как есть, без подгонки под файл: высоту задаёт общая шкала в
    // децибелах (`waveHeight`).
    api
      .waveform(path, wavePoints(seconds), true)
      .then((data) => {
        waveCache.set(path, data.peaks ?? null)
        if (alive) setPeaks(data.peaks ?? null)
      })
      .catch(() => waveCache.set(path, null))
    return () => {
      alive = false
    }
  }, [path, enabled, seconds])
  return peaks
}

/**
 * Звуковая волна внутри клипа — в общей шкале децибел (`waveHeight`), с
 * громкостью клипа и дорожки: убавленный клип и выглядит тише. Эффекты на
 * волну не влияют — её считают по самому файлу.
 */
function WaveFill({ clip, peaks, gain = 1 }: { clip: ComposeClip; peaks: number[]; gain?: number }) {
  const floor = useCompose((state) => state.waveFloor)
  const whole = clip.sourceDuration || clip.duration
  const from = Math.floor((clip.sourceIn / whole) * peaks.length)
  const to = Math.ceil(((clip.sourceIn + clip.duration * speedOf(clip)) / whole) * peaks.length)
  const slice = peaks.slice(Math.max(0, from), Math.max(from + 1, to))
  if (!slice.length) return null
  const heights = slice.map((value) => waveHeight(value * gain, floor))
  return <WaveShape heights={heights} />
}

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
function ClipBox({
  clip,
  trackLevel = 1,
  scale,
  height,
  active,
  onGrab,
  onMute,
  onLevel,
  onMenu,
  onFadeMenu,
}: {
  clip: ComposeClip
  /** Уровень дорожки: волна звука рисуется с ним. */
  trackLevel?: number
  scale: number
  height: number
  active: boolean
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
  const lost = useCompose((state) => state.missing.includes(clip.source))
  // Сжатая дорожка: подписи и уголки в неё не помещаются.
  const short = height < TRACK_HEIGHT
  // У звука линия показывает громкость, у картинки — насколько она видна.
  // С ключами непрозрачность меняется по клипу: линия идёт кривой, а
  // тянется она там, где стоит игла.
  const fading = !sound && (clip.anim?.opacity?.length ?? 0) > 0
  const playhead = useCompose((state) => (fading ? state.playhead : 0))
  const local = Math.min(Math.max(playhead - clip.start, 0), clip.duration)
  const level = sound ? volumeShare(clip.volume) : fading ? valueAt(clip, 'opacity', local) : clip.opacity
  // На сжатой дорожке клип высотой с полтора десятка пикселей, и всё, за
  // что его можно потянуть, лежит друг на друге: целясь в середину, попадаешь
  // то в затухание, то в громкость. Поэтому у сжатого клипа остаётся только
  // самое нужное — подвинуть и растянуть. Само затухание никуда не девается,
  // его по-прежнему видно треугольником: разверните дорожки, чтобы поправить.
  const box = Math.max(clip.duration * scale, 6)
  // Мелкому клипу лента кадров и волна не нужны — там нечего разглядывать,
  // а запрос стоит времени.
  const detailed = box > 40
  // Кадры по сценам: первая плитка каждой сцены — её первый кадр, ровно
  // там, где на клипе склейка.
  // Растянутой дорожке — кадры покрупнее: мелкие на ней мылятся.
  // Как и сколько — по настройке «Кадры на таймлайне», общей с медиатекой.
  const { frames: scenes } = useFrames(clip.source, detailed && clip.kind === 'video', height > 110)
  const peaks = useWave(clip.source, detailed && sound, clip.sourceDuration || clip.duration)
  const thumb = `/api/library/thumbnail?path=${encodeURIComponent(clip.source)}`
  // Чьи ключи показывать — группа, выбранная в колонке справа.
  const focus = useCompose((state) => state.animFocus)
  const focusGroup = groupOf(clip, focus)
  const chosenKeys = useCompose((state) => state.selectedKeys)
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
      if (!applied && !event.shiftKey) useCompose.getState().setPlayhead(clip.start + t)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  const fadeInWidth = (clip.fadeIn / clip.duration) * box
  const fadeOutWidth = (clip.fadeOut / clip.duration) * box
  const corner = short ? 0 : FADE_CORNER
  // Уголок затухания стоит там, где затухание кончается, и едет за ним, как
  // в монтажных программах. У края клипа — пока затухания нет.
  const inAt = Math.min(Math.max(fadeInWidth - corner / 2, 0), Math.max(box - corner, 0))
  const outAt = Math.min(Math.max(fadeOutWidth - corner / 2, 0), Math.max(box - corner, 0))

  return (
    <div
      // Углы у клипа прямые: скруглённые съедают края, и при плотной
      // раскладке — особенно на сжатых дорожках — непонятно, где кончается
      // один клип и начинается соседний.
      // Клип — во всю высоту дорожки, без полей сверху и снизу: поля съедали
      // место, а на сжатых дорожках клипы от них сплющивались вдвое.
      className={`group absolute top-0 overflow-hidden border ${
        active ? 'border-accent ring-1 ring-inset ring-accent/50' : 'border-line-soft'
      }`}
      style={{ left: clip.start * scale, width: box, height: height - 1 }}
      onContextMenu={onMenu}
      onMouseDown={(event) => {
        if (event.button !== 0) return
        const area = event.currentTarget.getBoundingClientRect()
        const fromLeft = event.clientX - area.left
        const fromRight = area.right - event.clientX
        const fromTop = event.clientY - area.top
        // Верхние углы отданы затуханию, бока ниже них — длине клипа.
        if (corner > 0 && fromTop <= corner && fromLeft >= inAt && fromLeft <= inAt + corner) {
          return onGrab(event, 'fadeIn')
        }
        if (corner > 0 && fromTop <= corner && fromRight >= outAt && fromRight <= outAt + corner) {
          return onGrab(event, 'fadeOut')
        }
        onGrab(
          event,
          fromLeft <= GRIP_PIXELS ? 'left' : fromRight <= GRIP_PIXELS ? 'right' : 'move',
        )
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
      ) : sound ? (
        <>
          <div className="absolute inset-0 bg-ok/12" />
          {peaks && <WaveFill clip={clip} peaks={peaks} gain={clip.volume * trackLevel} />}
        </>
      ) : scenes ? (
        <SceneStrip
          info={scenes}
          from={clip.sourceIn}
          to={clip.sourceIn + clip.duration * speedOf(clip)}
          reverse={Boolean(clip.reverse)}
          width={box}
          height={height - 3}
        />
      ) : (
        <div
          className="absolute inset-0 bg-cover bg-center opacity-45"
          style={{ backgroundImage: `url(${thumb})` }}
        />
      )}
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
                className={`absolute bottom-0.5 z-10 h-3 w-3 -translate-x-1/2 rotate-45 border hover:bg-white ${
                  chosen ? 'border-accent bg-white ring-2 ring-accent/60' : 'border-base bg-accent-soft'
                }`}
                style={{ left: Math.min(Math.max(t * scale, 6), box - 6) }}
              />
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
      {short ? (
        // На сжатой дорожке шторку не тянут, но уровень всё равно показываем:
        // иначе приглушённый клип ничем не отличается от обычного.
        level < 1 && !fading && (
          <div
            className={`pointer-events-none absolute inset-x-0 h-[2px] ${
              sound ? 'bg-ok/70' : 'bg-accent-soft/70'
            }`}
            style={{ top: `${(1 - level) * 100}%` }}
          />
        )
      ) : (
      <div
        className="group/level absolute inset-x-0 z-10 cursor-ns-resize"
        style={{ top: `${(1 - level) * 100}%`, height: 9, marginTop: -4 }}
        title={
          sound
            ? `Громкость ${volumeLabel(clip.volume)} — тяните вверх или вниз`
            : fading
              ? `Непрозрачность под иглой ${Math.round(level * 100)}% — меняется по ключам. Тяните вверх или вниз: правка ляжет в ключ под иглой`
              : `Непрозрачность ${Math.round(level * 100)}% — тяните вверх или вниз`
        }
        onMouseDown={(event) => {
          event.stopPropagation()
          const area = event.currentTarget.parentElement!.getBoundingClientRect()
          onLevel(area.top, area.height)
        }}
      >
        <div
          className={`mt-[3px] h-[3px] w-full transition-opacity ${
            sound ? 'bg-ok/90' : 'bg-accent-soft/90'
          } ${
            fading
              ? 'opacity-0 group-hover/level:opacity-60'
              : level >= 1
              ? 'opacity-20 group-hover/level:opacity-90 group-hover:opacity-60'
              : 'opacity-100'
          }`}
        />
        {/* Насколько убавлено — прямо на линии: иначе «на сколько тише» можно
            только гадать по её высоте. У нетронутой шторки писать нечего. */}
        {!short && box > 54 && level < 1 && (
          <span
            className="pointer-events-none absolute right-1 -top-[1px] rounded bg-black/55 px-1 font-mono text-[9px] leading-[11px] tabular-nums text-white/80"
          >
            {sound ? volumeLabel(clip.volume) : `${Math.round(level * 100)}%`}
          </span>
        )}
      </div>
      )}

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
              className="shrink-0 text-ok hover:text-ink"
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

      {/* Уголки затухания — вверху, уголки длины — по бокам. На сжатой
          дорожке уголков нет вовсе: клип в полтора десятка пикселей они
          закрывали целиком, и взяться за него было нечем. */}
      {!short && (
        <>
          <div
            className="absolute top-0 z-[3] cursor-ew-resize"
            style={{ left: inAt, width: corner, height: corner }}
            title="Потяните вправо — плавное появление. Правая кнопка — его форма"
            onMouseDown={(event) => {
              if (event.button !== 0) return
              event.stopPropagation()
              onGrab(event, 'fadeIn')
            }}
            onContextMenu={(event) => onFadeMenu(event, 'in')}
          >
            <div
              className={`mx-auto mt-1 h-2 w-2 rounded-sm bg-accent/80 transition-opacity ${
                clip.fadeIn > 0 ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
              }`}
            />
          </div>
          <div
            className="absolute top-0 z-[3] cursor-ew-resize"
            style={{ right: outAt, width: corner, height: corner }}
            title="Потяните влево — плавный уход. Правая кнопка — его форма"
            onMouseDown={(event) => {
              if (event.button !== 0) return
              event.stopPropagation()
              onGrab(event, 'fadeOut')
            }}
            onContextMenu={(event) => onFadeMenu(event, 'out')}
          >
            <div
              className={`mx-auto mt-1 h-2 w-2 rounded-sm bg-accent/80 transition-opacity ${
                clip.fadeOut > 0 ? 'opacity-100' : 'opacity-0 group-hover:opacity-100'
              }`}
            />
          </div>
        </>
      )}
      {/* Края длины начинаются ниже уголков, иначе они спорят за одни пиксели. */}
      <div
        className="absolute bottom-0 left-0 w-[7px] cursor-ew-resize bg-accent/0 group-hover:bg-accent/25"
        style={{ top: corner }}
      />
      <div
        className="absolute bottom-0 right-0 w-[7px] cursor-ew-resize bg-accent/0 group-hover:bg-accent/25"
        style={{ top: corner }}
      />
    </div>
  )
}
