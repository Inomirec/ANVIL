import { useCallback, useEffect, useRef, useState } from 'react'
import { create } from 'zustand'
import { api } from '../lib/api'
import { loadPrefs, onPrefs } from '../lib/prefs'
import { useCompose, type ComposeClip, type ComposeTrack } from '../composeStore'
import type { MeterLevels } from '../components/MasterMeter'

/**
 * Воспроизведение монтажа.
 *
 * Снаружи это обычный плеер: нажали «играть» — пошло со звуком. Внутри
 * программа собирает кусок монтажа настоящим кодировщиком и играет его
 * обычным видео. Браузеру пришлось бы иначе крутить несколько видео разом и
 * складывать их на лету, чего он не умеет.
 *
 * Звук и картинка идут раздельно. Звук каждого куска программа отдаёт
 * отдельным несжатым файлом ровно нужной длины, и куски ставятся в очередь
 * звуковой карты встык, с точностью до отсчёта: пока звук жил внутри видео,
 * на каждом стыке выходил провал — видео заканчивалось, следующее ещё
 * только запускалось. Теперь звук — это часы просмотра: по ним идёт игла, и
 * под них подстраиваются видео.
 *
 * Видео — два, и играют по очереди: пока одно показывает кусок, во второе
 * уже загружен следующий и стоит на первом кадре. На стыке (по тем же
 * звуковым часам) оно становится видимым и запускается.
 *
 * Куски собираются впрок, один за другим, на `AHEAD_SECONDS` вперёд от
 * играющего: на слабой машине одного куска про запас не хватало — следующий
 * не успевал собраться, пока играет текущий.
 */
const CHUNK_SECONDS = 12

/**
 * Первый кусок просмотра — короткий: ждать перед стартом приходится, пока
 * он собирается, и кусок до отметки сетки (6–18 с) — это 5–9 секунд ожидания
 * в 1080p. Дальше куски растут по скорости сборки (`pieceLength`), пока не
 * дойдут до сетки: прежде короткий первый кусок пробовали с обычным вторым
 * (12 с) — тот не успевал собраться, и просмотр вставал.
 */
const FIRST_SECONDS = 2
/** Запас при разгоне: следующий кусок — не длиннее, чем успеет собраться. */
const RAMP_SHARE = 0.8
/** Сколько монтаж должен простоять без правок, чтобы собрать кусок заранее. */
const PREBUILD_DELAY = 700

/** На сколько секунд вперёд держим декодированный звук в памяти плеера
 * (сам предпросчёт на сервере во время воспроизведения идёт до самого конца ролика). */
const AHEAD_SECONDS = 60
/** Сколько секунд вперёд от иглы тихо предсобирать на паузе. */
const PREBUILD_AHEAD = 26
/** С какого качества начинаем. На слабой машине программа понизит сама. */
const START_HEIGHT = 540
const MIN_HEIGHT = 288
/**
 * Какую долю длины куска можно собирать, чтобы просмотр успевал. Дольше —
 * машина не успевает, и дальше берём кадр помельче.
 */
const SLOW_SHARE = 0.8

/**
 * Качество просмотра. «Авто» начинает с середины и понижает само, если
 * машина не успевает; остальные значения программа не трогает — человек
 * выбрал и получил.
 */
export type PreviewQuality = 'auto' | 360 | 480 | 720 | 1080
export const PREVIEW_QUALITIES = [360, 480, 720, 1080] as const
const QUALITY_KEY = 'sgh.composeQuality'

interface Chunk {
  url: string
  /** Номер правки, при которой кусок просили: поправили там позже — он не годится. */
  edit: number
  /** Звук куска, уже разобранный; ``null`` — в куске тишина. */
  sound: AudioBuffer | null
  at: number
  span: number
}

/** Кусок, поставленный играть: когда по звуковым часам и в каком видео. */
interface Slot {
  chunk: Chunk
  index: number
  /** Время звуковых часов, на котором играет секунда ``offset`` куска. */
  begin: number
  offset: number
  source: AudioBufferSourceNode | null
}

/** Расхождение видео со звуком, дальше которого видео перематывается. */
const DRIFT_JUMP = 0.25

/**
 * Какие куски монтажа уже собраны для просмотра — тонкая полоска на линейке.
 * Собранный кусок программа отдаёт из запаса мгновенно, поэтому по полоске
 * видно, что этот отрезок будет играть без ожидания. Любая правка монтажа
 * полоску сбрасывает: прежние куски показывают уже не то.
 */
/**
 * Показания шкалы громкости во время просмотра — своим маленьким хранилищем.
 * Прежде они жили в состоянии плеера, а плеер — во вкладке монтажа: 25 раз в
 * секунду перерисовывалась вся вкладка вместе с таймлайном, и на большом
 * проекте окно было занято просмотром почти целиком. Теперь показания
 * читает только сама шкала.
 */
export const useMeterLevels = create<MeterLevels>(() => ({ left: -60, right: -60 }))

export const usePreviewReady = create<{
  ranges: { at: number; span: number }[]
  version: number
  /** Номер последней правки и где она была — куски, собранные до неё, там не годятся. */
  edit: number
  edits: { edit: number; from: number; to: number }[]
  add: (at: number, span: number, version: number, edit: number) => void
  clear: () => void
  /**
   * Забыть, что собрано, не отвергая куски, которые уже собираются: так
   * меняется качество просмотра «на ходу» — собранное мельче не пропадает.
   */
  forget: () => void
  /** Правка между ``from`` и ``to``: собранное там больше не годится, остальное — да. */
  dirty: (spans: [number, number][]) => void
  /** Поправили ли это место после правки номер ``edit``. */
  touched: (at: number, span: number, edit: number) => boolean
}>((set, get) => ({
  ranges: [],
  version: 0,
  edit: 0,
  edits: [],
  add(at, span, version, edit) {
    if (version !== get().version || get().touched(at, span, edit)) return
    if (get().ranges.some((range) => Math.abs(range.at - at) < 0.01 && Math.abs(range.span - span) < 0.01)) return
    set({ ranges: [...get().ranges, { at, span }] })
  },
  clear() {
    set({ ranges: [], version: get().version + 1, edits: [] })
  },
  forget() {
    set({ ranges: [] })
  },
  dirty(spans) {
    const edit = get().edit + 1
    const hit = (range: { at: number; span: number }) =>
      spans.some(([from, to]) => range.at < to && range.at + range.span > from)
    set({
      edit,
      ranges: get().ranges.filter((range) => !hit(range)),
      // Хранить правки долго незачем: куски собираются за секунды.
      edits: [...get().edits.slice(-200), ...spans.map(([from, to]) => ({ edit, from, to }))],
    })
  },
  touched(at, span, edit) {
    return get().edits.some((item) => item.edit > edit && at < item.to && at + span > item.from)
  },
}))

/**
 * Где монтаж изменился: отрезки времени (с секундой запаса на переходы) или
 * ``all`` — когда поменялся порядок дорожек. Клипы и дорожки меняются
 * заменой, поэтому нетронутые совпадают с прежними по ссылке.
 */
