import { FileAudio, FileText } from 'lucide-react'
import { api } from '../lib/api'
import type { MediaInfo, NearbyFile } from '../lib/types'
import { Choice } from './ComposeRender'
import { Button, Section, Segmented } from './ui'

type AudioTrack = NonNullable<MediaInfo['audioTracks']>[number]
type SubtitleTrack = NonNullable<MediaInfo['subtitleTracks']>[number]

const PICK_SENTINEL = '__pick__'
const SUBTITLE_FILTER = ['Субтитры (*.srt;*.ass;*.ssa;*.vtt)']
const AUDIO_FILTER = ['Звук (*.mp3;*.wav;*.aac;*.m4a;*.opus;*.ogg;*.flac)']

/** Единый режим для звука и субтитров: вшить в видео, достать файлом или вырезать/нет. */
export type TrackMode = 'embed' | 'extract' | 'none'

/** Что человек выбрал в разделе. Номера — по счёту среди звуковых и субтитров. */
export interface TrackChoice {
  /** Режим звука: вшить в видео / достать файлом / вырезать (нет). */
  audioMode: TrackMode
  /** Какая встроенная звуковая дорожка: 0+ — номер, -1 — все встроенные. */
  track: number
  /** Внешний аудиофайл для подстановки в видео. */
  audioExternal: string | null
  /** Режим субтитров: вшить в видео / достать файлом / вырезать (нет). */
  subMode: TrackMode
  /** Вжечь субтитры в картинку (hardsub) вместо отключаемой дорожки. */
  burn: boolean
  /** Какие встроенные субтитры (0+ или -1 «Все встроенные»), если не выбран внешний файл. */
  subtitle: number
  /** Путь к внешнему файлу субтитров (.srt/.ass/.ssa/.vtt), если выбран он. */
  external: string | null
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
    audioExternal: audio.length === 0 && nearbyAudio?.length ? nearbyAudio[0].path : null,
    subMode: subs.length > 0 ? 'embed' : 'none',
    burn: false,
    subtitle: subs.length > 1 ? -1 : (subs[0]?.index ?? 0),
    external: subs.length === 0 && nearbySubs?.length ? nearbySubs[0].path : null,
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

  const pickAudioFile = async () => {
    const picked = await api.pickFile(folder, AUDIO_FILTER)
    if (picked.path) {
      set({ audioMode: 'embed', audioExternal: picked.path })
    }
  }

  // Порядок в «Источник»: встроенные → Все встроенные → соседние из папки → выбранный файл → Свой файл…
  const audioEmbedOptions: { value: string; label: string }[] = [
    ...audio.map((track) => ({ value: `track:${track.index}`, label: audioLabel(track) })),
    ...(audio.length > 1 ? [{ value: 'track:-1', label: 'Все встроенные' }] : []),
    ...nearbyAudio.map((item) => ({ value: `file:${item.path}`, label: `${item.name} · рядом` })),
    ...(value.audioExternal && !nearbyAudio.some((item) => item.path === value.audioExternal)
      ? [{ value: `file:${value.audioExternal}`, label: fileName(value.audioExternal) }]
      : []),
    { value: PICK_SENTINEL, label: 'Свой файл…' },
  ]
  const currentAudioValue = value.audioExternal ? `file:${value.audioExternal}` : `track:${value.track}`

  const onAudioEmbedSelect = (picked: string) => {
    if (picked === PICK_SENTINEL) {
      void pickAudioFile()
      return
    }
    if (picked.startsWith('file:')) {
      set({ audioExternal: picked.slice(5) })
      return
    }
    if (picked.startsWith('track:')) {
      set({ audioExternal: null, track: Number(picked.slice(6)) })
    }
  }

  const needsAudioFilePick = !isAudio && audioMode === 'embed' && !hasBuiltInAudio && !value.audioExternal

  // --- Субтитры ---
  const hasBuiltInSubs = subs.length > 0
  const subMode: TrackMode = !hasBuiltInSubs && value.subMode === 'extract' ? 'none' : value.subMode

  const selectedBuiltInSubs = value.external
    ? []
    : value.subtitle < 0
      ? subs
      : subs.filter((item) => item.index === value.subtitle)
  const bitmapSelected = !value.external && selectedBuiltInSubs.some((item) => item.bitmap)
  const effectiveBurn = subMode === 'embed' && value.burn && !streamCopy && !bitmapSelected

  const lostSubs = subMode === 'embed' && !effectiveBurn && container !== 'mkv' && bitmapSelected
  const isAss = value.external
    ? /\.(ass|ssa)$/i.test(value.external)
    : selectedBuiltInSubs.some((item) => item.codec === 'ass' || item.codec === 'ssa')
  const assInMp4 = subMode === 'embed' && !effectiveBurn && container === 'mp4' && isAss

