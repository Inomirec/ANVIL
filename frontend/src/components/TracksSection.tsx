import { ChevronDown, FileAudio, FileText, Plus } from 'lucide-react'
import { api } from '../lib/api'
import type { MediaInfo, NearbyFile } from '../lib/types'
import { Button, MultiDropdown, Section, Segmented, useHintTitle, type MultiDropdownOption } from './ui'

type AudioTrack = NonNullable<MediaInfo['audioTracks']>[number]
type SubtitleTrack = NonNullable<MediaInfo['subtitleTracks']>[number]

const ALL_BUILTIN = '__all_builtin__'
const ALL_FOLDER = '__all_folder__'

const SUBTITLE_FILTER = ['Субтитры (*.srt;*.ass;*.ssa;*.vtt)']
const AUDIO_FILTER = [
  'Звук (*.mp3;*.wav;*.aac;*.m4a;*.opus;*.ogg;*.flac;*.eac3;*.ac3;*.dts;*.mka;*.wma)',
]

/** Единый режим для звука и субтитров: вшить в видео, достать файлом или вырезать/нет. */
export type TrackMode = 'embed' | 'extract' | 'none'

/** Что человек выбрал в разделе. Номера — по счёту среди звуковых и субтитров. */
export interface TrackChoice {
  /** Режим звука: вшить в видео / достать файлом / вырезать (нет). */
  audioMode: TrackMode
  /** Отмеченные встроенные звуковые дорожки (для «Вшить», «Достать» и «Вырезать»). */
  audioBuiltIn: number[]
  /** Отмеченные внешние аудиофайлы для добавления в видео. */
  audioExternals: string[]
  /** Все аудиофайлы, выбранные через проводник (чтобы не исчезали из списка при снятии галочки). */
  audioPicked: string[]
  /** Режим субтитров: вшить в видео / достать файлом / вырезать (нет). */
  subMode: TrackMode
  /** Вжечь субтитры в картинку (hardsub) вместо отключаемой дорожки. */
  burn: boolean
  /** Отмеченные встроенные субтитры (для «Вшить», «Достать» и «Вырезать»). */
  subBuiltIn: number[]
  /** Отмеченные внешние файлы субтитров (.srt/.ass/.ssa/.vtt). */
  subExternals: string[]
  /** Все файлы субтитров, выбранные через проводник. */
  subPicked: string[]
}

function defaultExternalSelection(nearby?: NearbyFile[]): string[] {
  if (!nearby?.length) return []
  const matched = nearby.filter((item) => item.matched)
  if (matched.length >= 2) return matched.map((item) => item.path)
  if (matched.length === 1) return [matched[0].path]
  return [nearby[0].path]
}

/**
 * Начальный выбор для нового файла: все родные озвучки и субтитры остаются на
 * месте («Вшить» + все встроенные), чтобы человек мог вообще не открывать
 * этот раздел и ничего не потерять.
 */
export function initialTracks(
  media: MediaInfo | null | undefined,
  nearbySubs?: NearbyFile[],
  nearbyAudio?: NearbyFile[],
): TrackChoice {
  const audio = media?.audioTracks ?? []
  const subs = media?.subtitleTracks ?? []
  return {
    audioMode: audio.length > 0 ? 'embed' : 'none',
    audioBuiltIn: audio.map((track) => track.index),
    audioExternals: audio.length === 0 ? defaultExternalSelection(nearbyAudio) : [],
    audioPicked: [],
    subMode: subs.length > 0 ? 'embed' : 'none',
    burn: false,
    subBuiltIn: subs.map((track) => track.index),
    subExternals: subs.length === 0 ? defaultExternalSelection(nearbySubs) : [],
    subPicked: [],
  }
}