function changedSpans(prev: ComposeTrack[], next: ComposeTrack[]): [number, number][] | 'all' {
  const order = (tracks: ComposeTrack[]) =>
    tracks
      .filter((track) => track.clips.length)
      .map((track) => track.id)
      .join('|')
  if (order(prev) !== order(next)) return 'all'
  // Включение/выключение S на одной дорожке меняет слышимость/видимость всех
  // остальных дорожек того же вида — сбрасываем собранное целиком.
  const soloKey = (tracks: ComposeTrack[]) =>
    tracks
      .filter((track) => track.solo)
      .map((track) => `${track.kind}:${track.id}`)
      .join('|')
  if (soloKey(prev) !== soloKey(next)) return 'all'
  const spans: [number, number][] = []
  const span = (clip: ComposeClip) => {
    spans.push([clip.start - 1, clip.start + clip.duration + 1])
  }
  const before = new Map(prev.map((track) => [track.id, track]))
  for (const track of next) {
    const old = before.get(track.id)
    before.delete(track.id)
    if (old === track) continue
    if (!old) {
      track.clips.forEach(span)
      continue
    }
    const { clips: oldClips, ...oldRest } = old
    const { clips, ...rest } = track
    if (JSON.stringify(oldRest) !== JSON.stringify(rest)) {
      oldClips.forEach(span)
      clips.forEach(span)
      continue
    }
    const was = new Map(oldClips.map((clip) => [clip.id, clip]))
    for (const clip of clips) {
      const prior = was.get(clip.id)
      was.delete(clip.id)
      if (prior === clip) continue
      span(clip)
      if (prior) span(prior)
    }
    was.forEach(span)
  }
  before.forEach((track) => track.clips.forEach(span))
  return spans
}

/**
 * Ищет среди уже собранных кусков тот, который покрывает секунду ``at`` и
 * может сразу пойти в просмотр без повторной сборки.
 *
 * Кусок годится, если ``at`` внутри него и до его конца остаётся достаточно
 * времени (≥ 0.5 с), либо он доходит до конца монтажа / круга повтора, либо
 * сразу за ним без зазора уже лежит следующий собранный кусок.
 */
function findReadyCovering(
  ranges: { at: number; span: number }[],
  at: number,
  maxEnd: number,
  finish: number,
): { at: number; span: number } | null {
  const endLimit = Math.min(maxEnd, finish)
  const hasNext = (edge: number) =>
    ranges.some((other) => other.at <= edge + 0.02 && other.at + other.span > edge + 0.05)
  let best: { at: number; span: number } | null = null
  for (const range of ranges) {
    const end = range.at + range.span
    if (at < range.at - 0.01 || at >= end - 0.05) continue
    if (maxEnd < Infinity && end > maxEnd + 0.05) continue
    const left = end - at
    const reachesEnd = end >= endLimit - 0.05
    if (left < 0.5 && !reachesEnd && !hasNext(end)) continue
    if (
      !best ||
      end > best.at + best.span + 0.01 ||
      (Math.abs(end - (best.at + best.span)) <= 0.01 && range.span > best.span)
    ) {
      best = range
    }
  }
  return best
}

/** Ищет уже собранный кусок, начинающийся ровно в ``at`` (для подхвата в `fill`). */
function findReadyStarting(
  ranges: { at: number; span: number }[],
  at: number,
  maxEnd: number,
): { at: number; span: number } | null {
  let best: { at: number; span: number } | null = null
  for (const range of ranges) {
    if (Math.abs(range.at - at) > 0.02) continue
    if (maxEnd < Infinity && range.at + range.span > maxEnd + 0.05) continue
    if (!best || range.span > best.span) best = range
  }
  return best
}

/** Обрезает новый кусок до начала ближайшего уже собранного, чтобы не рендерить поверх. */
function clipToNextReady(ranges: { at: number; span: number }[], at: number, span: number): number {
  let nextAt = Infinity
  for (const range of ranges) {
    if (range.at >= at + 0.5 && range.at < at + span - 0.05 && range.at < nextAt) {
      nextAt = range.at
    }
  }
  return Number.isFinite(nextAt) ? nextAt - at : span
}

type VideoRef = React.RefObject<HTMLVideoElement | null>

interface Graph {
  ctx: AudioContext
  splitter: ChannelSplitterNode
  gain: GainNode
  left: AnalyserNode
  right: AnalyserNode
}

/**
 * Загружает кусок в `<video>`, дожидается метаданных, точно перематывает на
 * `offset` и ждёт готовности кадра. Пока `readyState === 0`, Chromium
 * игнорирует присваивание `currentTime` — из-за этого видео раньше начинало
 * играть с 0.0, пока звук шёл с `offset`, а экран мигал чёрным.
 */
async function waitVideoReady(
  target: HTMLVideoElement,
  url: string,
  offset: number,
  isCancelled: () => boolean,
): Promise<boolean> {
  const waitEvent = (events: string[], doneCheck: () => boolean, timeoutMs: number) =>
    new Promise<void>((resolve) => {
      if (isCancelled() || doneCheck()) {
        resolve()
        return
      }
      let settled = false
      const finish = () => {
        if (settled) return
        settled = true
        clearTimeout(timer)
        for (const name of events) target.removeEventListener(name, onEvent)
        resolve()
      }
      const onEvent = () => {
        if (isCancelled() || doneCheck()) finish()
      }
      const timer = setTimeout(finish, timeoutMs)
      for (const name of events) target.addEventListener(name, onEvent)
    })

  const needsReload = target.dataset.chunk !== url || Boolean(target.error) || target.readyState === 0
  if (needsReload) {
    target.dataset.chunk = url
    target.preload = 'auto'
    target.src = url
    target.load()
  }

  await waitEvent(['loadedmetadata', 'loadeddata', 'canplay', 'error'], () => target.readyState >= 1 || Boolean(target.error), 4000)
  if (isCancelled() || target.error) return false

  const safeOffset =
    Number.isFinite(target.duration) && target.duration > 0
      ? Math.min(Math.max(offset, 0), Math.max(0, target.duration - 0.02))
      : Math.max(offset, 0)
  if (Math.abs(target.currentTime - safeOffset) > 0.01) {
    target.currentTime = safeOffset
    if (target.seeking) {
      await waitEvent(['seeked', 'error'], () => !target.seeking || Boolean(target.error), 2000)
    }
  }
  if (isCancelled() || target.error) return false

  if (target.readyState < 2) {
    await waitEvent(['loadeddata', 'canplay', 'error'], () => target.readyState >= 2 || Boolean(target.error), 3000)
  }
  if (isCancelled() || target.error) return false

  target.playbackRate = 1
  return true
}

/** Снимает звук куска с очереди звуковой карты. */
function silence(slot: Slot | null) {
  if (!slot?.source) return
  try {
    slot.source.stop()
  } catch {
    // Уже остановлен.
  }
  slot.source.disconnect()
}

/**
 * Высота кадра просмотра. Выше качества проекта не собираем — крупнее он не
 * станет; у «Своего» размера — сколько выбрали.
 */
/**
 * Частота кадров просмотра. С галочкой «Просмотр в половинной частоте»
 * (настройки, «Быстродействие») монтаж в 60 к/с собирается для просмотра в
 * 30 (59.94 — в 29.97, 50 — в 25): каждый слой размножается и сводится вдвое
 * реже, и кусок собирается в 1.2–1.6 раза быстрее. Готовый файл, кадр под
 * иглой и снимок кадра — в частоте проекта. Время клипов и ключей не
 * меняется, сдвиг появления в просмотре — не больше 1/60 с.
 */
