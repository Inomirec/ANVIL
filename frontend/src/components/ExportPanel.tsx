import { MediaAnimation } from './MediaAnimation'
import { MediaSubtitles } from './MediaSubtitles'
import { useEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeftRight, AudioLines, ChevronDown, Contrast, FileX2, FolderInput, Headphones, Play, Speaker, Sun, Terminal, Zap } from 'lucide-react'
import { api } from '../lib/api'
import { parentDir, plural, timecode } from '../lib/format'
import { loadPrefs, savePrefs } from '../lib/prefs'
import { outputSuffix } from '../lib/suffix'
import {
  AUDIO_CODECS as SOUND_CODECS,
  bitrateMarks,
  bitrateNormal,
  bitrateRange,
  Choice,
  CONTAINERS,
  qualityScale,
  speedOptions,
  type Frame,
} from './ComposeRender'
import type { AudioOptions, FileInfo, Preset, VideoOptions } from '../lib/types'
import { fpsLabel } from '../composeStore'
import { useStore } from '../store'
import type { TrimState } from './MediaEditor'
import type { Fades } from './Timeline'
import { SliderNumber } from './ComposeTextPanel'
import { initialTracks, TracksSection, type TrackChoice } from './TracksSection'
import { Button, ColumnTabs, Dropdown, MarkIcons, QuietHints, Section, Segmented, Toggle, useColumnTab } from './ui'
import {
  addCustomPreset,
  audioPresetTech,
  deleteCustomPreset,
  MAX_CUSTOM_PRESETS,
  resetPresetOverride,
  savePresetOverride,
  updateCustomPreset,
  useScopePresets,
  videoPresetTech,
} from '../lib/customPresets'
import { AddPresetButton, PresetCard } from './PresetCard'

/** Частоты кадров на выбор: как в монтаже и ниже — меньше кадров, легче файл. */
const FPS_STEPS = [10, 12, 15, 20, 24000 / 1001, 24, 25, 30000 / 1001, 30, 50, 60000 / 1001, 60, 120]

const DEFAULT_VIDEO: VideoOptions = {
  codec: 'av1_svt',
  crf: 43,
  bitrate_kbps: 0,
  speed_preset: '6',
  max_height: 720,
  max_fps: 0,
  tempo: 1,
  container: 'mp4',
  use_gpu: false,
  faststart: true,
  strip_video: false,
}

const DEFAULT_AUDIO: AudioOptions = {
  codec: 'opus',
  bitrate_kbps: 96,
  track: 0,
  volume: 1,
  loudnorm: true,
  loudnorm_i: -16,
  loudnorm_tp: -1.5,
  loudnorm_lra: 11,
  fade_in: 0,
  fade_out: 0,
  mono: false,
  stereo: false,
}

/**
 * Панель экспорта видео и звука.
 *
 * Здесь намеренно нет кодеков, CRF и контейнеров: всё это спрятано в пресеты.
 * Наружу вынесено только то, что человек может осмысленно решить сам — что
 * сделать со звуком и как назвать файл.
 */
/**
 * Звук: кодек и битрейт под готовыми наборами. Подписи шкалы — у каждого
 * кодека свои: 96 кбит/с у Opus — обычный выбор, а у MP3 — уже слышно.
 */
const AUDIO_MARK_HINTS = {
  L: 'Low — экономно: голос звучит разборчиво, файл минимального веса',
  M: 'Medium — стандарт: и речь, и музыка звучат чисто при небольшом весе',
  H: 'High — высокое качество: музыка звучит чисто даже в хороших наушниках',
}
const audioMarks = (low: number, mid: number, high: number) => [
  { value: low, label: 'L', hint: AUDIO_MARK_HINTS.L },
  { value: mid, label: 'M', hint: AUDIO_MARK_HINTS.M },
  { value: high, label: 'H', hint: AUDIO_MARK_HINTS.H },
]

const AUDIO_CODECS: {
  value: string
  label: string
  title: string
  min: number
  max: number
  entryMax: number
  normal: number
  marks: { value: number; label: string; hint?: string }[]
}[] = [
  {
    value: 'opus', label: 'Opus', title: 'Лучше всех звучит на малом весе',
    min: 32, max: 256, entryMax: 512, normal: 96,
    marks: audioMarks(64, 128, 192),
  },
  {
    value: 'aac', label: 'AAC', title: 'Читается почти везде, весит чуть больше Opus',
    min: 64, max: 320, entryMax: 512, normal: 128,
    marks: audioMarks(96, 160, 256),
  },
  {
    value: 'mp3', label: 'MP3', title: 'Играет везде, даже в старом',
    min: 96, max: 320, entryMax: 320, normal: 192,
    marks: audioMarks(128, 192, 256),
  },
  {
    value: 'flac', label: 'FLAC', title: 'Без потерь: для архива — весит в разы больше',
    min: 0, max: 0, entryMax: 0, normal: 0, marks: [],
  },
]

/**
 * GIF можно перегнать и в видео, и в движущийся WebP — второе стоит в том же
 * списке отдельным пресетом. Свой список у GIF нужен потому, что видео того
 * же движения весит в разы меньше; WebP же гифку часто раздувает.
 */
const GIF_WEBP: Preset = {
  id: 'gif_webp',
  kind: 'image',
  label: 'Движущаяся картинка WebP',
  hint: 'Останется картинкой, а не видео. Часто весит больше исходного GIF — видео обычно легче в разы.',
  tech: 'WebP · качество 80',
  accent: '',
  options: { image: { format: 'webp', quality: 80, max_dimension: 0, effort: 4 } },
}

