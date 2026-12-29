/**
 * Хранилище пользовательских правок шаблонов и собственных шаблонов
 * (для видео, звука, картинок и сборки монтажа).
 *
 * Стоковые шаблоны можно переименовывать и перезаписывать текущими ручными
 * настройками (со сбросом обратно к стоковым значениям и названию). Под
 * стоковыми можно создать до 2 собственных шаблонов в каждом разделе.
 */
import { useEffect, useState } from 'react'

export type PresetScope = 'video' | 'audio' | 'image' | 'compose'

export const MAX_CUSTOM_PRESETS = 2

export interface PresetOverride<T = Record<string, unknown>> {
  label?: string
  data?: T
}

export interface CustomPresetEntry<T = Record<string, unknown>> {
  id: string
  label: string
  data: T
}

export interface ScopePresetStore<T = Record<string, unknown>> {
  overrides: Record<string, PresetOverride<T>>
  custom: CustomPresetEntry<T>[]
}

type FullPresetStore = Partial<Record<PresetScope, ScopePresetStore>>

const STORAGE_KEY = 'sgh.customPresets.v1'
const CHANGE_EVENT = 'sgh:custom-presets'

const EMPTY_SCOPE: ScopePresetStore = { overrides: {}, custom: [] }

function readAll(): FullPresetStore {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    if (!raw) return {}
    const parsed = JSON.parse(raw)
    return parsed && typeof parsed === 'object' ? (parsed as FullPresetStore) : {}
  } catch {
    return {}
  }
}

function writeAll(next: FullPresetStore): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(next))
  } catch {
    // Приватный режим браузера — останется до перезапуска.
  }
  window.dispatchEvent(new Event(CHANGE_EVENT))
}

export function loadScopePresets<T = Record<string, unknown>>(scope: PresetScope): ScopePresetStore<T> {
  const all = readAll()
  const entry = all[scope]
  if (!entry) return { overrides: {}, custom: [] }
  return {
    overrides: (entry.overrides ?? {}) as Record<string, PresetOverride<T>>,
    custom: Array.isArray(entry.custom) ? (entry.custom as CustomPresetEntry<T>[]) : [],
  }
}

function updateScope<T>(scope: PresetScope, updater: (cur: ScopePresetStore<T>) => ScopePresetStore<T>): void {
  const all = readAll()
  const current = loadScopePresets<T>(scope)
  const next = updater(current)
  writeAll({ ...all, [scope]: next })
}

/** Перезаписывает название и/или настройки стокового шаблона. */
export function savePresetOverride<T>(scope: PresetScope, id: string, patch: PresetOverride<T>): void {
  updateScope<T>(scope, (cur) => {
    const prev = cur.overrides[id] ?? {}
    const merged: PresetOverride<T> = { ...prev, ...patch }
    return {
      ...cur,
      overrides: { ...cur.overrides, [id]: merged },
    }
  })
}

/** Сбрасывает стоковый шаблон к исходным настройкам и названию. */
export function resetPresetOverride(scope: PresetScope, id: string): void {
  updateScope(scope, (cur) => {
    if (!(id in cur.overrides)) return cur
    const next = { ...cur.overrides }
    delete next[id]
    return { ...cur, overrides: next }
  })
}

/** Создаёт пользовательский шаблон (не больше MAX_CUSTOM_PRESETS на раздел). */
export function addCustomPreset<T>(scope: PresetScope, data: T): CustomPresetEntry<T> | null {
  let created: CustomPresetEntry<T> | null = null
  updateScope<T>(scope, (cur) => {
    if (cur.custom.length >= MAX_CUSTOM_PRESETS) return cur
    const used = new Set(cur.custom.map((item) => item.label))
    let num = 1
    while (used.has(`Свой шаблон ${num}`)) num += 1
    const entry: CustomPresetEntry<T> = {
      id: `custom_${scope}_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`,
      label: `Свой шаблон ${num}`,
      data,
    }
    created = entry
    return { ...cur, custom: [...cur.custom, entry] }
  })
  return created
}

/** Обновляет настройки и/или название пользовательского шаблона. */
export function updateCustomPreset<T>(
  scope: PresetScope,
  id: string,
  patch: Partial<Pick<CustomPresetEntry<T>, 'label' | 'data'>>,
): void {
  updateScope<T>(scope, (cur) => ({
    ...cur,
    custom: cur.custom.map((item) => (item.id === id ? { ...item, ...patch } : item)),
  }))
}

/** Удаляет пользовательский шаблон. */
export function deleteCustomPreset(scope: PresetScope, id: string): void {
  updateScope(scope, (cur) => ({
    ...cur,
    custom: cur.custom.filter((item) => item.id !== id),
  }))
}

/** Реактивный хук: подписывается на изменения шаблонов раздела. */
export function useScopePresets<T = Record<string, unknown>>(scope: PresetScope): ScopePresetStore<T> {
  const [store, setStore] = useState<ScopePresetStore<T>>(() => loadScopePresets<T>(scope))
  useEffect(() => {
    setStore(loadScopePresets<T>(scope))
    const onChange = () => setStore(loadScopePresets<T>(scope))
    window.addEventListener(CHANGE_EVENT, onChange)
    return () => window.removeEventListener(CHANGE_EVENT, onChange)
  }, [scope])
  return store ?? (EMPTY_SCOPE as ScopePresetStore<T>)
}