function previewFps(fps: number): number {
  if (loadPrefs().composeHalfFps !== true || fps <= 30.5) return fps
  return Math.round((fps / 2) * 1000) / 1000
}

function previewHeight(asked: number): number {
  const { custom, quality, width, height } = useCompose.getState()
  if (custom) return asked
  // Качество проекта — короткая сторона, а здесь высота кадра.
  return Math.round((Math.min(asked, quality) * height) / Math.min(width, height))
}

export function useComposePlayer(videos: [VideoRef, VideoRef], compare = false) {
  const compareRef = useRef(compare)
  compareRef.current = compare
  const [playing, setPlaying] = useState(false)
  const [preparing, setPreparing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  /** Какое из двух видео сейчас на экране. */
  const [shown, setShown] = useState(0)
  const shownRef = useRef(0)
  const [volume, setVolume] = useState(() => {
    const saved = Number(localStorage.getItem('sgh.composeVolume'))
    return Number.isFinite(saved) && saved > 0 ? Math.min(1, saved) : 0.8
  })
  const volumeRef = useRef(volume)
  volumeRef.current = volume

  const [quality, setQuality] = useState<PreviewQuality>(() => {
    const saved = localStorage.getItem(QUALITY_KEY)
    return saved === '360' || saved === '480' || saved === '720' || saved === '1080'
      ? (Number(saved) as PreviewQuality)
      : 'auto'
  })
  const qualityRef = useRef<PreviewQuality>(quality)
  qualityRef.current = quality

  const [loop, setLoop] = useState(false)
  const loopRef = useRef(false)
  loopRef.current = loop

  /** Играющий кусок и следующий, уже поставленный встык. */
  const current = useRef<Slot | null>(null)
  const upcoming = useRef<Slot | null>(null)
  /** Собранные впрок куски, по порядку. */
  const queue = useRef<Chunk[]>([])
  /** Собирается ли сейчас очередь — второй сборщик не нужен. */
  const filling = useRef(false)
  /**
   * Номер текущего просмотра. Растёт на каждом «играть» и на каждом «стоп»,
   * и по нему видно, что человек уже передумал: кусок монтажа готовится
   * секунду-другую, и всё это время ответ может оказаться никому не нужным.
   * Запоздавший ответ тогда не начинает играть и не жалуется на ошибку.
   */
  const run = useRef(0)
  /**
   * Отзыв запросов кусков прежнего просмотра. Сервер собирает куски по
   * одному, и брошенные запросы иначе стояли в очереди впереди нового
   * просмотра: остановили, подвинули клип, нажали «играть» — и ждали, пока
   * доделаются куски, которые уже никто не покажет (до 10–20 секунд).
   */
  const aborter = useRef(new AbortController())
  const dropRequests = useCallback(() => {
    aborter.current.abort()
    aborter.current = new AbortController()
  }, [])
  const height = useRef(START_HEIGHT)
  const alive = useRef(true)
  /** Скорость последней сборки (секунд монтажа за секунду); помним между просмотрами. */
  const speed = useRef(0)
  /** Разгон: с какой секунды начали и где кончается — дальше куски по сетке. */
  const ramp = useRef({ from: 0, edge: 0, last: FIRST_SECONDS })
  /**
   * Кусок под иглой, собранный заранее (пока человек думает): «Смотреть»
   * берёт его, если он подходит, — ключ тот же, что посчитает `start`.
   */
  const prebuilt = useRef<{ key: string; promise: Promise<Chunk | null>; control: AbortController } | null>(null)

  // Звуковой граф: уровень снимаем до громкости прослушивания, чтобы ползунок
  // не влиял на показания шкалы. Звук всех кусков идёт в один граф.
  const audio = useRef<Graph | null>(null)

  const element = useCallback((index: number) => videos[index].current, [videos])

  const graph = useCallback((): Graph => {
    if (!audio.current) {
      // Буфер режима playback спасает от «роботизированного» треска в первые
      // секунды, когда процессор резко нагружается сборкой следующего куска.
      const ctx = new AudioContext({ latencyHint: 'playback' })
      const splitter = ctx.createChannelSplitter(2)
      const left = ctx.createAnalyser()
      const right = ctx.createAnalyser()
      left.fftSize = 2048
      right.fftSize = 2048
      const gain = ctx.createGain()
      gain.gain.value = volumeRef.current
      splitter.connect(left, 0)
      splitter.connect(right, 1)
      gain.connect(ctx.destination)
      audio.current = { ctx, splitter, gain, left, right }
    }
    return audio.current
  }, [])

  /**
   * Монтаж для куска с ``at`` длиной ``span``: только клипы около него (с
   * секундой запаса на переходы). Весь монтаж с полутысячей субтитров —
   * полмегабайта на каждый кусок, а нужны из них единицы.
   */
  const snapshot = useCallback((at: number, span: number) => {
    const state = useCompose.getState()
    return {
      width: state.width,
      height: state.height,
      fps: previewFps(state.fps),
      // Громкость монтажа идёт и в просмотр: иначе на слух он отличался бы
      // от готового файла. Выравнивание громкости всего монтажа — нет: оно
      // подстраивается заново в начале каждого куска, и на стыках громкость
      // прыгала. Оно для готового файла; услышать выравнивание в просмотре —
      // эффекты выравнивания у клипа или дорожки.
      masterVolume: state.masterVolume,
      tracks: state.tracks.map((track) => ({
        ...track,
        clips: track.clips.filter(
          (clip) => clip.start < at + span + 1 && clip.start + clip.duration > at - 1,
        ),
      })),
    }
  }, [])

  /**
   * Где кончается круг повтора для просмотра, идущего с секунды ``from``.
   *
   * С повтором и отмеченной областью (метки I и O) круг — сама область: до
   * её конца — и снова к началу. Просмотр, начатый до области, идёт как шёл
   * и попадает в круг, дойдя до её конца. Начатый после области идёт до
   * конца монтажа и начинает сначала — а там уже дойдёт и до области.
   */
  const loopRange = useCallback((from: number): { start: number; end: number } | null => {
    if (!loopRef.current) return null
    const state = useCompose.getState()
    if (state.renderIn === null && state.renderOut === null) return null
    const start = state.renderIn ?? 0
    const end = state.renderOut ?? state.duration()
    if (end - start < 0.1 || from >= end - 0.05) return null
    return { start, end }
  }, [])

  /** Просит у программы кусок монтажа с указанной секунды. */
  const fetchChunk = useCallback(
    async (
      at: number,
      mine: number,
      from = at,
      length = CHUNK_SECONDS,
      signal?: AbortSignal,
      skipAudio = false,
    ): Promise<Chunk | null> => {
      const started = performance.now()
      const version = usePreviewReady.getState().version
      const edit = usePreviewReady.getState().edit
      try {
        const asked = qualityRef.current
        const activeSignal = signal ?? aborter.current.signal
        const proj = snapshot(at, Math.min(length, (loopRange(from)?.end ?? Infinity) - at))
        const data = await api.composeDraft(
          {
          project: proj,
          at,
          // Кусок, на котором кончается круг повтора, — ровно до его конца.
          span: Math.min(length, (loopRange(from)?.end ?? Infinity) - at),
          total: useCompose.getState().duration(),
          height: previewHeight(asked === 'auto' ? height.current : asked),
          compare: compareRef.current,
          useGpu: loadPrefs().composeGpuPreview === true,
          },
          activeSignal,
        )
        let sound: AudioBuffer | null = null
        if (data.audio && !skipAudio) {
          const audioRes = await fetch(data.audio, { signal: activeSignal })
          if (!audioRes.ok) {
            throw new Error(`Не удалось загрузить звук просмотра (${audioRes.status})`)
          }
          const bytes = await audioRes.arrayBuffer()
          // С вкладки ушли, пока кусок собирался, — звуковой граф уже закрыт,
          // и заводить новый незачем.
          if (!alive.current) return null
          sound = await graph().ctx.decodeAudioData(bytes)
        }
        // Собиралось долго — дальше берём кадр помельче. Человек этого не
        // видит, зато просмотр перестаёт спотыкаться на слабой машине. Если
        // качество выбрано руками, ничего не подбираем: выбор есть выбор.
        //
        // Медленно — это когда кусок собирается почти так же долго, как
        // играет: тогда просмотр неизбежно встанет. Прежде порогом были
        // 2.5 секунды, и монтаж с надписями «слово за словом» (кусок — 5–8 с)
        // понижал качество на каждом куске. Хуже того, понижение сбрасывало
        // всё собранное, включая только что пришедший кусок: его собирали
        // заново, уже мельче, а просмотр всё это время стоял на чёрном.
        const spent = (performance.now() - started) / 1000
        // Во сколько раз сборка быстрее показа — по ней растут куски разгона.
        // Кэшированный и пустой кусок приходят мгновенно и не должны искажать
        // замер скорости или ошибочно понижать качество.
        if (!data.cached && proj.tracks.some((track) => track.clips.length > 0)) {
          speed.current = data.span / Math.max(spent, 0.05)
        }
        if (!data.cached && asked === 'auto' && spent > data.span * SLOW_SHARE && height.current > MIN_HEIGHT) {
          height.current = Math.max(MIN_HEIGHT, Math.round(height.current / 1.5))
          // Следующие куски будут мельче; этот — играет как есть.
          usePreviewReady.getState().forget()
        } else {
          usePreviewReady.getState().add(data.at, data.span, version, edit)
        }
        if (data.missing?.length) useCompose.getState().reportMissing(data.missing)
        return { url: data.url, sound, at: data.at, span: data.span, edit }
      } catch (problem) {
        // Об ошибке говорим, только если её ещё ждут. Отозванный запрос —
        // не ошибка.
        if (mine === run.current && (problem as Error).name !== 'AbortError') {
          setError((problem as Error).message)
        }
        return null
      }
    },
    [snapshot, graph, loopRange],
  )

  /**
   * Прогрев отрезка: надписи и заливки рисуются заранее, вне очереди сборок.
   * Новая надпись с подсветкой слов рисуется при первом обращении 2–3 с — и
   * кусок, где она впервые появилась, собирался бы столько же, а просмотр
   * вставал. Ответ не ждём: нарисованное ляжет в общий запас.
   */
  const warm = useCallback(
    (at: number, span: number, signal?: AbortSignal) => {
      const finish = useCompose.getState().duration()
      if (at >= finish - 0.05) return
      const asked = qualityRef.current
      void api
        .composeWarm(
          {
            project: snapshot(at, span),
            at,
            span: Math.min(span, finish - at),
            total: finish,
            height: previewHeight(asked === 'auto' ? height.current : asked),
          },
          signal ?? aborter.current.signal,
        )
        .catch(() => undefined)
    },
    [snapshot],
  )

  /** Ставит звук куска на звуковые часы: секунда ``offset`` — в момент ``when``. */
  const sound = useCallback(
    (chunk: Chunk, when: number, offset: number): AudioBufferSourceNode | null => {
      if (!chunk.sound || !alive.current) return null
      const { ctx, splitter, gain } = graph()
      const source = ctx.createBufferSource()
      source.buffer = chunk.sound
      source.connect(splitter)
      source.connect(gain)
      // Опоздали к нужному моменту — догоняем с того места, где звук был бы.
      const late = Math.max(0, ctx.currentTime - when)
      source.start(when + late, offset + late)
      return source
    },
    [graph],
  )

  /** Загружает кусок в видео и ставит на нужное место, не запуская. */
  const load = useCallback(
    (index: number, chunk: Chunk, offset: number) => {
      const target = element(index)
      if (!target) return
      const needsReload =
        target.dataset.chunk !== chunk.url || Boolean(target.error) || target.readyState === 0
      if (needsReload) {
        target.dataset.chunk = chunk.url
        target.preload = 'auto'
        target.src = chunk.url
        target.load()
        if (offset > 0.01) {
          const applyOffset = () => {
            if (target.dataset.chunk === chunk.url && Math.abs(target.currentTime - offset) > 0.01) {
              target.currentTime = offset
            }
          }
          target.addEventListener('loadedmetadata', applyOffset, { once: true })
        }
        return
      }
      if (target.readyState >= 1 && Math.abs(target.currentTime - offset) > 0.01) {
        target.currentTime = offset
      }
    },
    [element],
  )

  /** Следующий кусок готов — загружаем его во второе видео заранее. */
  const preload = useCallback(() => {
    const next = queue.current[0]
    if (next && !upcoming.current) load(1 - shownRef.current, next, 0)
  }, [load])

  /** С какой секунды нужен следующий кусок после последнего собранного. */
  const nextStart = useCallback((): number | null => {
    const last =
      queue.current[queue.current.length - 1] ?? upcoming.current?.chunk ?? current.current?.chunk
    if (!last) return null
    const at = last.at + last.span
    // Дошли до конца круга повтора — следующий кусок с его начала.
    const range = loopRange(last.at)
    if (range && at >= range.end - 0.05) return range.start
    const finish = useCompose.getState().duration()
    if (at < finish - 0.05) return at
    // Дошли до конца: с повтором следующий кусок — снова с начала.
    return loopRef.current && last.at > 0 ? 0 : null
  }, [loopRange])

  /**
   * Длина следующего куска. Пока идёт разгон — столько, сколько успеет
   * собраться за показ прежнего (по скорости последней сборки), но до
   * отметки сетки; хвост короче секунды присоединяем. Дальше — обычные куски
   * по сетке: они берутся из запаса, с какого бы места ни начать.
   */
  const pieceLength = useCallback((at: number): number => {
    const { from, edge, last } = ramp.current
    if (at < from - 0.01 || at >= edge - 0.01) return CHUNK_SECONDS
    const left = edge - at
    // Не меньше чем в полтора раза длиннее прежнего: скорость первого куска
    // занижена — в ней и время на запуск сборки, и разгон до сетки иначе
    // растягивался бы на десяток коротких кусков.
    const grow = Math.max(FIRST_SECONDS, last * 1.5, last * speed.current * RAMP_SHARE)
    return grow >= left - 1 ? left : grow
  }, [])

  /**
   * Первый кусок просмотра с секунды ``at``: любой уже собранный кусок,
   * который покрывает ``at`` (короткий, разгонный, по сетке или последний),
   * иначе короткий кусок прямо с иглы (обрезанный до ближайшего готового).
   * Одна функция и для «Смотреть», и для предсборки.
   */
  const firstPiece = useCallback(
    (at: number) => {
      const finish = useCompose.getState().duration()
      const maxEnd = loopRange(at)?.end ?? Infinity
      const ranges = usePreviewReady.getState().ranges
      const ready = findReadyCovering(ranges, at, maxEnd, finish)
      const cell = Math.floor(at / CHUNK_SECONDS) * CHUNK_SECONDS
      let edge = cell + CHUNK_SECONDS
      if (edge - at < 1) edge += CHUNK_SECONDS
      let span = edge - at <= FIRST_SECONDS + 1 ? edge - at : FIRST_SECONDS
      if (!ready) span = clipToNextReady(ranges, at, span)
      return { ready, cell, edge, span }
    },
    [loopRange],
  )

  /** Чем отличается кусок, собранный заранее, от того, что нужен сейчас. */
  const pieceKey = useCallback((at: number, span: number) => {
    const asked = qualityRef.current
    const { version, edit } = usePreviewReady.getState()
    return [
      at.toFixed(3),
      span.toFixed(3),
      previewHeight(asked === 'auto' ? height.current : asked),
      previewFps(useCompose.getState().fps),
      version,
      edit,
    ].join('|')
  }, [])

  /**
   * Ставит следующий кусок встык за играющим: звук — сразу на звуковые часы,
   * видео — во второе видео на первый кадр. Включит его `swap`.
   */
  const schedule = useCallback(() => {
    const playing = current.current
    if (!playing || upcoming.current) return
    const next = queue.current.shift()
    if (!next) return
    const index = 1 - playing.index
    load(index, next, 0)
    const { ctx } = graph()
    // Кусок не успел к стыку — начнём его чуть позже, чем сейчас.
    const begin = Math.max(
      playing.begin + playing.chunk.span - playing.offset,
      ctx.currentTime + 0.05,
    )
    upcoming.current = { chunk: next, index, begin, offset: 0, source: sound(next, begin, 0) }
  }, [graph, load, sound])

  /** Собирает куски впрок: первые 60 с держит с готовым звуком в очереди,
   * а дальше продолжает предпросчёт на сервере до конца ролика и, если
   * просмотр начинали с середины, дособирает начало до полного покрытия. */
  const fill = useCallback(async () => {
    if (filling.current) return
    filling.current = true
    const mine = run.current
    // Указатель для дальнего предпросчёта (дальше 60 с в очереди — на диск сервера).
    let farCursor: number | null = null
    // После того как дошли до конца ролика, один раз заворачиваем в 0:00,
    // чтобы дорендерить куски до точки старта (полный фон-предпросчёт).
    let wrapped = false
    try {
      while (alive.current && mine === run.current) {
        if (!current.current) break
        const ahead = queue.current.reduce((sum, item) => sum + item.span, 0)
        const nextAt = ahead < AHEAD_SECONDS ? nextStart() : null
        if (ahead < AHEAD_SECONDS && nextAt !== null) {
          farCursor = null
          wrapped = false
          const at = nextAt
          const version = usePreviewReady.getState().version
          const ranges = usePreviewReady.getState().ranges
          const maxEnd = loopRange(at)?.end ?? Infinity
          const cachedNext = findReadyStarting(ranges, at, maxEnd)
          const length = cachedNext ? cachedNext.span : clipToNextReady(ranges, at, pieceLength(at))
          // Пока собирается этот кусок — прогреваем следующий, если он ещё не собран.
          if (!cachedNext && !findReadyStarting(ranges, at + length, maxEnd)) {
            warm(at + length, CHUNK_SECONDS)
          }
          const next = await fetchChunk(at, mine, at, length)
          if (!next || mine !== run.current || !alive.current) break
          if (next.at >= ramp.current.from - 0.01 && next.at < ramp.current.edge - 0.01) {
            ramp.current = { ...ramp.current, last: next.span }
          }
          // Пока кусок собирался, монтаж поправили — он показывает уже не то.
          if (
            version !== usePreviewReady.getState().version ||
            usePreviewReady.getState().touched(next.at, next.span, next.edit)
          ) {
            continue
          }
          queue.current.push(next)
          schedule()
          preload()
        } else {
          // Очередь вперёд уже забита (или дошла до конца ролика) — продолжаем
          // собирать оставшиеся куски на диск сервера, не раздувая память браузера
          // декодированным звуком. Дойдя до конца — заворачиваем в 0:00, чтобы
          // дособрать пропущенную половину до точки старта.
          const finish = useCompose.getState().duration()
          const playingAt = current.current.chunk.at
          const activeLoop = loopRange(playingAt)
          const endLimit = !wrapped && activeLoop ? activeLoop.end : finish
          if (farCursor === null) {
            const last =
              queue.current[queue.current.length - 1] ??
              upcoming.current?.chunk ??
              current.current?.chunk
            farCursor = last ? last.at + last.span : finish
          }
          if (farCursor >= endLimit - 0.05) {
            if (wrapped) break
            wrapped = true
            farCursor = 0
            continue
          }
          const ranges = usePreviewReady.getState().ranges
          const existing = findReadyCovering(ranges, farCursor, endLimit, finish)
          if (existing && existing.at + existing.span > farCursor + 0.05) {
            farCursor = existing.at + existing.span
            continue
          }
          const rawLen = Math.min(CHUNK_SECONDS, endLimit - farCursor)
          const len = clipToNextReady(ranges, farCursor, rawLen)
          if (len <= 0.05) {
            farCursor += Math.max(0.1, rawLen)
            continue
          }
          const built = await fetchChunk(farCursor, mine, farCursor, len, undefined, true)
          if (!built || mine !== run.current || !alive.current) break
          farCursor = built.at + built.span
        }
      }
    } finally {
      filling.current = false
    }
  }, [fetchChunk, nextStart, schedule, preload, pieceLength, warm, loopRange])

  const fillRef = useRef(fill)
  fillRef.current = fill

  const halt = useCallback(
    (returnToCue: boolean) => {
      run.current += 1
      dropRequests()
      setPlaying(false)
      setPreparing(false)
      setError(null)
      for (const index of [0, 1]) element(index)?.pause()
      silence(current.current)
      silence(upcoming.current)
      current.current = null
      upcoming.current = null
      queue.current = []
      useMeterLevels.setState({ left: -60, right: -60 })
      useCompose.getState().setPlayback(false, returnToCue)
    },
    [element, dropRequests],
  )

  /** Пауза — игла остаётся на месте, где остановили просмотр. */
  const pause = useCallback(() => halt(false), [halt])
  /** Стоп — игла откатывается к точке, откуда начался просмотр. */
  const stop = useCallback(() => halt(true), [halt])

  /** Видимым становится видео ``index``, второе прячется. */
  const reveal = useCallback(
    (index: number) => {
      // Прямо в разметке, не дожидаясь отрисовки: иначе на стыке мелькал бы
      // кадр-другой не того видео. Прячем прозрачностью, а не `visibility`:
      // спрятанное так видео браузер не рисует вовсе, и в первый миг после
      // показа на месте кадра был чёрный.
      element(index)?.classList.remove('opacity-0')
      element(1 - index)?.classList.add('opacity-0')
      shownRef.current = index
      setShown(index)
    },
    [element],
  )

  /** Стык: включаем следующий кусок, уже стоящий во втором видео. */
  const swap = useCallback(() => {
    const next = upcoming.current
    if (!next) return
    const before = current.current
    current.current = next
    upcoming.current = null
    const target = element(next.index)
    if (target) {
      target.playbackRate = 1
      if (target.readyState >= 1 && target.currentTime > 0.25) {
        target.currentTime = 0
      }
      void target.play().catch(() => undefined)
    }
    // Следующий кусок ещё не вывел ни кадра — пусть до того стоит последний
    // кадр прежнего: открой мы пустое видео сразу, на стыке мигал бы чёрный.
    // Следующий за ним кусок грузится в прежнее видео — тоже только после
    // этого, иначе оно погасло бы, ещё будучи на экране.
    const outgoing = element(1 - next.index)
    // Звук прежнего куска уже кончился сам; на всякий случай снимаем его.
    silence(before)
    setPreparing(false)
    let done = false
    const show = () => {
      if (done || current.current !== next) return
      done = true
      reveal(next.index)
      outgoing?.pause()
      schedule()
      preload()
      void fill()
    }
    if (!target || target.readyState >= 2) show()
    else {
      target.addEventListener('loadeddata', show, { once: true })
      // Не ждать вечно, если событие не придёт. Но и не открывать пустое
      // видео через миг: за 0.4 с кусок не всегда успевал загрузиться, и на
      // стыке вместо последнего кадра прежнего куска был чёрный экран.
      setTimeout(show, 3000)
    }
  }, [element, reveal, schedule, preload, fill])

  const start = useCallback(async (fromAt?: number) => {
    const mine = ++run.current
    dropRequests()
    setError(null)
    setPreparing(true)
    for (const index of [0, 1]) element(index)?.pause()
    silence(current.current)
    silence(upcoming.current)
    current.current = null
    upcoming.current = null
    queue.current = []
    const cancelPending = () => {
      if (mine !== run.current) return
      setPreparing(false)
      if (playingRef.current && !current.current) {
        setPlaying(false)
        useCompose.getState().setPlayback(false, true)
      }
    }
    const state = useCompose.getState()
    // Играет то, что под иглой. Метки I и O сюда не вмешиваются: они только
    // для готового файла.
    const finish = state.duration()
    if (finish <= 0) {
      cancelPending()
      return
    }
    let at = fromAt !== undefined ? fromAt : state.playhead
    // Игла осталась в самом конце — начинаем сначала, как любой плеер.
    if (at >= finish - 0.05) at = 0
    if (fromAt !== undefined) {
      // Мгновенно переносим иглу на целевую точку (Shift+Space с белой иглы или J/L),
      // не сбрасывая `playing` и не запрашивая лишний статичный кадр.
      useCompose.setState({ playhead: at, cue: at })
    }
    // Первый кусок — прямо с иглы и короткий (`FIRST_SECONDS`): прежде он
    // шёл до ближайшей отметки сетки (6–18 с), и столько же приходилось ждать
    // перед стартом. Дальше куски растут сами (`pieceLength`) до отметки
    // сетки, а за ней идут по сетке и берутся из запаса. Кусок сетки под
    // иглой уже собран — его и берём, с нужного места. Собран заранее, пока
    // человек думал, — берём готовый.
    const plan = firstPiece(at)
    ramp.current = { from: at, edge: plan.edge, last: plan.ready ? plan.ready.span : plan.span }
    const nextAfterFirst = plan.ready ? plan.ready.at + plan.ready.span : at + plan.span
    // Пока собирается первый кусок — прогреваем следующий, если он ещё не собран.
    if (!findReadyStarting(usePreviewReady.getState().ranges, nextAfterFirst, loopRange(at)?.end ?? Infinity)) {
      warm(nextAfterFirst, CHUNK_SECONDS)
    }
    let first: Chunk | null
    const early = prebuilt.current
    if (plan.ready) {
      // Отзываем фоновую предсборку, чтобы не занимала очередь сборок.
      early?.control.abort()
      prebuilt.current = null
      first = await fetchChunk(plan.ready.at, mine, at, plan.ready.span)
      // Если закэшированный кусок успел удалиться с диска или повредиться —
      // сбрасываем его из списка готовых и пересобираем с текущей точки.
      if (!first && alive.current && mine === run.current) {
        usePreviewReady.getState().dirty([[plan.ready.at, plan.ready.at + plan.ready.span]])
        setError(null)
        first = await fetchChunk(at, mine, at, plan.span)
      }
    } else if (early && early.key === pieceKey(at, plan.span)) {
      first = await early.promise
      if (prebuilt.current === early) prebuilt.current = null
      // Сборка заранее могла оборваться — тогда собираем как обычно.
      if (!first && alive.current && mine === run.current) {
        setError(null)
        first = await fetchChunk(at, mine, at, plan.span)
      }
    } else {
      // Заранее собиралось не то — отзываем, иначе сервер занят им, а не
      // нужным куском.
      early?.control.abort()
      prebuilt.current = null
      first = await fetchChunk(at, mine, at, plan.span)
    }
    if (!first || !alive.current || mine !== run.current) {
      cancelPending()
      return
    }
    const { ctx } = graph()
    await ctx.resume()
    if (!alive.current || mine !== run.current) {
      cancelPending()
      return
    }
    const spareIndex = 1 - shownRef.current
    const spare = element(spareIndex)
    const reuseSpare = Boolean(spare && spare.dataset.chunk === first.url && !spare.error)
    const index = reuseSpare ? spareIndex : shownRef.current
    const other = element(1 - index)
    // В Chromium два <video> с одинаковым URL делят блокировку HTTP-кэша:
    // если запасной тег уже держит этот же файл, второй зависает на readyState=0.
    // Если запасной уже загрузил нужный кусок — просто переключаемся на него;
    // иначе сначала освобождаем дублирующий URL у второго элемента.
    if (other && other.dataset.chunk === first.url) {
      delete other.dataset.chunk
      other.removeAttribute('src')
      other.load()
    }
    const offset = Math.max(0, at - first.at)
    const target = element(index)
    const cancelled = () => !alive.current || mine !== run.current
    if (!target) {
      cancelPending()
      return
    }
    try {
      const ready = await waitVideoReady(target, first.url, offset, cancelled)
      if (cancelled()) {
        cancelPending()
        return
      }
      if (!ready) throw new DOMException('Video failed to load', 'NotSupportedError')
      try {
        await target.play()
      } catch (problem) {
        if (cancelled()) {
          cancelPending()
          return
        }
        // Плеер не открыл кусок или залип на старом состоянии элемента: один
        // раз полностью сбрасываем `<video>` и пробуем заново.
        delete target.dataset.chunk
        target.removeAttribute('src')
        target.load()
        const retried = await waitVideoReady(target, first.url, offset, cancelled)
        if (cancelled()) {
          cancelPending()
          return
        }
        if (!retried) throw problem
        await target.play()
      }
    } catch (problem) {
      if (mine === run.current) {
        delete target.dataset.chunk
        usePreviewReady.getState().dirty([[first.at, first.at + first.span]])
        cancelPending()
        setError(
          (problem as Error).name === 'NotSupportedError'
            ? 'Не удалось открыть кусок просмотра. Нажмите «Смотреть» ещё раз — он соберётся заново'
            : (problem as Error).message,
        )
      }
      return
    }
    if (cancelled()) {
      target.pause()
      cancelPending()
      return
    }
    setPreparing(false)
    // Звук — с небольшим запасом на пробуждение аудиокарты, чтобы не хрипело
    // в первую долю секунды; дальше видео подстраивается под звук.
    const begin = ctx.currentTime + 0.05
    current.current = { chunk: first, index, begin, offset, source: sound(first, begin, offset) }
    reveal(index)
    state.moveHead(at)
    // Белая игла встаёт на место, откуда начали.
    useCompose.getState().setPlayback(true)
    setPlaying(true)
    void fill()
  }, [fetchChunk, graph, element, sound, reveal, fill, firstPiece, pieceKey, warm, loopRange, dropRequests])

  /** Пока играет — двигаем иглу, держим видео вровень со звуком, снимаем уровень. */
  useEffect(() => {
    if (!playing) return
    const { ctx, gain } = graph()
    void ctx.resume()
    // Громкость слушателя живёт на узле графа: так шкала уровня показывает
    // сам монтаж, а не то, насколько тихо человек сделал себе в наушниках.
    gain.gain.value = volume

    const buffer = new Float32Array(2048)
    const read = (node: AnalyserNode): number => {
      node.getFloatTimeDomainData(buffer)
      // Пиковый уровень (dBFS), как на индикаторах в монтажных программах:
      // RMS даже на предельном клиппинге не доходит до 0 дБ.
      let peak = 0
      for (const value of buffer) {
        const abs = Math.abs(value)
        if (abs > peak) peak = abs
      }
      return peak > 0 ? Math.max(-60, 20 * Math.log10(peak)) : -60
    }

    let swapTimer: ReturnType<typeof setTimeout> | null = null
    const tick = () => {
      const now = ctx.currentTime
      const next = upcoming.current
      // Видео разгоняется около десятой доли секунды: запускаем следующее
      // заранее, пока оно ещё спрятано, — иначе на стыке картинка замирала.
      const spare = next && element(next.index)
      if (next && spare?.paused && next.begin - now < 0.12) {
        void spare.play().catch(() => undefined)
      }
      // Стык близко — ловим его отдельным таймером, точнее общего шага.
      if (next && !swapTimer && next.begin - now < 0.08) {
        swapTimer = setTimeout(() => {
          swapTimer = null
          swap()
        }, Math.max(0, (next.begin - ctx.currentTime) * 1000))
      }
      const slot = current.current
      if (!slot) return
      const into = slot.offset + (now - slot.begin)
      const ended = into >= slot.chunk.span
      if (ended && !upcoming.current) {
        if (queue.current.length > 0) {
          schedule()
          if (upcoming.current) {
            swap()
            return
          }
        }
        // Следующего куска нет: либо конец монтажа, либо он ещё собирается.
        if (nextStart() === null && !filling.current && !queue.current.length) {
          useCompose.getState().moveHead(slot.chunk.at + slot.chunk.span)
          pause()
          return
        }
        setPreparing(true)
        void fill()
      }
      const t = Math.min(Math.max(into, 0), slot.chunk.span)
      useCompose.getState().moveHead(slot.chunk.at + t)
      // Видео подстраивается под звук: мелкое расхождение — чуть быстрее или
      // медленнее, крупное — перемоткой.
      const target = element(slot.index)
      if (target && !ended && !target.seeking) {
        const drift = target.currentTime - t
        if (Math.abs(drift) > DRIFT_JUMP) {
          target.currentTime = t
          target.playbackRate = 1
        } else {
          target.playbackRate = Math.min(1.1, Math.max(0.9, 1 - drift))
        }
        if (target.paused) void target.play().catch(() => undefined)
      }
      useMeterLevels.setState({ left: read(audio.current!.left), right: read(audio.current!.right) })
    }
    // Обычный таймер, а не кадры отрисовки: в свёрнутом окне кадры не
    // приходят вовсе, и игла замирала бы вместе с показаниями.
    const timer = setInterval(tick, 40)
    return () => {
      clearInterval(timer)
      if (swapTimer) clearTimeout(swapTimer)
    }
  }, [playing, volume, element, graph, schedule, swap, nextStart, pause, fill])

  /**
   * Громкость монтажа и выравнивание слышны сразу.
   *
   * Обе настройки живут в куске, который собирает программа, поэтому уже
   * играющий кусок про них не знает: человек ставит галочку «выровнять звук»,
   * а шкала показывает прежнее — и решает, что галочка не работает. Поэтому на
   * такую правку просмотр пересобирается с того же места.
   *
   * Ждём немного: у фейдера на одно движение приходится десяток изменений, и
   * пересобирать кусок на каждое незачем.
   */
  const playingRef = useRef(false)
  playingRef.current = playing
  const preparingRef = useRef(false)
  preparingRef.current = preparing
  const startRef = useRef(start)
  startRef.current = start

  // Сменили частоту просмотра или кодирование на видеокарте — собранные
  // куски в прежнем режиме больше не «готовы».
  useEffect(() => {
    let half = loadPrefs().composeHalfFps === true
    let gpu = loadPrefs().composeGpuPreview === true
    return onPrefs(() => {
      const nowHalf = loadPrefs().composeHalfFps === true
      const nowGpu = loadPrefs().composeGpuPreview === true
      if (nowHalf === half && nowGpu === gpu) return
      half = nowHalf
      gpu = nowGpu
      usePreviewReady.getState().clear()
    })
  }, [])

  /**
   * Кусок под иглой — заранее, пока человек думает: монтаж простоял без
   * правок `PREBUILD_DELAY`, просмотр не идёт — тихо просим тот самый кусок,
   * который попросит «Смотреть». Нажали — он уже готов или почти готов, и
   * просмотр начинается сразу. Сдвинули иглу или поправили монтаж — прежний
   * запрос отзывается (сервер бросает брошенную сборку). Выключается в
   * настройках (`composePrebuild`): на слабой машине процессор после каждой
   * правки занят пару секунд.
   */
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const plan = () => {
      if (timer) clearTimeout(timer)
      timer = setTimeout(() => {
        timer = null
        if (playingRef.current || preparingRef.current || !alive.current) return
        if (loadPrefs().composePrebuild === false) return
        const state = useCompose.getState()
        const finish = state.duration()
        if (finish <= 0) return
        const at = state.playhead >= finish - 0.05 ? 0 : state.playhead
        const piece = firstPiece(at)
        const maxEnd = Math.min(finish, loopRange(at)?.end ?? Infinity, at + PREBUILD_AHEAD)
        const prebuildTail = async (startAt: number, control: AbortController) => {
          let cursor = startAt
          while (
            cursor < maxEnd - 0.05 &&
            !control.signal.aborted &&
            !playingRef.current &&
            !preparingRef.current &&
            alive.current
          ) {
            const ranges = usePreviewReady.getState().ranges
            const covered = findReadyCovering(ranges, cursor, maxEnd, finish)
            if (covered && covered.at + covered.span > cursor + 0.05) {
              cursor = covered.at + covered.span
              continue
            }
            const len = Math.min(CHUNK_SECONDS, maxEnd - cursor)
            if (len <= 0.05) break
            const built = await fetchChunk(cursor, -1, cursor, len, control.signal, true)
            if (!built) break
            cursor = built.at + built.span
          }
        }
        if (piece.ready) {
          // Первый кусок под иглой уже готов — тихо дособираем запас до PREBUILD_AHEAD.
          const tailFrom = piece.ready.at + piece.ready.span
          if (tailFrom >= maxEnd - 0.05) {
            prebuilt.current?.control.abort()
            prebuilt.current = null
            return
          }
          const tailKey = `tail|${pieceKey(tailFrom, Math.min(CHUNK_SECONDS, maxEnd - tailFrom))}`
          if (prebuilt.current?.key === tailKey) return
          prebuilt.current?.control.abort()
          const control = new AbortController()
          prebuilt.current = {
            key: tailKey,
            control,
            promise: prebuildTail(tailFrom, control).then(() => null),
          }
          return
        }
        const key = pieceKey(at, piece.span)
        if (prebuilt.current?.key === key) return
        prebuilt.current?.control.abort()
        const control = new AbortController()
        // Номер -1: ошибка сборки заранее никому не показывается.
        const firstPromise = fetchChunk(at, -1, at, piece.span, control.signal)
        prebuilt.current = { key, control, promise: firstPromise }
        // Прогреваем следующий кусок, только если он ещё не собран.
        if (
          !findReadyStarting(
            usePreviewReady.getState().ranges,
            at + piece.span,
            loopRange(at)?.end ?? Infinity,
          )
        ) {
          warm(at + piece.span, CHUNK_SECONDS, control.signal)
        }
        // Как только первый кусок готов, тихо добираем ещё ~24 с вперёд от иглы.
        void firstPromise.then((first) => {
          if (first) void prebuildTail(first.at + first.span, control)
        })
      }, PREBUILD_DELAY)
    }
    const offCompose = useCompose.subscribe((state, prev) => {
      if (
        state.playhead !== prev.playhead ||
        state.tracks !== prev.tracks ||
        state.width !== prev.width ||
        state.height !== prev.height ||
        state.fps !== prev.fps ||
        state.masterVolume !== prev.masterVolume
      ) {
        plan()
      }
    })
    plan()
    return () => {
      if (timer) clearTimeout(timer)
      offCompose()
      prebuilt.current?.control.abort()
      prebuilt.current = null
    }
  }, [fetchChunk, firstPiece, pieceKey, warm, loopRange])

  useEffect(
    () =>
      useCompose.subscribe((state, prev) => {
        // Правка в одном месте сбрасывает собранное только там: остальные
        // куски показывают то же, что и раньше, и берутся из запаса.
        const spans =
          state.width !== prev.width ||
          state.height !== prev.height ||
          state.fps !== prev.fps ||
          state.masterVolume !== prev.masterVolume
            ? 'all'
            : state.tracks !== prev.tracks
              ? changedSpans(prev.tracks, state.tracks)
              : null
        if (spans && spans !== 'all') {
          if (!spans.length) return
          usePreviewReady.getState().dirty(spans)
          const hit = (chunk: Chunk) =>
            spans.some(([from, to]) => chunk.at < to && chunk.at + chunk.span > from)
          queue.current = queue.current.filter((chunk) => !hit(chunk))
          if (upcoming.current && hit(upcoming.current.chunk)) {
            // Собранное встык показывает уже не то — следующие куски заново.
            queue.current = []
            silence(upcoming.current)
            upcoming.current = null
            const spare = element(1 - shownRef.current)
            if (spare) delete spare.dataset.chunk
          }
          if (current.current) void fillRef.current()
          return
        }
        if (spans === 'all') {
          usePreviewReady.getState().clear()
          // Собранное впрок показывает уже не то — следующие куски заново,
          // и тот, что уже стоял встык, тоже.
          queue.current = []
          silence(upcoming.current)
          upcoming.current = null
          const spare = element(1 - shownRef.current)
          if (spare) delete spare.dataset.chunk
          if (current.current) void fillRef.current()
        }
      }),
    [element],
  )

  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | null = null
    const trackSwitchKey = (tracks: ComposeTrack[]) =>
      tracks.map((track) => `${track.id}:${track.muted ? 1 : 0}:${track.solo ? 1 : 0}`).join('|')
    const off = useCompose.subscribe((state, prev) => {
      const masterChanged = state.masterVolume !== prev.masterVolume
      const switchChanged =
        state.tracks !== prev.tracks && trackSwitchKey(state.tracks) !== trackSwitchKey(prev.tracks)
      if (!masterChanged && !switchChanged) return
      if (!playingRef.current) return
      if (timer) clearTimeout(timer)
      timer = setTimeout(
        () => {
          if (playingRef.current) void startRef.current()
        },
        switchChanged ? 80 : 400,
      )
    })
    return () => {
      if (timer) clearTimeout(timer)
      off()
    }
  }, [])

  // Выбранное качество запоминается; «авто» начинает подбор заново.
  useEffect(() => {
    localStorage.setItem(QUALITY_KEY, String(quality))
    height.current = quality === 'auto' ? START_HEIGHT : quality
    usePreviewReady.getState().clear()
    queue.current = []
  }, [quality])

  // Переключение «с эффектами / без эффектов» перестраивает предпросмотр
  // на ходу, чтобы можно было оценивать эффекты прямо в движении.
  const firstCompare = useRef(true)
  useEffect(() => {
    if (firstCompare.current) {
      firstCompare.current = false
      return
    }
    usePreviewReady.getState().clear()
    queue.current = []
    silence(upcoming.current)
    upcoming.current = null
    if (playingRef.current) void startRef.current()
  }, [compare])

  // Громкость прослушивания меняется на ходу и запоминается.
  useEffect(() => {
    if (audio.current) audio.current.gain.gain.value = volume
    localStorage.setItem('sgh.composeVolume', String(volume))
  }, [volume])

  useEffect(() => {
    alive.current = true
    return () => {
      // Ушли с вкладки — просмотр останавливается целиком. Прежде гас только
      // звук, а сборка кусков впрок шла дальше: дособранный кусок ставился в
      // очередь, заводил звук заново, и он вдруг начинал играть на другой
      // вкладке.
      alive.current = false
      run.current += 1
      aborter.current.abort()
      silence(current.current)
      silence(upcoming.current)
      current.current = null
      upcoming.current = null
      queue.current = []
      void audio.current?.ctx.close()
      audio.current = null
    }
  }, [])

  /** Перезапуск просмотра с белой иглы (`Shift+Space`), не останавливая плеер. */
  const restart = useCallback(() => {
    const state = useCompose.getState()
    const target = state.cue ?? state.playhead
    void start(target)
  }, [start])

  return {
    playing, preparing, error, volume, setVolume, loop, setLoop,
    quality, setQuality, start, restart, pause, stop, shown,
  }
}
