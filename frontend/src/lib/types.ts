export type MediaKind = 'video' | 'audio' | 'image' | 'other'
export type JobStatus = 'queued' | 'running' | 'done' | 'error' | 'canceled'

export interface LibraryFile {
  path: string
  name: string
  kind: MediaKind
  size: number
  modified: number
  ext: string
  relative: string
  folder: string
  playable: boolean
}

export interface LibraryFolder {
  name: string
  path: string
  count: number
}

export interface LibraryResponse {
  root: string
  workspace: string
  /** Путь текущей папки относительно рабочей. */
  relative: string
  parent: string | null
  folders: LibraryFolder[]
  exists: boolean
  files: LibraryFile[]
  counts: Record<string, number>
  totalSize: number
}

export interface MediaInfo {
  path: string
  size: number
  duration: number | null
  /** Собственная длина видеодорожки (может отличаться от общей длины файла). */
  videoDuration?: number | null
  container: string | null
  bitRate: number | null
  width: number | null
  height: number | null
  fps: number | null
  videoCodec: string | null
  /** Глубина перестановки B-кадров (has_b_frames из ffprobe). */
  videoBFrames?: number | null
  audioCodec: string | null
  audioChannels: number | null
  /** Битрейт картинки и звука, бит/с. Нет в файле — null. */
  videoBitRate?: number | null
  audioBitRate?: number | null
  sampleRate: number | null
  hasAudio: boolean
  /** Звуковые дорожки файла по порядку. У аниме их часто две. */
  audioTracks?: {
    index: number
    codec: string | null
    channels: number | null
    language: string | null
    title: string | null
    default?: boolean
    duration?: number | null
  }[]
  /** Субтитры файла по порядку. ``bitmap`` — картинками, в MP4 их не положить. */
  subtitleTracks?: {
    index: number
    codec: string | null
    language: string | null
    title: string | null
    default?: boolean
    bitmap?: boolean
  }[]
  /** Видео в HDR: при обработке цвет переводится в обычный. */
  hdr?: boolean
  /** Видео в нестандартном полном диапазоне цвета (PC / yuvj*). */
  fullRange?: boolean
  hasAlpha: boolean
  /** Движущаяся картинка: GIF или WebP из нескольких кадров. */
  animated: boolean
  pixFmt: string | null
  tags: Record<string, string>
}

export interface NearbyFile {
  path: string
  name: string
  ext: string
  /** Файл по имени относится к этому же видео (совпадает начало названия). */
  matched?: boolean
}

export type NearbySubtitle = NearbyFile

export interface FileInfo {
  path: string
  name: string
  kind: MediaKind
  size: number
  modified: number
  ext: string
  playable: boolean
  folder: string
  media: MediaInfo | null
  nearbySubtitles?: NearbyFile[]
  nearbyAudio?: NearbyFile[]
  probeError?: string
}

export interface Job {
  id: string
  kind: 'encode' | 'image' | 'download'
  title: string
  status: JobStatus
  progress: number
  message: string
  source: string | null
  output: string | null
  error: string | null
  /** Понятное объяснение ошибки, если программа её узнала. */
  hint?: string | null
  createdAt: number
  startedAt: number | null
  finishedAt: number | null
  meta: Record<string, any>
  log?: string[]
}

export interface Preset {
  id: string
  kind: 'video' | 'audio' | 'image'
  label: string
  hint: string
  /** Короткая техническая подпись: «AV1 · Opus 96k · качество 43». */
  tech?: string
  accent: string
  available?: boolean
  options: {
    video?: Partial<VideoOptions>
    audio?: Partial<AudioOptions>
    image?: Partial<ImageOptions>
    stream_copy?: boolean
  }
}

export interface VideoOptions {
  codec: string
  crf: number
  /** Битрейт видео, кбит/с. Ноль или нет — вес задан качеством. */
  bitrate_kbps?: number
  /** Подгонять качество под разрешение — у пресетов сжатия. */
  adapt_crf?: boolean
  speed_preset: string
  max_height: number
  /** Не выше этой частоты кадров; 0 — как у файла. */
  max_fps: number
  /** Ровная частота кадров — у «Конвертации в H.264», для монтажных программ. */
  constant_fps?: boolean
  /** HDR переводится в обычный цвет; false — остаётся HDR, если кодек держит. */
  tonemap?: boolean
  /** Нестандартный полный диапазон цвета (PC) приводится к стандарту TV (BT.709). */
  normalize_range?: boolean
  tempo: number
  container: 'mp4' | 'webm' | 'mkv' | 'auto'
  use_gpu: boolean
  faststart: boolean
  strip_video: boolean
}