export function ExportPanel({
  file,
  trim,
  fades,
  trackVolume,
  onDone,
  onStreamCopyChange,
}: {
  file: FileInfo | null
  trim: TrimState
  fades: Fades
  /** Громкость дорожки с таймлайна: 1 — как есть, 0 — без звука. */
  trackVolume: number
  onDone?: () => void
  onStreamCopyChange?: (active: boolean) => void
}) {
  const presets = useStore((state) => state.presets)
  const checked = useStore((state) => state.checked)
  const files = useStore((state) => state.files)
  const toast = useStore((state) => state.toast)
  const revealQueue = useStore((state) => state.revealQueue)
  const status = useStore((state) => state.status)

  const isAudio = file?.kind === 'audio'
  // GIF обрабатывается как ролик: звука нет, обрезать незачем, а пресеты —
  // видео плюс движущийся WebP.
  const gif = file?.kind === 'image' && file.ext.toLowerCase() === 'gif'
  const presetScope = isAudio ? 'audio' : 'video'
  const scopeStore = useScopePresets<{
    video?: Partial<VideoOptions>
    audio?: Partial<AudioOptions>
  }>(presetScope)

  const stockKindPresets: Preset[] = useMemo(
    () =>
      gif
        ? [...(presets.video ?? []).filter((preset) => !preset.options.stream_copy), GIF_WEBP]
        : ((isAudio ? presets.audio : presets.video) ?? []),
    [presets, isAudio, gif],
  )

  // Объединяем стоковые шаблоны с пользовательскими правками + добавляем
  // до 2 пользовательских шаблонов внизу списка.
  const kindPresets: (Preset & { _custom?: boolean; _modified?: boolean; _stock?: Preset })[] = useMemo(() => {
    const mergedStock = stockKindPresets.map((stock) => {
      if (stock.options.stream_copy || stock.id === GIF_WEBP.id) {
        return { ...stock, _stock: stock }
      }
      const ov = scopeStore.overrides[stock.id]
      if (!ov) {
        const tech = isAudio
          ? audioPresetTech(stock.options.audio ?? {})
          : videoPresetTech(stock.options.video ?? {}, stock.options.audio)
        return { ...stock, tech, _stock: stock }
      }
      const mergedVideo = ov.data?.video
        ? { ...(stock.options.video ?? {}), ...ov.data.video }
        : stock.options.video
      const mergedAudio = ov.data?.audio
        ? { ...(stock.options.audio ?? {}), ...ov.data.audio }
        : stock.options.audio
      const tech = isAudio
        ? audioPresetTech(mergedAudio ?? {})
        : videoPresetTech(mergedVideo ?? {}, mergedAudio)
      return {
        ...stock,
        label: ov.label ?? stock.label,
        tech,
        options: {
          ...stock.options,
          ...(mergedVideo ? { video: mergedVideo } : {}),
          ...(mergedAudio ? { audio: mergedAudio } : {}),
        },
        _modified: true,
        _stock: stock,
      }
    })
    const customList = scopeStore.custom.map((item) => {
      const vOpts = item.data?.video
      const aOpts = item.data?.audio
      const tech = isAudio
        ? audioPresetTech(aOpts ?? {})
        : videoPresetTech(vOpts ?? {}, aOpts)
      return {
        id: item.id,
        kind: presetScope,
        label: item.label,
        hint: 'Пользовательский шаблон. Двойной клик по названию — переименовать.',
        tech,
        accent: '',
        options: {
          ...(vOpts ? { video: vOpts } : {}),
          ...(aOpts ? { audio: aOpts } : {}),
        },
        _custom: true,
      } as Preset & { _custom?: boolean; _modified?: boolean; _stock?: Preset }
    })
    return [...mergedStock, ...customList]
  }, [stockKindPresets, scopeStore, isAudio, presetScope])

  const [presetId, setPresetId] = useState<string>('')
  const [video, setVideo] = useState<VideoOptions>(() => {
    const prefs = loadPrefs()
    return {
      ...DEFAULT_VIDEO,
      use_gpu: prefs.use_gpu ?? DEFAULT_VIDEO.use_gpu,
      max_height: prefs.max_height ?? DEFAULT_VIDEO.max_height,
    }
  })
  const [audio, setAudio] = useState<AudioOptions>(() => {
    const prefs = loadPrefs()
    return {
      ...DEFAULT_AUDIO,
      loudnorm: prefs.loudnorm ?? DEFAULT_AUDIO.loudnorm,
      mono: prefs.mono ?? DEFAULT_AUDIO.mono,
      stereo: prefs.stereo ?? DEFAULT_AUDIO.stereo,
    }
  })
  const [streamCopy, setStreamCopy] = useState(false)
  // Частота кадров — своя у каждого файла и пресетом не сбрасывается: пресет
  // отвечает за силу сжатия. 0 — как у файла.
  const [fpsCap, setFpsCap] = useState(0)
  const [hdrToSdr, setHdrToSdr] = useState(() => loadPrefs().hdrToSdr ?? true)
  const [normalizeRange, setNormalizeRange] = useState(() => loadPrefs().normalizeRange ?? true)
  // Высота, которая стоит на второй кнопке разрешения: последняя выбранная.
  const [listHeight, setListHeight] = useState(() => {
    const prefs = loadPrefs()
    return prefs.listHeight || prefs.max_height || 720
  })
  // Своя приписка из настроек важнее приписки пресета.
  const fixedSuffix = useStore((state) => state.settings?.export.file_suffix ?? '')
  // Скорость и контейнер выбирает человек, пресет их не трогает: пресет
  // отвечает за силу сжатия. Умолчание — «Обычно» и MP4.
  const [speed, setSpeed] = useState<number>(() => loadPrefs().videoSpeed ?? 2)
  const [container, setContainer] = useState(() => loadPrefs().videoContainer ?? 'mp4')

  const [busy, setBusy] = useState(false)
  const [command, setCommand] = useState<string | null>(null)
  // Складывать в подпапку или прямо рядом с исходником. Запоминаем: выбор
  // делают один раз под свою привычку раскладывать файлы.
  const [intoSubfolder, setIntoSubfolder] = useState(
    () => loadPrefs().subfolder ?? localStorage.getItem('sgh.outputSubfolder') !== 'off',
  )
  const [deleteOriginal, setDeleteOriginal] = useState(() => loadPrefs().mediaReplace ?? false)
  // Дорожки и субтитры — свои у каждого файла, поэтому не запоминаются и
  // пресет их не трогает.
  const [tracksChoice, setTracksChoice] = useState<TrackChoice>(() =>
    initialTracks(file?.media, file?.nearbySubtitles, file?.nearbyAudio),
  )
  const trackCount =
    (file?.media?.audioTracks?.length ?? 0) +
    (file?.media?.subtitleTracks?.length ?? 0) +
    (file?.nearbySubtitles?.length ?? 0) +
    (file?.nearbyAudio?.length ?? 0)
  useEffect(() => {
    setTracksChoice(initialTracks(file?.media, file?.nearbySubtitles, file?.nearbyAudio))
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file?.path, trackCount])

  // Частота кадров — своя у каждого файла; при переключении сбрасываем без пересоздания панели.
  useEffect(() => {
    setFpsCap(0)
    if (!file) setCommand(null)
  }, [file?.path])

  // При первом показе (и только при смене типа файла: видео / звук / GIF)
  // ставим пресет по умолчанию. Обновление списка пресетов или ручной режим
  // (presetId === '') не должны сбрасывать ручные настройки и битрейт обратно.
  const kindKey = gif ? 'gif' : isAudio ? 'audio' : 'video'
  const lastKind = useRef<string | null>(null)
  useEffect(() => {
    if (kindPresets.length === 0) return
    if (lastKind.current === kindKey) return
    lastKind.current = kindKey
    const prefs = loadPrefs()
    // «Архив» слит с «Качеством»: запомненный «Архив» открывается «Качеством».
    const saved = gif ? prefs.gifPreset : isAudio ? prefs.audioPreset : prefs.videoPreset
    const remembered = saved === 'archive_av1' ? 'pack_quality' : saved
    const first =
      kindPresets.find((preset) => preset.id === remembered && preset.available !== false) ??
      // «Качество» стоит в списке первым, но обычный выбор — «Баланс».
      kindPresets.find((preset) => preset.id === 'pack_balanced' && preset.available !== false) ??
      kindPresets.find((preset) => preset.available !== false)
    if (first) {
      applyPreset(first)
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [kindPresets, kindKey])

  function applyPreset(preset: Preset) {
    setPresetId(preset.id)
    savePrefs(
      gif
        ? { gifPreset: preset.id }
        : preset.kind === 'audio'
          ? { audioPreset: preset.id }
          : { videoPreset: preset.id },
    )
    if (preset.options.stream_copy) {
      // «Без сжатия» не сбрасывает прежние ручные настройки кодеков и качества:
      // они просто затемняются, а при возврате на другой пресет остаются как были.
      setStreamCopy(true)
      return
    }
    if (preset.options.video) {
      // Разрешение выбирает человек отдельно — пресет отвечает только за силу
      // сжатия, поэтому его max_height мы не подхватываем.
      setVideo((current) => ({
        ...DEFAULT_VIDEO,
        ...preset.options.video,
        // Разрешение и выбор «процессор или видеокарта» человек делает сам —
        // пресет отвечает только за силу сжатия.
        max_height: preset.options.video?.max_height === 0 ? 0 : current.max_height,
        use_gpu: current.use_gpu,
      } as VideoOptions))
    }
    // Галочки звука пользователь ставит сам — пресет их не перебивает.
    if (preset.options.audio) {
      setAudio((current) => ({
        ...DEFAULT_AUDIO,
        ...preset.options.audio,
        loudnorm: current.loudnorm,
        mono: current.mono,
        stereo: current.stereo,
      } as AudioOptions))
    }
    setStreamCopy(false)
  }

  /** Текущие ручные настройки для записи в шаблон. */
  function currentManualSnapshot() {
    if (isAudio) {
      return {
        audio: {
          codec: audio.codec,
          bitrate_kbps: audio.bitrate_kbps,
        },
      }
    }
    return {
      video: {
        codec: video.codec,
        crf: video.crf,
        bitrate_kbps: video.bitrate_kbps ?? 0,
        adapt_crf: false,
      },
      audio: {
        codec: audio.codec,
        bitrate_kbps: audio.bitrate_kbps,
      },
    }
  }

  function updateTemplate(preset: Preset & { _custom?: boolean }) {
    const data = currentManualSnapshot()
    if (preset._custom) {
      updateCustomPreset(presetScope, preset.id, { data })
    } else {
      savePresetOverride(presetScope, preset.id, { data })
    }
    setPresetId(preset.id)
    setStreamCopy(false)
    savePrefs(
      gif
        ? { gifPreset: preset.id }
        : isAudio
          ? { audioPreset: preset.id }
          : { videoPreset: preset.id },
    )
    toast(`Шаблон «${preset.label}» обновлён`, 'ok')
  }

  function resetTemplate(preset: Preset & { _stock?: Preset }) {
    resetPresetOverride(presetScope, preset.id)
    if (presetId === preset.id && preset._stock) {
      applyPreset(preset._stock)
    }
    toast(`Шаблон «${preset._stock?.label ?? preset.label}» сброшен`, 'ok')
  }

  function renameTemplate(preset: Preset & { _custom?: boolean }, nextLabel: string) {
    if (preset._custom) {
      updateCustomPreset(presetScope, preset.id, { label: nextLabel })
    } else {
      savePresetOverride(presetScope, preset.id, { label: nextLabel })
    }
  }

  function createCustomTemplate() {
    const created = addCustomPreset(presetScope, currentManualSnapshot())
    if (!created) return
    setPresetId(created.id)
    setStreamCopy(false)
    savePrefs(
      gif
        ? { gifPreset: created.id }
        : isAudio
          ? { audioPreset: created.id }
          : { videoPreset: created.id },
    )
    toast(`Создан шаблон «${created.label}»`, 'ok')
  }

  function removeCustomTemplate(preset: Preset) {
    deleteCustomPreset(presetScope, preset.id)
    if (presetId === preset.id) setPresetId('')
  }

  const activePreset = kindPresets.find((preset) => preset.id === presetId)
  const toWebp = gif && presetId === GIF_WEBP.id

  useEffect(() => {
    onStreamCopyChange?.(Boolean(streamCopy && !gif && !isAudio))
  }, [streamCopy, gif, isAudio, onStreamCopyChange])

  const allBuiltInAudio = file?.media?.audioTracks ?? []
  const allBuiltInAudioIdx = allBuiltInAudio.map((item) => item.index)
  const keptBuiltInAudio =
    tracksChoice.audioMode === 'none'
      ? allBuiltInAudioIdx.filter((idx) => !tracksChoice.audioBuiltIn.includes(idx))
      : tracksChoice.audioBuiltIn
  const audioExternals =
    !isAudio && !gif && tracksChoice.audioMode === 'embed' ? tracksChoice.audioExternals : []
  const audioCut =
    Boolean(file) && !isAudio && !gif && keptBuiltInAudio.length === 0 && audioExternals.length === 0
  // Есть ли звук у самого файла (или добавляется внешний): когда файл ещё не
  // выбран, показываем полную панель со звуком, чтобы колонка не казалась пустой;
  // при «Вырезать» блок настроек звука затемняется, не прыгая по высоте.
  const fileHasAudio = Boolean(
    !file || isAudio || allBuiltInAudio.length > 0 || file?.media?.hasAudio || audioExternals.length > 0,
  )
  const hasAnyAudio = Boolean(isAudio || (!audioCut && fileHasAudio))
  const fileHasMultichannel = Boolean(
    (file?.media?.audioChannels ?? 0) > 2 ||
      file?.media?.audioTracks?.some((item) => (item.channels ?? 0) > 2),
  )
  const hasMultichannel = Boolean(!audioCut && fileHasMultichannel)

  // WebM держит только VP8/VP9/AV1 и Opus/Vorbis: если кодеки не подходят,
  // WebM недоступен и собираем в MP4. В режиме «Без сжатия» смотрим на кодеки
  // самого исходника.
  const audioRemoved = !isAudio && (audioCut || trackVolume <= 0)
  const sourceVideoCodec = (file?.media?.videoCodec ?? '').toLowerCase()
  const sourceAudioCodec = (file?.media?.audioCodec ?? '').toLowerCase()
  const webmFits = streamCopy
    ? ['av1', 'vp9', 'vp8'].includes(sourceVideoCodec) &&
      (!file?.media?.hasAudio || audioRemoved || ['opus', 'vorbis'].includes(sourceAudioCodec))
    : video.codec.startsWith('av1') && (audioRemoved || audio.codec === 'opus' || audio.codec === 'none')

  // Кадр результата — по нему считается шкала битрейта у ручных настроек.
  const sourceWidth = file?.media?.width ?? 0
  const frameHeight =
    (video.max_height && file?.media?.height ? Math.min(video.max_height, file.media.height) : file?.media?.height) || 1080
  const outputFrame: Frame = {
    width: sourceWidth && file?.media?.height ? Math.round((sourceWidth * frameHeight) / file.media.height) : Math.round((frameHeight * 16) / 9),
    height: frameHeight,
  }
  const shownContainer = container === 'webm' && !webmFits ? 'mp4' : container

  // В режиме «Без сжатия» проверяем, примет ли выбранный MP4 кодек звука исходника.
  const mp4UnsafeAudio =
    streamCopy &&
    shownContainer === 'mp4' &&
    Boolean(file?.media?.hasAudio) &&
    !audioRemoved &&
    Boolean(sourceAudioCodec) &&
    !['aac', 'mp3', 'opus', 'ac3', 'eac3', 'flac', 'alac'].includes(sourceAudioCodec)

  // Выбор дорожек идёт всей пачке: у других серий дорожка ищется по языку
  // и названию — номер у них может значить другое.
  function audioTracks() {
    if (audioCut) {
      return { track: 0, tracks: [], track_language: null, track_title: null }
    }
    if (keptBuiltInAudio.length === 0) {
      return { track: 0, tracks: [], track_language: null, track_title: null }
    }
    if (allBuiltInAudioIdx.length > 1 && keptBuiltInAudio.length === allBuiltInAudioIdx.length) {
      return { track: 0, tracks: [-1] }
    }
    if (keptBuiltInAudio.length === 1 && tracksChoice.audioMode !== 'none') {
      const idx = keptBuiltInAudio[0]
      const chosen = allBuiltInAudio.find((item) => item.index === idx)
      return {
        track: idx,
        tracks: [],
        track_language: chosen?.language ?? null,
        track_title: chosen?.title ?? null,
      }
    }
    return { track: keptBuiltInAudio[0], tracks: keptBuiltInAudio }
  }

  function subtitleRequest() {
    const { subMode, burn, subBuiltIn, subExternals } = tracksChoice
    const allSubs = file?.media?.subtitleTracks ?? []
    const allSubIdx = allSubs.map((item) => item.index)
    const hasEmbeddedSubs = allSubs.length > 0
    if (subMode === 'none') {
      if (!hasEmbeddedSubs) {
        return { tracks: [], embed: false, burn: false, extract: false, external: null, externals: [] }
      }
      // В режиме «Вырезать» отмеченные дорожки удаляются, остальные остаются в видео.
      const remaining = allSubIdx.filter((idx) => !subBuiltIn.includes(idx))
      if (remaining.length === 0) {
        return { tracks: [], embed: false, burn: false, extract: false, external: null, externals: [] }
      }
      const chosen = remaining.length === 1 ? allSubs.find((item) => item.index === remaining[0]) : undefined
      return {
        tracks: allSubIdx.length > 1 && remaining.length === allSubIdx.length ? [-1] : remaining,
        embed: true,
        burn: false,
        extract: false,
        external: null,
        externals: [],
        language: chosen?.language ?? null,
        title: chosen?.title ?? null,
      }
    }
    if (subMode === 'extract') {
      if (!hasEmbeddedSubs || subBuiltIn.length === 0) {
        return { tracks: [], embed: false, burn: false, extract: false, external: null, externals: [] }
      }
      const chosen = subBuiltIn.length === 1 ? allSubs.find((item) => item.index === subBuiltIn[0]) : undefined
      return {
        tracks: allSubIdx.length > 1 && subBuiltIn.length === allSubIdx.length ? [-1] : subBuiltIn,
        embed: false,
        burn: false,
        extract: true,
        external: null,
        externals: [],
        language: chosen?.language ?? null,
        title: chosen?.title ?? null,
      }
    }
    // subMode === 'embed'
    const burning = !streamCopy && burn
    if (burning) {
      if (subExternals.length > 0) {
        return {
          tracks: [],
          embed: true,
          burn: true,
          extract: false,
          external: null,
          externals: [subExternals[0]],
          language: null,
          title: null,
        }
      }
      if (hasEmbeddedSubs && subBuiltIn.length > 0) {
        const chosen = allSubs.find((item) => item.index === subBuiltIn[0])
        return {
          tracks: [subBuiltIn[0]],
          embed: true,
          burn: true,
          extract: false,
          external: null,
          externals: [],
          language: chosen?.language ?? null,
          title: chosen?.title ?? null,
        }
      }
      return { tracks: [], embed: false, burn: false, extract: false, external: null, externals: [] }
    }
    if (subBuiltIn.length === 0 && subExternals.length === 0) {
      return { tracks: [], embed: false, burn: false, extract: false, external: null, externals: [] }
    }
    const chosen =
      subBuiltIn.length === 1 && subExternals.length === 0
        ? allSubs.find((item) => item.index === subBuiltIn[0])
        : undefined
    const tracks =
      !hasEmbeddedSubs || subBuiltIn.length === 0
        ? []
        : allSubIdx.length > 1 && subBuiltIn.length === allSubIdx.length
          ? [-1]
          : subBuiltIn
    return {
      tracks,
      embed: true,
      burn: false,
      extract: false,
      external: null,
      externals: subExternals,
      language: chosen?.language ?? null,
      title: chosen?.title ?? null,
    }
  }

  const targetKind = file ? file.kind : 'video'
  const total = file?.media?.duration ?? 0
  const cutting =
    (trim.in !== null && trim.in > 0.05) ||
    (trim.out !== null && total > 0 && trim.out < total - 0.05)
  const buildRequest = (source: string, withTrim: boolean) => ({
    source,
    kind: gif ? (toWebp ? ('image' as const) : ('video' as const)) : targetKind,
    ...(toWebp ? { image: { ...GIF_WEBP.options.image, boxes: [], box_color: 'black', crop: null } } : {}),
    // Без подпапки результат кладём прямо в папку исходника.
    output_dir: intoSubfolder ? null : parentDir(source),
    trim: withTrim && cutting ? { start: trim.in, end: trim.out } : { start: null, end: null },
    // Затухания нарисованы на дорожках открытого файла — в пакет их не тащим.
    video: {
      ...video,
      ...(streamCopy ? { codec: 'copy', max_height: 0, max_fps: 0 } : {}),
      container: shownContainer,
      // Без пересжатия скорость не нужна: видео и звук копируются как есть.
      ...(streamCopy ? {} : { speed_preset: speedOptions(video.codec)[speed].value }),
      max_fps: streamCopy ? 0 : fpsCap,
      tonemap: hdrToSdr,
      normalize_range: normalizeRange,
      fade_in: withTrim ? fades.video.in : 0,
      fade_out: withTrim ? fades.video.out : 0,
      fade_in_curve: fades.video.inCurve ?? '',
      fade_out_curve: fades.video.outCurve ?? '',
    },
    audio: {
      ...audio,
      ...(streamCopy && !audioCut ? { codec: 'copy', loudnorm: false } : {}),
      ...(audioCut ? { codec: 'none' } : {}),
      external: null,
      externals: audioExternals,
      keep_builtin: audioExternals.length > 0 && keptBuiltInAudio.length > 0,
      extract:
        !isAudio &&
        !gif &&
        allBuiltInAudio.length > 0 &&
        tracksChoice.audioMode === 'extract' &&
        tracksChoice.audioBuiltIn.length > 0,
      fade_in: withTrim ? fades.audio.in : 0,
      fade_out: withTrim ? fades.audio.out : 0,
      fade_in_curve: fades.audio.inCurve ?? '',
      fade_out_curve: fades.audio.outCurve ?? '',
      // Громкость — про открытый файл, к пачке её не тащим.
      volume: withTrim ? trackVolume : 1,
      ...audioTracks(),
    },
    subtitles: subtitleRequest(),
    stream_copy: streamCopy,
    replace_original: deleteOriginal,
    suffix: outputSuffix(activePreset?.id, fixedSuffix, withTrim && cutting),
    preset_label: activePreset?.label,
  })

  // Отмеченные в медиатеке файлы того же типа обрабатываются одной кнопкой.
  const others = checked.filter(
    (path) =>
      path !== file?.path &&
      (files.find((item) => item.path === path)?.kind ?? '') === targetKind &&
      // К гифке в пачку идут только гифки: обычные картинки в видео не
      // перегоняют.
      (!gif || path.toLowerCase().endsWith('.gif')),
  )
  // Снятая галочка означает «этот файл не трогать» — даже если он открыт.
  // Раньше открытый файл попадал в обработку всегда, и при включённом
  // удалении оригинала терялся файл, который человек намеренно оставил.
  const openChecked = Boolean(file && checked.includes(file.path))
  const batch = file && openChecked ? [file.path, ...others] : others
  // Ничего не отмечено — кнопка обрабатывает открытый файл.
  const single = batch.length === 0
  const hasTarget = Boolean(file) || batch.length > 0

  async function run() {
    if (!hasTarget) return
    setBusy(true)
    try {
      if (single && file) {
        await api.export(buildRequest(file.path, true))
      } else {
        // Метки и затухания относятся к открытому файлу, к остальным — нет.
        const items = batch.map((path) => buildRequest(path, Boolean(file && path === file.path)))
        const result = await api.exportBatch(items)
        if (result.errors.length) toast(result.errors[0].error, 'error')
        toast(
          `Обрабатываю ${result.jobs.length} ${plural(result.jobs.length, ['файл', 'файла', 'файлов'])}`,
          'ok',
        )
        // Отправленные файлы из отметок убираем: иначе следующая пачка
        // прихватила бы их снова. Отметки других типов остаются.
        const sent = new Set(batch)
        const store = useStore.getState()
        store.setChecked(store.checked.filter((path) => !sent.has(path)))
      }
      revealQueue()
      onDone?.()
    } catch (error) {
      toast((error as Error).message, 'error')
    } finally {
      setBusy(false)
    }
  }

  async function loadCommand() {
    if (!file) return
    if (command !== null) {
      setCommand(null)
      return
    }
    try {
      const preview = await api.exportPreview(buildRequest(file.path, true))
      setCommand(preview.command ?? '')
    } catch (error) {
      toast((error as Error).message, 'error')
    }
  }

  // Пока консоль открыта, команда пересобирается под текущие настройки.
  // Это же и способ вернуть всё как было: сломали строку — переключите
  // пресет, и появится рабочая.
  useEffect(() => {
    if (command === null || !file) return
    let cancelled = false
    api
      .exportPreview(buildRequest(file.path, true))
      .then((preview) => !cancelled && setCommand(preview.command ?? ''))
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file?.path, presetId, video, audio, streamCopy, trim.in, trim.out, intoSubfolder, tracksChoice])

  /** Запускает команду в том виде, в каком её оставил пользователь. */
  async function runRaw() {
    if (!file || !command?.trim()) return
    setBusy(true)
    try {
      await api.exportRaw(command, file.path)
      revealQueue()
    } catch (error) {
      toast((error as Error).message, 'error')
    } finally {
      setBusy(false)
    }
  }

  const sourceHeight = file?.media?.height ?? 0

  // Подсказка у каждого варианта своя: сравнивает исходник именно с ним.
  // Общая подсказка раздела описывала выбранный вариант, и над 720p при
  // выбранном «Оригинале» писала, что видео останется как есть.
  const resolutionHint = (height: number) =>
    !height
      ? sourceHeight
        ? `Оставить разрешение исходника — ${sourceHeight}p`
        : 'Оставить разрешение исходника'
      : !sourceHeight
        ? `Уменьшит до ${height}p, если видео больше. Мелкое растянуто не будет`
        : height < sourceHeight
          ? `Исходник ${sourceHeight}p уменьшится до ${height}p — это сильнее всего режет вес`
          : height === sourceHeight
            ? `Исходник и так ${sourceHeight}p — разрешение останется прежним`
            : `Исходник ${sourceHeight}p — увеличивать его до ${height}p программа не станет, останется ${sourceHeight}p`
  // Высоты кадра — с запасом во все промежутки до 4K: размер выбирают и под
  // сайты, и под нейросети, и под совсем мелкий предпросмотр.
  const resolutions = [2160, 1440, 1080, 900, 720, 540, 480, 360, 240, 144].map((value) => ({
    value: String(value),
    label: value === 2160 ? '2160p (4K)' : `${value}p`,
    title: resolutionHint(value),
  }))
  const summaryResolution =
    (video.max_height ? `${video.max_height}p` : 'Оригинал') + (fpsCap ? ` · ${fpsLabel(fpsCap)} к/с` : '')
  // Частоты ниже, чем у файла: повышать частоту программа не берётся —
  // кадров от этого не прибавится, только веса.
  const sourceFps = file?.media?.fps ?? 0
  const fpsOptions = FPS_STEPS.filter((value) => value < sourceFps - 0.01)
  // Кодек, который HDR не держит, переводит цвет в любом случае.
  const hdrKeepable = !video.codec.startsWith('h264')
  // «Настройки / Инструменты»: в инструментах — субтитры по речи. У гифки
  // инструментов нет — нет и вкладок.
  const [columnTab, setColumnTab] = useColumnTab('export')
  const tools = !gif && columnTab === 'tools'

  return (
    <QuietHints>
    <div className="flex h-full flex-col">
      {!gif && <ColumnTabs value={columnTab} onChange={setColumnTab} />}
      <div className="min-h-0 flex-1 space-y-6 overflow-y-auto px-4 py-4">
        {tools ? (
          <>
          {/* Субтитры по речи — у видео и звука, отмеченным пачкой, как обработка. */}
          <MediaSubtitles
            sources={file ? (single ? [file.path] : batch) : batch}
            beside={!intoSubfolder}
            audioTracks={file?.media?.audioTracks}
          />
          {/* GIF / WebP скрыт из инструментов до переноса в ручные настройки видеокодеков */}
          </>
        ) : (
        <>
        {!isAudio && !toWebp && (
          <div className={streamCopy ? 'pointer-events-none select-none opacity-45' : ''}>
          <Section
            title="Разрешение"
            id="export.resolution"
            summary={summaryResolution}
            action={
              sourceFps > 0 && fpsOptions.length > 0 ? (
                <Dropdown
                  value={String(fpsCap)}
                  align="right"
                  title="Частота кадров: меньше кадров — легче файл. Выше, чем у файла, не бывает"
                  options={[
                    { value: '0', label: `Как у файла · ${fpsLabel(sourceFps)}` },
                    ...fpsOptions.map((value) => ({ value: String(value), label: fpsLabel(value) })).reverse(),
                  ]}
                  onChange={(next) => setFpsCap(Number(next))}
                  className={`flex items-center gap-1 rounded-md border px-1.5 py-0.5 text-[11px] hover:text-ink ${
                    fpsCap ? 'border-accent/40 bg-accent/10 text-accent-soft' : 'border-line-soft bg-surface-2 text-ink-dim'
                  }`}
                >
                  <span className="text-ink-faint">FPS:</span>
                  <span className={`font-mono tabular-nums ${fpsCap ? 'text-accent-soft' : 'text-ink-soft'}`}>{fpsLabel(fpsCap || sourceFps)}</span>
                  <ChevronDown size={12} className="text-ink-faint" />
                </Dropdown>
              ) : undefined
            }
          >
            {/* Две кнопки: «Оригинал» и высота со списком рядом. Нажатие по
                высоте ставит её, стрелка открывает список всех высот. */}
            <div className="grid grid-cols-2 gap-1 rounded-xl bg-surface-2 p-1">
              <button
                type="button"
                title={resolutionHint(0)}
                onClick={() => {
                  setVideo({ ...video, max_height: 0 })
                  savePrefs({ max_height: 0 })
                }}
                className={`rounded-lg px-1 py-1.5 text-[12px] font-medium transition-colors ${
                  video.max_height === 0 ? 'bg-surface-3 text-ink shadow-sm' : 'text-ink-faint hover:text-ink-dim'
                }`}
              >
                Оригинал
              </button>
              <div
                className={`flex items-center rounded-lg transition-colors ${
                  video.max_height ? 'bg-surface-3 text-ink shadow-sm' : 'text-ink-faint'
                }`}
              >
                <button
                  type="button"
                  title={resolutionHint(listHeight)}
                  onClick={() => {
                    setVideo({ ...video, max_height: listHeight })
                    savePrefs({ max_height: listHeight })
                  }}
                  className="min-w-0 flex-1 py-1.5 pl-2 text-[12px] font-medium tabular-nums hover:text-ink-dim"
                >
                  {listHeight}p
                </button>
                <Dropdown
                  value={String(listHeight)}
                  align="right"
                  title="Все высоты кадра"
                  options={resolutions}
                  onChange={(value) => {
                    const height = Number(value)
                    setListHeight(height)
                    setVideo({ ...video, max_height: height })
                    savePrefs({ max_height: height, listHeight: height })
                  }}
                  className="flex h-7 w-6 shrink-0 items-center justify-center hover:text-ink"
                >
                  <ChevronDown size={13} />
                </Dropdown>
              </div>
            </div>
          </Section>
          </div>
        )}

        <Section
          title={gif ? 'Перевести GIF' : 'Шаблоны'}
          id="export.presets"
          summary={activePreset?.label ?? 'свои настройки'}
          hint={
            gif
              ? 'Видео с тем же движением весит в разы меньше, чем GIF.'
              : undefined
          }
        >
          <div className="grid gap-1.5">
            {kindPresets.map((preset) => {
              const isSystemLocked = Boolean(preset.options.stream_copy) || preset.id === GIF_WEBP.id
              return (
                <PresetCard
                  key={preset.id}
                  label={preset.label}
                  tech={preset.tech}
                  hint={preset.hint}
                  active={presetId === preset.id}
                  disabled={preset.available === false}
                  editable={!isSystemLocked}
                  isCustom={Boolean(preset._custom)}
                  isModified={Boolean(preset._modified)}
                  onSelect={() => applyPreset(preset)}
                  onUpdate={!isSystemLocked ? () => updateTemplate(preset) : undefined}
                  onReset={!isSystemLocked && !preset._custom ? () => resetTemplate(preset) : undefined}
                  onDelete={preset._custom ? () => removeCustomTemplate(preset) : undefined}
                  onRename={!isSystemLocked ? (nextLabel) => renameTemplate(preset, nextLabel) : undefined}
                />
              )
            })}
            {!gif && scopeStore.custom.length < MAX_CUSTOM_PRESETS && (
              <AddPresetButton
                onClick={createCustomTemplate}
                hint={`Создать свой шаблон из текущих «Ручных настроек» (доступно ещё ${
                  MAX_CUSTOM_PRESETS - scopeStore.custom.length
                } из ${MAX_CUSTOM_PRESETS})`}
              />
            )}
          </div>
          {!isAudio && !toWebp && (
            <>
              <div className="flex gap-2">
                <div className={`min-w-0 flex-1 ${streamCopy ? 'pointer-events-none select-none opacity-45' : ''}`}>
                  <Choice
                    label="Скорость"
                    hint="Сколько кодировщик старается. На само видео не влияет: медленнее — дольше ждать, но файл чуть лучше"
                    value={speedOptions(video.codec)[speed].value}
                    options={speedOptions(video.codec)}
                    onChange={(value) => {
                      const level = speedOptions(video.codec).findIndex((item) => item.value === value)
                      setSpeed(level)
                      savePrefs({ videoSpeed: level })
                    }}
                  />
                </div>
                <div className="min-w-0 flex-1">
                  <Choice
                    label="Контейнер"
                    hint="Формат файла — «коробка», в которую кладутся видео и звук. В режиме «Без перекодирования» можно быстро перепаковать видео без потери качества."
                    value={shownContainer}
                    options={CONTAINERS.map((item) => ({
                      ...item,
                      // В WebM кладутся только VP8/VP9/AV1 и Opus/Vorbis.
                      disabled: item.value === 'webm' && !webmFits,
                    }))}
                    onChange={(value) => {
                      setContainer(value)
                      savePrefs({ videoContainer: value })
                    }}
                  />
                </div>
              </div>
              {mp4UnsafeAudio && (
                <p className="px-1 text-[11px] leading-snug text-warn">
                  Звук {sourceAudioCodec.toUpperCase()} не кладётся в MP4 без перекодирования — выберите MKV, уберите звук или смените пресет.
                </p>
              )}
            </>
          )}
        </Section>


        {!isAudio && !gif && (
          <ManualSection
            video={video}
            audio={audio}
            frame={outputFrame}
            hasAudio={fileHasAudio}
            audioDisabled={audioCut}
            disabled={streamCopy}
            // Тронули кодек или вес — пресет погас: это уже свои настройки.
            // Подгонку качества под разрешение выключаем: число значит ровно
            // то, что выставлено.
            onChange={(nextVideo, nextAudio) => {
              setVideo({ ...nextVideo, adapt_crf: false } as VideoOptions)
              setAudio(nextAudio)
              setPresetId('')
            }}
          />
        )}

        {isAudio && (
          <div className={streamCopy ? 'pointer-events-none select-none opacity-45' : ''}>
          <AudioCodecSection
            audio={audio}
            // Тронули кодек или битрейт — набор погас: это уже свои настройки.
            onChange={(next) => {
              setAudio(next)
              setPresetId('')
            }}
          />
          </div>
        )}

        {!gif && (
          <TracksSection
            media={isAudio && file?.media ? { ...file.media, subtitleTracks: [] } : file?.media}
            nearby={isAudio ? [] : file?.nearbySubtitles}
            nearbyAudio={isAudio ? [] : file?.nearbyAudio}
            folder={file?.folder}
            isAudio={isAudio}
            streamCopy={streamCopy}
            value={tracksChoice}
            onChange={setTracksChoice}
            container={shownContainer}
          />
        )}

        <Section
          title="Доп настройки"
          id="export.other"
          // Свёрнутый раздел не должен прятать то, о чём легко забыть: удаление
          // оригинала горит красным, остальное включённое — значками.
          summary={
            <MarkIcons
              marks={[
                ...(deleteOriginal ? [{ icon: FileX2, label: 'Оригинал уйдёт в корзину', danger: true }] : []),
                ...(!streamCopy && !isAudio && status?.gpuAvailable && video.use_gpu
                  ? [{ icon: Zap, label: 'Кодировать на GPU' }]
                  : []),
                ...(!streamCopy && !isAudio && file?.media?.hdr && (!hdrToSdr && hdrKeepable)
                  ? [{ icon: Sun, label: 'HDR останется HDR' }]
                  : []),
                ...(!streamCopy && !isAudio && !gif && file?.media?.fullRange && !normalizeRange
                  ? [{ icon: Contrast, label: 'Полный диапазон цвета (PC) останется как есть' }]
                  : []),
                ...(!streamCopy && !gif && hasAnyAudio && audio.loudnorm ? [{ icon: AudioLines, label: 'Выравнивание звука' }] : []),
                ...(!streamCopy && !gif && hasAnyAudio && audio.mono ? [{ icon: Headphones, label: 'Звук в моно' }] : []),
                ...(!streamCopy && !gif && hasMultichannel && !audio.mono && audio.stereo
                  ? [{ icon: Speaker, label: 'Звук в стерео' }]
                  : []),
                ...(intoSubfolder ? [{ icon: FolderInput, label: 'Результат в подпапку' }] : []),
                ...(command !== null ? [{ icon: Terminal, label: 'Консоль FFmpeg' }] : []),
              ]}
            />
          }
        >
          <div className="space-y-1 rounded-xl bg-surface-2 px-3 py-2.5">
            {!isAudio && status?.gpuAvailable && (
              <Toggle
                checked={video.use_gpu}
                disabled={streamCopy}
                onChange={(value) => {
                  setVideo({ ...video, use_gpu: value })
                  savePrefs({ use_gpu: value })
                }}
                label="Кодировать на GPU"
                hint="Высокая скорость, но в теории могут появиться незначительные артефакты. Полезно для больших видео, когда важно время."
              />
            )}
            {!isAudio && file?.media?.hdr && (
              <Toggle
                checked={hdrToSdr || !hdrKeepable}
                onChange={(value) => {
                  setHdrToSdr(value)
                  savePrefs({ hdrToSdr: value })
                }}
                disabled={streamCopy || !hdrKeepable}
                label="Перевести HDR в обычный цвет"
                hint={
                  hdrKeepable
                    ? 'Ролик в HDR. С галочкой цвет переводится в обычный — так файл правильно покажут любой экран и монтажные программы. Без неё останется HDR (10 бит): ярко на HDR-экранах, но обычные покажут его бледным.'
                    : 'H.264 не держит HDR — цвет переводится в обычный всегда. Чтобы оставить HDR, выберите AV1 или H.265.'
                }
              />
            )}
            {!isAudio && !gif && file?.media?.fullRange && (
              <Toggle
                checked={normalizeRange}
                onChange={(value) => {
                  setNormalizeRange(value)
                  savePrefs({ normalizeRange: value })
                }}
                disabled={streamCopy}
                label="Привести цвет к TV (BT.709)"
                hint="У ролика нестандартный полный диапазон цвета (PC) — браузеры и часть плееров показывают его темнее и контрастнее, чем он есть. С галочкой ANVIL переведёт его в стандарт TV (BT.709), чтобы цвета везде были одинаковыми."
              />
            )}
            {!gif && fileHasAudio && (
              <>
            <Toggle
              checked={audio.loudnorm}
              onChange={(value) => {
                setAudio({ ...audio, loudnorm: value })
                savePrefs({ loudnorm: value })
              }}
              disabled={streamCopy || audioCut}
              label="Выравнивание звука"
              hint="У всех источников с этой настройкой будет одинаковый предел громкости."
            />
            <Toggle
              checked={audio.mono}
              onChange={(value) => {
                setAudio({ ...audio, mono: value })
                savePrefs({ mono: value })
              }}
              disabled={streamCopy || audioCut}
              label="Звук в моно"
              hint="Делает звук более плоским, но и понижает вес файла примерно на треть."
            />
            {fileHasMultichannel && (
              <Toggle
                checked={audio.stereo ?? false}
                onChange={(value) => {
                  setAudio({ ...audio, stereo: value })
                  savePrefs({ stereo: value })
                }}
                disabled={streamCopy || audioCut || audio.mono}
                label="Звук в стерео"
                hint="Объёмный звук 5.1 и 7.1 сводится в обычные два канала. Монтажные программы кладут 5.1 несколькими дорожками, а стерео — одной."
              />
            )}
              </>
            )}
            <Toggle
              checked={intoSubfolder}
              onChange={(value) => {
                setIntoSubfolder(value)
                savePrefs({ subfolder: value })
              }}
              label="Результат в подпапку"
              hint="Программа создаст подпапку рядом с оригиналом и сложит файл туда. Имя подпапки задаётся в настройках. Если выключить — результат ляжет в ту же папку, где лежит оригинал."
            />
            <Toggle
              checked={deleteOriginal}
              onChange={(value) => {
                setDeleteOriginal(value)
                savePrefs({ mediaReplace: value })
              }}
              label="Удалить оригинал"
              hint="После успешной обработки исходный файл уйдёт в корзину Windows — оттуда его можно вернуть. Если обработка не удалась, исходник остаётся на месте. По умолчанию выключено."
            />
            <Toggle
              checked={command !== null}
              disabled={!file}
              onChange={(value) => (value ? void loadCommand() : setCommand(null))}
              label="Консоль FFmpeg"
              hint="Для тех, кто знает ffmpeg: показывает готовую команду, её можно поправить и запустить как есть."
            />
          </div>
          {command !== null && (
          <div className="space-y-2">
            <textarea
              className="field h-40 resize-y font-code text-[10.5px] leading-relaxed"
              spellCheck={false}
              value={command}
              onChange={(event) => setCommand(event.target.value)}
            />
            <p className="text-[11px] leading-snug text-ink-faint">
              Команду можно править и запускать как есть — это на случай, когда нужна
              тонкая настройка, которой нет в интерфейсе. Последнее слово в строке —
              путь к результату. Запускается только ffmpeg, ничего другого.
            </p>
            <Button onClick={() => void runRaw()} disabled={busy} className="w-full">
              <Terminal size={14} />
              Запустить эту команду
            </Button>
          </div>
        )}
        </Section>

        </>
        )}
      </div>

      {/* Нижняя панель действий — у настроек: у инструментов кнопки свои. */}
      {!tools && (
      <div className="space-y-2 border-t border-line-soft bg-surface px-4 py-3">
        {/* Без перекодирования ролик режется только по опорным кадрам: начало
            уходит к ближайшему раньше — у скачанного с YouTube это бывает и
            пять секунд лишнего. Замер: просили 5 с, вышло 6. */}
        {cutting && streamCopy && !gif && trim.in !== null && trim.in > 0.05 && (
          <p className="text-[11px] leading-snug text-warn">
            «Без перекодирования» режет по опорным кадрам: начало может прихватить пару
            секунд раньше метки. Нужно точно — возьмите другой пресет.
          </p>
        )}

        <Button
          tone="primary"
          onClick={() => void run()}
          disabled={busy || !hasTarget}
          title={!hasTarget ? 'Выберите файл в списке слева' : undefined}
          className="w-full py-2.5"
        >
          <Play size={15} />
          {!single
            ? `Обработать ${batch.length} ${plural(batch.length, ['файл', 'файла', 'файлов'])}`
            : gif
              ? toWebp
                ? 'Сжать в WebP'
                : 'Перевести в видео'
              : streamCopy && cutting
                ? 'Обрезать'
                : 'Обработать'}
        </Button>

        {others.length > 0 && (
          <p className="text-center text-[11px] leading-snug text-ink-faint">
            К отмеченным файлам применится тот же пресет{file ? ', но без обрезки — метки стоят только на открытом файле' : ''}.
            {file && !openChecked && ' Открытый файл не отмечен, его программа не тронет.'}
          </p>
        )}
      </div>
      )}
    </div>
    </QuietHints>
  )
}

/**
 * Видеокодеки ручных настроек — те же, что в монтаже. У каждого своя шкала
 * качества и битрейта (`qualityScale`, `bitrateMarks`).
 */
const VIDEO_CODECS = [
  {
    value: 'av1_svt', label: 'AV1',
    title: 'Лучшее качество при меньшем весе. Кодируется дольше H.264 и H.265, совсем старые телефоны и телевизоры могут его не открыть',
  },
  {
    value: 'h265', label: 'H.265',
    title: 'Файл примерно в полтора раза легче, чем у H.264 с той же картинкой, а кодируется быстрее AV1. Телефоны и телевизоры играют его хорошо, а браузерам и Windows иногда нужно расширение',
  },
  {
    value: 'h264', label: 'H.264',
    title: 'Самый совместимый: открывается на любом устройстве и в любой программе, в том числе в монтажных. Кодируется быстро, но файл тяжелее, чем у AV1 и H.265',
  },
]

/** Что можно положить в WebM. */
const webmVideo = (codec: string) => codec.startsWith('av1')

/**
 * Ручные настройки видео и звука — как в монтаже, одним разделом: свернул —
 * исчезло всё разом. Ничего не трогали — работает пресет.
 */
function ManualSection({
  video,
  audio,
  frame,
  hasAudio = true,
  audioDisabled = false,
  disabled = false,
  onChange,
}: {
  video: VideoOptions
  audio: AudioOptions
  frame: Frame
  hasAudio?: boolean
  audioDisabled?: boolean
  disabled?: boolean
  onChange: (video: VideoOptions, audio: AudioOptions) => void
}) {
  const known = VIDEO_CODECS.find((item) => item.value === video.codec)
  // Пресет мог выбрать кодек, которого в списке нет, — показываем ближайший.
  const codec = known?.value ?? (video.codec.startsWith('av1') ? 'av1_svt' : 'h264')
  const byBitrate = (video.bitrate_kbps ?? 0) > 0
  const scale = qualityScale(codec)
  // Ползунок качества перевёрнут: вправо — лучше, а у кодека меньше — лучше.
  const flip = (crf: number) => scale.best + scale.worst - crf
  const range = bitrateRange(codec, frame)
  const sound = SOUND_CODECS.find((item) => item.value === audio.codec) ?? SOUND_CODECS[0]
  const setVideo = (patch: Partial<VideoOptions>) => onChange({ ...video, ...patch }, audio)
  const setAudio = (patch: Partial<AudioOptions>) => onChange(video, { ...audio, ...patch })

  /** Смена кодека: качество встаёт на ту же подпись, а введённый битрейт не сбрасывается. */
  const pickCodec = (next: string) => {
    if (next === codec) return
    const level = scale.marks.findIndex((mark) => mark.crf === video.crf)
    const crf = qualityScale(next).marks[level >= 0 ? level : 1].crf
    setVideo({
      codec: next,
      crf,
    })
  }

  const modeButton = (
    <button
      type="button"
      onClick={() =>
        byBitrate ? setVideo({ bitrate_kbps: 0 }) : setVideo({ bitrate_kbps: bitrateNormal(codec, frame) })
      }
      title={
        byBitrate
          ? 'Вес задан битрейтом: на каждую секунду видео уходит примерно одинаково данных, и вес файла известен заранее. На быстрых и зернистых сценах картинка может стать хуже. Нажмите — задавать качеством'
          : 'Вес задан качеством: картинка везде одинаково хорошая, а данных на сложные сцены уходит больше, поэтому вес заранее неизвестен. Нажмите — задавать битрейтом'
      }
      className="inline-flex items-center gap-1 rounded-md border border-line-soft px-1.5 py-0.5 text-[11.5px] text-ink-dim transition-colors hover:border-line hover:text-ink"
    >
      {byBitrate ? 'Битрейт' : 'Качество'}
      <ArrowLeftRight size={11} className="text-ink-faint" />
    </button>
  )

  // Подписи с кодеками у заголовка нет: с пресетом они видны на самом
  // пресете, а настраивая вручную, раздел и так держат открытым.
  return (
    <Section title="Ручные настройки" id="export.manual" defaultFolded>
      <div className={`space-y-2.5 ${disabled ? 'pointer-events-none select-none opacity-45' : ''}`}>
        <div className="space-y-2.5 rounded-xl bg-surface-2 px-3 py-2.5">
          <span className="label">Видео</span>
          <Segmented
            columns={3}
            value={codec}
            options={VIDEO_CODECS.map((item) => ({
              ...item,
              // В WebM кладётся только AV1 — с остальными файл соберётся в MP4.
              title: item.title + (webmVideo(item.value) ? '' : '. В WebM не кладётся — файл соберётся в MP4'),
            }))}
            onChange={pickCodec}
          />
          {byBitrate ? (
            <SliderNumber
              stacked
              label={modeButton}
              unit="кбит/с"
              value={video.bitrate_kbps ?? 0}
              min={range.min}
              max={range.max}
              step={range.step}
              reset={bitrateNormal(codec, frame)}
              marks={bitrateMarks(codec, frame)}
              entryLimits={[1, 200000]}
              onChange={(bitrate) => setVideo({ bitrate_kbps: Math.max(1, Math.round(bitrate)) })}
            />
          ) : (
            <SliderNumber
              stacked
              label={modeButton}
              unit="crf"
              shown={{ to: flip, from: flip }}
              entryLimits={[flip(codec === 'av1_svt' ? 63 : 51), flip(0)]}
              value={flip(video.crf)}
              min={scale.best}
              max={scale.worst}
              reset={flip(scale.marks[1].crf)}
              marks={scale.marks.map((mark) => ({ value: flip(mark.crf), label: mark.label, hint: mark.hint }))}
              onChange={(position) => setVideo({ crf: Math.round(flip(position)) })}
            />
          )}
        </div>

        {hasAudio && (
          <div className={`space-y-2.5 rounded-xl bg-surface-2 px-3 py-2.5 ${audioDisabled ? 'pointer-events-none select-none opacity-45' : ''}`}>
            <span className="label">Звук</span>
            <Segmented
              fit
              columns={5}
              value={sound.value}
              options={SOUND_CODECS.map((item) => ({ value: item.value, label: item.label, title: item.title }))}
              onChange={(value) => {
                const next = SOUND_CODECS.find((item) => item.value === value)!
                setAudio({ codec: value, ...(next.normal ? { bitrate_kbps: next.normal } : {}) })
              }}
            />
            {sound.max > 0 && (
              <SliderNumber
                stacked
                label="Битрейт звука"
                unit="кбит/с"
                value={audio.bitrate_kbps}
                min={sound.min}
                max={sound.max}
                step={8}
                reset={sound.normal}
                marks={sound.marks}
                entryLimits={[1, sound.entryMax]}
                onChange={(bitrate_kbps) => setAudio({ bitrate_kbps: Math.max(1, Math.round(bitrate_kbps)) })}
              />
            )}
          </div>
        )}
      </div>
    </Section>
  )
}

/** Кодек и битрейт звука — под готовыми наборами. */
function AudioCodecSection({
  audio,
  onChange,
}: {
  audio: AudioOptions
  onChange: (audio: AudioOptions) => void
}) {
  const current = AUDIO_CODECS.find((item) => item.value === audio.codec) ?? AUDIO_CODECS[0]
  return (
    <Section
      title="Ручные настройки"
      id="export.audioCodec"
      summary={current.max ? `${current.label} · ${audio.bitrate_kbps} кбит/с` : current.label}
    >
      <div className="space-y-2.5 rounded-xl bg-surface-2 px-3 py-2.5">
        <Segmented
          fit
          columns={4}
          value={current.value}
          options={AUDIO_CODECS.map((item) => ({ value: item.value, label: item.label, title: item.title }))}
          onChange={(value) => {
            const next = AUDIO_CODECS.find((item) => item.value === value)!
            onChange({ ...audio, codec: value, bitrate_kbps: next.normal || audio.bitrate_kbps })
          }}
        />
        {current.max > 0 && (
          <SliderNumber
            stacked
            label="Битрейт"
            unit="кбит/с"
            value={audio.bitrate_kbps}
            min={current.min}
            max={current.max}
            step={8}
            reset={current.normal}
            marks={current.marks}
            entryLimits={[1, current.entryMax]}
            onChange={(value) => onChange({ ...audio, bitrate_kbps: Math.max(1, Math.round(value)) })}
          />
        )}
      </div>
    </Section>
  )
}
