import { useMemo, useState } from 'react'
import { ArrowLeftRight, AudioLines, ChevronDown, Zap } from 'lucide-react'
import { SliderNumber } from './ComposeTextPanel'
import { useCompose } from '../composeStore'
import { useStore } from '../store'
import {
  addCustomPreset,
  composePresetTech,
  deleteCustomPreset,
  loadScopePresets,
  MAX_CUSTOM_PRESETS,
  resetPresetOverride,
  savePresetOverride,
  updateCustomPreset,
  useScopePresets,
} from '../lib/customPresets'
import { AddPresetButton, PresetCard } from './PresetCard'
import { Dropdown, MarkIcons, Section, Segmented, Toggle } from './ui'

/**
 * Настройки сборки монтажа — прямо в правой колонке, когда ничего не выбрано.
 *
 * Пресеты остальных вкладок сюда не годятся: они про то, как ужать готовый
 * файл. Монтаж человек собирает начисто и сам решает, что ему нужно,
 * поэтому здесь три готовых набора и под ними все настройки. Своих наборов
 * нет: программа просто помнит последние настройки (`sgh.composeRender`).
 */
export interface RenderSettings {
  videoCodec: string
  /** Постоянное качество. Работает, пока не задан битрейт. */
  crf: number
  /** Целевой битрейт видео, кбит/с. Ноль — считать по качеству. */
  bitrateKbps: number
  speedPreset: string
  useGpu: boolean
  audioCodec: string
  audioBitrateKbps: number
  container: string
  /** Собрать только звук: MP3, M4A, Opus или FLAC — без картинки. */
  audioOnly?: boolean
}

export interface RenderPreset extends RenderSettings {
  id: string
  label: string
  /** Какая подпись шкалы битрейта у набора: 0 — экономно, 1 — обычно, 2 — с запасом. */
  bitrateLevel: number
  /** Чем собирается — бледной строкой под названием, как у пресетов обработки. */
  tech: string
}

/** Размер кадра проекта — по нему считаются подписи битрейта. */
export type Frame = { width: number; height: number }

type SavedComposePresetData = Omit<RenderSettings, 'useGpu'>

function mergedComposePresets(): (RenderPreset & { _custom?: boolean; _modified?: boolean; _stock?: RenderPreset })[] {
  const store = loadScopePresets<SavedComposePresetData>('compose')
  const stock = BUILTIN_PRESETS.map((base) => {
    const ov = store.overrides[base.id]
    if (!ov) {
      return { ...base, tech: composePresetTech(base), _stock: base }
    }
    const next: RenderPreset = {
      ...base,
      ...(ov.data ?? {}),
      label: ov.label ?? base.label,
      tech: '',
    }
    next.tech = composePresetTech(next)
    return { ...next, _modified: true, _stock: base }
  })
  const custom = store.custom.map((item) => {
    const merged: RenderPreset = {
      ...BUILTIN_PRESETS[0],
      ...item.data,
      id: item.id,
      label: item.label,
      tech: '',
      useGpu: false,
    }
    merged.tech = composePresetTech(merged)
    return { ...merged, _custom: true }
  })
  return [...stock, ...custom]
}

/** Как называется набор, с которым совпадают настройки, — или «Свои настройки». */
export function presetName(value: RenderSettings, frame: Frame): string {
  const found = mergedComposePresets().find((preset) => sameAs(value, preset, frame))
  return found ? found.label : 'Свои настройки'
}

/** Готовые наборы. Их не переписать — только взять за основу. */

export const BUILTIN_PRESETS: RenderPreset[] = [
  {
    id: 'av1-best',
    label: 'Лучшее качество · AV1',
    tech: 'AV1 · Opus 192 · MP4',
    videoCodec: 'av1_svt',
    crf: 22,
    bitrateKbps: 0,
    bitrateLevel: 2,
    speedPreset: '5',
    useGpu: false,
    audioCodec: 'opus',
    audioBitrateKbps: 192,
    container: 'mp4',
  },
  {
    id: 'h264-best',
    label: 'Лучшее качество · H.264',
    tech: 'H.264 · AAC 256 · MP4',
    videoCodec: 'h264',
    crf: 16,
    bitrateKbps: 0,
    bitrateLevel: 2,
    speedPreset: 'slow',
    useGpu: false,
    audioCodec: 'aac',
    audioBitrateKbps: 256,
    container: 'mp4',
  },
  {
    id: 'audio-mp3',
    label: 'Только звук',
    tech: 'MP3 320',
    videoCodec: 'h264',
    crf: 16,
    bitrateKbps: 0,
    bitrateLevel: 1,
    speedPreset: 'slow',
    useGpu: false,
    audioCodec: 'mp3',
    audioBitrateKbps: 320,
    container: 'mp4',
    audioOnly: true,
  },
]