/** Языки, которые чаще всего встречаются. Остальные показываем как есть. */
const LANGUAGES: Record<string, string> = {
  rus: 'Русский', ru: 'Русский',
  eng: 'Английский', en: 'Английский',
  jpn: 'Японский', ja: 'Японский',
  ukr: 'Украинский', uk: 'Украинский',
  kor: 'Корейский', ko: 'Корейский',
  chi: 'Китайский', zho: 'Китайский', zh: 'Китайский',
  ger: 'Немецкий', deu: 'Немецкий', de: 'Немецкий',
  fre: 'Французский', fra: 'Французский', fr: 'Французский',
  spa: 'Испанский', es: 'Испанский',
  ita: 'Итальянский', it: 'Итальянский',
  por: 'Португальский', pt: 'Португальский',
}

const CODECS: Record<string, string> = {
  eac3: 'E-AC-3', ac3: 'AC-3', aac: 'AAC', opus: 'Opus', mp3: 'MP3', flac: 'FLAC',
  dts: 'DTS', truehd: 'TrueHD', vorbis: 'Vorbis', pcm_s16le: 'PCM', pcm_s24le: 'PCM',
  subrip: 'SRT', ass: 'ASS', ssa: 'SSA', webvtt: 'VTT', mov_text: 'Текст MP4',
  hdmv_pgs_subtitle: 'PGS', dvd_subtitle: 'DVD',
}

/** Названия дорожек, которые просто повторяют язык. */
const SAME_AS_LANGUAGE = new Set([
  ...Object.values(LANGUAGES).map((name) => name.toLowerCase()),
  'english', 'japanese', 'russian', 'ukrainian', 'korean', 'chinese', 'german',
  'french', 'spanish', 'italian', 'portuguese',
])

function language(code: string | null): string | null {
  if (!code || code === 'und') return null
  return LANGUAGES[code] ?? code
}

function fileName(path: string): string {
  return path.split(/[\\/]/).pop() || path
}

/**
 * Подпись звуковой дорожки: «5. Русский · E-AC-3 · 5.1».
 */
export function audioLabel(track: AudioTrack): string {
  const parts: string[] = []
  const name = language(track.language)
  if (name) parts.push(name)
  if (track.title && !SAME_AS_LANGUAGE.has(track.title.trim().toLowerCase())) parts.push(track.title)
  if (track.codec) parts.push(CODECS[track.codec] ?? track.codec.toUpperCase())
  const channels = track.channels
  if (channels === 1) parts.push('моно')
  else if (channels === 2) parts.push('стерео')
  else if (channels === 6) parts.push('5.1')
  else if (channels === 8) parts.push('7.1')
  else if (channels) parts.push(`${channels} кан.`)
  return `${track.index + 1}. ${parts.join(' · ') || 'Дорожка'}`
}

/** Подпись субтитров: «1. Русский · Полные (Anilibria) · ASS». */
export function subtitleLabel(track: SubtitleTrack): string {
  const parts: string[] = []
  const name = language(track.language)
  if (name) parts.push(name)
  if (track.title) parts.push(track.title)
  if (track.codec) parts.push(CODECS[track.codec] ?? track.codec.toUpperCase())
  return `${track.index + 1}. ${parts.join(' · ') || 'Субтитры'}`
}

function toggleNumber(list: number[], target: number, order: number[]): number[] {
  const set = new Set(list)
  if (set.has(target)) set.delete(target)
  else set.add(target)
  return order.filter((item) => set.has(item))
}

function toggleString(list: string[], target: string, order: string[]): string[] {
  const set = new Set(list)
  if (set.has(target)) set.delete(target)
  else set.add(target)
  return order.filter((item) => set.has(item))
}

function mergeExternalList(nearby: NearbyFile[], picked: string[], selected: string[]): { path: string; name: string }[] {
  const seen = new Set<string>()
  const result: { path: string; name: string }[] = []
  for (const item of nearby) {
    if (!seen.has(item.path)) {
      seen.add(item.path)
      result.push({ path: item.path, name: item.name })
    }
  }
  for (const path of [...picked, ...selected]) {
    if (path && !seen.has(path)) {
      seen.add(path)
      result.push({ path, name: fileName(path) })
    }
  }
  return result
}

