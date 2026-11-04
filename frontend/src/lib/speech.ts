/**
 * Распознавание речи в окне: что установлено, время слов надписей по речи,
 * субтитры на таймлайн и файлом, поиск по словам.
 *
 * Распознаёт сервер (`core/speech.py`, whisper.cpp, который ставится в
 * настройках). Окно находит, какой звук звучит в нужном месте монтажа, и
 * отдаёт серверу файлы и их отрезки, а в ответ получает время.
 */

import { useSyncExternalStore } from 'react'
import { speedOf, TEXT_DEFAULTS, useCompose, type ComposeClip } from '../composeStore'
import { useStore } from '../store'
import { api } from './api'
import { savedStyle, styleOf, type HighlightStyle, type TextHighlight } from './highlights'

export interface SpeechPart {
  id: string
  label: string
  hint: string
  size: number
  installed: boolean
  translates?: boolean
}

export interface SpeechStatus {
  ready: boolean
  nvidia: boolean
  engines: SpeechPart[]
  models: SpeechPart[]
  model: string | null
  /** Что выбрано в настройках, даже если ещё не скачано. */
  chosen: string
  /** Чем распознаёт: ``cuda``, ``cpu`` или ничем. */
  engine: string | null
  languages: { value: string; label: string }[]
  folder: string
}

let status: SpeechStatus | null = null
let asked = false
let busy = false
const listeners = new Set<() => void>()
const notify = () => listeners.forEach((listener) => listener())

/** Спросить сервер заново — после установки или смены настроек. */
export async function refreshSpeech(): Promise<SpeechStatus | null> {
  asked = true
  try {
    status = await api.speechStatus()
  } catch {
    status = null
  }
  notify()
  return status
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

/** Умеет ли выбранная модель переводить на английский. */
export function canTranslate(value: SpeechStatus | null): boolean {
  return Boolean(value?.models.find((item) => item.id === value.model)?.translates)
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
    .map((track, index) => ({ track, number: index + 1 }))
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
export async function captionsFromSpeech(options: {
  translate: boolean
  words: boolean
  unit: 'words' | 'chars'
  limit: number
  two_lines: boolean
  timed?: boolean
}) {
  const toast = useStore.getState().toast
  const pieces = soundPieces()
  if (!pieces.length) {
    toast('В монтаже нет звука — распознавать нечего', 'error', 'speech')
    return
  }
  const answer = await working(() =>
    api.speechLines({ pieces, language: useCompose.getState().speechLanguage, ...options }),
  )
  if (!answer) return
  if (!answer.lines.length) {
    toast('В звуке монтажа не нашлось речи', 'error', 'speech')
    return
  }
  // У Arial нет японских и китайских знаков — в кадре было бы пусто.
  // Yu Gothic есть в каждой Windows 10 и 11 и пишет и их, и латиницу.
  const cjk = answer.lines.some((line) => /[぀-ヿ㐀-鿿]/.test(line.text))
  const ids = useCompose.getState().addCaptions(
    answer.lines.map((line, index) => ({
      ...TEXT_DEFAULTS,
      ...(cjk ? { font: 'Yu Gothic' } : {}),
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
  // Переводу она не нужна: английских слов в речи нет.
  if (options.timed && !options.translate && !options.words) await timeBySpeech(ids)
  toast(`Субтитров на таймлайне: ${answer.lines.length}`, 'ok', 'speech')
}

/** Субтитры монтажа файлом .srt — туда же, куда ляжет готовый ролик. */
export async function srtFromSpeech(options: {
  translate: boolean
  words: boolean
  unit: 'words' | 'chars'
  limit: number
  two_lines: boolean
  directory: string | null
  name: string
}) {
  const toast = useStore.getState().toast
  const pieces = soundPieces()
  if (!pieces.length) {
    toast('В монтаже нет звука — распознавать нечего', 'error', 'speech')
    return
  }
  const answer = await working(() =>
    api.speechSrt({ pieces, language: useCompose.getState().speechLanguage, ...options }),
  )
  if (!answer) return
  toast(`Субтитры сохранены: ${answer.path}`, 'ok', 'speech')
  // Файл показываем сразу в проводнике: иначе непонятно, куда он лёг.
  void api.reveal(answer.path).catch(() => undefined)
}

/** Где в монтаже звучат слова ``query``. */
export async function searchSpeech(query: string) {
  const pieces = soundPieces()
  if (!pieces.length || !query.trim()) return []
  const answer = await working(() => api.speechSearch({ pieces, query, language: useCompose.getState().speechLanguage }))
  return answer?.hits ?? []
}
