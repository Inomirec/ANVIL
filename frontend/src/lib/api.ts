import type {
  AppSettings,
  BrowseResponse,
  FileInfo,
  GalleryItem,
  Job,
  LibraryResponse,
  Preset,
  FilmstripInfo,
  SceneInfo,
  SceneProgressResponse,
  ResolvedLink,
  SystemStatus,
  Waveform,
  WaveformDetail,
  WaveformProgress,
} from './types'

/** Ошибка запроса с человекочитаемым текстом от бэкенда. */
export class ApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
  ) {
    super(message)
    this.name = 'ApiError'
  }
}

async function request<T>(path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(path, {
    ...init,
    headers: {
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...init?.headers,
    },
  })

  if (!response.ok) {
    let detail = `Ошибка ${response.status}`
    try {
      const body = await response.json()
      detail = body?.detail ?? detail
      if (Array.isArray(detail)) {
        // Pydantic отдаёт список ошибок валидации — склеиваем в одну строку.
        detail = detail.map((item: any) => item?.msg ?? String(item)).join('; ')
      }
    } catch {
      /* тело может быть пустым — оставляем код статуса */
    }
    throw new ApiError(String(detail), response.status)
  }

  if (response.status === 204) return undefined as T
  return (await response.json()) as T
}

const post = <T,>(path: string, body?: unknown) =>
  request<T>(path, { method: 'POST', body: body === undefined ? undefined : JSON.stringify(body) })

/** Кусок файла со звуком на таймлайне монтажа: откуда и где звучит. */
/** Сколько занимают запасы в папке данных (`/api/storage`). */
export interface StorageSummary {
  groups: { id: string; label: string; size: number }[]
  total: number
}

export interface SpeechPiece {
  source: string
  begin: number
  end: number
  start: number
  speed: number
}