function summaryLabel({
  builtInLabels,
  builtInSelected,
  extLabels,
  extSelected,
  totalBuiltIn,
  totalExt,
}: {
  builtInLabels: Map<number, string>
  builtInSelected: number[]
  extLabels: Map<string, string>
  extSelected: string[]
  totalBuiltIn: number
  totalExt: number
}): { text: string; tooltip: string } {
  const chosenLabels = [
    ...builtInSelected.map((idx) => builtInLabels.get(idx) ?? String(idx + 1)),
    ...extSelected.map((path) => extLabels.get(path) ?? fileName(path)),
  ]
  if (chosenLabels.length === 0) {
    return { text: 'Не выбрано', tooltip: 'Ничего не выбрано' }
  }
  if (chosenLabels.length === 1) {
    return { text: chosenLabels[0], tooltip: chosenLabels[0] }
  }
  if (totalBuiltIn >= 2 && builtInSelected.length === totalBuiltIn && extSelected.length === 0) {
    return { text: 'Все встроенные', tooltip: chosenLabels.join('\n') }
  }
  if (totalExt >= 2 && extSelected.length === totalExt && builtInSelected.length === 0) {
    return { text: 'Все из папки', tooltip: chosenLabels.join('\n') }
  }
  return { text: chosenLabels.join(', '), tooltip: chosenLabels.join('\n') }
}

/** Поле «Источник» с выпадающим списком галочек и прокруткой. */
function MultiChoice({
  label,
  hint,
  summary,
  tooltip,
  options,
  onToggle,
  footerAction,
  single = false,
}: {
  label: string
  hint?: string
  summary: string
  tooltip: string
  options: MultiDropdownOption[]
  onToggle: (value: string) => void
  footerAction?: { label: string; onClick: () => void; icon?: React.ReactNode }
  single?: boolean
}) {
  const hintTitle = useHintTitle(hint)
  const title = hintTitle ? `${tooltip}\n\n${hintTitle}` : tooltip
  return (
    <div className="min-w-0 flex-1 space-y-1.5" title={title}>
      <span className="label">{label}</span>
      <MultiDropdown
        align="right"
        title={title}
        options={options}
        onToggle={onToggle}
        footerAction={footerAction}
        single={single}
        searchable
        className="flex h-8 w-full items-center justify-between gap-2 rounded-lg border border-line-soft bg-surface-3/60 px-2.5 text-[12px] text-ink-soft hover:border-line hover:text-ink"
      >
        <span className="min-w-0 truncate">{summary}</span>
        <ChevronDown size={13} className="shrink-0 text-ink-faint" />
      </MultiDropdown>
    </div>
  )
}

/**
 * Раздел «Звук и субтитры»: симметричные переключатели «Вшить / Достать / Вырезать»
 * (или «Нет / Вшить», если встроенных дорожек нет). По умолчанию свёрнут,
 * после раскрытия состояние запоминается.
 */