  const pickSubFile = async () => {
    const picked = await api.pickFile(folder, SUBTITLE_FILTER)
    if (picked.path) {
      set({ subMode: 'embed', external: picked.path })
    }
  }

  // Порядок в «Источник»: встроенные → Все встроенные → соседние из папки → выбранный файл → Свой файл…
  const subEmbedOptions: { value: string; label: string }[] = [
    ...subs.map((track) => ({ value: `track:${track.index}`, label: subtitleLabel(track) })),
    ...(subs.length > 1 && !effectiveBurn ? [{ value: 'track:-1', label: 'Все встроенные' }] : []),
    ...nearby.map((item) => ({ value: `file:${item.path}`, label: `${item.name} · рядом` })),
    ...(value.external && !nearby.some((item) => item.path === value.external)
      ? [{ value: `file:${value.external}`, label: fileName(value.external) }]
      : []),
    { value: PICK_SENTINEL, label: 'Свой файл…' },
  ]
  const currentSubValue = value.external ? `file:${value.external}` : `track:${value.subtitle}`

  const onSubEmbedSelect = (picked: string) => {
    if (picked === PICK_SENTINEL) {
      void pickSubFile()
      return
    }
    if (picked.startsWith('file:')) {
      set({ external: picked.slice(5) })
      return
    }
    if (picked.startsWith('track:')) {
      const index = Number(picked.slice(6))
      set({
        external: null,
        subtitle: index,
        ...(index < 0 && value.burn ? { burn: false } : {}),
      })
    }
  }

  const needsSubFilePick = subMode === 'embed' && !hasBuiltInSubs && !value.external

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
                      title: 'Оставить встроенные дорожки или подставить свой аудиофайл',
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
                        audioExternal: null,
                        track: audio.length > 1 ? -1 : (audio[0]?.index ?? 0),
                      })
                      return
                    }
                    set({
                      audioMode: nextMode,
                      audioExternal: null,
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
                      title: 'Добавить свой аудиофайл (.mp3, .wav, .aac, .m4a, .opus, .ogg, .flac)',
                    },
                  ]}
                  onChange={(next) => {
                    const nextMode = next as TrackMode
                    const autoFile =
                      nextMode === 'embed' && !value.audioExternal && nearbyAudio.length > 0
                        ? nearbyAudio[0].path
                        : value.audioExternal
                    set({ audioMode: nextMode, audioExternal: autoFile })
                  }}
                />
              )}
            </div>

            {audioMode === 'embed' && (
              needsAudioFilePick ? (
                <Button onClick={() => void pickAudioFile()} className="w-full py-1.5 text-[12px]">
                  <FileAudio size={13} />
                  Выбрать файл
                </Button>
              ) : (
                <Choice
                  label="Источник"
                  hint="Выбранная дорожка проигрывается в предпросмотре и передаётся в распознавание речи (при «Все встроенные» — первая)."
                  value={currentAudioValue}
                  options={audioEmbedOptions}
                  onChange={onAudioEmbedSelect}
                />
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
                onChange={(track) => set({ track: Number(track), audioExternal: null })}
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
                    title: 'Сохранить встроенные или добавить внешний файл субтитров (.srt, .ass, .ssa, .vtt)',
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
                      external: null,
                      subtitle: subs.length > 1 && !value.burn ? -1 : (subs[0]?.index ?? 0),
                    })
                    return
                  }
                  set({ subMode: nextMode, external: null })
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
                    title: 'Добавить внешний файл субтитров (.srt, .ass, .ssa, .vtt)',
                  },
                ]}
                onChange={(next) => {
                  const nextMode = next as TrackMode
                  const autoFile =
                    nextMode === 'embed' && !value.external && nearby.length > 0
                      ? nearby[0].path
                      : value.external
                  set({ subMode: nextMode, external: autoFile })
                }}
              />
            )}
          </div>

          {subMode === 'embed' && (
            <>
              {needsSubFilePick ? (
                <Button onClick={() => void pickSubFile()} className="w-full py-1.5 text-[12px]">
                  <FileText size={13} />
                  Выбрать файл
                </Button>
              ) : (
                <Choice
                  label="Источник"
                  hint="Встроенная дорожка файла, соседний файл из той же папки или любой .srt / .ass / .ssa / .vtt на диске."
                  value={currentSubValue}
                  options={subEmbedOptions}
                  onChange={onSubEmbedSelect}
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
                  const nextSub = burn && !value.external && value.subtitle < 0 ? 0 : value.subtitle
                  set({ burn, subtitle: nextSub })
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
              onChange={(subtitle) => set({ subtitle: Number(subtitle), external: null })}
            />
          )}
        </div>
      )}
    </Section>
  )
}