export const api = {
  status: (refresh = false) => request<SystemStatus>(`/api/status?refresh=${refresh}`),
  windowState: () => request<{ custom: boolean; maximized: boolean }>('/api/window/state'),
  windowAction: (action: 'drag' | 'resize-top' | 'minimize' | 'maximize' | 'close') =>
    post<{ done: boolean }>(`/api/window/${action}`),
  presets: () => request<Record<string, Preset[]>>('/api/presets'),
  updateTool: (tool: string) =>
    post<{ ok: boolean; output: string; version: string | null }>(`/api/tools/${tool}/update`),
  installFfmpeg: () => post<Job>('/api/tools/ffmpeg/install'),
  /** Запасы в папке данных: сколько занимают и очистка. */
  storage: () => request<StorageSummary>('/api/storage'),
  storageClear: () => post<StorageSummary & { freed: number }>('/api/storage/clear'),
  toolUpdates: (refresh = false) =>
    request<Record<string, { current: string | null; latest: string | null; state: string }>>(
      `/api/tools/updates?refresh=${refresh}`,
    ),

  settings: () => request<AppSettings>('/api/settings'),
  patchSettings: (patch: Record<string, unknown>) =>
    request<AppSettings>('/api/settings', { method: 'PATCH', body: JSON.stringify(patch) }),
  uploadCookies: (file: File) => {
    const form = new FormData()
    form.append('file', file)
    return fetch('/api/settings/cookies', { method: 'POST', body: form }).then(async (response) => {
      const data = await response.json().catch(() => null)
      if (!response.ok) throw new Error((data && data.detail) || `Ошибка ${response.status}`)
      return data as {
        ok: boolean
        path: string
        size: number
        // Годится ли файл для YouTube: он смотрит на свою метку входа.
        youtube?: 'ok' | 'no-login' | 'absent'
      }
    })
  },
  openLink: (name: string) => post<{ ok: boolean; url: string }>('/api/settings/open-link', { path: name }),
  clearCookies: () => post<{ ok: boolean }>('/api/settings/cookies/clear'),
  /** Открывает окно входа в YouTube и ждёт: вошли или закрыли окно. */
  loginYoutube: () => post<{ ok: boolean }>('/api/settings/cookies/login'),
  /** Спрашивает у YouTube, принимает ли он подключённые куки. */
  checkCookies: () =>
    post<{ state: 'ok' | 'rejected' | 'none' | 'broken' | 'network' | 'unknown'; message: string }>(
      '/api/settings/cookies/check',
    ),

  /** Папка это или файл — для путей, пришедших извне (перетащили в окно). */
  pathKind: (path: string) =>
    request<{ kind: 'file' | 'folder' | 'missing'; path: string }>(
      `/api/library/kind?path=${encodeURIComponent(path)}`,
    ),

  addWorkspace: (path: string) => post<AppSettings>('/api/settings/workspaces/add', { path }),
  removeWorkspace: (path: string) => post<AppSettings>('/api/settings/workspaces/remove', { path }),
  browse: (path?: string | null) =>
    request<BrowseResponse>(`/api/settings/browse${path ? `?path=${encodeURIComponent(path)}` : ''}`),
  pickFolder: () => post<{ supported: boolean; path: string | null }>('/api/settings/pick-folder'),
  /** Окно Windows для выбора файла (или нескольких) — открывается в папке ``directory``. */
  pickFile: (directory?: string | null, fileTypes?: string[], allowMultiple?: boolean) =>
    post<{ supported: boolean; path: string | null; paths?: string[] }>('/api/settings/pick-file', {
      directory,
      file_types: fileTypes ?? [],
      allow_multiple: Boolean(allowMultiple),
    }),
  /** Готова ли ровная копия ролика после стабилизатора; ``start=true`` запускает просчёт. */
  stabilizeStatus: (source: string, params: Record<string, number | string>, start = false) =>
    post<{ state: 'ready' | 'working' | 'error' | 'idle' | 'missing'; progress?: number; error?: string }>(
      '/api/compose/stabilize',
      { source, params, start },
    ),
  /** Какие файлы монтажа пропали и какие лежат вне рабочих папок. */
  /** Запись с микрофона (WAV) — сервер кладёт её в папку и отдаёт путь. */
  composeRecord: async (blob: Blob, folder: string): Promise<{ path: string }> => {
    const response = await fetch(`/api/compose/record?folder=${encodeURIComponent(folder)}`, {
      method: 'POST',
      headers: { 'Content-Type': blob.type || 'application/octet-stream' },
      body: blob,
    })
    if (!response.ok) {
      let detail = `Ошибка ${response.status}`
      try {
        detail = (await response.json())?.detail ?? detail
      } catch {
        /* тело может быть пустым */
      }
      throw new ApiError(String(detail), response.status)
    }
    return response.json()
  },
  /** Папка записей по умолчанию: «Записи» в рабочей папке. */
  recordFolder: () => request<{ path: string }>('/api/compose/record-folder'),
  composeCheck: (sources: string[]) =>
    post<{ missing: string[]; outside: string[] }>('/api/compose/check', { sources }),
  /** Ищет пропавшие файлы в папке, где нашёлся один из них. */
  composeFindNear: (folder: string, sources: string[]) =>
    post<{ found: Record<string, string> }>('/api/compose/find-near', { folder, sources }),
  reveal: (path: string) => post<{ ok: boolean }>('/api/settings/reveal', { path }),
  /** Поиск по тексту ошибки в браузере человека. */
  searchWeb: (query: string) => post<{ ok: boolean }>('/api/settings/search-web', { query }),

  library: (params: { root?: string; kind?: string; search?: string; recursive?: boolean }) => {
    const query = new URLSearchParams()
    if (params.root) query.set('root', params.root)
    if (params.kind) query.set('kind', params.kind)
    if (params.search) query.set('search', params.search)
    if (params.recursive === false) query.set('recursive', 'false')
    return request<LibraryResponse>(`/api/library?${query.toString()}`)
  },
  /** Какие из картинок движутся — по заголовкам файлов, без ffprobe. */
  movingImages: (paths: string[]) => post<{ moving: string[] }>('/api/library/moving', { paths }),
  fileInfo: (path: string) => request<FileInfo>(`/api/library/info?path=${encodeURIComponent(path)}`),
  /** ``raw`` — пики как есть, без подгонки под самый громкий момент файла. */
  waveform: (path: string, buckets?: number, raw = false, stereo = false, track = 0) =>
    request<Waveform>(
      `/api/library/waveform?path=${encodeURIComponent(path)}` +
        (buckets ? `&buckets=${Math.round(buckets)}` : '') +
        (raw ? '&raw=1' : '') +
        (stereo ? '&stereo=1' : '') +
        (track > 0 ? `&track=${track}` : ''),
    ),
  /** Прогрессивная огибающая звука: отдаёт уже готовый край волны, пока ffmpeg читает длинный файл. */
  waveformProgress: (
    path: string,
    buckets?: number,
    raw = false,
    stereo = false,
    track = 0,
    sid = '',
    wait = 260,
    signal?: AbortSignal,
  ) =>
    request<WaveformProgress>(
      `/api/library/waveform/progress?path=${encodeURIComponent(path)}` +
        (buckets ? `&buckets=${Math.round(buckets)}` : '') +
        (raw ? '&raw=1' : '') +
        (stereo ? '&stereo=1' : '') +
        (track > 0 ? `&track=${track}` : '') +
        (sid ? `&sid=${encodeURIComponent(sid)}` : '') +
        `&wait=${Math.round(wait)}`,
      signal ? { signal } : undefined,
    ),
  stopWaveform: (sid: string, path = '', track = 0) =>
    post<{ stopped: boolean }>('/api/library/waveform/stop', { sid, path, track }),
  /** Точная знаковая звуковая волна для короткого видимого участка при приближении. */
  waveformDetail: (
    path: string,
    start: number,
    end: number,
    columns: number,
    stereo = false,
    track = 0,
    normalize = false,
    signal?: AbortSignal,
  ) =>
    request<WaveformDetail>(
      `/api/library/waveform/detail?path=${encodeURIComponent(path)}` +
        `&start=${start.toFixed(6)}&end=${end.toFixed(6)}` +
        `&columns=${Math.round(columns)}` +
        (stereo ? '&stereo=1' : '') +
        (track > 0 ? `&track=${track}` : '') +
        (normalize ? '&normalize=1' : ''),
      signal ? { signal } : undefined,
    ),
  /** Бинарная PCM-плитка (int16le) для мгновенной и плавной отрисовки волны на любом зуме. */
  waveformPcm: async (
    path: string,
    start: number,
    duration: number,
    rate: number,
    stereo = false,
    track = 0,
    normalize = false,
    signal?: AbortSignal,
  ): Promise<{
    samples: Int16Array
    rate: number
    channels: number
    scale: number
    start: number
    end: number
  }> => {
    const url =
      `/api/library/waveform/pcm?path=${encodeURIComponent(path)}` +
      `&start=${start.toFixed(6)}&duration=${duration.toFixed(6)}` +
      `&rate=${Math.round(rate)}` +
      (stereo ? '&stereo=1' : '') +
      (track > 0 ? `&track=${track}` : '') +
      (normalize ? '&normalize=1' : '')
    const response = await fetch(url, signal ? { signal } : undefined)
    if (!response.ok) {
      throw new ApiError(`Ошибка ${response.status}`, response.status)
    }
    const buf = await response.arrayBuffer()
    const outRate = Number(response.headers.get('X-Wave-Rate')) || rate
    const channels = Number(response.headers.get('X-Wave-Channels')) || (stereo ? 2 : 1)
    const scale = Number(response.headers.get('X-Wave-Scale')) || 1
    const actualStart = Number(response.headers.get('X-Wave-Start'))
    const actualEnd = Number(response.headers.get('X-Wave-End'))
    const alignedBytes = buf.byteLength - (buf.byteLength % 2)
    const samples = new Int16Array(buf, 0, alignedBytes / 2)
    const frames = Math.floor(samples.length / Math.max(1, channels))
    const safeStart = Number.isFinite(actualStart) ? actualStart : start
    const safeEnd = Number.isFinite(actualEnd) && actualEnd >= safeStart ? actualEnd : safeStart + frames / outRate
    return {
      samples,
      rate: outRate,
      channels,
      scale: Number.isFinite(scale) && scale > 0 ? scale : 1,
      start: safeStart,
      end: safeEnd,
    }
  },
  filmstrip: (path: string, frames?: number, height?: number) =>
    request<FilmstripInfo>(
      `/api/library/filmstrip?path=${encodeURIComponent(path)}${frames ? `&frames=${frames}` : ''}${height ? `&height=${height}` : ''}`,
    ),
  filmstripProgress: (path: string, height?: number) =>
    request<SceneProgressResponse>(
      `/api/library/filmstrip/progress?path=${encodeURIComponent(path)}${height ? `&height=${height}` : ''}`,
    ),
  scenes: (path: string, size: 'small' | 'normal' | 'large' = 'normal') =>
    request<SceneInfo>(`/api/library/scenes?path=${encodeURIComponent(path)}&size=${size}`),
  scenesProgress: (path: string, size: 'small' | 'normal' | 'large' = 'normal') =>
    request<SceneProgressResponse>(`/api/library/scenes/progress?path=${encodeURIComponent(path)}&size=${size}`),
  keyframes: (path: string) =>
    request<{ keyframes: number[] }>(`/api/library/keyframes?path=${encodeURIComponent(path)}`),
  deleteFile: (path: string) => post<{ ok: boolean }>('/api/library/delete', { path }),
  renameFile: (path: string, newName: string) =>
    post<{ ok: boolean; path: string }>('/api/library/rename', { path, new_name: newName }),

  /** Встроенные шрифты MKV и внешние шрифты рядом (Fonts / Шрифты) для ASS в плеере. */
  subtitleFonts: (path: string, file?: string) =>
    request<{ fonts: string[] }>(
      `/api/media/subtitle-fonts?path=${encodeURIComponent(path)}${file ? `&file=${encodeURIComponent(file)}` : ''}`,
    ),

  /** Запускает подбор числа одновременных задач. Возвращает задачу очереди. */
  benchmark: () => post<Job>('/api/benchmark'),

  /** Применяет число одновременных задач к очередям без перезапуска. */
  applyPools: () => post<{ pools: Record<string, number> }>('/api/pools'),

  jobs: () => request<{ jobs: Job[]; active: number }>('/api/jobs'),
  job: (id: string) => request<Job>(`/api/jobs/${id}`),
  cancelJob: (id: string) => post<{ ok: boolean }>(`/api/jobs/${id}/cancel`),
  clearJobs: () => post<{ removed: number }>('/api/jobs/clear'),

  export: (payload: unknown) => post<Job>('/api/export', payload),
  exportFrame: (payload: unknown) => post<Job>('/api/export/frame', payload),
  /** Незаконченное с прошлого запуска: сколько, продолжить, забыть. */
  /** Новая версия программы на GitHub и двухшаговое обновление (скачать → применить). */
  appUpdate: (refresh = false) =>
    request<{
      current: string
      latest: string | null
      newer: boolean
      page: string | null
      notes: string
      canInstall: boolean
      downloadedVersion?: string | null
    }>(`/api/update${refresh ? '?refresh=true' : ''}`),
  appUpdateInstall: () => post<Job>('/api/update/install'),
  appUpdateApply: () => post<{ ok: boolean }>('/api/update/apply'),
  leftover: () => request<{ count: number; titles: string[] }>('/api/queue/leftover'),
  leftoverResume: () =>
    post<{ started: number; failed: { title: string; error: string }[] }>('/api/queue/leftover/resume'),
  leftoverForget: () => post<{ ok: boolean }>('/api/queue/leftover/forget'),
  /** GIF или WebP из отрезка видео. */
  exportAnimation: (payload: unknown) => post<Job>('/api/export/animation', payload),
  exportRaw: (command: string, source?: string) =>
    post<Job>('/api/export/raw', { command, source }),
  exportBatch: (items: unknown[]) =>
    post<{ jobs: Job[]; errors: { source: string; error: string }[] }>('/api/export/batch', { items }),
  imagePreview: (payload: unknown, signal?: AbortSignal) =>
    request<{ url: string; size: number; width: number; height: number }>(
      '/api/media/image-preview',
      { method: 'POST', body: JSON.stringify(payload), signal },
    ),

  /** Кадр монтажа под иглой. Приходит картинкой, а не ссылкой. */
  composeFrame: async (payload: unknown, signal?: AbortSignal): Promise<{ blob: Blob; missing: string[] }> => {
    const response = await fetch('/api/compose/frame', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(payload),
      signal,
    })
    if (!response.ok) {
      let detail = `Ошибка ${response.status}`
      try {
        detail = (await response.json())?.detail ?? detail
      } catch {
        /* тело может быть пустым */
      }
      throw new ApiError(String(detail), response.status)
    }
    // Сервер сообщает, какие файлы монтажа пропали: кадр собран без них.
    let missing: string[] = []
    try {
      missing = JSON.parse(decodeURIComponent(response.headers.get('X-Sgh-Missing') ?? '[]'))
    } catch {
      /* заголовка может не быть */
    }
    return { blob: await response.blob(), missing }
  },
  composeBuild: (payload: unknown) => post<Job>('/api/compose/build', payload),
  /** Какой файл шрифта возьмёт сборка и его шаг строк — для живой надписи. */
  fontFace: (name: string, bold: boolean, italic: boolean) =>
    request<{ key: string; url: string; lineHeight: number; swaps?: Record<string, string> }>(
      `/api/compose/fonts/face?${new URLSearchParams({
        name,
        bold: String(bold),
        italic: String(italic),
      })}`,
    ),

  /** Знаки текста, которых нет в шрифте и заменить нечем. */
  fontMissing: (name: string, bold: boolean, italic: boolean, text: string) =>
    post<{ missing: string }>('/api/compose/fonts/missing', { name, bold, italic, text }),

  /** Что из распознавания речи установлено и что можно поставить. */
  bindLocalModel: (id: string, path: string) =>
    post<{ ok: boolean }>('/api/settings/local-model', { id, path }),
  speechStatus: () => request<import('./speech').SpeechStatus>('/api/compose/speech'),
  /** Поставить программу распознавания (``engine``) или модель — задачей в очереди. */
  speechInstall: (kind: 'engine' | 'model', id: string, languages?: string[]) => post<Job>('/api/compose/speech/install', { kind, id, languages }),
  speechRemove: (kind: 'engine' | 'model', id: string) =>
    post<import('./speech').SpeechStatus>('/api/compose/speech/remove', { kind, id }),

  /** Время слов надписей по речи под ними — секунды от начала каждой надписи. */
  speechTiming: (
    captions: { id: string; text: string; source: string; begin: number; end: number; speed: number; duration: number }[],
    language = '',
  ) =>
    post<{ captions: { id: string; words?: { start: number; end: number; at: number }[]; error?: string }[] }>(
      '/api/compose/speech/timing',
      { captions, language },
    ),
  /** Фразы речи монтажа со временем монтажа — для субтитров на таймлайне. */
  speechCompare: (payload: { pieces: SpeechPiece[]; language: string; models: string[] }) =>
    post<{ lines: import('./speechCompare').ComparedLine[] }>('/api/compose/speech/compare', payload),
  speechLines: (payload: {
    pieces: SpeechPiece[]
    language: string
    words: boolean
    unit: 'words' | 'chars'
    limit: number
    two_lines: boolean
  }) =>
    post<{ lines: { start: number; end: number; text: string }[] }>('/api/compose/speech/lines', payload),
  speechSrt: (payload: {
    prepared?: { start: number; end: number; text: string }[]
    pieces: SpeechPiece[]
    language: string
    words: boolean
    unit: 'words' | 'chars'
    limit: number
    two_lines: boolean
    directory: string | null
    name: string
  }) => post<Job>('/api/compose/speech/srt', payload),
  speechSearch: (payload: { pieces: SpeechPiece[]; query: string; language: string }) =>
    post<{ hits: { time: number; text: string }[] }>('/api/compose/speech/search', payload),
  /** Субтитры .srt по речи файлов медиатеки — задачами в очереди. */
  mediaSubtitles: (payload: {
    sources: string[]
    language: string
    words: boolean
    unit: 'words' | 'chars'
    limit: number
    two_lines: boolean
    beside: boolean
    audio_track?: number
  }) => post<{ jobs: Job[] }>('/api/media/subtitles', payload),

  /** Поиск текста в кадре (OCR): статус, установка, удаление, разметка, SRT и поиск. */
  ocrStatus: () => request<import('./ocr').OcrStatus>('/api/compose/ocr'),
  ocrInstall: (languages: string[] = ['ru', 'en'], reinstall = false) =>
    post<Job>('/api/compose/ocr/install', { languages, reinstall }),
  ocrRemove: () => post<import('./ocr').OcrStatus>('/api/compose/ocr/remove', {}),
  ocrTimeline: (payload: {
    pieces: import('./ocr').OcrPiece[]
    language: string
    region: number[] | null
    ignore_watermarks: boolean
  }) =>
    post<{ events: import('./ocr').OcrEvent[]; watermarks: number }>('/api/compose/ocr/timeline', payload),
  ocrTimelineSrt: (payload: {
    pieces: import('./ocr').OcrPiece[]
    language: string
    region: number[] | null
    ignore_watermarks: boolean
    directory: string | null
    name: string
  }) => post<Job>('/api/compose/ocr/timeline-srt', payload),
  ocrSearch: (payload: {
    pieces: import('./ocr').OcrPiece[]
    query: string
    language: string
    region: number[] | null
    ignore_watermarks: boolean
  }) => post<{ hits: { time: number; text: string }[] }>('/api/compose/ocr/search', payload),

  /** Шрифты, установленные в системе: для надписей в монтаже. */
  fonts: () =>
    request<{ fonts: { name: string; bold: boolean; italic: boolean }[] }>('/api/compose/fonts'),

  /** Снимок кадра монтажа — уходит в очередь, как «Сохранить кадр». */
  composeSnapshot: (payload: unknown) => post<Job>('/api/compose/snapshot', payload),

  /** Автосохранение монтажа — файлом на сервере. */
  composeAutosave: () => request<{ project: unknown; savedAt: number }>('/api/compose/autosave'),
  composeAutosaveWrite: (project: unknown, savedAt: number) =>
    post<{ ok: boolean }>('/api/compose/autosave', { project, savedAt }),
  /** Сохранённые монтажи: список, сохранение, открытие и удаление. */
  composeProjects: () =>
    request<{ folder: string; projects: { name: string; savedAt: number; clips: number }[] }>(
      '/api/compose/projects',
    ),
  composeProjectSave: (name: string, project: unknown) =>
    post<{ name: string; path: string }>('/api/compose/projects', { name, project }),
  composeProjectOpen: (name: string) =>
    request<{ name: string; project: unknown }>(
      `/api/compose/projects/${encodeURIComponent(name)}`,
    ),
  composeProjectRename: (name: string, to: string) =>
    post<{ name: string }>(`/api/compose/projects/${encodeURIComponent(name)}/rename`, { to }),
  composeProjectRemove: (name: string) =>
    request<{ ok: boolean }>(`/api/compose/projects/${encodeURIComponent(name)}`, {
      method: 'DELETE',
    }),
  /** Кусок монтажа для просмотра: собирается быстрым кодеком и кэшируется. */
  composeDraft: (payload: unknown, signal?: AbortSignal) =>
    request<{
      url: string
      audio: string | null
      at: number
      span: number
      size: number
      cached?: boolean
      missing?: string[]
    }>('/api/compose/draft', { method: 'POST', body: JSON.stringify(payload), signal }),

  /** Нарисовать надписи и заливки отрезка заранее, без сборки куска. */
  composeWarm: (payload: unknown, signal?: AbortSignal) =>
    request<{ ok: boolean }>('/api/compose/warm', { method: 'POST', body: JSON.stringify(payload), signal }),

  exportPreview: (payload: unknown) =>
    post<{ summary: string; command: string | null; output?: string }>('/api/export/preview', payload),
  exportPreset: (presetId: string, sources: string[], overrides?: Record<string, unknown>) =>
    post<{ jobs: Job[]; skipped: { source: string; reason: string }[] }>(
      `/api/export/preset/${presetId}`,
      { sources, overrides },
    ),

  /** Готовит кэшированную перематываемую звуковую дорожку для плеера. */
  prepareAudioTrack: (path: string, track: number, sid: string, signal?: AbortSignal) =>
    request<{ state: 'ready' | 'working' | 'error'; url?: string; detail?: string; key: string }>(
      '/api/media/audio-track',
      { method: 'POST', body: JSON.stringify({ path, track, sid }), signal },
    ),
  /** Мгновенно останавливает живой поток альтернативной дорожки плеера. */
  stopAudioStream: (sid: string) =>
    post<{ stopped: boolean }>('/api/media/audio-stream/stop', { sid }),
  /** Мгновенно останавливает живой H.264-видеопоток плеера (MSE). */
  stopVideoStream: (sid: string) =>
    post<{ stopped: boolean }>('/api/media/video-stream/stop', { sid }),

  download: (payload: unknown) =>
    post<{ jobs: Job[]; errors: { url: string; error: string }[] }>('/api/download', payload),
  probeLink: (url: string) => post<Record<string, any>>('/api/download/probe', { url }),
  resolveLink: (url: string, signal?: AbortSignal) =>
    request<ResolvedLink>('/api/download/resolve', { method: 'POST', body: JSON.stringify({ url }), signal }),
  streamStrip: (token: string, signal?: AbortSignal) =>
    request<FilmstripInfo>(`/api/stream/${token}/strip`, { signal }),
  streamWaveform: (token: string, signal?: AbortSignal) =>
    request<{ peaks: number[] }>(`/api/stream/${token}/waveform`, { signal }),
  probeGallery: (url: string) =>
    post<{ url: string; host: string; items: GalleryItem[]; count: number }>('/api/download/gallery', {
      url,
    }),
}