/** Настройки набора; если у шаблона задан конкретный битрейт — берём его, иначе по кадру проекта. */
function settingsOf(preset: RenderPreset & { _modified?: boolean; _custom?: boolean }, frame: Frame): RenderSettings {
  const { id: _id, label: _label, tech: _tech, bitrateLevel, _modified, _custom, ...settings } = preset
  const resolvedBitrate =
    settings.bitrateKbps > 0
      ? settings.bitrateKbps
      : _modified || _custom
        ? 0
        : bitrateMarks(settings.videoCodec, frame)[bitrateLevel].value
  return { ...settings, bitrateKbps: resolvedBitrate }
}

/**
 * Совпадают ли нынешние настройки с набором — по этому его и подсвечиваем.
 */
export function sameAs(
  value: RenderSettings,
  preset: RenderPreset & { _modified?: boolean; _custom?: boolean },
  frame: Frame,
): boolean {
  const settings = settingsOf(preset, frame)
  if (Boolean(value.audioOnly) !== Boolean(settings.audioOnly)) return false
  const picture: (keyof RenderSettings)[] = ['videoCodec', 'crf', 'bitrateKbps', 'speedPreset', 'container']
  // Для пользовательских / изменённых шаблонов сверяем и режим (битрейт vs CRF).
  if ((preset._modified || preset._custom) && !settings.audioOnly) {
    if ((value.bitrateKbps > 0) !== (settings.bitrateKbps > 0)) return false
  }
  const unused: keyof RenderSettings = value.bitrateKbps > 0 ? 'crf' : 'bitrateKbps'
  // Видеокарта — дополнительная настройка, не часть набора.
  return (Object.keys(settings) as (keyof RenderSettings)[])
    .filter((key) => key !== unused && key !== 'audioOnly' && key !== 'useGpu' && !(settings.audioOnly && picture.includes(key)))
    .every((key) => value[key] === settings[key])
}

/** Каким файлом выйдет сборка одного звука — по кодеку звука. */
export const AUDIO_FILE: Record<string, string> = { mp3: 'MP3', aac: 'M4A', opus: 'Opus', flac: 'FLAC' }

const VIDEO_CODECS = [
  {
    value: 'av1_svt', label: 'AV1',
    title: 'Лучшее качество при меньшем весе: из трёх кодеков файл самый лёгкий. Кодируется дольше остальных, а совсем старые телефоны и телевизоры могут его не открыть',
  },
  {
    value: 'h265', label: 'H.265',
    title: 'Файл примерно в полтора раза легче, чем у H.264 с той же картинкой, а кодируется быстрее AV1. Телефоны и телевизоры играют его хорошо, а браузерам и Windows иногда нужно расширение',
  },
  {
    value: 'h264', label: 'H.264',
    title: 'Самый совместимый: открывается на любом устройстве и в любой программе, в том числе в монтажных. Кодируется быстро, но файл тяжелее, чем у AV1 и H.265',
  },
  { value: 'none', label: 'Нет', title: 'Без картинки — соберётся только звук: MP3, M4A, Opus или FLAC по кодеку звука' },
]

/**
 * Кодеки звука и подписи битрейта у каждого свои: 96 кбит/с у Opus — обычный
 * выбор, а у MP3 — уже слышно.
 */
/** Подписи битрейта звука — L / M / H, единые во всей программе. */
function soundMarks(low: number, mid: number, high: number) {
  return [
    { value: low, label: 'L', hint: 'Low — экономно: голос разборчив, музыка звучит проще' },
    { value: mid, label: 'M', hint: 'Medium — стандарт: и речь, и музыка звучат чисто' },
    { value: high, label: 'H', hint: 'High — высокое качество: музыка звучит чисто даже в хороших наушниках' },
  ]
}

