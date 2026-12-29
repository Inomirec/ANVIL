import { useEffect, useMemo, useRef, useState } from 'react'
import { Eye, FileX2, FolderInput, Play, Terminal } from 'lucide-react'
import { api, fileStamp, mediaUrl } from '../lib/api'
import { parentDir, plural } from '../lib/format'
import { imageEffort, loadPrefs, savePrefs, SPEED_LABELS } from '../lib/prefs'
import { outputSuffix } from '../lib/suffix'
import { Choice, SPEED_HINTS } from './ComposeRender'
import { SliderNumber } from './ComposeTextPanel'
import { buildRasterBands, globalZ, hasVisiblePixels, layerIndexMap, layersOf } from '../lib/imageCanvas'
import type { FileInfo, ImageOptions, ImagePreview, Preset } from '../lib/types'
import { useStore } from '../store'
import type { ImageEdit } from './ImageEditorTop'
import { ImageLayersSection } from './ImageLayers'
import { Button, MarkIcons, Modal, QuietHints, Section, Segmented, Toggle } from './ui'
import {
  addCustomPreset,
  deleteCustomPreset,
  imagePresetTech,
  MAX_CUSTOM_PRESETS,
  resetPresetOverride,
  savePresetOverride,
  updateCustomPreset,
  useScopePresets,
} from '../lib/customPresets'
import { AddPresetButton, PresetCard } from './PresetCard'

const DEFAULT_IMAGE: ImageOptions = {
  format: 'avif',
  quality: 90,
  max_dimension: 0,
  effort: 4,
  boxes: [],
  box_color: 'black',
  crop: null,
}

type Format = 'avif' | 'jpg' | 'webp' | 'png' | 'ico'

const FORMATS: { value: Format; label: string; title: string }[] = [
  { value: 'avif', label: 'AVIF', title: 'Жмёт лучше всех, держит прозрачность' },
  { value: 'jpg', label: 'JPEG', title: 'Открывается везде, прозрачность не держит' },
  { value: 'webp', label: 'WebP', title: 'Середина: жмёт хорошо, поддержки больше' },
  { value: 'png', label: 'PNG', title: 'Без потерь, держит прозрачность' },
  {
    value: 'ico',
    label: 'ICO',
    title: 'Значок для программ и ярлыков Windows: квадрат не больше 256 точек, прозрачность держит',
  },
]

/** Предел по длинной стороне. Маленькие картинки не растягиваются. */
const SIZES = [
  // На кнопке — коротко: в строку с «Скоростью» полное имя не влезает.
  { value: '0', label: 'Оригинальный файл', short: 'Оригинал', title: 'Размер не меняется' },
  { value: '2560', label: 'до 2560 px' },
  { value: '1920', label: 'до 1920 px' },
  { value: '1600', label: 'до 1600 px' },
  { value: '1280', label: 'до 1280 px' },
  { value: '1024', label: 'до 1024 px' },
  { value: '854', label: 'до 854 px', title: 'Как кадр 480p' },
  { value: '640', label: 'до 640 px', title: 'Как кадр 360p' },
  { value: '480', label: 'до 480 px' },
  { value: '256', label: 'до 256 px', title: 'Размер значка' },
  { value: '128', label: 'до 128 px' },
  { value: '64', label: 'до 64 px' },
]

/**
 * Размеры значка. Больше 256 точек ICO не бывает, поэтому крупные размеры
 * для него бессмысленны; зато нужны мелкие — 48, 32 и 16, как у значков
 * Windows. Значок квадратный, поэтому размер — одной стороной.
 */
const ICO_SIZES = [
  { value: '256', label: '256 × 256', title: 'Крупный значок: рабочий стол, большие значки в папке' },
  { value: '128', label: '128 × 128' },
  { value: '64', label: '64 × 64' },
  { value: '48', label: '48 × 48', title: 'Обычные значки в папке' },
  { value: '32', label: '32 × 32', title: 'Список файлов, меню «Пуск»' },
  { value: '16', label: '16 × 16', title: 'Заголовок окна, мелкие значки' },
]

