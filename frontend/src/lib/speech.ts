/**
 * Распознавание речи в окне: что установлено, время слов надписей по речи,
 * субтитры на таймлайн и файлом, поиск по словам.
 *
 * Распознаёт сервер (`core/speech.py`, whisper.cpp, который ставится в
 * настройках). Окно находит, какой звук звучит в нужном месте монтажа, и
 * отдаёт серверу файлы и их отрезки, а в ответ получает время.
 */

import { compareCaptions } from './speechCompare'
import { fitCaption } from './captionFit'
import { useSyncExternalStore } from 'react'
import { speedOf, TEXT_DEFAULTS, trackNumber, useCompose, type ComposeClip } from '../composeStore'
import { useStore } from '../store'
import { api } from './api'
import { savedStyle, styleOf, type HighlightStyle, type TextHighlight } from './highlights'

export interface SpeechPart {
  runtimeLabel?: string
  compareLanguages?: string[]
  localPath?: string
  id: string
  label: string
  hint: string
  size: number
  backend?: 'whisper' | 'gigaam' | 'tinyasr'
  installed: boolean
  diskSize?: number
}

export interface SpeechStatus {
  ready: boolean
  nvidia: boolean
  engines: SpeechPart[]
  models: SpeechPart[]
  model: string | null
  /** Что выбрано в настройках, даже если ещё не скачано. */
  chosen: string
  /** Чем распознаёт Whisper: ``cuda``, ``cpu`` или ничем. */
  engine: string | null
  tinyReady?: boolean
  tinyLanguages: string[]
  tinyPacks: { file: string; size: number; installed: boolean; languages: Record<string, string> }[]
  gigaamReady?: boolean
  gigaamRuntimeSize?: number
  activeBackend?: 'whisper' | 'gigaam' | 'tinyasr' | null
  languages: { value: string; label: string }[]
  folder: string
}

let status: SpeechStatus | null = null
let asked = false
let inFlight: Promise<SpeechStatus | null> | null = null
let busy = false
const listeners = new Set<() => void>()
const notify = () => listeners.forEach((listener) => listener())