export const AUDIO_CODECS: {
  value: string
  label: string
  title: string
  min: number
  max: number
  /** Предел ручного ввода: можно вписать число выше края ползунка (до 512 для AAC/Opus). */
  entryMax: number
  normal: number
  marks: { value: number; label: string; hint?: string }[]
}[] = [
  {
    value: 'opus', label: 'Opus',
    title: 'Лучший звук при малом весе: на 128 кбит/с звучит как MP3 на 192–256. Совсем старые плееры и некоторые монтажные программы его не открывают',
    min: 32, max: 256, entryMax: 512, normal: 160,
    marks: soundMarks(64, 128, 192),
  },
  {
    value: 'aac', label: 'AAC',
    title: 'Обычный звук для MP4: открывается на всех телефонах, в браузерах и монтажных программах. При том же весе звучит лучше MP3',
    min: 64, max: 320, entryMax: 512, normal: 192,
    marks: soundMarks(96, 160, 256),
  },
  {
    value: 'mp3', label: 'MP3',
    title: 'Самый старый и совместимый формат: его откроет любой плеер, даже автомагнитола. Чтобы звучать как AAC или Opus, ему нужен битрейт выше',
    min: 96, max: 320, entryMax: 320, normal: 256,
    marks: soundMarks(128, 192, 320),
  },
  {
    value: 'flac', label: 'FLAC',
    title: 'Без потерь: звук сохраняется в точности, но весит в несколько раз больше. Для архива и дальнейшей обработки; внутри MP4 открывается не каждым плеером',
    min: 0, max: 0, entryMax: 0, normal: 0, marks: [],
  },
  { value: 'none', label: 'Нет', title: 'Без звука', min: 0, max: 0, entryMax: 0, normal: 0, marks: [] },
]

/** Что можно положить в WebM. */
const webmVideo = (codec: string) => codec === 'av1_svt' || codec === 'none'
const webmAudio = (codec: string) => codec === 'opus' || codec === 'none'

/**
 * Контейнер — «коробка», в которую кладутся видео и звук. На картинку и вес
 * почти не влияет, влияет на то, что файл откроет.
 */
export const CONTAINERS = [
  { value: 'mp4', label: 'MP4', title: 'Универсальный контейнер: проигрывается на большинстве устройств' },
  {
    value: 'mkv', label: 'MKV',
    title: 'Служебных данных чуть меньше, чем у MP4, но на вес это почти не влияет — меньше процента. Файл не портится, если запись оборвалась. Телефоны, браузеры и монтажные программы открывают его хуже, чем MP4',
  },
  {
    value: 'webm', label: 'WebM',
    title: 'Открытый формат для сайтов: браузеры играют его сами, без расширений. Внутри только AV1 и Opus — остальные кодеки при нём выключены',
  },
]

/**
 * Шкала битрейта — по кодеку и по размеру кадра проекта.
 *
 * AV1 той же картинке нужно вдвое меньше, чем H.264, а 480p — втрое меньше,
 * чем 1080p: одни подписи на все случаи врали бы. Обычный битрейт для 1080p
 * у каждого кодека свой, для другого кадра он пересчитывается по числу
 * точек в степени 0.75 — вес растёт медленнее площади. Подписи —
 * «экономно», «обычно», «с запасом»; края шкалы — от половины экономного до
 * полутора «с запасом», чтобы подписи не жались в один угол.
 */
const NORMAL_1080: Record<string, number> = { av1_svt: 4500, h265: 6000, h264: 8000 }

/**
 * Подсказки описывают сам готовый файл, а не сравнение с исходником: на
 * таймлайне бывают и 4K, и 360p разом, и сравнивать не с чем.
 */
const BITRATE_HINTS = {
  S: 'S — мало данных на секунду видео. Файл лёгкий, но на быстром движении, зерне и мелких деталях появятся размытость и квадратики',
  M: 'M — обычно для такого кодека и размера кадра. Чистая картинка на большинстве сцен, вес средний',
  L: 'L — вдвое больше данных, чем M. Чисто даже на быстром движении и зерне, файл примерно вдвое тяжелее',
}

function roundTo(value: number, step: number): number {
  return Math.max(250, Math.round(value / step) * step)
}

export function bitrateMarks(codec: string, frame: Frame): { value: number; label: string; hint: string }[] {
  const pixels = Math.max(1, frame.width * frame.height)
  const normal = (NORMAL_1080[codec] ?? NORMAL_1080.h264) * Math.pow(pixels / (1920 * 1080), 0.75)
  const step = normal < 1000 ? 50 : 250
  const s = roundTo(normal * 0.55, step)
  const m = Math.max(roundTo(normal, step), s + step * 3)
  const l = Math.max(roundTo(normal * 2, step), m + step * 4)
  return [
    // Буквы, а не слова: слова не помещались в строку и шли лесенкой в два
    // ряда — шкала занимала втрое больше места. S — экономно, M — обычно,
    // L — с запасом; словами — в подсказке.
    { value: s, label: 'S', hint: BITRATE_HINTS.S },
    { value: m, label: 'M', hint: BITRATE_HINTS.M },
    { value: l, label: 'L', hint: BITRATE_HINTS.L },
  ]
}