/** Размер, который подходит формату: у значка — не больше 256 и из его списка. */
function sizeFor(format: string, size: number): number {
  if (format === 'ico') {
    return ICO_SIZES.some((item) => Number(item.value) === size) ? size : 256
  }
  return SIZES.some((item) => Number(item.value) === size) ? size : 0
}

/** Слева ползунок не уходит в нечитаемое месиво, справа — в бессмысленный вес. */
const MIN_QUALITY = 20
const MAX_QUALITY = 100

/** Скорость с подсказками — те же, что у видео. */
const SPEED_OPTIONS = SPEED_LABELS.map((label, index) => ({
  value: String(index),
  label,
  title: SPEED_HINTS[index],
}))

/** Настройки, от которых зависит результат: остальные превью не пересчитывают. */
function encodeKey(options: ImageOptions) {
  return [options.format, options.quality, options.max_dimension, options.effort].join('|')
}

/**
 * Панель сжатия изображения.
 *
 * Две кнопки сверху — не отдельная ветка, а именованные положения тех же
 * ручных настроек: выбрали пресет — ползунки встали на его значения, тронули
 * ползунок — подсветка пресета погасла. Рассинхронизации быть не может.
 */
export function ImagePanel({
  file,
  edit,
  activeLayerId,
  onActiveLayerChange,
  onEditChange,
  commit,
  onPreview,
  onPreviewLoading,
  onFormatChange,
}: {
  file: FileInfo
  edit: ImageEdit
  activeLayerId: string
  onActiveLayerChange: (layerId: string) => void
  onEditChange: (edit: ImageEdit) => void
  commit: () => void
  /** Готовое превью уходит наверх: показывает его холст, а не эта панель. */
  onPreview: (preview: ImagePreview | null) => void
  onPreviewLoading?: (loading: boolean) => void
  onFormatChange?: (format: string) => void
}) {
  const presets = useStore((state) => state.presets)
  const checked = useStore((state) => state.checked)
  const files = useStore((state) => state.files)
  const toast = useStore((state) => state.toast)
  const revealQueue = useStore((state) => state.revealQueue)

  const scopeStore = useScopePresets<Partial<ImageOptions>>('image')
  const stockImagePresets: Preset[] = useMemo(() => presets.image ?? [], [presets])
  const imagePresets: (Preset & { _custom?: boolean; _modified?: boolean; _stock?: Preset })[] = useMemo(() => {
    const mergedStock = stockImagePresets.map((stock) => {
      const ov = scopeStore.overrides[stock.id]
      if (!ov) {
        return {
          ...stock,
          tech: imagePresetTech(stock.options.image ?? {}),
          _stock: stock,
        }
      }
      const mergedImg = { ...(stock.options.image ?? {}), ...(ov.data ?? {}) }
      return {
        ...stock,
        label: ov.label ?? stock.label,
        tech: imagePresetTech(mergedImg),
        options: { ...stock.options, image: mergedImg },
        _modified: true,
        _stock: stock,
      }
    })
    const customList = scopeStore.custom.map((item) => ({
      id: item.id,
      kind: 'image' as const,
      label: item.label,
      hint: 'Пользовательский шаблон. Двойной клик по названию — переименовать.',
      tech: imagePresetTech(item.data ?? {}),
      accent: '',
      options: { image: item.data },
      _custom: true,
    }))
    return [...mergedStock, ...customList]
  }, [stockImagePresets, scopeStore])
  const [pickedPresetId, setPickedPresetId] = useState<string | null>(null)
  // Панель пересоздаётся при смене файла, поэтому выбор человека держим
  // в общем хранилище — иначе всё сбрасывалось бы на каждой картинке.
  const [options, setOptions] = useState<ImageOptions>(() => {
    const prefs = loadPrefs()
    const saved = { ...DEFAULT_IMAGE, ...prefs.image } as ImageOptions
    // Раньше по умолчанию стояло «до 1600 px», и оно запомнилось у всех, кто
    // ни разу не трогал размер. Теперь умолчание — «как есть»; переводим один
    // раз, дальше выбор человека снова запоминается как обычно.
    if (!prefs.imageSizeAsIs) {
      savePrefs({ imageSizeAsIs: true })
      if (saved.max_dimension === 1600) saved.max_dimension = 0
    }
    // «Рекомендуемое сжатие» было качеством 94, теперь 90. Запомненные 94 —
    // это прежний пресет, а не выбор человека: переводим один раз.
    if (!prefs.imageQuality90) {
      savePrefs({ imageQuality90: true })
      if (saved.format === 'avif' && saved.quality === 94) saved.quality = 90
    }
    return saved
  })
  // Удаление исходника — не настройка сжатия, а решение про файл, поэтому
  // живёт отдельно от options и уходит в запрос, а не в параметры кодека.
  const [deleteOriginal, setDeleteOriginal] = useState(() => loadPrefs().imageReplace ?? false)
  // Своя приписка из настроек важнее приписки формата.
  const fixedSuffix = useStore((state) => state.settings?.export.file_suffix ?? '')
  // Скорость (усилие) кодировщика: 2 — обычная.
  const [speed, setSpeed] = useState(() => loadPrefs().imageSpeed ?? 2)
  // Размер, что стоял до значка: ушли с ICO — он и вернётся, а не 256.
  const sizeBeforeIco = useRef<number | null>(null)
  const [intoSubfolder, setIntoSubfolder] = useState(
    () => loadPrefs().subfolder ?? localStorage.getItem('sgh.outputSubfolder') !== 'off',
  )
  const [busy, setBusy] = useState(false)
  const [command, setCommand] = useState<string | null>(null)
  // Движущуюся картинку умеет сохранить только WebP: в AVIF и JPEG влезает
  // один кадр, и от анимации остался бы стоп-кадр. Формат за человека не
  // меняем — спрашиваем перед самой обработкой.
  const animated = Boolean(file.media?.animated)
  const [askSwitch, setAskSwitch] = useState(false)
  // Превью такой картинки в неподходящем формате не считается: задача на
  // сервере честно откажется, и в панели была бы красная строка вместо
  // объяснения, которое и так стоит рядом с форматами.
  const movingUnsupported = animated && options.format !== 'webp'
  const [showPreview, setShowPreview] = useState(() => loadPrefs().imagePreview ?? true)
  const [preview, setPreview] = useState<ImagePreview | null>(null)

  // Пресет проверяется по совпадению настроек; если совпадают несколько
  // (например, только что созданный свой шаблон), отдаём приоритет выбранному.
  const matchesPreset = (preset: Preset) => {
    const values = preset.options.image
    if (!values || values.format !== options.format) return false
    const losslessFmt = values.format === 'png' || values.format === 'ico'
    const qualityOk = losslessFmt || values.quality === options.quality
    const sizeOk = (values.max_dimension ?? 0) === options.max_dimension
    return qualityOk && sizeOk
  }
  const activePreset =
    (pickedPresetId ? imagePresets.find((p) => p.id === pickedPresetId && matchesPreset(p)) : undefined) ??
    imagePresets.find(matchesPreset)

  function currentImageSnapshot(): Partial<ImageOptions> {
    return {
      format: options.format,
      quality: options.quality,
      max_dimension: options.max_dimension,
    }
  }

  function applyImagePreset(preset: Preset) {
    setPickedPresetId(preset.id)
    setOptions((current) => {
      const nextFmt = (preset.options.image?.format ?? current.format) as Format
      let size = preset.options.image?.max_dimension ?? current.max_dimension
      if (nextFmt === 'ico' && current.format !== 'ico') sizeBeforeIco.current = current.max_dimension
      if (nextFmt !== 'ico' && current.format === 'ico' && preset.options.image?.max_dimension === undefined) {
        size = sizeBeforeIco.current ?? 0
      }
      return {
        ...current,
        ...preset.options.image,
        max_dimension: sizeFor(nextFmt, size),
      }
    })
  }

  function updateImageTemplate(preset: Preset & { _custom?: boolean }) {
    const data = currentImageSnapshot()
    if (preset._custom) {
      updateCustomPreset('image', preset.id, { data })
    } else {
      savePresetOverride('image', preset.id, { data })
    }
    setPickedPresetId(preset.id)
    toast(`Шаблон «${preset.label}» обновлён`, 'ok')
  }

  function resetImageTemplate(preset: Preset & { _stock?: Preset }) {
    resetPresetOverride('image', preset.id)
    if (activePreset?.id === preset.id && preset._stock) {
      applyImagePreset(preset._stock)
    }
    toast(`Шаблон «${preset._stock?.label ?? preset.label}» сброшен`, 'ok')
  }

  function renameImageTemplate(preset: Preset & { _custom?: boolean }, nextLabel: string) {
    if (preset._custom) {
      updateCustomPreset('image', preset.id, { label: nextLabel })
    } else {
      savePresetOverride('image', preset.id, { label: nextLabel })
    }
  }

  function createCustomImageTemplate() {
    const created = addCustomPreset('image', currentImageSnapshot())
    if (!created) return
    setPickedPresetId(created.id)
    toast(`Создан шаблон «${created.label}»`, 'ok')
  }

  function removeCustomImageTemplate(preset: Preset) {
    deleteCustomPreset('image', preset.id)
    if (pickedPresetId === preset.id) setPickedPresetId(null)
  }

  // Настройки сжатия храним, а правки кадра — нет: они про конкретную картинку.
  useEffect(() => {
    savePrefs({
      image: {
        format: options.format,
        quality: options.quality,
        max_dimension: options.max_dimension,
      },
    })
  }, [options.format, options.quality, options.max_dimension])

  useEffect(() => {
    savePrefs({ imagePreview: showPreview })
  }, [showPreview])

  useEffect(() => {
    onFormatChange?.(options.format)
  }, [options.format, onFormatChange])

  const baseImgRef = useRef<HTMLImageElement | null>(null)
  const [baseReady, setBaseReady] = useState(0)
  useEffect(() => {
    baseImgRef.current = null
    const img = new Image()
    img.onload = () => {
      baseImgRef.current = img
      setBaseReady((n) => n + 1)
    }
    img.src = mediaUrl(file.path, fileStamp(file))
    return () => {
      img.onload = null
    }
  }, [file.path])

  const editLayers = layersOf(edit)
  const hasLayerRasterEdits =
    editLayers.some((layer) => (layer.rasterOps?.length ?? 0) > 0) || editLayers[0]?.kind !== 'base'
  const hasEdits =
    Boolean(edit.crop) ||
    edit.boxes.length > 0 ||
    edit.strokes.length > 0 ||
    (edit.texts ?? []).some((mark) => mark.text.trim()) ||
    hasLayerRasterEdits ||
    Boolean(edit.rotate) ||
    Boolean(edit.flipH)

  const editPayload = useMemo(() => {
    const w = file.media?.width ?? 0
    const h = file.media?.height ?? 0
    const layerMap = layerIndexMap(edit)
    const { replaceBase, bands } = buildRasterBands(edit, baseImgRef.current, w, h, '#000000', {
      onPatchLoad: () => setBaseReady((n) => n + 1),
    })
    const raster_layers = bands
      .filter((band) => hasVisiblePixels(band.canvas))
      .map((band) => ({
        png: band.canvas.toDataURL('image/png'),
        z: band.z,
      }))
    return {
      crop: edit.crop,
      boxes: edit.boxes.map((box, index) => ({
        ...box,
        z: globalZ(layerMap.get(box.layerId ?? 'base') ?? 0, box.z ?? index + 1),
      })),
      texts: (edit.texts ?? [])
        .map((mark, index) => ({
          ...mark,
          z: globalZ(layerMap.get(mark.layerId ?? 'base') ?? 0, mark.z ?? index + 1),
        }))
        .filter((mark) => mark.text.trim()),
      paint_png: null,
      paint_z: 0,
      replace_base: replaceBase,
      raster_layers,
      rotate: edit.rotate ?? 0,
      flip_h: edit.flipH ?? false,
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [edit, file.media?.width, file.media?.height, baseReady])

  // Просчёт живёт с задержкой: человек возит ползунок быстрее, чем кодировщик
  // успевает, и без паузы мы бы запускали ffmpeg на каждый пиксель хода.
  // Предыдущий запрос всегда прерывается через AbortController, чтобы тяжёлые
  // AVIF-превью не копились очередью и не тормозили запуск обработки.
  const requestId = useRef(0)
  const previewAbortRef = useRef<AbortController | null>(null)
  const cancelPreview = () => {
    previewAbortRef.current?.abort()
    previewAbortRef.current = null
    onPreviewLoading?.(false)
  }
  useEffect(() => {
    if (!showPreview || movingUnsupported) {
      cancelPreview()
      setPreview(null)
      onPreview(null)
      return
    }

    const mine = ++requestId.current
    previewAbortRef.current?.abort()
    previewAbortRef.current = null
    onPreviewLoading?.(true)
    const timer = setTimeout(() => {
      const controller = new AbortController()
      previewAbortRef.current = controller
      api
        .imagePreview(
          { source: file.path, image: { ...options, effort: imageEffort(speed), ...editPayload } },
          controller.signal,
        )
        .then((result) => {
          if (mine !== requestId.current) return
          previewAbortRef.current = null
          onPreviewLoading?.(false)
          setPreview(result)
          onPreview(result)
        })
        .catch((error: Error) => {
          if (controller.signal.aborted || error.name === 'AbortError') return
          if (mine !== requestId.current) return
          previewAbortRef.current = null
          onPreviewLoading?.(false)
          setPreview(null)
          onPreview(null)
          toast(error.message, 'error')
        })
    }, 350)

    return () => {
      clearTimeout(timer)
      previewAbortRef.current?.abort()
      previewAbortRef.current = null
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file.path, encodeKey(options), speed, editPayload, showPreview])

  useEffect(() => {
    setAskSwitch(false)
    setPreview(null)
    onPreview(null)
    onPreviewLoading?.(false)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file.path])

  // Панель живёт до конца выбора файла — прибираем превью за собой.
  useEffect(
    () => () => {
      previewAbortRef.current?.abort()
      previewAbortRef.current = null
      onPreviewLoading?.(false)
      onPreview(null)
    },
    [onPreview, onPreviewLoading],
  )

  const buildRequest = (source: string, withEdits: boolean, switchFormats: boolean) => ({
    source,
    kind: 'image' as const,
    image: {
      ...options,
      effort: imageEffort(speed),
      // Правки нарисованы для конкретной картинки — в пакет их не тащим.
      crop: withEdits ? editPayload.crop : null,
      boxes: withEdits ? editPayload.boxes : [],
      texts: withEdits ? editPayload.texts : [],
      paint_png: withEdits ? editPayload.paint_png : null,
      paint_z: withEdits ? editPayload.paint_z : 0,
      replace_base: withEdits ? editPayload.replace_base : false,
      raster_layers: withEdits ? editPayload.raster_layers : [],
      rotate: withEdits ? editPayload.rotate : 0,
      flip_h: withEdits ? editPayload.flip_h : false,
    },
    // Без подпапки результат ложится прямо туда, где лежал оригинал.
    output_dir: intoSubfolder ? null : parentDir(source),
    suffix: outputSuffix(activePreset?.id, fixedSuffix),
    preset_label: activePreset?.label,
    replace_original: deleteOriginal,
    allow_format_switch: switchFormats,
  })

  // Отмеченные в медиатеке картинки обрабатываются той же кнопкой.
  const others = checked.filter(
    (path) =>
      path !== file.path &&
      (files.find((item) => item.path === path)?.kind ?? '') === 'image',
  )
  // Снятая галочка означает «эту картинку не трогать» — даже если она открыта.
  const openChecked = checked.includes(file.path)
  const batch = openChecked ? [file.path, ...others] : others
  // Ничего не отмечено — кнопка сжимает открытую картинку.
  const single = batch.length === 0

  // Сколько отмеченных картинок движется — считается перед самой обработкой.
  // По одному расширению судить нельзя: так любой WebP сходил за движущийся,
  // и вопрос о движении всплывал на пачке обычных картинок. Сервер читает
  // заголовки файлов — несколько байт на файл, — и отвечает точно.
  const [movingCount, setMovingCount] = useState(0)
  const MAY_MOVE = ['.gif', '.webp', '.png', '.apng']

  async function start() {
    // Обрываем фоновый расчёт превью, чтобы он не отбирал процессор и
    // подключения у настоящей задачи сжатия.
    cancelPreview()
    if (options.format === 'webp') return run()
    if (single) {
      if (!movingUnsupported) return run()
      setMovingCount(1)
      setAskSwitch(true)
      return
    }
    const candidates = batch.filter((path) =>
      MAY_MOVE.some((ext) => path.toLowerCase().endsWith(ext)),
    )
    if (candidates.length) {
      setBusy(true)
      const found = await api
        .movingImages(candidates)
        .then((answer) => answer.moving.length)
        // Спросить не вышло — пусть решает сервер: он сам откажется от
        // движущихся и напишет в очереди, какие именно.
        .catch(() => 0)
      setBusy(false)
      if (found > 0) {
        setMovingCount(found)
        setAskSwitch(true)
        return
      }
    }
    await run()
  }

  async function run(switchFormats = false) {
    setBusy(true)
    try {
      if (single) {
        await api.export(buildRequest(file.path, true, switchFormats))
      } else {
        // Правки кадра нарисованы для открытой картинки, к остальным их не тащим.
        const items = batch.map((path) =>
          buildRequest(path, path === file.path, switchFormats),
        )
        const result = await api.exportBatch(items)
        if (result.errors.length) toast(result.errors[0].error, 'error')
        toast(
          `Обрабатываю ${result.jobs.length} ${plural(result.jobs.length, ['картинку', 'картинки', 'картинок'])}`,
          'ok',
        )
        // Отправленные файлы из отметок убираем: иначе следующая пачка
        // прихватила бы их снова. Отметки других типов остаются.
        const sent = new Set(batch)
        const store = useStore.getState()
        store.setChecked(store.checked.filter((path) => !sent.has(path)))
      }
      revealQueue()
    } catch (error) {
      toast((error as Error).message, 'error')
    } finally {
      setBusy(false)
    }
  }


  // Своя команда ffmpeg: пока поле открыто, оно пересобирается под настройки.
  // Сломали строку — тронули настройку, и появилась рабочая.
  async function loadCommand() {
    try {
      const preview = await api.exportPreview(buildRequest(file.path, true, false))
      setCommand(preview.command ?? '')
    } catch (error) {
      toast((error as Error).message, 'error')
    }
  }
  useEffect(() => {
    if (command === null) return
    let cancelled = false
    api
      .exportPreview(buildRequest(file.path, true, false))
      .then((preview) => !cancelled && setCommand(preview.command ?? ''))
      .catch(() => undefined)
    return () => {
      cancelled = true
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [file.path, encodeKey(options), speed, editPayload, intoSubfolder])

  async function runRaw() {
    if (!command?.trim()) return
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

  // Нарисованное поверх команда не видит: программа кладёт его отдельным
  // проходом до неё.
  const drawn =
    edit.boxes.length > 0 || edit.strokes.length > 0 || (edit.texts ?? []).some((mark) => mark.text.trim())
  // У значка и PNG качества нет: они без потерь.
  const lossless = options.format === 'ico' || options.format === 'png'

  const formatLabel = FORMATS.find((item) => item.value === options.format)?.label ?? options.format
  const sizes = options.format === 'ico' ? ICO_SIZES : SIZES
  const sizeLabel = sizes.find((item) => item.value === String(options.max_dimension))?.label

  return (
    <QuietHints>
    <div className="flex h-full flex-col">
      <div className="min-h-0 flex-1 space-y-6 overflow-y-auto px-4 py-4">
        <Section
          title="Шаблоны"
          id="image.presets"
          summary={activePreset?.label ?? 'свои настройки'}
        >
          <div className="grid gap-1.5">
            {imagePresets.map((preset) => (
              <PresetCard
                key={preset.id}
                label={preset.label}
                tech={preset.tech}
                hint={preset.hint}
                active={activePreset?.id === preset.id}
                isCustom={Boolean(preset._custom)}
                isModified={Boolean(preset._modified)}
                onSelect={() => applyImagePreset(preset)}
                onUpdate={() => updateImageTemplate(preset)}
                onReset={!preset._custom ? () => resetImageTemplate(preset) : undefined}
                onDelete={preset._custom ? () => removeCustomImageTemplate(preset) : undefined}
                onRename={(nextLabel) => renameImageTemplate(preset, nextLabel)}
              />
            ))}
            {scopeStore.custom.length < MAX_CUSTOM_PRESETS && (
              <AddPresetButton
                onClick={createCustomImageTemplate}
                hint={`Создать свой шаблон из текущих «Ручных настроек» (доступно ещё ${
                  MAX_CUSTOM_PRESETS - scopeStore.custom.length
                } из ${MAX_CUSTOM_PRESETS})`}
              />
            )}
          </div>
        </Section>

        <Section
          title="Ручные настройки"
          id="image.manual"
        >
          <div className="space-y-2.5 rounded-xl bg-surface-2 px-3 py-2.5">
            <Segmented<Format>
              value={options.format as Format}
              onChange={(value) => {
                let size = options.max_dimension
                if (value === 'ico' && options.format !== 'ico') sizeBeforeIco.current = size
                if (value !== 'ico' && options.format === 'ico') size = sizeBeforeIco.current ?? 0
                setOptions({ ...options, format: value, max_dimension: sizeFor(value, size) })
              }}
              options={FORMATS}
            />
            {animated && (
              <p className="rounded-lg bg-surface-3/60 px-2.5 py-2 text-[11px] leading-snug text-ink-dim">
                Это движущаяся картинка. Сохранить движение умеет только WebP — в
                остальных форматах остался бы один кадр.
              </p>
            )}

            {!lossless && (
              <SliderNumber
                stacked
                label="Качество"
                unit=""
                value={options.quality}
                min={MIN_QUALITY}
                max={MAX_QUALITY}
                step={1}
                reset={DEFAULT_IMAGE.quality}
                entryLimits={[1, 100]}
                marks={[
                  { value: 40, label: 'L', hint: 'Low — сильное сжатие: минимальный вес, заметны артефакты' },
                  { value: 70, label: 'M', hint: 'Medium — баланс качества и веса' },
                  { value: 90, label: 'H', hint: 'High — высокое качество, разница на глаз почти не видна' },
                ]}
                onChange={(quality) =>
                  setOptions({ ...options, quality: Math.max(1, Math.min(100, Math.round(quality))) })
                }
              />
            )}

            {/* Размер и скорость — одной строкой, как скорость и контейнер у
                видео. У JPEG, PNG и значка скорости нет. */}
            <div className="flex gap-2">
              <Choice
                label="Размер"
                hint={
                  options.format === 'ico'
                    ? 'Сторона значка. Больше 256 точек значок не бывает'
                    : 'Предел по длинной стороне. Уменьшает только слишком большие картинки, маленькие не растягивает'
                }
                value={String(options.format === 'ico' ? sizeFor('ico', options.max_dimension) : options.max_dimension)}
                options={sizes}
                onChange={(value) => setOptions({ ...options, max_dimension: Number(value) })}
              />
              {(options.format === 'avif' || options.format === 'webp') && (
                <Choice
                  label="Скорость"
                  hint="Сколько кодировщик старается. Медленнее — дольше ждать, но при том же качестве файл чуть легче"
                  value={String(speed)}
                  options={SPEED_OPTIONS}
                  onChange={(value) => {
                    setSpeed(Number(value))
                    savePrefs({ imageSpeed: Number(value) })
                  }}
                />
              )}
            </div>
          </div>
        </Section>

        {/* Вес результата виден на самой картинке — на кнопке «После» над ней,
            поэтому отдельного окошка «было → стало» здесь нет. Остаётся только
            ошибка просчёта: её больше показать негде. */}
        <Section
          title="Доп настройки"
          id="image.result"
          summary={
            <MarkIcons
              marks={[
                ...(deleteOriginal ? [{ icon: FileX2, label: 'Оригинал уйдёт в корзину', danger: true }] : []),
                ...(showPreview ? [{ icon: Eye, label: 'Показывать превью' }] : []),
                ...(intoSubfolder ? [{ icon: FolderInput, label: 'Результат — в подпапку' }] : []),
                ...(command !== null ? [{ icon: Terminal, label: 'Своя команда ffmpeg' }] : []),
              ]}
            />
          }
        >
          <Toggle
            checked={showPreview}
            onChange={setShowPreview}
            label="Показывать превью"
            hint="Каждое движение ползунка пересчитывает картинку по-настоящему. На слабой машине это заметно — тогда выключите."
          />
          <Toggle
            checked={intoSubfolder}
            onChange={(value) => {
              setIntoSubfolder(value)
              savePrefs({ subfolder: value })
            }}
            label="Положить результат в подпапку"
            hint="Программа создаст подпапку рядом с оригиналом и сложит файл туда. Имя подпапки задаётся в настройках. Если выключить — результат ляжет в ту же папку, где лежит оригинал."
          />
          <Toggle
            checked={deleteOriginal}
            onChange={(value) => {
              setDeleteOriginal(value)
              savePrefs({ imageReplace: value })
            }}
            label="Удалить оригинал"
            hint="После успешного сжатия исходная картинка уйдёт в корзину Windows — оттуда её можно вернуть. По умолчанию выключено."
          />
          <Toggle
            checked={command !== null}
            onChange={(value) => (value ? void loadCommand() : setCommand(null))}
            label="Задать параметры в консоли ffmpeg"
            hint="Для тех, кто знает ffmpeg: показывает готовую команду, её можно поправить и запустить как есть."
          />
          {command !== null && (
            <div className="space-y-2">
              <textarea
                className="field h-40 resize-y font-code text-[10.5px] leading-relaxed"
                spellCheck={false}
                value={command}
                onChange={(event) => setCommand(event.target.value)}
              />
              <p className="text-[11px] leading-snug text-ink-faint">
                {drawn
                  ? 'Заливки, кисть и надписи в команду не входят: программа кладёт их отдельным шагом до неё. Обрезка, поворот и размер — входят. '
                  : ''}
                Последнее слово в строке — путь к результату. Запускается только ffmpeg, ничего другого.
              </p>
              <Button onClick={() => void runRaw()} disabled={busy} className="w-full">
                <Terminal size={14} />
                Запустить эту команду
              </Button>
            </div>
          )}
        </Section>

        <ImageLayersSection
          file={file}
          edit={edit}
          activeLayerId={activeLayerId}
          onActiveLayerChange={onActiveLayerChange}
          onEditChange={onEditChange}
          commit={commit}
        />

      </div>

      <div className="border-t border-line-soft bg-surface px-4 py-3">
        <Button tone="primary" onClick={() => void start()} disabled={busy} className="w-full py-2.5">
          <Play size={15} />
          {!single
            ? `Сжать ${batch.length} ${plural(batch.length, ['картинку', 'картинки', 'картинок'])}`
            : hasEdits
              ? 'Обработать'
              : 'Сжать изображение'}
        </Button>
        {others.length > 0 && !openChecked && (
          <p className="mt-1.5 text-center text-[11px] leading-snug text-ink-faint">
            Открытая картинка не отмечена — её программа не тронет.
          </p>
        )}

        <Modal
          open={askSwitch}
          onClose={() => setAskSwitch(false)}
          title="Движущиеся картинки"
        >
          <div className="space-y-3 text-[12.5px] leading-snug text-ink-dim">
            <p>
              {single
                ? 'Эта картинка движется, а выбранный формат хранит только один кадр — от движения ничего не останется.'
                : `Среди отмеченных есть движущиеся картинки (${movingCount} шт.), а выбранный формат хранит только один кадр.`}
            </p>
            <p>
              Сохранить движение умеет только WebP. Ответ запомнится на всю эту
              пачку: все движущиеся файлы в ней пойдут в WebP, остальные — тем
              форматом, что выбран, как и задумано.
            </p>
            <div className="flex gap-2 pt-1">
              <Button
                tone="primary"
                className="flex-1"
                onClick={() => {
                  setAskSwitch(false)
                  void run(true)
                }}
              >
                Взять WebP для всех таких
              </Button>
              <Button
                onClick={() => {
                  setAskSwitch(false)
                  void run(false)
                }}
              >
                Оставить как есть
              </Button>
            </div>
            <p className="text-[11px] text-ink-faint">
              «Оставить как есть» — движущиеся файлы просто не обработаются, в
              очереди будет видно, какие именно. Что уже обрабатывается сейчас,
              это окно не останавливает.
            </p>
          </div>
        </Modal>
      </div>
    </div>
    </QuietHints>
  )
}
