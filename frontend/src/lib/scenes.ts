import { useEffect, useState } from 'react'
import { api } from './api'
import { loadPrefs, onPrefs } from './prefs'
import type { SceneInfo } from './types'

/** Размер кадров: мелкие — «Низкое качество», крупные — растянутая дорожка. */
export type FrameSize = 'small' | 'normal' | 'large'

/**
 * Кадры и склейки ролика — общие для таймлайна монтажа и медиатеки.
 *
 * Сервер читает ролик один раз и отмечает смены сцен (`core/scenes.py`).
 * Ответ держим в памяти: один файл на таймлайне встречается несколько раз.
 */

const cache = new Map<string, SceneInfo | null>()
const partialCache = new Map<string, SceneInfo>()
const waiting = new Map<string, Promise<SceneInfo | null>>()
const listeners = new Set<() => void>()

/** Ключ кэша: каждый размер кадров — отдельный ответ сервера. */
const slot = (path: string, size: FrameSize) => (size === 'normal' ? path : `${path}#${size}`)

const delay = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms))

function load(path: string, size: FrameSize = 'normal'): Promise<SceneInfo | null> {
  const id = slot(path, size)
  const known = waiting.get(id)
  if (known) return known
  const promise = (async (): Promise<SceneInfo | null> => {
    try {
      while (true) {
        const res = await api.scenesProgress(path, size)
        if (res.ready) {
          if (res.empty) return null
          return {
            url: res.url,
            tileWidth: res.tileWidth,
            tileHeight: res.tileHeight,
            columns: res.columns,
            fps: res.fps,
            times: res.times,
            cuts: res.cuts,
          }
        }
        if ('partial' in res && res.partial && res.times.length > 0) {
          const prev = partialCache.get(id)
          if (!prev || prev.url !== res.url) {
            partialCache.set(id, {
              url: res.url,
              tileWidth: res.tileWidth,
              tileHeight: res.tileHeight,
              columns: res.columns,
              fps: res.fps,
              times: res.times,
              cuts: res.cuts,
              partial: true,
              loadedUntil: res.loadedUntil,
            })
            listeners.forEach((listener) => listener())
          }
        }
        await delay(750)
      }
    } catch {
      return null
    }
  })().then((data) => {
    partialCache.delete(id)
    cache.set(id, data)
    waiting.delete(id)
    listeners.forEach((listener) => listener())
    return data
  })
  waiting.set(id, promise)
  return promise
}

/** Сцены файла, если уже известны, — без запроса. */
export function scenesOf(path: string): SceneInfo | null {
  return cache.get(path) ?? cache.get(slot(path, 'large')) ?? cache.get(slot(path, 'small')) ?? null
}

/** Сбрасывает кэш кадров и склеек для заменённого файла. */
export function invalidateScenes(path: string) {
  for (const size of ['normal', 'small', 'large'] as FrameSize[]) {
    const id = slot(path, size)
    cache.delete(id)
    partialCache.delete(id)
    waiting.delete(id)
  }
  for (const suffix of ['#strip', '#strip-low']) {
    stripCache.delete(`${path}${suffix}`)
    stripPartialCache.delete(`${path}${suffix}`)
    stripWaiting.delete(`${path}${suffix}`)
  }
  listeners.forEach((listener) => listener())
}

export function useScenes(
  path: string | null | undefined,
  enabled = true,
  size: FrameSize = 'normal',
  stamp = '',
): SceneInfo | null {
  const id = path ? slot(path, size) : ''
  const resolveNow = () => {
    if (!path) return null
    if (cache.has(id)) return cache.get(id) ?? null
    const part = partialCache.get(id)
    if (part) return part
    if (size !== 'normal' && cache.get(path)) return cache.get(path) ?? null
    return null
  }
  const [info, setInfo] = useState<SceneInfo | null>(resolveNow)
  useEffect(() => {
    if (!path || !enabled) {
      setInfo(path ? cache.get(id) ?? null : null)
      return
    }
    setInfo(resolveNow())
    if (cache.has(id)) return

    let alive = true
    const sync = () => {
      if (!alive) return
      const next = resolveNow()
      if (next) setInfo(next)
    }
    listeners.add(sync)
    void load(path, size).then((data) => {
      if (alive && data) setInfo(data)
    })
    return () => {
      alive = false
      listeners.delete(sync)
    }
  }, [path, id, enabled, size, stamp])
  return info
}