/**
 * Кадр, по которому считается шкала битрейта. У «Своего» размера — как у
 * 1080p: размер человек набирает сам, бывает любым, и шкала по нему то
 * сжималась в угол, то улетала за край, утаскивая битрейт за собой.
 */
export function scaleFrame(frame: Frame, custom: boolean): Frame {
  return custom ? { width: 1920, height: 1080 } : frame
}

/** Обычный битрейт для кодека и кадра — его ставим при смене кодека. */
export function bitrateNormal(codec: string, frame: Frame): number {
  return bitrateMarks(codec, frame)[1].value
}

export function bitrateRange(codec: string, frame: Frame): { min: number; max: number; step: number } {
  const marks = bitrateMarks(codec, frame)
  // Внизу шкалы — 250 кбит/с; на мелких кадрах (144p–360p) шаг уменьшаем до
  // 50–100 кбит/с, чтобы ползунок плавно двигался и метки S/M/L не слипались.
  const rawMax = marks[2].value * 1.5
  const step = rawMax <= 1200 ? 50 : rawMax <= 4000 ? 100 : 250
  const max = Math.ceil(rawMax / (step * 2)) * (step * 2)
  return { min: 250, max: Math.max(max, marks[2].value + step * 2), step }
}

/**
 * Битрейт под новый кадр: стоял на подписи — встаёт на ту же подпись нового
 * кадра, иначе пересчитывается в той же доле от обычного.
 */
export function bitrateForFrame(value: number, codec: string, from: Frame, to: Frame): number {
  const before = bitrateMarks(codec, from)
  const after = bitrateMarks(codec, to)
  const level = before.findIndex((mark) => Math.abs(mark.value - value) <= mark.value * 0.03)
  if (level >= 0) return after[level].value
  return roundTo((value * after[1].value) / before[1].value, after[2].value <= 1000 ? 50 : 250)
}

/**
 * Шкала качества у каждого кодека своя: одно и то же число у AV1 и H.264 —
 * разная картинка. Ползунок перевёрнут (вправо — лучше), подписей по три —
 * в узкой колонке больше не помещается. Подсказки — о готовом файле, без
 * сравнения с исходником: исходников на таймлайне может быть сколько угодно.
 * При заданном качестве вес зависит от картинки: спокойная сцена весит
 * мало, быстрая и зернистая — много.
 */
const QUALITY_HINTS = {
  L: 'Low — низкое качество. Файл лёгкий, но заметны размытость и квадратики, особенно в движении',
  M: 'Medium — среднее. Чистая картинка на большинстве сцен, мелкие детали чуть сглажены',
  H: 'High — высокое. Чисто и в деталях, и в движении; файл заметно тяжелее, чем на M',
}
const qualityMarks = (low: number, mid: number, high: number) => [
  { crf: low, label: 'L', hint: QUALITY_HINTS.L },
  { crf: mid, label: 'M', hint: QUALITY_HINTS.M },
  { crf: high, label: 'H', hint: QUALITY_HINTS.H },
]
const QUALITY_SCALE: Record<string, { best: number; worst: number; marks: { crf: number; label: string; hint: string }[] }> = {
  // Метки AV1 совпадают с пресетами «Экономия / Баланс / Качество» (55 / 43 / 30).
  av1_svt: { best: 16, worst: 63, marks: qualityMarks(55, 43, 30) },
  h265: { best: 14, worst: 40, marks: qualityMarks(34, 27, 20) },
  h264: { best: 12, worst: 38, marks: qualityMarks(32, 25, 18) },
}

export function qualityScale(codec: string) {
  return QUALITY_SCALE[codec] ?? QUALITY_SCALE.h264
}

/** Слово для нынешнего качества: середины между подписями — границы. */
export function qualityWord(codec: string, crf: number): string {
  const [low, mid, high] = qualityScale(codec).marks
  if (crf <= high.crf - 3) return 'наивысшее'
  if (crf <= (high.crf + mid.crf) / 2) return 'высокое'
  if (crf <= (mid.crf + low.crf) / 2) return 'среднее'
  return 'низкое'
}


/**
 * Скорость кодирования. Это не скорость видео, а сколько кодировщик
 * старается: медленнее — при том же весе картинка чуть лучше (или при той же
 * картинке файл легче), быстрее — готово раньше. У AV1 это числа, у
 * остальных — слова.
 */
