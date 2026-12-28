import { FileAudio, FileText } from 'lucide-react'
import { api } from '../lib/api'
import type { MediaInfo, NearbyFile } from '../lib/types'
import { Choice } from './ComposeRender'
import { Button, Section, Segmented, Toggle } from './ui'

type AudioTrack = NonNullable<MediaInfo['audioTracks']>[number]
type SubtitleTrack = NonNullable<MediaInfo['subtitleTracks']>[number]

const PICK_SENTINEL = '__pick__'
const FOLDER_MATCHED = '__folder_matched__'
const FOLDER_ALL = '__folder_all__'
const CUSTOM_MULTI = '__custom_multi__'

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
  /** Какая встроенная звуковая дорожка: 0+ — номер, -1 — все встроенные. */
  track: number
  /** Внешние аудиофайлы для добавления в видео (один или несколько). */
  audioExternals: string[]
  /** Оставить встроенные звуковые дорожки при добавлении внешних файлов. */
  keepBuiltinAudio: boolean
  /** Режим субтитров: вшить в видео / достать файлом / вырезать (нет). */
  subMode: TrackMode
  /** Вжечь субтитры в картинку (hardsub) вместо отключаемой дорожки. */
  burn: boolean
  /** Какие встроенные субтитры (0+ или -1 «Все встроенные»), если не выбраны внешние файлы. */
  subtitle: number
  /** Внешние файлы субтитров (.srt/.ass/.ssa/.vtt) для добавления в видео. */
  externals: string[]
  /** Оставить встроенные субтитры при добавлении внешних файлов. */
  keepBuiltinSubs: boolean
}

function defaultExternalSelection(nearby?: NearbyFile[]): string[] {
  if (!nearby?.length) return []
  const matched = nearby.filter((item) => item.matched)
  if (matched.length >= 2) return matched.map((item) => item.path)
  if (matched.length === 1) return [matched[0].path]
  return [nearby[0].path]
}

function sameList(a: string[], b: string[]): boolean {
  return a.length === b.length && a.every((value, idx) => value === b[idx])
}