export function TracksSection({
  media,
  nearby = [],
  nearbyAudio = [],
  folder,
  isAudio = false,
  streamCopy = false,
  value,
  onChange,
  container,
}: {
  media: MediaInfo | null | undefined
  nearby?: NearbyFile[]
  nearbyAudio?: NearbyFile[]
  folder?: string
  isAudio?: boolean
  streamCopy?: boolean
  value: TrackChoice
  onChange: (value: TrackChoice) => void
  /** Контейнер результата — от него зависит, какие субтитры в него влезут. */
  container: string
}) {
  const audio = media?.audioTracks ?? []
  const subs = isAudio ? [] : (media?.subtitleTracks ?? [])
  if (isAudio && audio.length < 2) return null

  const set = (patch: Partial<TrackChoice>) => onChange({ ...value, ...patch })

  // --- Звук ---
  const hasBuiltInAudio = audio.length > 0
  const allAudioIndices = audio.map((track) => track.index)
  const audioMode: TrackMode = isAudio
    ? 'embed'
    : !hasBuiltInAudio && value.audioMode === 'extract'
      ? 'none'
      : value.audioMode

  const audioExtList = mergeExternalList(nearbyAudio, value.audioPicked, value.audioExternals)
  const audioExtOrder = audioExtList.map((item) => item.path)
  const audioBuiltInMap = new Map(audio.map((track) => [track.index, audioLabel(track)]))
  const audioExtMap = new Map(audioExtList.map((item) => [item.path, item.name]))

  const pickAudioFiles = async () => {
    const picked = await api.pickFile(folder, AUDIO_FILTER, true)
    const paths = picked.paths?.length ? picked.paths : picked.path ? [picked.path] : []
    if (paths.length > 0) {
      const nextPicked = Array.from(new Set([...value.audioPicked, ...paths]))
      const nextExternals = Array.from(new Set([...value.audioExternals, ...paths]))
      set({ audioMode: 'embed', audioPicked: nextPicked, audioExternals: nextExternals })
    }
  }

  const allBuiltInAudioChecked =
    allAudioIndices.length > 0 && allAudioIndices.every((idx) => value.audioBuiltIn.includes(idx))
  const allFolderAudioChecked =
    audioExtOrder.length > 0 && audioExtOrder.every((path) => value.audioExternals.includes(path))

  const buildAudioOptions = (includeExternal: boolean): MultiDropdownOption[] => {
    const opts: MultiDropdownOption[] = []
    if (audio.length >= 2) {
      opts.push({
        value: ALL_BUILTIN,
        label: 'Все встроенные',
        checked: allBuiltInAudioChecked,
        skipOnSearch: true,
      })
    }
    for (const track of audio) {
      opts.push({
        value: `track:${track.index}`,
        label: audioLabel(track),
        checked: value.audioBuiltIn.includes(track.index),
      })
    }
    if (includeExternal && audioExtList.length > 0) {
      if (audioExtList.length >= 2) {
        opts.push({
          value: ALL_FOLDER,
          label: 'Все из папки',
          checked: allFolderAudioChecked,
          separatorBefore: audio.length > 0,
          skipOnSearch: true,
        })
      }
      audioExtList.forEach((item, idx) => {
        opts.push({
          value: `file:${item.path}`,
          label: item.name,
          checked: value.audioExternals.includes(item.path),
          separatorBefore: idx === 0 && audioExtList.length < 2 && audio.length > 0,
        })
      })
    }
    return opts
  }

  const onAudioToggle = (key: string) => {
    if (key === ALL_BUILTIN) {
      set({ audioBuiltIn: allBuiltInAudioChecked ? [] : allAudioIndices })
      return
    }
    if (key === ALL_FOLDER) {
      set({ audioExternals: allFolderAudioChecked ? [] : audioExtOrder })
      return
    }
    if (key.startsWith('track:')) {
      set({ audioBuiltIn: toggleNumber(value.audioBuiltIn, Number(key.slice(6)), allAudioIndices) })
      return
    }
    if (key.startsWith('file:')) {
      set({ audioExternals: toggleString(value.audioExternals, key.slice(5), audioExtOrder) })
    }
  }

  const audioEmbedSummary = summaryLabel({
    builtInLabels: audioBuiltInMap,
    builtInSelected: value.audioBuiltIn,
    extLabels: audioExtMap,
    extSelected: value.audioExternals,
    totalBuiltIn: audio.length,
    totalExt: audioExtList.length,
  })
  const audioBuiltInOnlySummary = summaryLabel({
    builtInLabels: audioBuiltInMap,
    builtInSelected: value.audioBuiltIn,
    extLabels: audioExtMap,
    extSelected: [],
    totalBuiltIn: audio.length,
    totalExt: 0,
  })
  const needsAudioFilePick =
    !isAudio && audioMode === 'embed' && !hasBuiltInAudio && audioExtList.length === 0

  // --- Субтитры ---
  const hasBuiltInSubs = subs.length > 0
  const allSubIndices = subs.map((track) => track.index)
  const subMode: TrackMode = !hasBuiltInSubs && value.subMode === 'extract' ? 'none' : value.subMode

  const subExtList = mergeExternalList(nearby, value.subPicked, value.subExternals)
  const subExtOrder = subExtList.map((item) => item.path)
  const subBuiltInMap = new Map(subs.map((track) => [track.index, subtitleLabel(track)]))
  const subExtMap = new Map(subExtList.map((item) => [item.path, item.name]))

  const selectedBuiltInSubs = subs.filter((item) => value.subBuiltIn.includes(item.index))
  const bitmapSelected = value.subExternals.length === 0 && selectedBuiltInSubs.some((item) => item.bitmap)
  const effectiveBurn = subMode === 'embed' && value.burn && !streamCopy && !bitmapSelected

  const lostSubs = subMode === 'embed' && !effectiveBurn && container !== 'mkv' && selectedBuiltInSubs.some((item) => item.bitmap)
  const isAss =
    value.subExternals.some((path) => /\.(ass|ssa)$/i.test(path)) ||
    selectedBuiltInSubs.some((item) => item.codec === 'ass' || item.codec === 'ssa')
  const assInMp4 = subMode === 'embed' && !effectiveBurn && container === 'mp4' && isAss

  const pickSubFiles = async () => {
    const picked = await api.pickFile(folder, SUBTITLE_FILTER, !effectiveBurn)
    const paths = picked.paths?.length ? picked.paths : picked.path ? [picked.path] : []
    if (paths.length > 0) {
      const nextPicked = Array.from(new Set([...value.subPicked, ...paths]))
      if (effectiveBurn) {
        set({ subMode: 'embed', subPicked: nextPicked, subBuiltIn: [], subExternals: [paths[0]] })
      } else {
        const nextExternals = Array.from(new Set([...value.subExternals, ...paths]))
        set({ subMode: 'embed', subPicked: nextPicked, subExternals: nextExternals })
      }
    }
  }

  const allBuiltInSubsChecked =
    allSubIndices.length > 0 && allSubIndices.every((idx) => value.subBuiltIn.includes(idx))
  const allFolderSubsChecked =
    subExtOrder.length > 0 && subExtOrder.every((path) => value.subExternals.includes(path))

  const buildSubOptions = (includeExternal: boolean, singleMode: boolean): MultiDropdownOption[] => {
    const opts: MultiDropdownOption[] = []
    if (!singleMode && subs.length >= 2) {
      opts.push({
        value: ALL_BUILTIN,
        label: 'Все встроенные',
        checked: allBuiltInSubsChecked,
        skipOnSearch: true,
      })
    }
    for (const track of subs) {
      opts.push({
        value: `track:${track.index}`,
        label: subtitleLabel(track),
        checked: value.subBuiltIn.includes(track.index),
        disabled: singleMode && Boolean(track.bitmap),
      })
    }
    if (includeExternal && subExtList.length > 0) {
      if (!singleMode && subExtList.length >= 2) {
        opts.push({
          value: ALL_FOLDER,
          label: 'Все из папки',
          checked: allFolderSubsChecked,
          separatorBefore: subs.length > 0,
          skipOnSearch: true,
        })
      }
      subExtList.forEach((item, idx) => {
        opts.push({
          value: `file:${item.path}`,
          label: item.name,
          checked: value.subExternals.includes(item.path),
          separatorBefore: idx === 0 && (singleMode || subExtList.length < 2) && subs.length > 0,
        })
      })
    }
    return opts
  }

  const onSubToggle = (key: string) => {
    if (effectiveBurn) {
      if (key.startsWith('track:')) {
        set({ subBuiltIn: [Number(key.slice(6))], subExternals: [] })
      } else if (key.startsWith('file:')) {
        set({ subBuiltIn: [], subExternals: [key.slice(5)] })
      }
      return
    }
    if (key === ALL_BUILTIN) {
      set({ subBuiltIn: allBuiltInSubsChecked ? [] : allSubIndices })
      return
    }
    if (key === ALL_FOLDER) {
      set({ subExternals: allFolderSubsChecked ? [] : subExtOrder })
      return
    }
    if (key.startsWith('track:')) {
      set({ subBuiltIn: toggleNumber(value.subBuiltIn, Number(key.slice(6)), allSubIndices) })
      return
    }
    if (key.startsWith('file:')) {
      set({ subExternals: toggleString(value.subExternals, key.slice(5), subExtOrder) })
    }
  }

  const subEmbedSummary = summaryLabel({
    builtInLabels: subBuiltInMap,
    builtInSelected: value.subBuiltIn,
    extLabels: subExtMap,
    extSelected: value.subExternals,
    totalBuiltIn: subs.length,
    totalExt: subExtList.length,
  })
  const subBuiltInOnlySummary = summaryLabel({
    builtInLabels: subBuiltInMap,
    builtInSelected: value.subBuiltIn,
    extLabels: subExtMap,
    extSelected: [],
    totalBuiltIn: subs.length,
    totalExt: 0,
  })
  const needsSubFilePick =
    subMode === 'embed' && !hasBuiltInSubs && subExtList.length === 0

  const audioUnchanged =
    hasBuiltInAudio &&
    audioMode === 'embed' &&
    allBuiltInAudioChecked &&
    value.audioExternals.length === 0
  const subUnchanged =
    hasBuiltInSubs &&
    subMode === 'embed' &&
    !effectiveBurn &&
    allBuiltInSubsChecked &&
    value.subExternals.length === 0

  return (
    <Section title="Звук и субтитры" id="export.tracks" defaultFolded>
      <div className="space-y-2.5 rounded-xl bg-surface-2 px-3 py-2.5">
        {isAudio ? (
          <MultiChoice
            label="Источник"
            hint="Отметьте нужные звуковые дорожки."
            summary={audioBuiltInOnlySummary.text}
            tooltip={audioBuiltInOnlySummary.tooltip}
            options={buildAudioOptions(false)}
            onToggle={onAudioToggle}
          />
        ) : (
          <>
            <div className="space-y-1.5">
              <div className="flex items-center justify-between gap-2">
                <span className="label">Звук</span>
                {audioUnchanged && (
                  <span
                    className="text-[10.5px] text-ink-faint"
                    title="Все встроенные звуковые дорожки останутся на месте, внешние не добавляются"
                  >
                    Без изменений
                  </span>
                )}
              </div>
              {hasBuiltInAudio ? (
                <Segmented
                  fit
                  columns={3}
                  value={audioMode}
                  options={[
                    {
                      value: 'embed',
                      label: 'Вшить',
                      title: 'Оставить выбранные встроенные дорожки и/или добавить внешние аудиофайлы',
                    },
                    {
                      value: 'extract',
                      label: 'Достать',
                      title: 'Сохранить отмеченные звуковые дорожки отдельными файлами',
                    },
                    {
                      value: 'none',
                      label: 'Вырезать',
                      title: 'Убрать отмеченные звуковые дорожки из итогового видео',
                    },
                  ]}
                  onChange={(next) => {
                    const nextMode = next as TrackMode
                    set({
                      audioMode: nextMode,
                      audioBuiltIn: allAudioIndices,
                      ...(nextMode !== 'embed' ? { audioExternals: [] } : {}),
                    })
                  }}
                />
              ) : (
                <Segmented
                  fit
                  columns={2}
                  value={audioMode}
                  options={[
                    { value: 'none', label: 'Нет', title: 'У этого видео нет звука' },
                    {
                      value: 'embed',
                      label: 'Вшить',
                      title: 'Добавить внешние аудиофайлы (.m4a, .eac3, .ac3, .mp3, .opus, .flac, .wav…)',
                    },
                  ]}
                  onChange={(next) => {
                    const nextMode = next as TrackMode
                    const autoFiles =
                      nextMode === 'embed' && value.audioExternals.length === 0
                        ? defaultExternalSelection(nearbyAudio)
                        : value.audioExternals
                    set({ audioMode: nextMode, audioExternals: autoFiles })
                  }}
                />
              )}
            </div>

            {audioMode === 'embed' && (
              needsAudioFilePick ? (
                <Button onClick={() => void pickAudioFiles()} className="w-full py-1.5 text-[12px]">
                  <FileAudio size={13} />
                  Выбрать файл
                </Button>
              ) : (
                <MultiChoice
                  label="Источник"
                  hint="Отметьте встроенные дорожки и/или внешние аудиофайлы, которые попадут в итоговое видео."
                  summary={audioEmbedSummary.text}
                  tooltip={audioEmbedSummary.tooltip}
                  options={buildAudioOptions(true)}
                  onToggle={onAudioToggle}
                  footerAction={{
                    label: 'Свой файл…',
                    icon: <Plus size={12} />,
                    onClick: () => void pickAudioFiles(),
                  }}
                />
              )
            )}

            {hasBuiltInAudio && (audioMode === 'extract' || audioMode === 'none') && (
              <MultiChoice
                label="Источник"
                hint={
                  audioMode === 'extract'
                    ? 'Отмеченные дорожки сохранятся отдельными файлами.'
                    : 'Отмеченные дорожки будут вырезаны; неотмеченные останутся в видео.'
                }
                summary={audioBuiltInOnlySummary.text}
                tooltip={audioBuiltInOnlySummary.tooltip}
                options={buildAudioOptions(false)}
                onToggle={onAudioToggle}
              />
            )}
          </>
        )}
      </div>

      {!isAudio && (
        <div className="space-y-2.5 rounded-xl bg-surface-2 px-3 py-2.5">
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <span className="label">Субтитры</span>
              {subUnchanged && (
                <span
                  className="text-[10.5px] text-ink-faint"
                  title="Все встроенные субтитры останутся на месте, внешние не добавляются"
                >
                  Без изменений
                </span>
              )}
            </div>
            {hasBuiltInSubs ? (
              <Segmented
                fit
                columns={3}
                value={subMode}
                options={[
                  {
                    value: 'embed',
                    label: 'Вшить',
                    title: 'Сохранить выбранные встроенные и/или добавить внешние файлы субтитров (.srt, .ass, .ssa, .vtt)',
                  },
                  {
                    value: 'extract',
                    label: 'Достать',
                    title: 'Сохранить отмеченные субтитры отдельными файлами рядом',
                  },
                  {
                    value: 'none',
                    label: 'Вырезать',
                    title: 'Убрать отмеченные встроенные субтитры из итогового файла',
                  },
                ]}
                onChange={(next) => {
                  const nextMode = next as TrackMode
                  if (nextMode === 'embed' && value.burn) {
                    const firstText = subs.find((s) => !s.bitmap)?.index ?? subs[0]?.index
                    set({
                      subMode: nextMode,
                      subBuiltIn: firstText !== undefined ? [firstText] : [],
                      subExternals: [],
                    })
                    return
                  }
                  set({
                    subMode: nextMode,
                    subBuiltIn: allSubIndices,
                    ...(nextMode !== 'embed' ? { subExternals: [] } : {}),
                  })
                }}
              />
            ) : (
              <Segmented
                fit
                columns={2}
                value={subMode}
                options={[
                  { value: 'none', label: 'Нет', title: 'Не добавлять субтитры' },
                  {
                    value: 'embed',
                    label: 'Вшить',
                    title: 'Добавить внешние файлы субтитров (.srt, .ass, .ssa, .vtt)',
                  },
                ]}
                onChange={(next) => {
                  const nextMode = next as TrackMode
                  const autoFiles =
                    nextMode === 'embed' && value.subExternals.length === 0
                      ? defaultExternalSelection(nearby)
                      : value.subExternals
                  set({
                    subMode: nextMode,
                    subExternals: value.burn && autoFiles.length > 1 ? [autoFiles[0]] : autoFiles,
                  })
                }}
              />
            )}
          </div>

          {subMode === 'embed' && (
            <>
              {needsSubFilePick ? (
                <Button onClick={() => void pickSubFiles()} className="w-full py-1.5 text-[12px]">
                  <FileText size={13} />
                  Выбрать файл
                </Button>
              ) : (
                <MultiChoice
                  label="Источник"
                  hint={
                    effectiveBurn
                      ? 'В кадр можно вжечь одну дорожку или один файл субтитров.'
                      : 'Отметьте встроенные дорожки и/или внешние файлы субтитров, которые попадут в итоговое видео.'
                  }
                  summary={subEmbedSummary.text}
                  tooltip={subEmbedSummary.tooltip}
                  options={buildSubOptions(true, effectiveBurn)}
                  onToggle={onSubToggle}
                  single={effectiveBurn}
                  footerAction={{
                    label: 'Свой файл…',
                    icon: <Plus size={12} />,
                    onClick: () => void pickSubFiles(),
                  }}
                />
              )}

              <Segmented
                columns={2}
                value={effectiveBurn ? 'burn' : 'soft'}
                options={[
                  {
                    value: 'soft',
                    label: 'В файл',
                    title:
                      'Отключаемые субтитры внутри файла — плеер включает и выключает их сам, картинка не меняется. Работает мгновенно даже в «Без перекодирования».',
                  },
                  {
                    value: 'burn',
                    label: 'В кадр',
                    disabled: streamCopy || bitmapSelected,
                    title: streamCopy
                      ? 'Вжигание в кадр требует перекодирования — выберите любой пресет со сжатием'
                      : bitmapSelected
                        ? 'Субтитры картинками (PGS, DVD) вжечь нельзя — выберите текстовые субтитры'
                        : 'Жёсткие субтитры (hardsub): текст вжигается прямо в видео с сохранением шрифтов и оформления ASS. Видно в любом плеере и мессенджере.',
                  },
                ]}
                onChange={(kind) => {
                  const burn = kind === 'burn'
                  if (!burn) {
                    set({ burn: false })
                    return
                  }
                  // При вжигании оставляем ровно один текстовый источник.
                  if (value.subExternals.length > 0) {
                    set({ burn: true, subBuiltIn: [], subExternals: [value.subExternals[0]] })
                    return
                  }
                  const firstText =
                    value.subBuiltIn.find((idx) => !subs.find((s) => s.index === idx)?.bitmap) ??
                    subs.find((s) => !s.bitmap)?.index
                  set({
                    burn: true,
                    subBuiltIn: firstText !== undefined ? [firstText] : [],
                    subExternals: [],
                  })
                }}
              />

              {lostSubs && (
                <p className="px-1 text-[11px] leading-snug text-warn">
                  Картиночные субтитры (PGS, DVD) кладутся только в MKV.
                </p>
              )}
              {assInMp4 && (
                <p className="px-1 text-[11px] leading-snug text-ink-faint">
                  В MP4 пропадёт оформление ASS — выберите MKV или «В кадр».
                </p>
              )}
            </>
          )}

          {hasBuiltInSubs && (subMode === 'extract' || subMode === 'none') && (
            <MultiChoice
              label="Источник"
              hint={
                subMode === 'extract'
                  ? 'Отмеченные субтитры сохранятся отдельными файлами рядом.'
                  : 'Отмеченные субтитры будут вырезаны; неотмеченные останутся в видео.'
              }
              summary={subBuiltInOnlySummary.text}
              tooltip={subBuiltInOnlySummary.tooltip}
              options={buildSubOptions(false, false)}
              onToggle={onSubToggle}
            />
          )}
        </div>
      )}
    </Section>
  )
}