export interface AudioOptions {
  codec: string
  bitrate_kbps: number
  loudnorm: boolean
  loudnorm_i: number
  loudnorm_tp: number
  loudnorm_lra: number
  fade_in: number
  fade_out: number
  mono: boolean
  stereo?: boolean
  /** Какую звуковую дорожку брать, если их несколько. */
  track: number
  /** Несколько дорожек сразу, -1 — все. Пусто — одна, ``track``. */
  tracks?: number[]
  /** Громкость дорожки: 1 — как есть, 0 — совсем без звука. */
  volume: number
}

/** Мазок кистью или ластиком в координатах оригинала. */
export interface Stroke {
  points: { x: number; y: number }[]
  size: number
  /** true — стирает ранее нарисованное, а не закрашивает. */
  erase: boolean
  /** Цвет мазка. Пусто — цвет по умолчанию. */
  color?: string
  /** К какому слою относится мазок. */
  layerId?: string
  /** Порядок внутри слоя. */
  order?: number
  /** Если во время рисования была выделена область — мазок не выходит за неё. */
  clip?: Rect
}

export interface Rect {
  x: number
  y: number
  width: number
  height: number
  /** Цвет заливки маски. Пусто — чёрный. */
  color?: string
  /** Украшения заливки — как у заливки монтажа, в пикселях оригинала. */
  radius?: number
  strokeOn?: boolean
  stroke?: number
  strokeColor?: string
  shadowOn?: boolean
  shadowX?: number
  shadowY?: number
  shadowAlpha?: number
  shadowBlur?: number
  shadowColor?: string
  /** Слой, на котором лежит заливка. */
  layerId?: string
  /** Порядок внутри слоя (или итоговый порядок при отправке). */
  z?: number
}

export type RasterOp =
  | { kind: 'eraseRect'; rect: Rect; order: number }
  | { kind: 'patch'; png: string; x: number; y: number; width: number; height: number; order: number }

export interface ImageLayer {
  id: string
  kind: 'base' | 'layer'
  name: string
  rasterOps?: RasterOp[]
}

export interface ImageRasterLayerPayload {
  png: string
  z: number
}

export interface ImageOptions {
  format: 'avif' | 'webp' | 'jpg' | 'png' | 'ico'
  quality: number
  max_dimension: number
  effort: number
  /** Закрашиваемые области в пикселях оригинала. */
  boxes: Rect[]
  box_color: string
  /** Нарисованное кистью: прозрачный PNG размером с оригинал, в base64. */
  paint_png?: string | null
  /** Порядок слоя кисти среди заливок и надписей. */
  paint_z?: number
  /** Фон изменён или поднят в стопке слоёв — исходник заменяется растровым слоем. */
  replace_base?: boolean
  /** Растровые слои в общем порядке слоёв. */
  raster_layers?: ImageRasterLayerPayload[]
  /** Кадрирование в пикселях оригинала. */
  crop: Rect | null
  /** Поворот по часовой стрелке и отражение — после правок и обрезки. */
  rotate?: 0 | 90 | 180 | 270
  flip_h?: boolean
}

export interface ToolInfo {
  name: string
  path: string | null
  version: string | null
  available: boolean
  features: Record<string, boolean>
  error: string | null
}

export interface SystemStatus {
  version: string
  python: string
  platform: string
  tools: Record<string, ToolInfo>
  ready: boolean
  capabilities: Record<string, boolean>
  hardware: Record<string, boolean>
  gpuAvailable: boolean
  /** Сколько задач очереди ведут прямо сейчас — может отличаться от настроек. */
  pools: Record<string, number>
}