export const SPEED_HINTS = [
  'Программа потратит больше всего времени на кодирование — в несколько раз дольше обычного. Картинка при том же весе станет чуть чище, а файл при том же качестве — чуть легче',
  'Кодирование заметно дольше обычного. Картинка при том же весе немного чище, файл при том же качестве немного легче',
  'Обычное время кодирования, хорошая картинка и разумный вес файла. Подходит почти всегда',
  'Кодирование быстрее обычного, но картинка при том же весе немного хуже, а файл при том же качестве немного тяжелее',
  'Программа потратит меньше всего времени на кодирование, но пострадает качество картинки, а итоговый файл будет заметно тяжелее',
]
export function speedOptions(codec: string): { value: string; label: string; title: string }[] {
  const values = codec.startsWith('av1') ? ['2', '4', '5', '7', '9'] : ['veryslow', 'slow', 'medium', 'fast', 'veryfast']
  const labels = ['Очень медленно', 'Медленно', 'Обычно', 'Быстро', 'Очень быстро']
  return values.map((value, index) => ({ value, label: labels[index], title: SPEED_HINTS[index] }))
}

/** Короткая строка под кнопкой: что получится, не открывая окно. */
export function renderSummary(value: RenderSettings): string {
  if (value.audioOnly) {
    return `Только звук · ${AUDIO_FILE[value.audioCodec] ?? 'M4A'} ${value.audioCodec === 'flac' ? '' : value.audioBitrateKbps + ' кбит/с'}`.trim()
  }
  const video = VIDEO_CODECS.find((item) => item.value === value.videoCodec)
  const name = video ? video.label : value.videoCodec
  const weight =
    value.bitrateKbps > 0
      ? `${value.bitrateKbps} кбит/с`
      : `качество ${qualityWord(value.videoCodec, value.crf)} (crf ${value.crf})`
  const sound =
    value.audioCodec === 'none'
      ? 'без звука'
      : `${value.audioCodec.toUpperCase()} ${value.audioBitrateKbps} кбит/с`
  return `${name} · ${weight} · ${sound} · ${value.container.toUpperCase()}`
}

/** Список-кнопка в строку: скорость, формат файла. */
export function Choice({
  label,
  value,
  options,
  onChange,
  hint,
}: {
  label: string
  value: string
  /** ``short`` — подпись на самой кнопке, если полная в неё не влезает. */
  options: { value: string; label: string; short?: string; title?: string; disabled?: boolean }[]
  onChange: (value: string) => void
  /** Что это за настройка — подсказка у заголовка. */
  hint?: string
}) {
  const chosen = options.find((item) => item.value === value)
  return (
    <div className="min-w-0 flex-1">
      <span className="label" title={hint}>{label}</span>
      <Dropdown
        value={value}
        options={options}
        onChange={onChange}
        className="field flex w-full items-center gap-1 text-left text-[12.5px] text-ink-soft hover:border-line hover:text-ink"
      >
        <span className="min-w-0 flex-1 truncate">
          {chosen?.short ?? chosen?.label ?? value}
        </span>
        <ChevronDown size={13} className="shrink-0 text-ink-faint" />
      </Dropdown>
    </div>
  )
}