/** Метка версии файла на диске: при замене файла под тем же именем URL меняется. */
export const fileStamp = (file: { modified?: number; size?: number } | null | undefined): string =>
  file && (file.modified !== undefined || file.size !== undefined)
    ? `${file.modified ?? 0}-${file.size ?? 0}`
    : ''

/** URL для тега <video>/<audio>/<img>. */
export const mediaUrl = (path: string, stamp?: string | number) =>
  `/api/media/raw?path=${encodeURIComponent(path)}${stamp ? `&v=${encodeURIComponent(String(stamp))}` : ''}`

/** URL быстрого живого аудиопотока с нужной секунды (WAV, пока собирается кэш). */
export const audioStreamUrl = (
  path: string,
  track: number,
  start: number,
  nonce: number,
  sid: string,
  stamp?: string | number,
) =>
  `/api/media/audio-stream?path=${encodeURIComponent(path)}&track=${track}&start=${Math.max(0, start).toFixed(3)}&n=${nonce}&sid=${encodeURIComponent(sid)}${stamp ? `&v=${encodeURIComponent(String(stamp))}` : ''}`

/** URL живого H.264 fMP4-потока с нужной секунды для MSE-плеера. */
export const videoStreamUrl = (
  path: string,
  start: number,
  audioTrack: number,
  muteAudio: boolean,
  nonce: number,
  sid: string,
  stamp?: string | number,
) =>
  `/api/media/video-stream?path=${encodeURIComponent(path)}&start=${Math.max(0, start).toFixed(3)}&audio_track=${audioTrack}${muteAudio ? '&mute_audio=1' : ''}&n=${nonce}&sid=${encodeURIComponent(sid)}${stamp ? `&v=${encodeURIComponent(String(stamp))}` : ''}`