/** Равномерная лента («Редко» и поэтапная черновая подложка, ~1 кадр каждые 30 с). */
const stripCache = new Map<string, SceneInfo | null>()
const stripPartialCache = new Map<string, SceneInfo>()
const stripWaiting = new Map<string, Promise<SceneInfo | null>>()

/**
 * Единая редкая/черновая лента с поэтапной подгрузкой слева направо (как у сцен):
 * сервер сам подбирает частоту кадров по длине ролика (~1 кадр каждые 30 секунд
 * на длинных видео, чаще на коротких) и отдаёт их пачками по 8 штук.
 */
function loadStrip(path: string, low: boolean): Promise<SceneInfo | null> {
  const id = `${path}#strip${low ? '-low' : ''}`
  const known = stripWaiting.get(id)
  if (known) return known
  const promise = (async (): Promise<SceneInfo | null> => {
    try {
      while (true) {
        const res = await api.filmstripProgress(path, low ? 36 : 72)
        if (res.ready) {
          if (res.empty) return null
          return {
            url: res.url,
            tileWidth: res.tileWidth,
            tileHeight: res.tileHeight,
            columns: res.columns,
            fps: 0,
            times: res.times,
            cuts: [],
          }
        }
        if ('partial' in res && res.partial && res.times.length > 0) {
          const prev = stripPartialCache.get(id)
          if (!prev || prev.url !== res.url) {
            stripPartialCache.set(id, {
              url: res.url,
              tileWidth: res.tileWidth,
              tileHeight: res.tileHeight,
              columns: res.columns,
              fps: 0,
              times: res.times,
              cuts: [],
              partial: true,
              loadedUntil: res.loadedUntil,
            })
            listeners.forEach((listener) => listener())
          }
        }
        await delay(420)
      }
    } catch {
      return null
    }
  })().then((data) => {
    stripPartialCache.delete(id)
    stripCache.set(id, data)
    stripWaiting.delete(id)
    listeners.forEach((listener) => listener())
    return data
  })
  stripWaiting.set(id, promise)
  return promise
}

function useStrip(
  path: string | null | undefined,
  enabled: boolean,
  low: boolean,
  stamp = '',
  delayMs = 0,
): SceneInfo | null {
  const id = path ? `${path}#strip${low ? '-low' : ''}` : ''
  const resolveNow = () => {
    if (!id) return null
    if (stripCache.has(id)) return stripCache.get(id) ?? null
    return stripPartialCache.get(id) ?? null
  }
  const [entry, setEntry] = useState<{ id: string; data: SceneInfo | null } | null>(() => {
    const initial = resolveNow()
    return id && (stripCache.has(id) || initial) ? { id, data: initial } : null
  })
  useEffect(() => {
    if (!path || !enabled) return
    if (stripCache.has(id)) {
      setEntry({ id, data: stripCache.get(id) ?? null })
      return
    }
    setEntry(stripPartialCache.has(id) ? { id, data: stripPartialCache.get(id) ?? null } : null)
    let alive = true
    const sync = () => {
      if (!alive) return
      const next = resolveNow()
      if (next !== null || stripCache.has(id)) setEntry({ id, data: next })
    }
    listeners.add(sync)
    const run = () => {
      void loadStrip(path, low).then((data) => {
        if (alive) setEntry({ id, data })
      })
    }
    if (delayMs > 0) {
      const timer = window.setTimeout(run, delayMs)
      return () => {
        alive = false
        listeners.delete(sync)
        window.clearTimeout(timer)
      }
    }
    run()
    return () => {
      alive = false
      listeners.delete(sync)
    }
  }, [path, id, enabled, low, stamp, delayMs])
  if (!enabled || !id) return null
  if (stripCache.has(id)) return stripCache.get(id) ?? null
  if (stripPartialCache.has(id)) return stripPartialCache.get(id) ?? null
  return entry && entry.id === id ? entry.data : null
}

