import { FileText } from 'lucide-react'
import { api } from '../lib/api'
import type { MediaInfo, NearbySubtitle } from '../lib/types'
import { Choice } from './ComposeRender'
import { Button, Section, Segmented, Toggle } from './ui'

type AudioTrack = NonNullable<MediaInfo['audioTracks']>[number]
type SubtitleTrack = NonNullable<MediaInfo['subtitleTracks']>[number]

/** Специальное значение звуковой дорожки: убрать звук из видео. */
export const AUDIO_NONE = -2

const PICK_SENTINEL = '__pick__'
const SUBTITLE_FILTER = ['Субтитры (*.srt;*.ass;*.ssa;*.vtt)']

/** Что человек выбрал в разделе. Номера — по счёту среди звуковых и субтитров. */
export interface TrackChoice {
  /** Какая звуковая дорожка: 0+ — номер, -1 — все, -2 (`AUDIO_NONE`) — без звука. */
  track: number
  /** Вшить субтитры внутрь файла (дорожкой или в картинку). */
  embed: boolean
  /** Вжечь субтитры в картинку (hardsub) вместо отдельной дорожки. */
  burn: boolean
  /** Встроенные субтитры отдельным файлом рядом. */
  extract: boolean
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
    track: audio.find((item) => item.default)?.index ?? 0,
    embed: false,
    burn: false,
    extract: false,
    subtitle: subs.find((item) => item.default)?.index ?? 0,
    // Если встроенных субтитров нет, а рядом в папке лежит файл с тем же именем —
    // сразу подставляем его: человеку достаточно щёлкнуть «Вшить субтитры».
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
  // Название часто повторяет язык («Japanese») — тогда оно лишнее.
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
 * Раздел «Дорожки и субтитры»: выбор или вырезка звуковой дорожки и работа со
 * встроенными или внешними субтитрами (.srt, .ass, .ssa, .vtt).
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
  const showAudio = isAudio ? audio.length > 1 : audio.length > 0

  const selectedBuiltIn = value.external
    ? []
    : value.subtitle < 0
      ? subs
      : subs.filter((item) => item.index === value.subtitle)
  const bitmapSelected = !value.external && selectedBuiltIn.some((item) => item.bitmap)
  const effectiveBurn = value.embed && value.burn && !streamCopy && !bitmapSelected

  const lostSubs = value.embed && !effectiveBurn && container !== 'mkv' && bitmapSelected
  const isAss = value.external
    ? /\.(ass|ssa)$/i.test(value.external)
    : selectedBuiltIn.some((item) => item.codec === 'ass' || item.codec === 'ssa')
  const assInMp4 = value.embed && !effectiveBurn && container === 'mp4' && isAss

  const pickExternal = async () => {
    const picked = await api.pickFile(folder, SUBTITLE_FILTER)
    if (picked.path) {
      set({ embed: true, external: picked.path, extract: false })
    }
  }

  // Варианты для списка «Какие субтитры»: встроенные дорожки, рядом лежащие
  // файлы из той же папки и «Свой файл…».
  const subOptions: { value: string; label: string }[] = []
  for (const track of subs) {
    subOptions.push({ value: `track:${track.index}`, label: subtitleLabel(track) })
  }
  if (subs.length > 1 && !(value.embed && effectiveBurn)) {
    subOptions.push({ value: 'track:-1', label: 'Все' })
  }
  if (value.embed) {
    for (const item of nearby) {
      subOptions.push({ value: `file:${item.path}`, label: `${item.name} · рядом` })
    }
    if (value.external && !nearby.some((item) => item.path === value.external)) {
      subOptions.push({ value: `file:${value.external}`, label: fileName(value.external) })
    }
    subOptions.push({ value: PICK_SENTINEL, label: 'Свой файл…' })
  }

  const currentSubValue = value.external ? `file:${value.external}` : `track:${value.subtitle}`