export interface AppSettings {
  workspaces: string[]
  active_workspace: string | null
  theme: 'dark' | 'light'
  language: 'ru' | 'en'
  resolvedWorkspace: string
  defaultWorkspace?: string
  /** Папка «Загрузки» — туда ложится готовое, пока не выбрали свою. */
  downloadsDir?: string
  /** Годится ли подключённый файл кук для YouTube. */
  cookiesYoutube?: 'ok' | 'no-login' | 'absent' | 'missing' | null
  /** Подключён вход окном программы (а не выгруженный файл). */
  cookiesLogin?: boolean
  /** Можно ли войти окном: у программы, открытой в браузере, окна нет. */
  canLogin?: boolean
  download: {
    directory: string | null
    filename_template: string
    force_mp4: boolean
    max_height: number
    cookies_from_browser: string | null
    cookies_file: string | null
    proxy: string | null
    proxy_enabled: boolean
    embed_metadata: boolean
    download_playlists: boolean
    playlist_limit: number
  }
  /** Подсказки при наведении. */
  hints?: boolean
  export: {
    output_folder: string
    /** Приписка к имени обработанного файла. Пусто — по пресету. */
    file_suffix?: string
    concurrency: number
    /** Сколько видео разом кодировать на видеокарте — своя очередь. */
    gpu_concurrency: number
    image_concurrency: number
    default_video_preset: string
    default_audio_preset: string
    default_image_preset: string
  }
  binaries: {
    ffmpeg: string | null
    ffprobe: string | null
    yt_dlp: string | null
    gallery_dl: string | null
  }
}

export interface GalleryItem {
  index: number
  url: string
  extension: string | null
  width: number | null
  height: number | null
  filename: string | null
  author: string | null
  description: string | null
}

export interface BrowseResponse {
  path: string | null
  parent: string | null
  drives: string[]
  entries: { name: string; path: string }[]
}

export interface Waveform {
  peaks: number[]
  left?: number[]
  right?: number[]
  channels?: number
  duration: number
  buckets?: number
  hasAudio: boolean
}

export interface WaveformProgress extends Waveform {
  ready: boolean
  partial?: boolean
  canceled?: boolean
  totalBuckets?: number
  loadedRatio?: number
}

export interface WaveformDetail {
  mode: 'line' | 'minmax'
  start: number
  end: number
  rate: number
  channels: number
  samples?: number[]
  minmax?: number[]
  left?: number[]
  right?: number[]
}

/** Склейки ролика и кадры по сценам (`/api/library/scenes`). */
export interface SceneInfo {
  url: string
  tileWidth: number
  tileHeight: number
  /** Кадров в ряду сетки. */
  columns: number
  /** Кадров в секунду у самого ролика. */
  fps: number
  /** Время каждого кадра сетки, по порядку. */
  times: number[]
  /** Номера кадров сетки, с которых начинается новая сцена. */
  cuts: number[]
  /** true, пока ролик ещё сканируется и кадры подгружаются слева направо. */
  partial?: boolean
  /** До какой секунды ролика кадры уже готовы (при partial = true). */
  loadedUntil?: number
}

export type SceneProgressResponse =
  | ({ ready: true; empty?: false } & SceneInfo)
  | { ready: true; empty: true }
  | ({ ready: false; partial: true; loadedUntil: number } & SceneInfo)
  | { ready: false; pending: true }

export interface FilmstripInfo {
  url: string
  frames: number
  tileWidth: number
  tileHeight: number
  /** Длина ролика — по ней каждой плитке ставится её время. */
  duration?: number
}

export interface ResolvedLink {
  url: string
  title: string
  uploader: string | null
  duration: number | null
  thumbnail: string | null
  extractor: string | null
  previewToken: string | null
  previewHeight: number | null
  previewNote: string | null
  /** Все качества предпросмотра, какие есть у ссылки. */
  /** separate — картинка без звука: звук играет отдельно, из audioToken. */
  previewOptions?: { height: number; token: string; separate?: boolean }[]
  /** Поток одного звука — по нему строится волна. */
  audioToken?: string | null
}

export interface DownloadItemInput {
  url: string
  start?: number | null
  end?: number | null
}

/** Готовое превью сжатия: настоящий файл, а не оценка веса. */
export interface ImagePreview {
  url: string
  size: number
  width: number
  height: number
}