// --- Формирование строки описания (tech) ---------------------------------

const VIDEO_CODEC_LABELS: Record<string, string> = {
  av1_svt: 'AV1',
  av1_nvenc: 'AV1',
  av1_qsv: 'AV1',
  h264: 'H.264',
  h264_nvenc: 'H.264',
  h265: 'H.265',
  copy: 'как есть',
}

const AUDIO_CODEC_LABELS: Record<string, string> = {
  opus: 'Opus',
  aac: 'AAC',
  mp3: 'MP3',
  flac: 'FLAC',
  copy: 'как есть',
  none: 'без звука',
}

const IMAGE_FORMAT_LABELS: Record<string, string> = {
  avif: 'AVIF',
  webp: 'WebP',
  jpg: 'JPEG',
  png: 'PNG',
  ico: 'ICO',
}

/** Описание видеошаблона: всегда показывает либо CRF, либо битрейт. */
export function videoPresetTech(
  video: { codec?: string; crf?: number; bitrate_kbps?: number },
  audio?: { codec?: string; bitrate_kbps?: number },
): string {
  const parts: string[] = []
  const vCodec = video.codec ?? 'av1_svt'
  parts.push(VIDEO_CODEC_LABELS[vCodec] ?? vCodec.toUpperCase())

  if (audio?.codec) {
    const aName = AUDIO_CODEC_LABELS[audio.codec] ?? audio.codec.toUpperCase()
    if (audio.codec === 'flac' || audio.codec === 'none' || audio.codec === 'copy' || !audio.bitrate_kbps) {
      parts.push(aName)
    } else {
      parts.push(`${aName} ${audio.bitrate_kbps}k`)
    }
  }

  if (vCodec !== 'copy') {
    const bitrate = video.bitrate_kbps ?? 0
    if (bitrate > 0) {
      parts.push(`${bitrate} кбит/с`)
    } else if (video.crf !== undefined) {
      parts.push(video.crf === 0 ? 'без потерь' : `CRF ${video.crf}`)
    }
  }
  return parts.join(' · ')
}

/** Описание аудиошаблона. */
export function audioPresetTech(audio: { codec?: string; bitrate_kbps?: number }): string {
  const codec = audio.codec ?? 'opus'
  const name = AUDIO_CODEC_LABELS[codec] ?? codec.toUpperCase()
  if (codec === 'flac') return `${name} · без потерь`
  return audio.bitrate_kbps ? `${name} · ${audio.bitrate_kbps} кбит/с` : name
}

/** Описание шаблона картинок. */
export function imagePresetTech(img: { format?: string; quality?: number; max_dimension?: number }): string {
  const fmt = img.format ?? 'avif'
  const name = IMAGE_FORMAT_LABELS[fmt] ?? fmt.toUpperCase()
  const parts = [name]
  if (fmt === 'png') {
    parts.push('без потерь')
  } else if (fmt === 'ico') {
    const side = img.max_dimension && img.max_dimension <= 256 ? img.max_dimension : 256
    parts.push(`${side} × ${side}`)
  } else if (img.quality !== undefined) {
    parts.push(`качество ${img.quality}`)
  }
  if (fmt !== 'ico' && img.max_dimension && img.max_dimension > 0) {
    parts.push(`до ${img.max_dimension} px`)
  }
  return parts.join(' · ')
}

/** Описание шаблона сборки монтажа: всегда показывает либо CRF, либо битрейт. */
export function composePresetTech(settings: {
  videoCodec: string
  crf: number
  bitrateKbps: number
  audioCodec: string
  audioBitrateKbps: number
  container: string
  audioOnly?: boolean
}): string {
  if (settings.audioOnly) {
    const aName = AUDIO_CODEC_LABELS[settings.audioCodec] ?? settings.audioCodec.toUpperCase()
    return settings.audioCodec === 'flac'
      ? `${aName} · без потерь`
      : `${aName} ${settings.audioBitrateKbps}k`
  }
  const parts: string[] = [VIDEO_CODEC_LABELS[settings.videoCodec] ?? settings.videoCodec.toUpperCase()]
  if (settings.bitrateKbps > 0) {
    parts.push(`${settings.bitrateKbps} кбит/с`)
  } else {
    parts.push(settings.crf === 0 ? 'без потерь' : `CRF ${settings.crf}`)
  }
  const aName = AUDIO_CODEC_LABELS[settings.audioCodec] ?? settings.audioCodec.toUpperCase()
  if (settings.audioCodec === 'none' || settings.audioCodec === 'flac') {
    parts.push(aName)
  } else {
    parts.push(`${aName} ${settings.audioBitrateKbps}k`)
  }
  parts.push(settings.container.toUpperCase())
  return parts.join(' · ')
}