export function ComposeRenderPanel({
  value,
  onChange,
  loudnorm,
  onLoudnorm,
}: {
  value: RenderSettings
  onChange: (value: RenderSettings) => void
  loudnorm: boolean
  onLoudnorm: (value: boolean) => void
}) {
  const width = useCompose((state) => state.width)
  const height = useCompose((state) => state.height)
  const custom = useCompose((state) => state.custom)
  const frame = scaleFrame({ width, height }, custom)
  const range = bitrateRange(value.videoCodec, frame)
  const set = (patch: Partial<RenderSettings>) => onChange({ ...value, ...patch })
  const sound = AUDIO_CODECS.find((item) => item.value === value.audioCodec) ?? AUDIO_CODECS[0]
  const byBitrate = value.bitrateKbps > 0
  const scale = qualityScale(value.videoCodec)
  // Ползунок качества перевёрнут: вправо — лучше, а у кодека меньше число —
  // лучше картинка.
  const flip = (crf: number) => scale.best + scale.worst - crf
  // Последние значения обоих способов — переключение туда и обратно их не теряет.
  const [last, setLast] = useState({ bitrate: value.bitrateKbps || bitrateNormal(value.videoCodec, frame), crf: value.crf })

  // WebM держит только AV1 и Opus. Собирают один звук — контейнера нет.
  const webm = value.container === 'webm' && !value.audioOnly
  /** Смена кодека видео: заданный битрейт не сбрасываем. */
  const videoPatch = (codec: string): Partial<RenderSettings> => {
    if (codec === value.videoCodec) return { videoCodec: codec }
    const qualityLevel = qualityScale(value.videoCodec).marks.findIndex((mark) => mark.crf === value.crf)
    const crf = qualityScale(codec).marks[qualityLevel >= 0 ? qualityLevel : 2].crf
    setLast((was) => ({ ...was, crf }))
    return {
      videoCodec: codec,
      // У AV1 и H.264 скорости называются по-разному: чужое имя кодировщик
      // не примет.
      speedPreset: speedOptions(codec)[2].value,
      crf,
    }
  }

  // Способ задания веса — маленькой кнопкой на месте названия: отдельная
  // строка ради переключателя занимала место в узкой колонке.
  const modeButton = (
    <button
      type="button"
      onClick={() => (byBitrate ? set({ bitrateKbps: 0, crf: last.crf }) : set({ bitrateKbps: last.bitrate }))}
      title={
        byBitrate
          ? 'Вес задан битрейтом: на каждую секунду видео уходит примерно одинаково данных, и вес файла известен заранее. На простых сценах этого хватает с запасом, а на быстрых и зернистых может не хватить — там картинка станет хуже. Нажмите — задавать качеством'
          : 'Вес задан качеством: картинка везде одинаково хорошая, а данных на сложные сцены уходит больше, на простые — меньше, поэтому вес заранее неизвестен. Нажмите — задавать битрейтом'
      }
      className="inline-flex items-center gap-1 rounded-md border border-line-soft px-1.5 py-0.5 text-[11.5px] text-ink-dim transition-colors hover:border-line hover:text-ink"
    >
      {byBitrate ? 'Битрейт' : 'Качество'}
      <ArrowLeftRight size={11} className="text-ink-faint" />
    </button>
  )

  const toast = useStore((state) => state.toast)
  const scopeStore = useScopePresets<SavedComposePresetData>('compose')
  const [pickedId, setPickedId] = useState<string | null>(null)
  const allPresets = useMemo<(RenderPreset & { _custom?: boolean; _modified?: boolean; _stock?: RenderPreset })[]>(() => {
    const stock = BUILTIN_PRESETS.map((base) => {
      const ov = scopeStore.overrides[base.id]
      if (!ov) {
        return { ...base, tech: composePresetTech(base), _stock: base }
      }
      const next: RenderPreset = {
        ...base,
        ...(ov.data ?? {}),
        label: ov.label ?? base.label,
        tech: '',
      }
      next.tech = composePresetTech(next)
      return { ...next, _modified: true, _stock: base }
    })
    const customList = scopeStore.custom.map((item) => {
      const merged: RenderPreset = {
        ...BUILTIN_PRESETS[0],
        ...item.data,
        id: item.id,
        label: item.label,
        tech: '',
        useGpu: false,
      }
      merged.tech = composePresetTech(merged)
      return { ...merged, _custom: true }
    })
    return [...stock, ...customList]
  }, [scopeStore])

  const activePreset =
    (pickedId ? allPresets.find((p) => p.id === pickedId && sameAs(value, p, frame)) : undefined) ??
    allPresets.find((p) => sameAs(value, p, frame))

  const currentSnapshot = (): SavedComposePresetData => ({
    videoCodec: value.videoCodec,
    crf: value.crf,
    bitrateKbps: value.bitrateKbps,
    speedPreset: value.speedPreset,
    audioCodec: value.audioCodec,
    audioBitrateKbps: value.audioBitrateKbps,
    container: value.container,
    audioOnly: Boolean(value.audioOnly),
  })

  const applyComposePreset = (preset: RenderPreset & { _modified?: boolean; _custom?: boolean }) => {
    setPickedId(preset.id)
    const settings = settingsOf(preset, frame)
    if (preset._modified || preset._custom) {
      // Пользовательский или изменённый шаблон применяет именно тот режим
      // (CRF или битрейт), который сохранил человек.
      setLast((was) => ({
        bitrate: settings.bitrateKbps > 0 ? settings.bitrateKbps : was.bitrate,
        crf: settings.crf,
      }))
      onChange({ ...settings, useGpu: value.useGpu })
      return
    }
    setLast({ bitrate: settings.bitrateKbps, crf: settings.crf })
    onChange({
      ...settings,
      bitrateKbps: byBitrate ? settings.bitrateKbps : 0,
      useGpu: value.useGpu,
    })
  }

  return (
    <>
    <Section title="Шаблоны" id="compose.render" summary={activePreset?.label ?? 'Свои настройки'}>
      <div className="grid gap-1.5">
        {allPresets.map((preset) => (
          <PresetCard
            key={preset.id}
            label={preset.label}
            tech={preset.tech}
            active={activePreset?.id === preset.id}
            isCustom={Boolean(preset._custom)}
            isModified={Boolean(preset._modified)}
            onSelect={() => applyComposePreset(preset)}
            onUpdate={() => {
              const data = currentSnapshot()
              if (preset._custom) {
                updateCustomPreset('compose', preset.id, { data })
              } else {
                savePresetOverride('compose', preset.id, { data })
              }
              setPickedId(preset.id)
              toast(`Шаблон «${preset.label}» обновлён`, 'ok')
            }}
            onReset={
              !preset._custom
                ? () => {
                    resetPresetOverride('compose', preset.id)
                    if (activePreset?.id === preset.id && preset._stock) {
                      applyComposePreset(preset._stock)
                    }
                    toast(`Шаблон «${preset._stock?.label ?? preset.label}» сброшен`, 'ok')
                  }
                : undefined
            }
            onDelete={
              preset._custom
                ? () => {
                    deleteCustomPreset('compose', preset.id)
                    if (pickedId === preset.id) setPickedId(null)
                  }
                : undefined
            }
            onRename={(nextLabel) => {
              if (preset._custom) {
                updateCustomPreset('compose', preset.id, { label: nextLabel })
              } else {
                savePresetOverride('compose', preset.id, { label: nextLabel })
              }
            }}
          />
        ))}
        {scopeStore.custom.length < MAX_CUSTOM_PRESETS && (
          <AddPresetButton
            onClick={() => {
              const created = addCustomPreset('compose', currentSnapshot())
              if (!created) return
              setPickedId(created.id)
              toast(`Создан шаблон «${created.label}»`, 'ok')
            }}
            hint={`Создать свой шаблон из текущих «Ручных настроек» (доступно ещё ${
              MAX_CUSTOM_PRESETS - scopeStore.custom.length
            } из ${MAX_CUSTOM_PRESETS})`}
          />
        )}
      </div>
    </Section>

    {/* Видео и звук — одним разделом, как «Ручные настройки» в медиатеке: свернул —
        исчезло всё разом, а в колонке на одну строку заголовка меньше. */}
    <Section
      title="Ручные настройки"
      id="compose.codecs"
    >
      <div className="space-y-2.5">
        <div className="space-y-2.5 rounded-xl bg-surface-2 px-3 py-2.5">
          <span className="label">Видео</span>
          {/* «Нет» — собрать один звук: так же, как «Нет» у звука. */}
          <Segmented
            fit
            columns={4}
            value={value.audioOnly ? 'none' : value.videoCodec}
            options={VIDEO_CODECS.map((item) => ({ ...item, disabled: webm && !webmVideo(item.value) }))}
            onChange={(codec) =>
              codec === 'none'
                ? set({
                    audioOnly: true,
                    ...(value.audioCodec === 'none' ? { audioCodec: 'mp3', audioBitrateKbps: 256 } : {}),
                  })
                : set({ audioOnly: false, ...videoPatch(codec) })
            }
          />
          {!value.audioOnly &&
            (byBitrate ? (
              <SliderNumber
                stacked
                label={modeButton}
                unit="кбит/с"
                value={value.bitrateKbps}
                min={range.min}
                max={range.max}
                step={range.step}
                reset={bitrateNormal(value.videoCodec, frame)}
                marks={bitrateMarks(value.videoCodec, frame)}
                // Набрать число можно и за пределами шкалы: шкала — подсказка,
                // а не предел. Ограничение только то, что примет сервер.
                entryLimits={[1, 200000]}
                onChange={(bitrate) => {
                  const bitrateKbps = Math.max(1, Math.round(bitrate))
                  setLast((was) => ({ ...was, bitrate: bitrateKbps }))
                  set({ bitrateKbps })
                }}
              />
            ) : (
              <SliderNumber
                stacked
                label={modeButton}
                // Число качества у кодека — его и показываем, и набирают его же:
                // меньше число — лучше картинка. Слово («низкое») ничего не
                // говорило, и вписать нужное было нельзя.
                unit="crf"
                shown={{ to: flip, from: flip }}
                entryLimits={[flip(value.videoCodec === 'av1_svt' ? 63 : 51), flip(0)]}
                value={flip(value.crf)}
                min={scale.best}
                max={scale.worst}
                reset={flip(scale.marks[2].crf)}
                marks={scale.marks.map((mark) => ({ value: flip(mark.crf), label: mark.label, hint: mark.hint }))}
                onChange={(position) => {
                  const crf = Math.round(flip(position))
                  setLast((was) => ({ ...was, crf }))
                  set({ crf })
                }}
              />
            ))}
          {!value.audioOnly && (
            <div className="flex gap-2">
              <Choice
                label="Скорость"
                hint="Сколько кодировщик старается. На само видео (длину, скорость воспроизведения) не влияет: медленнее — дольше ждать, но файл чуть лучше"
                value={value.speedPreset}
                options={speedOptions(value.videoCodec)}
                onChange={(speedPreset) => set({ speedPreset })}
              />
              <Choice
                label="Контейнер"
                hint="Формат файла — «коробка», в которую кладутся видео и звук. Если не знаете, что выбрать, — MP4"
                value={value.container}
                options={CONTAINERS}
                onChange={(container) =>
                  set({
                    container,
                    // В WebM кладутся только AV1 и Opus: чужие кодеки меняем сами,
                    // а кнопки их выключены, пока выбран WebM.
                    ...(container === 'webm' && value.videoCodec !== 'av1_svt' ? videoPatch('av1_svt') : {}),
                    ...(container === 'webm' && !webmAudio(value.audioCodec)
                      ? { audioCodec: 'opus', audioBitrateKbps: AUDIO_CODECS[0].normal }
                      : {}),
                  })
                }
              />
            </div>
          )}
        </div>

        <div className="space-y-2.5 rounded-xl bg-surface-2 px-3 py-2.5">
          <span className="label">Звук</span>
          <Segmented
            fit
            columns={value.audioOnly ? 4 : 5}
            value={sound.value}
            options={AUDIO_CODECS.filter((item) => !value.audioOnly || item.value !== 'none').map((item) => ({
              value: item.value,
              label: item.label,
              title: item.title,
              disabled: webm && !webmAudio(item.value),
            }))}
            onChange={(audioCodec) => {
              const next = AUDIO_CODECS.find((item) => item.value === audioCodec)!
              set({ audioCodec, ...(next.normal ? { audioBitrateKbps: next.normal } : {}) })
            }}
          />
          {sound.max > 0 && (
            <SliderNumber
              stacked
              label="Битрейт звука"
              unit="кбит/с"
              value={value.audioBitrateKbps}
              min={sound.min}
              max={sound.max}
              step={8}
              reset={sound.normal}
              marks={sound.marks}
              entryLimits={[1, sound.entryMax]}
              onChange={(audioBitrateKbps) => set({ audioBitrateKbps: Math.max(1, Math.round(audioBitrateKbps)) })}
            />
          )}
        </div>
      </div>
    </Section>

    {/* Видеокарта и выравнивание — не про набор, а про сборку вообще: наборы
        их не трогают и подсветку набора они не гасят. */}
    <Section
      title="Доп настройки"
      id="compose.renderExtra"
      // Свёрнутый раздел показывает значками, что в нём включено.
      summary={
        <MarkIcons
          marks={[
            ...(!value.audioOnly && value.useGpu ? [{ icon: Zap, label: 'Кодировать на видеокарте' }] : []),
            ...(loudnorm ? [{ icon: AudioLines, label: 'Выровнять громкость' }] : []),
          ]}
        />
      }
    >
      <div className="space-y-1 rounded-xl bg-surface-2 px-3 py-2.5">
        {!value.audioOnly && (
          <Toggle
            checked={value.useGpu}
            onChange={(useGpu) => set({ useGpu })}
            label="Кодировать на видеокарте"
            hint="Быстрее в разы, но при том же качестве файл обычно тяжелее. Подходящий кодировщик программа подберёт сама."
          />
        )}
        <Toggle
          checked={loudnorm}
          onChange={onLoudnorm}
          label="Выровнять громкость"
          hint="Готовый файл получит обычную для видео в интернете громкость: тихий монтаж станет громче, слишком громкий — тише, и на пиках звук не захрипит. Действует только на готовый файл: в просмотре его нет. Услышать выравнивание при просмотре — эффекты «Выравнивание громкости» у клипа или дорожки."
        />
      </div>
    </Section>
    </>
  )
}

/** Настройки по умолчанию — в конце файла: им нужна шкала битрейта, объявленная выше. */
export const DEFAULT_RENDER: RenderSettings = settingsOf(BUILTIN_PRESETS[0], { width: 1280, height: 720 })
