import { FileAudio, FileText } from 'lucide-react'
import { api } from '../lib/api'
import type { MediaInfo, NearbySubtitle } from '../lib/types'
import { Choice } from './ComposeRender'
import { Button, Section, Segmented } from './ui'

type AudioTrack = NonNullable<MediaInfo['audioTracks']>[number]
type SubtitleTrack = NonNullable<MediaInfo['subtitleTracks']>[number]

/** Специальное значение звуковой дорожки: убрать звук (только в «Без сжатия»). */
export const AUDIO_NONE = -2

const PICK_SENTINEL = '__pick__'
const SUBTITLE_FILTER = ['Субтитры (*.srt;*.ass;*.ssa;*.vtt)']
const AUDIO_FILTER = ['Звук (*.mp3;*.wav;*.aac;*.m4a;*.opus;*.ogg;*.flac)']

/** Что делать со звуком видео: оставить/подставить в видео, достать файлом или убрать (когда звука нет). */
export type AudioMode = 'keep' | 'embed' | 'extract' | 'none'

/** Что делать с субтитрами: убрать/нет, вшить в видео или достать файлом. */
export type SubMode = 'none' | 'embed' | 'extract'

/** Что человек выбрал в разделе. Номера — по счёту среди звуковых и субтитров. */
export interface TrackChoice {
  /** Режим звука: в видео / свой файл / достать файлом / нет (для видео без звука). */
  audioMode: AudioMode
  /** Какая встроенная звуковая дорожка: 0+ — номер, -1 — все, -2 (`AUDIO_NONE`) — без звука. */
  track: number
  /** Внешний аудиофайл для подстановки в видео. */
  audioExternal: string | null
  /** Режим субтитров: нет (вырезать) / вшить в видео / достать отдельным файлом. */
  subMode: SubMode
  /** Вжечь субтитры в картинку (hardsub) вместо отключаемой дорожки. */
  burn: boolean
  /** Какие встроенные субтитры (0+ или -1 «Все»), если не выбран внешний файл. */
  subtitle: number
  /** Путь к внешнему файлу субтитров (.srt/.ass/.ssa/.vtt), если выбран он. */
  external: string | null
}