/** Как показывать кадры на дорожках — из настроек («Кадры на таймлайне»). */
export function framePrefs(): { mode: 'scenes' | 'sparse' | 'off'; low: boolean } {
  const prefs = loadPrefs()
  return { mode: prefs.timelineFrames ?? 'scenes', low: prefs.timelineQuality === 'low' }
}

/**
 * Кадры для дорожки видео — по настройке «Кадры на таймлайне», общей для
 * медиатеки и монтажа: по склейкам, редко или никак, низкого качества или
 * хорошего. Настройку меняют на ходу — дорожки перерисовываются сразу.
 * ``tall`` — растянутая дорожка: в хорошем качестве ей нужны кадры крупнее.
 *
 * В режиме «По склейкам», пока полный поиск сцен идёт в фоне на длинном видео,
 * сначала за пару секунд строится черновая лента на всю длину ролика (чтобы
 * справа не было серой пустоты), а поверх неё слева направо плавно наползают
 * точные кадры по склейкам.
 */
export function useFrames(path: string | null | undefined, enabled = true, tall = false, stamp = '') {
  const [prefs, setPrefs] = useState(framePrefs)
  useEffect(() => onPrefs(() => setPrefs(framePrefs())), [])
  const size: FrameSize = prefs.low ? 'small' : tall ? 'large' : 'normal'
  const scenes = useScenes(path, enabled && prefs.mode === 'scenes', size, stamp)
  const scenesDone = Boolean(scenes && !scenes.partial)
  const wantDraftStrip = enabled && prefs.mode === 'scenes' && !scenesDone
  const strip = useStrip(
    path,
    enabled && (prefs.mode === 'sparse' || wantDraftStrip),
    prefs.low,
    stamp,
    // Небольшая фора для уже кэшированных сцен (5 мс с диска) — чтобы не
    // дёргать черновую ленту там, где полные склейки и так уже готовы.
    wantDraftStrip ? 150 : 0,
  )
  const frames = !enabled ? null : prefs.mode === 'scenes' ? (scenes ?? strip) : prefs.mode === 'sparse' ? strip : null
  // Подложка черновой ленты нужна, только пока scenes ещё не закончены (partial).
  const draft = enabled && prefs.mode === 'scenes' && scenes?.partial ? strip : null
  return { frames, draft, mode: prefs.mode }
}

/** Подписка на появление новых ответов: шагу по сценам нужны свежие склейки. */
export function onScenes(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** Времена склеек файла в секундах. */
export function cutTimes(info: SceneInfo): number[] {
  return info.cuts.map((index) => info.times[index])
}

/** Номер кадра сетки, который показывать в момент `t`: последний не позже него. */
export function sampleAt(info: SceneInfo, t: number): number {
  const times = info.times
  let low = 0
  let high = times.length - 1
  if (t < times[0]) return 0
  while (low < high) {
    const middle = (low + high + 1) >> 1
    if (times[middle] <= t + 1e-3) low = middle
    else high = middle - 1
  }
  return low
}

// --- кадровая сетка ---------------------------------------------------------

/** Время, притянутое к началу ближайшего кадра. */
export function toFrame(seconds: number, fps: number): number {
  if (!fps || !Number.isFinite(fps)) return seconds
  return Math.round(seconds * fps) / fps
}

/** Время кадром: минуты, секунды и номер кадра в секунде — «1:05:12». */
export function frameCode(seconds: number, fps: number): string {
  const safe = Math.max(0, seconds)
  const whole = Math.round(safe * fps)
  const rate = Math.round(fps) || 1
  const frame = whole % rate
  const total = Math.floor(whole / rate)
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secs = total % 60
  const pad = (value: number) => String(value).padStart(2, '0')
  const core = hours ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${minutes}:${pad(secs)}`
  return `${core}:${pad(frame)}`
}
