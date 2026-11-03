/**
 * «Время по речи»: выделение слово за словом по настоящей речи под надписью.
 *
 * Речь распознаёт внешний Whisper (`core/speech.py` на сервере) — если он
 * подключён. Окно находит, какой звук звучит под надписью, отдаёт серверу
 * файл и отрезок, а в ответ получает, с какой секунды надписи звучит каждое
 * слово. Дальше это обычное «слово за словом», только время — по голосу.
 */

import { useSyncExternalStore } from 'react'
import { speedOf, useCompose, type ComposeClip } from '../composeStore'
import { useStore } from '../store'
import { api } from './api'
import { savedStyle, styleOf, type HighlightStyle, type TextHighlight } from './highlights'

export interface SpeechStatus {
  engine: string | null
  models: string[]
  model: string | null
}

let status: SpeechStatus | null = null
let asked = false
let busy = false
const listeners = new Set<() => void>()
const notify = () => listeners.forEach((listener) => listener())

/** Спросить сервер заново — после смены настроек. */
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

/** Подключён ли Whisper и идёт ли сейчас расшифровка. */
export function useSpeech(): { status: SpeechStatus | null; busy: boolean } {
  const ready = useSyncExternalStore(subscribe, () => status)
  const working = useSyncExternalStore(subscribe, () => busy)
  return { status: ready, busy: working }
}

/**
 * Какой звук звучит под надписью: клип со звуком, который дольше всех
 * пересекается с ней (заглушённые клипы и дорожки не в счёт). Отрезок —
 * в секундах самого файла, с учётом скорости клипа.
 */
function soundUnder(caption: ComposeClip) {
  const { tracks } = useCompose.getState()
  let best: { clip: ComposeClip; overlap: number } | null = null
  for (const track of tracks) {
    if (track.muted) continue
    for (const clip of track.clips) {
      if (!clip.hasAudio || clip.muted || (clip.kind !== 'video' && clip.kind !== 'audio')) continue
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
 * каждой надписи, если он уже есть, иначе последний выбранный.
 */
export async function timeBySpeech(ids: string[]) {
  const toast = useStore.getState().toast
  const state = useCompose.getState()
  const captions = state.tracks
    .flatMap((track) => track.clips)
    .filter((clip) => ids.includes(clip.id) && clip.kind === 'text' && clip.text?.trim())
  const asks = []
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
  busy = true
  notify()
  try {
    const answer = await api.speechTiming(asks)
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
      const style = clip.highlights?.length ? styleOf(clip.highlights[0]) : savedStyle()
      now.updateClip(item.id, { highlights: spokenHighlights(item.words, style) })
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
  } catch (error) {
    toast((error as Error).message, 'error', 'speech')
  } finally {
    busy = false
    notify()
  }
}