/** Спросить сервер заново — после установки или смены настроек. */
export async function refreshSpeech(): Promise<SpeechStatus | null> {
  asked = true
  if (inFlight) return inFlight
  inFlight = (async () => {
    try {
      status = await api.speechStatus()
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
  if (!asked) void refreshSpeech()
  return () => listeners.delete(listener)
}

/** Что установлено и идёт ли сейчас распознавание. */
export function useSpeech(): { status: SpeechStatus | null; busy: boolean } {
  const ready = useSyncExternalStore(subscribe, () => status)
  const working = useSyncExternalStore(subscribe, () => busy)
  return { status: ready, busy: working }
}

async function working<T>(job: () => Promise<T>): Promise<T | null> {
  const toast = useStore.getState().toast
  busy = true
  notify()
  try {
    return await job()
  } catch (error) {
    toast((error as Error).message, 'error', 'speech')
    return null
  } finally {
    busy = false
    notify()
  }
}

/** Попросить окно программы открыть настройки — там ставится распознавание. */
export function openSettings() {
  window.dispatchEvent(new CustomEvent('anvil:settings'))
}

/** Есть ли у клипа звук, который можно распознать. */
function audible(clip: ComposeClip): boolean {
  return clip.hasAudio && !clip.muted && (clip.kind === 'video' || clip.kind === 'audio')
}

/** Дорожки, где есть звук: их предлагают Whisper на выбор. */
export function soundTracks() {
  const { tracks } = useCompose.getState()
  return tracks
    .map((track) => ({ track, number: trackNumber(tracks, track.id) }))
    .filter(({ track }) => !track.muted && track.clips.some(audible))
}

/**
 * Какую дорожку слушает Whisper. В сложном монтаже звук разный — озвучка,
 * музыка, звуки, вставки на другом языке, — и распознавать всё вместе
 * значило бы смешать в субтитрах песни с речью. Не выбрано — первая
 * звуковая дорожка со звуком (ролик кладёт свой звук именно туда).
 */
export function speechTrackId(): string | null {
  const chosen = useCompose.getState().speechTrack
  const tracks = soundTracks()
  if (tracks.some(({ track }) => track.id === chosen)) return chosen
  return (tracks.find(({ track }) => track.kind === 'audio') ?? tracks[0])?.track.id ?? null
}

/**
 * Какой звук звучит под надписью: клип со звуком, который дольше всех
 * пересекается с ней (заглушённые клипы и дорожки не в счёт). Отрезок —
 * в секундах самого файла, с учётом скорости клипа.
 */
function soundUnder(caption: ComposeClip) {
  const { tracks } = useCompose.getState()
  const listened = speechTrackId()
  let best: { clip: ComposeClip; overlap: number } | null = null
  for (const track of tracks) {
    if (track.muted || track.id !== listened) continue
    for (const clip of track.clips) {
      if (!audible(clip)) continue
      const overlap =
        Math.min(clip.start + clip.duration, caption.start + caption.duration) - Math.max(clip.start, caption.start)
      if (overlap > 0.05 && (!best || overlap > best.overlap)) best = { clip, overlap }
    }
  }
  if (!best) return null
  const { clip } = best
  const speed = speedOf(clip)
  return {
    source: clip.source,
    begin: clip.sourceIn + (caption.start - clip.start) * speed,
    end: clip.sourceIn + (caption.start + caption.duration - clip.start) * speed,
    speed,
  }
}

/**
 * Звук выбранной дорожки (`speechTrackId`) между флажками (без флажков —
 * весь): куски файлов и где они звучат. Один и тот же кусок файла берём
 * один раз.
 */
export function soundPieces() {
  const { tracks, renderIn, renderOut } = useCompose.getState()
  const from = renderIn ?? 0
  const to = renderOut ?? Infinity
  const listened = speechTrackId()
  const seen = new Set<string>()
  const pieces = []
  for (const track of tracks) {
    if (track.muted || track.id !== listened) continue
    for (const clip of track.clips) {
      if (!audible(clip)) continue
      const start = Math.max(clip.start, from)
      const end = Math.min(clip.start + clip.duration, to)
      if (end - start < 0.05) continue
      const speed = speedOf(clip)
      const piece = {
        source: clip.source,
        begin: clip.sourceIn + (start - clip.start) * speed,
        end: clip.sourceIn + (end - clip.start) * speed,
        start,
        speed,
      }
      const key = `${piece.source}|${piece.begin.toFixed(2)}|${piece.start.toFixed(2)}`
      if (seen.has(key)) continue
      seen.add(key)
      pieces.push(piece)
    }
  }
  return pieces
}

/** Выделения по словам: каждое — от своего слова до следующего, последнее — до конца. */
export function spokenHighlights(
  words: { start: number; end: number; at: number }[],
  style: HighlightStyle,
): TextHighlight[] {
  return words.map((word, index) => ({
    ...style,
    start: word.start,
    end: word.end,
    shownFrom: Math.round(word.at * 100) / 100,
    shownTo: index === words.length - 1 ? null : Math.round(words[index + 1].at * 100) / 100,
  }))
}

/**
 * Расставить время слов по речи у надписей ``ids``. Вид выделения — свой у
 * каждой надписи, если он уже есть, иначе ``style`` или последний выбранный.
 */
export async function timeBySpeech(ids: string[], style?: HighlightStyle) {
  const toast = useStore.getState().toast
  const state = useCompose.getState()
  const captions = state.tracks
    .flatMap((track) => track.clips)
    .filter((clip) => ids.includes(clip.id) && clip.kind === 'text' && clip.text?.trim())
  const asks: { id: string; text: string; duration: number; source: string; begin: number; end: number; speed: number }[] = []
  let silent = 0
  for (const caption of captions) {
    const sound = soundUnder(caption)
    if (!sound) {
      silent += 1
      continue
    }
    asks.push({ id: caption.id, text: caption.text ?? '', duration: caption.duration, ...sound })
  }
  if (!asks.length) {
    toast('Под надписью нет звука — расставлять время не по чему', 'error', 'speech')
    return
  }
  const answer = await working(() => api.speechTiming(asks, useCompose.getState().speechLanguage))
  if (!answer) return
  const now = useCompose.getState()
  now.mark()
  let missed = silent
  for (const item of answer.captions) {
    if (!item.words?.length) {
      missed += 1
      continue
    }
    const clip = now.tracks.flatMap((track) => track.clips).find((one) => one.id === item.id)
    if (!clip) continue
    const look = clip.highlights?.length ? styleOf(clip.highlights[0]) : (style ?? savedStyle())
    now.updateClip(item.id, { highlights: spokenHighlights(item.words, look), speechTimed: true })
  }
  if (missed) {
    toast(
      missed === captions.length
        ? 'Слов надписи нет в речи под ней — время не расставлено'
        : `Время расставлено, кроме ${missed} из ${captions.length}: под ними нет этих слов`,
      'error',
      'speech',
    )
  }
}

/**
 * Субтитры на таймлайн: по надписи на фразу (или на слово) на новой
 * дорожке сверху. Вид — у скопированной надписи, если её копировали, иначе
 * обычный, внизу кадра: дальше его переносят «Вставить вид надписи».
 */
type Line = { text: string; start: number; end: number; fontSize?: number }

function effectiveLanguage() {
  const code = useCompose.getState().speechLanguage
  return status?.activeBackend === 'tinyasr' && !status.languages.some(l => l.value === code)
    ? status.languages[0].value : code
}

function fitLines(lines: Line[], font: string) {
  const { width, height } = useCompose.getState()
  const ruler = document.createElement('canvas').getContext('2d')!
  const size = TEXT_DEFAULTS.fontSize
  ruler.font = String(size * height) + 'px "' + font + '"'
  for (const line of lines)
    Object.assign(line, fitCaption(line.text, width, height, size, t => ruler.measureText(t).width))
}

export async function captionsFromSpeech(options: {
  words: boolean
  unit: 'words' | 'chars'
  limit: number
  two_lines: boolean
  fitWidth?: boolean
  compare?: { models: string[]; language: string }
  timed?: boolean
}) {
  const toast = useStore.getState().toast
  const pieces = soundPieces()
  if (!pieces.length) {
    toast('В монтаже нет звука — распознавать нечего', 'error', 'speech')
    return
  }
  const answer = await working(async () => {
    const { compare, fitWidth, ...params } = options
    const language = effectiveLanguage()
    if (compare) return compareCaptions({ pieces, ...params, ...compare })
    return api.speechLines({ pieces, language, ...params })
  })
  if (!answer) return
  if (!answer.lines.length) {
    toast('В звуке монтажа не нашлось речи', 'error', 'speech')
    return
  }
  // У Arial нет японских и китайских знаков — в кадре было бы пусто.
  // Yu Gothic есть в каждой Windows 10 и 11 и пишет и их, и латиницу.
  const cjk = answer.lines.some((line) => /[぀-ヿ㐀-鿿]/.test(line.text))
  if (options.fitWidth) fitLines(answer.lines, cjk ? 'Yu Gothic' : TEXT_DEFAULTS.font)
  const ids = useCompose.getState().addCaptions(
    answer.lines.map((line, index) => ({
      ...TEXT_DEFAULTS,
      ...(cjk ? { font: 'Yu Gothic' } : {}),
      fontSize: (line as Line).fontSize ?? TEXT_DEFAULTS.fontSize,
      text: line.text,
      name: line.text.split('\n')[0],
      start: line.start,
      // Не длиннее, чем до следующего: внахлёст на одной дорожке — это
      // переход, и в кадре стояли бы оба субтитра сразу.
      duration: Math.max(
        0.04,
        Math.min(Math.max(0.2, line.end - line.start), (answer.lines[index + 1]?.start ?? Infinity) - line.start),
      ),
      y: 0.82,
    })),
  )
  // Подсветка слов по речи — сразу: расшифровка уже есть, это мгновенно.
  if (options.timed && !options.words) await timeBySpeech(ids)
  toast(`Субтитров на таймлайне: ${answer.lines.length}`, 'ok', 'speech')
}

/** Субтитры монтажа файлом .srt — задачей в очереди, туда же, куда ляжет готовый ролик. */
export async function srtFromSpeech(options: {
  words: boolean
  unit: 'words' | 'chars'
  limit: number
  two_lines: boolean
  fitWidth?: boolean
  compare?: { models: string[]; language: string }
  directory: string | null
  name: string
}) {
  const { toast, upsertJob, revealQueue } = useStore.getState()
  const pieces = soundPieces()
  if (!pieces.length) {
    toast('В монтаже нет звука — распознавать нечего', 'error', 'speech')
    return
  }
  const job = await working(async () => {
    const { compare, fitWidth, ...params } = options
    const payload = { pieces, language: effectiveLanguage(), ...params }
    if (!fitWidth && !compare) return api.speechSrt(payload)
    const result = compare ? await compareCaptions({ ...payload, ...compare }) : await api.speechLines(payload)
    if (!result) return null
    const { lines } = result
    if (fitWidth) fitLines(lines, lines.some(line => /[぀-ヿ㐀-鿿]/.test(line.text)) ? 'Yu Gothic' : TEXT_DEFAULTS.font)
    return api.speechSrt({ ...payload, prepared: lines })
  })
  if (!job) return
  upsertJob(job)
  revealQueue()
}

/** Где в монтаже звучат слова ``query``. */
export async function searchSpeech(query: string) {
  const pieces = soundPieces()
  if (!pieces.length || !query.trim()) return []
  const answer = await working(() => api.speechSearch({ pieces, query, language: useCompose.getState().speechLanguage }))
  return answer?.hits ?? []
}