  const onSubSelect = (picked: string) => {
    if (picked === PICK_SENTINEL) {
      void pickExternal()
      return
    }
    if (picked.startsWith('file:')) {
      set({ external: picked.slice(5), extract: false })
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

  const needsFilePick = value.embed && subs.length === 0 && !value.external

  return (
    <Section title="Дорожки и субтитры" id="export.tracks" defaultFolded>
      {showAudio && (
        <div className="rounded-xl bg-surface-2 px-3 py-2.5">
          <Choice
            label="Звуковая дорожка"
            hint={
              isAudio
                ? 'Какую дорожку взять в готовый файл, или «Все».'
                : 'Какую звуковую дорожку оставить, «Все» или «Без звука» — чтобы полностью убрать звук из видео (работает и в «Без сжатия»).'
            }
            value={String(value.track)}
            options={[
              ...audio.map((track) => ({ value: String(track.index), label: audioLabel(track) })),
              ...(audio.length > 1 ? [{ value: '-1', label: 'Все' }] : []),
              ...(!isAudio ? [{ value: String(AUDIO_NONE), label: 'Без звука' }] : []),
            ]}
            onChange={(track) => set({ track: Number(track) })}
          />
        </div>
      )}

      {!isAudio && (
        <div className="space-y-2 rounded-xl bg-surface-2 px-3 py-2.5">
          <div className="space-y-1">
            <Toggle
              checked={value.embed}
              onChange={(embed) => {
                // Если включили вшивку, а встроенных субтитров нет и ничего не
                // выбрано — берём первый соседний файл, если он есть.
                const autoFile =
                  embed && subs.length === 0 && !value.external && nearby.length > 0
                    ? nearby[0].path
                    : value.external
                set({ embed, external: autoFile })
              }}
              label="Вшить субтитры"
              hint="Добавить субтитры внутрь видео — отдельной дорожкой (плеер включает сам) или вжечь прямо в картинку. Можно взять дорожку из файла или внешний .srt / .ass / .ssa / .vtt."
            />
            {subs.length > 0 && (
              <Toggle
                checked={value.extract && !value.external}
                disabled={Boolean(value.external)}
                onChange={(extract) => set({ extract })}
                label="Субтитры отдельным файлом"
                hint="Встроенные субтитры сохранятся рядом отдельным файлом: «Серия.rus.srt». С пресетом «Без сжатия» без обрезки и вшивки появятся только субтитры — копия видео рядом не нужна."
              />
            )}
          </div>

          {value.embed && (
            <Segmented
              columns={2}
              value={effectiveBurn ? 'burn' : 'soft'}
              options={[
                {
                  value: 'soft',
                  label: 'Дорожкой',
                  title:
                    'Мягкие субтитры отдельной дорожкой внутри файла — плеер включает и выключает сам. Работает мгновенно даже в «Без сжатия».',
                },
                {
                  value: 'burn',
                  label: 'В картинку',
                  disabled: streamCopy || bitmapSelected,
                  title: streamCopy
                    ? 'Вжигание в картинку требует перекодирования — выберите любой пресет со сжатием'
                    : bitmapSelected
                      ? 'Субтитры картинками (PGS, DVD) вжечь нельзя — выберите текстовые субтитры'
                      : 'Жёсткие субтитры (hardsub): текст вжигается прямо в видео с сохранением шрифтов и оформления ASS. Видно в любом плеере и мессенджере.',
                },
              ]}
              onChange={(mode) => {
                const burn = mode === 'burn'
                // Вжечь сразу «Все» дорожки нельзя — переключаемся на первую.
                const nextSub = burn && !value.external && value.subtitle < 0 ? 0 : value.subtitle
                set({ burn, subtitle: nextSub })
              }}
            />
          )}

          {needsFilePick ? (
            <Button onClick={() => void pickExternal()} className="w-full py-1.5 text-[12px]">
              <FileText size={13} />
              Выбрать файл субтитров…
            </Button>
          ) : (
            (value.embed || value.extract) &&
            subOptions.length > 0 && (
              <Choice
                label="Какие субтитры"
                value={currentSubValue}
                options={subOptions}
                onChange={onSubSelect}
              />
            )
          )}

          {lostSubs && (
            <p className="px-1 text-[11px] leading-snug text-warn">
              Субтитры картинками (PGS, DVD) в {container.toUpperCase()} не кладутся — внутрь они попадут
              только в MKV. Отдельным файлом их сохранить можно.
            </p>
          )}
          {assInMp4 && (
            <p className="px-1 text-[11px] leading-snug text-ink-faint">
              В MP4 у ASS пропадёт оформление (шрифты, цвета) — чтобы сохранить его, выберите MKV или режим «В картинку».
            </p>
          )}
        </div>
      )}
    </Section>
  )
}