/**
 * Начальный выбор для нового файла: все родные озвучки и субтитры остаются на
 * месте («Вшить» + «Все встроенные»), чтобы человек мог вообще не открывать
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
    track: audio.length > 1 ? -1 : (audio[0]?.index ?? 0),
    audioExternals: audio.length === 0 ? defaultExternalSelection(nearbyAudio) : [],
    keepBuiltinAudio: true,
    subMode: subs.length > 0 ? 'embed' : 'none',
    burn: false,
    subtitle: subs.length > 1 ? -1 : (subs[0]?.index ?? 0),
    externals: subs.length === 0 ? defaultExternalSelection(nearbySubs) : [],
    keepBuiltinSubs: true,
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

function buildExternalOptions({
  nearby,
  selected,
  allowMulti,
}: {
  nearby: NearbyFile[]
  selected: string[]
  allowMulti: boolean
}): { options: { value: string; label: string }[]; currentValue: string | null; matchedPaths: string[]; allPaths: string[] } {
  const matched = nearby.filter((item) => item.matched)
  const matchedPaths = matched.map((item) => item.path)
  const allPaths = nearby.map((item) => item.path)
  const options: { value: string; label: string }[] = []

  const hasDistinctMatched = allowMulti && matchedPaths.length >= 2 && matchedPaths.length < allPaths.length
  if (hasDistinctMatched) {
    options.push({ value: FOLDER_MATCHED, label: `Все подходящие (${matchedPaths.length})` })
  }
  if (allowMulti && allPaths.length >= 2) {
    options.push({ value: FOLDER_ALL, label: `Все из папки (${allPaths.length})` })
  }

  for (const item of nearby) {
    options.push({ value: `file:${item.path}`, label: item.name })
  }

  let currentValue: string | null = null
  if (selected.length > 0) {
    if (hasDistinctMatched && sameList(selected, matchedPaths)) {
      currentValue = FOLDER_MATCHED
    } else if (allowMulti && allPaths.length >= 2 && sameList(selected, allPaths)) {
      currentValue = FOLDER_ALL
    } else if (selected.length === 1) {
      const only = selected[0]
      if (!nearby.some((item) => item.path === only)) {
        options.push({ value: `file:${only}`, label: fileName(only) })
      }
      currentValue = `file:${only}`
    } else {
      options.push({ value: CUSTOM_MULTI, label: `Выбрано файлов: ${selected.length}` })
      currentValue = CUSTOM_MULTI
    }
  }

  options.push({ value: PICK_SENTINEL, label: 'Свой файл…' })
  return { options, currentValue, matchedPaths, allPaths }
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
  const audioMode: TrackMode = isAudio
    ? 'embed'
    : !hasBuiltInAudio && value.audioMode === 'extract'
      ? 'none'
      : value.audioMode

  const pickAudioFiles = async () => {
    const picked = await api.pickFile(folder, AUDIO_FILTER, true)
    const paths = picked.paths?.length ? picked.paths : picked.path ? [picked.path] : []
    if (paths.length > 0) {
      set({ audioMode: 'embed', audioExternals: paths })
    }
  }

  const audioExt = buildExternalOptions({
    nearby: nearbyAudio,
    selected: value.audioExternals,
    allowMulti: true,
  })
  // Порядок в «Источник»: встроенные → Все встроенные → Все из папки → файлы из папки → Свой файл…
  const audioEmbedOptions: { value: string; label: string }[] = [
    ...audio.map((track) => ({ value: `track:${track.index}`, label: audioLabel(track) })),
    ...(audio.length > 1 ? [{ value: 'track:-1', label: 'Все встроенные' }] : []),
    ...audioExt.options,
  ]
  const currentAudioValue = audioExt.currentValue ?? `track:${value.track}`

  const onAudioEmbedSelect = (picked: string) => {
    if (picked === PICK_SENTINEL) {
      void pickAudioFiles()
      return
    }
    if (picked === FOLDER_MATCHED) {
      set({ audioExternals: audioExt.matchedPaths })
      return
    }
    if (picked === FOLDER_ALL) {
      set({ audioExternals: audioExt.allPaths })
      return
    }
    if (picked === CUSTOM_MULTI) return
    if (picked.startsWith('file:')) {
      set({ audioExternals: [picked.slice(5)] })
      return
    }
    if (picked.startsWith('track:')) {
      set({ audioExternals: [], track: Number(picked.slice(6)) })
    }
  }

  const needsAudioFilePick =
    !isAudio && audioMode === 'embed' && !hasBuiltInAudio && nearbyAudio.length === 0 && value.audioExternals.length === 0

  // --- Субтитры ---
  const hasBuiltInSubs = subs.length > 0
  const subMode: TrackMode = !hasBuiltInSubs && value.subMode === 'extract' ? 'none' : value.subMode

  const hasExternalSubs = value.externals.length > 0
  const selectedBuiltInSubs = hasExternalSubs
    ? []
    : value.subtitle < 0
      ? subs
      : subs.filter((item) => item.index === value.subtitle)
  const bitmapSelected = !hasExternalSubs && selectedBuiltInSubs.some((item) => item.bitmap)
  const effectiveBurn = subMode === 'embed' && value.burn && !streamCopy && !bitmapSelected

  const lostSubs = subMode === 'embed' && !effectiveBurn && container !== 'mkv' && bitmapSelected
  const isAss = hasExternalSubs
    ? value.externals.some((path) => /\.(ass|ssa)$/i.test(path))
    : selectedBuiltInSubs.some((item) => item.codec === 'ass' || item.codec === 'ssa')
  const assInMp4 = subMode === 'embed' && !effectiveBurn && container === 'mp4' && isAss

  const pickSubFiles = async () => {
    const picked = await api.pickFile(folder, SUBTITLE_FILTER, !effectiveBurn)
    const paths = picked.paths?.length ? picked.paths : picked.path ? [picked.path] : []
    if (paths.length > 0) {
      set({ subMode: 'embed', externals: effectiveBurn ? [paths[0]] : paths })
    }
  }

  const subExt = buildExternalOptions({
    nearby,
    selected: value.externals,
    allowMulti: !effectiveBurn,
  })
  // Порядок в «Источник»: встроенные → Все встроенные → Все из папки → файлы из папки → Свой файл…
  const subEmbedOptions: { value: string; label: string }[] = [
    ...subs.map((track) => ({ value: `track:${track.index}`, label: subtitleLabel(track) })),
    ...(subs.length > 1 && !effectiveBurn ? [{ value: 'track:-1', label: 'Все встроенные' }] : []),
    ...subExt.options,
  ]
  const currentSubValue = subExt.currentValue ?? `track:${value.subtitle}`

  const onSubEmbedSelect = (picked: string) => {
    if (picked === PICK_SENTINEL) {
      void pickSubFiles()
      return
    }
    if (picked === FOLDER_MATCHED) {
      set({ externals: subExt.matchedPaths })
      return
    }
    if (picked === FOLDER_ALL) {
      set({ externals: subExt.allPaths })
      return
    }
    if (picked === CUSTOM_MULTI) return
    if (picked.startsWith('file:')) {
      set({ externals: [picked.slice(5)] })
      return
    }
    if (picked.startsWith('track:')) {
      const index = Number(picked.slice(6))
      set({
        externals: [],
        subtitle: index,
        ...(index < 0 && value.burn ? { burn: false } : {}),
      })
    }
  }

  const needsSubFilePick =
    subMode === 'embed' && !hasBuiltInSubs && nearby.length === 0 && value.externals.length === 0

  return (
    <Section title="Звук и субтитры" id="export.tracks" defaultFolded>
      <div className="space-y-2.5 rounded-xl bg-surface-2 px-3 py-2.5">
        {isAudio ? (
          <Choice
            label="Источник"
            hint="Какую дорожку взять в готовый файл, или «Все встроенные»."
            value={String(value.track)}
            options={[
              ...audio.map((track) => ({ value: String(track.index), label: audioLabel(track) })),
              { value: '-1', label: 'Все встроенные' },
            ]}
            onChange={(track) => set({ track: Number(track) })}
          />
        ) : (
          <>
            <div className="space-y-1.5">
              <span className="label">Звук</span>
              {hasBuiltInAudio ? (
                <Segmented
                  fit
                  columns={3}
                  value={audioMode}
                  options={[
                    {
                      value: 'embed',
                      label: 'Вшить',
                      title: 'Оставить встроенные дорожки или добавить внешние аудиофайлы',
                    },
                    {
                      value: 'extract',
                      label: 'Достать',
                      title: 'Сохранить выбранную или все звуковые дорожки отдельными файлами',
                    },
                    {
                      value: 'none',
                      label: 'Вырезать',
                      title: 'Убрать звук из итогового видео',
                    },
                  ]}
                  onChange={(next) => {
                    const nextMode = next as TrackMode
                    if (nextMode === 'embed') {
                      set({
                        audioMode: nextMode,
                        audioExternals: [],
                        track: audio.length > 1 ? -1 : (audio[0]?.index ?? 0),
                      })
                      return
                    }
                    set({
                      audioMode: nextMode,
                      audioExternals: [],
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
                <>
                  <Choice
                    label="Источник"
                    hint="Выбранная встроенная дорожка проигрывается в предпросмотре и передаётся в распознавание речи (при «Все встроенные» — первая)."
                    value={currentAudioValue}
                    options={audioEmbedOptions}
                    onChange={onAudioEmbedSelect}
                  />
                  {hasBuiltInAudio && value.audioExternals.length > 0 && (
                    <Toggle
                      checked={value.keepBuiltinAudio}
                      onChange={(keepBuiltinAudio) => set({ keepBuiltinAudio })}
                      label="Оставить встроенные"
                      hint="Встроенные озвучки исходника сохранятся, а выбранные файлы добавятся к ним. Выключите, чтобы заменить встроенные."
                    />
                  )}
                </>
              )
            )}

            {hasBuiltInAudio && audioMode === 'extract' && audio.length > 1 && (
              <Choice
                label="Источник"
                value={String(value.track)}
                options={[
                  ...audio.map((track) => ({ value: String(track.index), label: audioLabel(track) })),
                  { value: '-1', label: 'Все встроенные' },
                ]}
                onChange={(track) => set({ track: Number(track), audioExternals: [] })}
              />
            )}
          </>
        )}
      </div>

      {!isAudio && (
        <div className="space-y-2.5 rounded-xl bg-surface-2 px-3 py-2.5">
          <div className="space-y-1.5">
            <span className="label">Субтитры</span>
            {hasBuiltInSubs ? (
              <Segmented
                fit
                columns={3}
                value={subMode}
                options={[
                  {
                    value: 'embed',
                    label: 'Вшить',
                    title: 'Сохранить встроенные или добавить внешние файлы субтитров (.srt, .ass, .ssa, .vtt)',
                  },
                  {
                    value: 'extract',
                    label: 'Достать',
                    title: 'Сохранить встроенные субтитры отдельным файлом рядом',
                  },
                  {
                    value: 'none',
                    label: 'Вырезать',
                    title: 'Встроенные субтитры в итоговый файл не попадут',
                  },
                ]}
                onChange={(next) => {
                  const nextMode = next as TrackMode
                  if (nextMode === 'embed') {
                    set({
                      subMode: nextMode,
                      externals: [],
                      subtitle: subs.length > 1 && !value.burn ? -1 : (subs[0]?.index ?? 0),
                    })
                    return
                  }
                  set({ subMode: nextMode, externals: [] })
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
                    nextMode === 'embed' && value.externals.length === 0
                      ? defaultExternalSelection(nearby)
                      : value.externals
                  set({
                    subMode: nextMode,
                    externals: value.burn && autoFiles.length > 1 ? [autoFiles[0]] : autoFiles,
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
                <>
                  <Choice
                    label="Источник"
                    hint="Встроенные дорожки, файлы из папки с видео или выбор одного/нескольких .srt / .ass / .ssa / .vtt через проводник."
                    value={currentSubValue}
                    options={subEmbedOptions}
                    onChange={onSubEmbedSelect}
                  />
                  {hasBuiltInSubs && hasExternalSubs && !effectiveBurn && (
                    <Toggle
                      checked={value.keepBuiltinSubs}
                      onChange={(keepBuiltinSubs) => set({ keepBuiltinSubs })}
                      label="Оставить встроенные"
                      hint="Встроенные субтитры исходника сохранятся, а выбранные файлы добавятся к ним. Выключите, чтобы заменить встроенные."
                    />
                  )}
                </>
              )}

              <Segmented
                columns={2}
                value={effectiveBurn ? 'burn' : 'soft'}
                options={[
                  {
                    value: 'soft',
                    label: 'В файл',
                    title:
                      'Отключаемые субтитры внутри файла — плеер включает и выключает их сам, картинка не меняется. Работает мгновенно даже в «Без сжатия».',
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
                  const nextSub = burn && !hasExternalSubs && value.subtitle < 0 ? 0 : value.subtitle
                  const nextExt = burn && value.externals.length > 1 ? [value.externals[0]] : value.externals
                  set({ burn, subtitle: nextSub, externals: nextExt })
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

          {hasBuiltInSubs && subMode === 'extract' && subs.length > 1 && (
            <Choice
              label="Источник"
              value={String(value.subtitle)}
              options={[
                ...subs.map((track) => ({ value: String(track.index), label: subtitleLabel(track) })),
                { value: '-1', label: 'Все встроенные' },
              ]}
              onChange={(subtitle) => set({ subtitle: Number(subtitle), externals: [] })}
            />
          )}
        </div>
      )}
    </Section>
  )
}