/** Начальный выбор: дорожки «по умолчанию» из самого файла, иначе первые. */
export function initialTracks(
  media: MediaInfo | null | undefined,
  nearby?: NearbySubtitle[],
): TrackChoice {
  const audio = media?.audioTracks ?? []
  const subs = media?.subtitleTracks ?? []
  return {
    audioMode: audio.length > 0 ? 'keep' : 'none',
    track: audio.find((item) => item.default)?.index ?? 0,
    audioExternal: null,
    // Если в файле уже есть встроенные субтитры — сохраняем их по умолчанию
    // («Вшить» + «Все встроенные»), чтобы не терялись при обычной обработке.
    subMode: subs.length > 0 ? 'embed' : 'none',
    burn: false,
    subtitle: subs.length > 1 ? -1 : (subs[0]?.index ?? 0),
    // Если встроенных субтитров нет, а рядом в папке лежит файл с тем же именем —
    // сразу подставляем его: человеку достаточно переключить на «Вшить».
    external: subs.length === 0 && nearby?.length ? nearby[0].path : null,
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
 * Подпись звуковой дорожки: «5. Русский · E-AC-3 · 5.1». Номер — сама
 * дорожка, а не «5 из 7»: так было непонятно, возьмутся пять дорожек или
 * одна пятая.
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

/** Подпись субтитров: «1. Русский · Russian | Full | Netflix · SRT». */
export function subtitleLabel(track: SubtitleTrack): string {
  const parts: string[] = []
  const name = language(track.language)
  if (name) parts.push(name)
  if (track.title) parts.push(track.title)
  if (track.codec) parts.push(CODECS[track.codec] ?? track.codec.toUpperCase())
  return `${track.index + 1}. ${parts.join(' · ') || 'Субтитры'}`
}

/**
 * Раздел «Звук и субтитры»: выбор, подстановка или извлечение звука и
 * встроенных/внешних субтитров (.srt/.ass/.ssa/.vtt).
 *
 * По умолчанию свёрнут (пока человек сам не раскроет — после этого состояние
 * запоминается). Для звука показывается только при нескольких дорожках.
 */
export function TracksSection({
  media,
  nearby = [],
  folder,
  isAudio = false,
  streamCopy = false,
  value,
  onChange,
  container,
}: {
  media: MediaInfo | null | undefined
  nearby?: NearbySubtitle[]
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
  const audioMode: AudioMode = isAudio
    ? 'keep'
    : hasBuiltInAudio
      ? value.audioMode === 'none'
        ? 'keep'
        : value.audioMode
      : value.audioMode === 'embed'
        ? 'embed'
        : 'none'

  const effectiveAudioTrack =
    !streamCopy && value.track === AUDIO_NONE ? (audio[0]?.index ?? 0) : value.track

  const pickAudioFile = async () => {
    const picked = await api.pickFile(folder, AUDIO_FILTER)
    if (picked.path) {
      set({
        audioMode: hasBuiltInAudio ? 'keep' : 'embed',
        audioExternal: picked.path,
      })
    }
  }

  const audioOptions: { value: string; label: string }[] = [
    ...audio.map((track) => ({ value: `track:${track.index}`, label: audioLabel(track) })),
    ...(audio.length > 1 ? [{ value: 'track:-1', label: 'Все' }] : []),
    ...(!isAudio && streamCopy && hasBuiltInAudio ? [{ value: `track:${AUDIO_NONE}`, label: 'Без звука' }] : []),
    ...(!isAudio && value.audioExternal
      ? [{ value: `file:${value.audioExternal}`, label: fileName(value.audioExternal) }]
      : []),
    ...(!isAudio ? [{ value: PICK_SENTINEL, label: 'Свой файл…' }] : []),
  ]
  const currentAudioValue =
    !isAudio && value.audioExternal ? `file:${value.audioExternal}` : `track:${effectiveAudioTrack}`

  const onAudioSelect = (picked: string) => {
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

  // --- Субтитры ---
  const mode: SubMode = value.subMode === 'extract' && subs.length === 0 ? 'none' : value.subMode
  const selectedBuiltIn = value.external
    ? []
    : value.subtitle < 0
      ? subs
      : subs.filter((item) => item.index === value.subtitle)
  const bitmapSelected = !value.external && selectedBuiltIn.some((item) => item.bitmap)
  const effectiveBurn = mode === 'embed' && value.burn && !streamCopy && !bitmapSelected

  const lostSubs = mode === 'embed' && !effectiveBurn && container !== 'mkv' && bitmapSelected
  const isAss = value.external
    ? /\.(ass|ssa)$/i.test(value.external)
    : selectedBuiltIn.some((item) => item.codec === 'ass' || item.codec === 'ssa')
  const assInMp4 = mode === 'embed' && !effectiveBurn && container === 'mp4' && isAss

  const pickExternal = async () => {
    const picked = await api.pickFile(folder, SUBTITLE_FILTER)
    if (picked.path) {
      set({ subMode: 'embed', external: picked.path })
    }
  }

  const embedOptions: { value: string; label: string }[] = []
  for (const track of subs) {
    embedOptions.push({ value: `track:${track.index}`, label: subtitleLabel(track) })
  }
  if (subs.length > 1 && !effectiveBurn) {
    embedOptions.push({ value: 'track:-1', label: 'Все встроенные' })
  }
  for (const item of nearby) {
    embedOptions.push({ value: `file:${item.path}`, label: `${item.name} · рядом` })
  }
  if (value.external && !nearby.some((item) => item.path === value.external)) {
    embedOptions.push({ value: `file:${value.external}`, label: fileName(value.external) })
  }
  embedOptions.push({ value: PICK_SENTINEL, label: 'Свой файл…' })

  const currentEmbedValue = value.external ? `file:${value.external}` : `track:${value.subtitle}`

  const onEmbedSelect = (picked: string) => {
    if (picked === PICK_SENTINEL) {
      void pickExternal()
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

  const needsSubFilePick = mode === 'embed' && subs.length === 0 && !value.external
  const needsAudioFilePick = !isAudio && audioMode === 'embed' && !hasBuiltInAudio && !value.audioExternal

  return (
    <Section title="Звук и субтитры" id="export.tracks" defaultFolded>
      <div className="space-y-2.5 rounded-xl bg-surface-2 px-3 py-2.5">
        {isAudio ? (
          <Choice
            label="Звук"
            hint="Какую дорожку взять в готовый файл, или «Все»."
            value={String(effectiveAudioTrack)}
            options={[
              ...audio.map((track) => ({ value: String(track.index), label: audioLabel(track) })),
              { value: '-1', label: 'Все' },
            ]}
            onChange={(track) => set({ track: Number(track) })}
          />
        ) : (
          <>
            <div className="space-y-1.5">
              <span className="label">Звук</span>
              {hasBuiltInAudio ? (
                <Segmented
                  columns={2}
                  value={audioMode === 'extract' ? 'extract' : 'keep'}
                  options={[
                    {
                      value: 'keep',
                      label: 'В видео',
                      title: 'Оставить дорожку из видео (или подставить свой аудиофайл). В «Без сжатия» можно убрать звук.',
                    },
                    {
                      value: 'extract',
                      label: 'Достать',
                      title: 'Сохранить выбранную звуковую дорожку видео отдельным аудиофайлом.',
                    },
                  ]}
                  onChange={(next) =>
                    set({
                      audioMode: next as AudioMode,
                      ...(next === 'extract' ? { audioExternal: null } : {}),
                    })
                  }
                />
              ) : (
                <Segmented
                  columns={2}
                  value={audioMode === 'embed' ? 'embed' : 'none'}
                  options={[
                    { value: 'none', label: 'Нет', title: 'У этого видео нет звука' },
                    { value: 'embed', label: 'Вшить', title: 'Добавить свой аудиофайл (.mp3, .wav, .aac, .opus, .flac)' },
                  ]}
                  onChange={(next) => set({ audioMode: next as AudioMode })}
                />
              )}
            </div>

            {hasBuiltInAudio && audioMode !== 'extract' && (
              <Choice
                label="Источник"
                hint={
                  streamCopy
                    ? 'Выбранная дорожка проигрывается в предпросмотре и передаётся в распознавание речи. Можно выбрать «Без звука» или свой аудиофайл.'
                    : 'Выбранная дорожка проигрывается в предпросмотре и передаётся в распознавание речи. Можно подставить свой аудиофайл.'
                }
                value={currentAudioValue}
                options={audioOptions}
                onChange={onAudioSelect}
              />
            )}

            {hasBuiltInAudio && audioMode === 'extract' && (
              <>
                {audio.length > 1 ? (
                  <Choice
                    label="Какую"
                    value={String(effectiveAudioTrack === AUDIO_NONE ? -1 : effectiveAudioTrack)}
                    options={[
                      ...audio.map((track) => ({ value: String(track.index), label: audioLabel(track) })),
                      { value: '-1', label: 'Все' },
                    ]}
                    onChange={(track) => set({ track: Number(track), audioExternal: null })}
                  />
                ) : (
                  <p className="px-1 text-[11px] leading-snug text-ink-faint">
                    Звук сохранится отдельным файлом{streamCopy ? ' без перекодирования' : ''}.
                  </p>
                )}
              </>
            )}

            {!hasBuiltInAudio && audioMode === 'embed' && (
              needsAudioFilePick ? (
                <Button onClick={() => void pickAudioFile()} className="w-full py-1.5 text-[12px]">
                  <FileAudio size={13} />
                  Выбрать файл
                </Button>
              ) : (
                <Choice
                  label="Источник"
                  value={currentAudioValue}
                  options={audioOptions}
                  onChange={onAudioSelect}
                />
              )
            )}
          </>
        )}
      </div>

      {!isAudio && (
        <div className="space-y-2.5 rounded-xl bg-surface-2 px-3 py-2.5">
          <div className="space-y-1.5">
            <span className="label">Субтитры</span>
            <Segmented
              fit
              columns={subs.length > 0 ? 3 : 2}
              value={mode}
              options={[
                {
                  value: 'none',
                  label: subs.length > 0 ? 'Вырезать' : 'Нет',
                  title:
                    subs.length > 0
                      ? 'Встроенные субтитры в итоговый файл не попадут'
                      : 'Не добавлять субтитры',
                },
                {
                  value: 'embed',
                  label: 'Вшить',
                  title: 'Сохранить встроенные или добавить внешний файл субтитров (.srt, .ass, .ssa, .vtt)',
                },
                ...(subs.length > 0
                  ? [
                      {
                        value: 'extract',
                        label: 'Достать',
                        title:
                          'Сохранить встроенные субтитры отдельным файлом рядом («Серия.rus.srt»). В «Без сжатия» без обрезки копия видео не создаётся.',
                      },
                    ]
                  : []),
              ]}
              onChange={(next) => {
                const subMode = next as SubMode
                if (subMode === 'embed' && subs.length > 0) {
                  set({
                    subMode,
                    external: null,
                    subtitle: subs.length > 1 && !value.burn ? -1 : value.subtitle,
                  })
                  return
                }
                const autoFile =
                  subMode === 'embed' && subs.length === 0 && !value.external && nearby.length > 0
                    ? nearby[0].path
                    : value.external
                set({ subMode, external: subMode === 'extract' ? null : autoFile })
              }}
            />
          </div>

          {mode === 'embed' && (
            <>
              {needsSubFilePick ? (
                <Button onClick={() => void pickExternal()} className="w-full py-1.5 text-[12px]">
                  <FileText size={13} />
                  Выбрать файл
                </Button>
              ) : (
                <Choice
                  label="Источник"
                  hint="Встроенная дорожка файла, соседний файл из той же папки или любой .srt / .ass / .ssa / .vtt на диске."
                  value={currentEmbedValue}
                  options={embedOptions}
                  onChange={onEmbedSelect}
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
                  Субтитры картинками (PGS, DVD) в {container.toUpperCase()} не кладутся — внутрь они попадут
                  только в MKV.
                </p>
              )}
              {assInMp4 && (
                <p className="px-1 text-[11px] leading-snug text-ink-faint">
                  В MP4 у ASS пропадёт оформление (шрифты, цвета) — чтобы сохранить его, выберите MKV или режим «В кадр».
                </p>
              )}
            </>
          )}

          {mode === 'extract' && subs.length > 0 && (
            <>
              <Choice
                label="Какие"
                value={String(value.subtitle)}
                options={[
                  ...subs.map((track) => ({ value: String(track.index), label: subtitleLabel(track) })),
                  ...(subs.length > 1 ? [{ value: '-1', label: 'Все' }] : []),
                ]}
                onChange={(subtitle) => set({ subtitle: Number(subtitle), external: null })}
              />
              {streamCopy && (
                <p className="px-1 text-[11px] leading-snug text-ink-faint">
                  В «Без сжатия» без обрезки сохранятся только файлы субтитров — копия видео создаваться не будет.
                </p>
              )}
            </>
          )}
        </div>
      )}
    </Section>
  )
}