/** URL одиночного точного кадра JPEG (запасная картинка на паузе для форматов, которые WebView2 не открывает). */
export const videoFrameUrl = (path: string, time: number, stamp?: string | number) =>
  `/api/media/video-frame?path=${encodeURIComponent(path)}&time=${Math.max(0, time).toFixed(3)}${stamp ? `&v=${encodeURIComponent(String(stamp))}` : ''}`

/** URL оригинальных ASS-субтитров (встроенных или внешнего файла) для рендера через libass. */
export const subtitleAssUrl = (
  params: { path?: string; track?: number; file?: string },
  stamp?: string | number,
) => {
  const query = new URLSearchParams()
  if (params.file) {
    query.set('file', params.file)
  } else if (params.path && params.track !== undefined) {
    query.set('path', params.path)
    query.set('track', String(params.track))
  }
  if (stamp) query.set('v', String(stamp))
  return `/api/media/subtitle-ass?${query.toString()}`
}

/** URL дорожки субтитров (встроенной или внешнего файла) в WebVTT для плеера. */
export const subtitleTrackUrl = (
  params: { path?: string; track?: number; file?: string },
  stamp?: string | number,
) => {
  const query = new URLSearchParams()
  if (params.file) {
    query.set('file', params.file)
  } else if (params.path && params.track !== undefined) {
    query.set('path', params.path)
    query.set('track', String(params.track))
  }
  if (stamp) query.set('v', String(stamp))
  return `/api/media/subtitle-track?${query.toString()}`
}

/** URL миниатюры файла. */
export const thumbUrl = (path: string, stamp?: string | number) =>
  `/api/library/thumbnail?path=${encodeURIComponent(path)}${stamp ? `&v=${encodeURIComponent(String(stamp))}` : ''}`
