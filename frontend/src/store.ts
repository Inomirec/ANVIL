import { create } from 'zustand'
import { api } from './lib/api'
import { parentDir } from './lib/format'
import { invalidateScenes } from './lib/scenes'
import { invalidateWave } from './components/ComposeClipBox'
import type {
  AppSettings,
  FileInfo,
  Job,
  LibraryFile,
  LibraryFolder,
  Preset,
  SystemStatus,
} from './lib/types'

export type FilterKind = 'all' | 'video' | 'audio' | 'image'
export type Toast = {
  id: number
  text: string
  tone: 'info' | 'ok' | 'error'
  /** Плашки с одним ключом не копятся, а заменяют друг друга. */
  group?: string
}

interface State {
  ready: boolean
  status: SystemStatus | null
  settings: AppSettings | null
  presets: Record<string, Preset[]>

  files: LibraryFile[]
  folders: LibraryFolder[]
  counts: Record<string, number>
  libraryRoot: string
  /** Папка, в которую человек зашёл. null = корень рабочей папки. */
  currentFolder: string | null
  folderPath: string
  parentFolder: string | null
  libraryLoading: boolean
  /** Открытой папки нет на диске (диск отключён, папку удалили). */
  libraryMissing: boolean
  /** Показывать всё вложенное одним списком, не заходя в папки. */
  flat: boolean
  filter: FilterKind
  search: string

  activePath: string | null
  activeInfo: FileInfo | null
  infoLoading: boolean
  checked: string[]

  jobs: Job[]
  connected: boolean
  toasts: Toast[]
  queueOpen: boolean

  bootstrap: () => Promise<void>
  refreshStatus: (force?: boolean) => Promise<void>
  refreshSettings: () => Promise<void>
  refreshLibrary: () => Promise<void>
  /** Убирает файл из списка, не дожидаясь обхода папки. */
  dropFile: (path: string) => void
  refreshJobs: () => Promise<void>
  setFilter: (filter: FilterKind) => void
  setSearch: (search: string) => void
  openFolder: (path: string | null) => void
  chooseWorkspace: (path: string) => Promise<void>
  setFlat: (flat: boolean) => void
  select: (path: string | null) => Promise<void>
  /** Открывает файл, перетащенный из проводника, даже если он вне рабочих папок. */
  openExternal: (path: string) => Promise<void>
  toggleCheck: (path: string, additive?: boolean) => void
  setChecked: (paths: string[]) => void
  clearChecked: () => void
  upsertJob: (job: Job) => void
  setConnected: (connected: boolean) => void
  toast: (text: string, tone?: Toast['tone'], group?: string) => void
  dismissToast: (id: number) => void
  setQueueOpen: (open: boolean) => void
  /** Раскрываться ли очереди самой, когда начинается обработка. */
  queueAuto: boolean
  setQueueAuto: (value: boolean) => void
  /** Раскрыть очередь, потому что началась обработка, — если это не выключено. */
  revealQueue: () => void
  /** Задача, у которой раскрыт журнал. Остальным записи не копим. */
  logJobId: string | null
  setLogJob: (id: string | null) => void
}

let toastId = 0
const toastTimers = new Map<number, ReturnType<typeof setTimeout>>()
//: Сколько плашек показываем разом.
const TOAST_LIMIT = 3
/** Библиотеку перезагружаем не чаще раза в 400 мс: событий от задач много. */
let libraryTimer: ReturnType<typeof setTimeout> | null = null
/** Номер последнего запроса списка медиатеки (см. `refreshLibrary`). */
let librarySeq = 0

export const useStore = create<State>((set, get) => ({
  ready: false,
  status: null,
  settings: null,
  presets: {},

  files: [],
  folders: [],
  counts: { all: 0, video: 0, audio: 0, image: 0 },
  libraryRoot: '',
  currentFolder: null,
  folderPath: '',
  parentFolder: null,
  libraryLoading: false,
  libraryMissing: false,
  flat: localStorage.getItem('sgh.flatLibrary') === '1',
  filter: 'all',
  search: '',

  activePath: null,
  activeInfo: null,
  infoLoading: false,
  checked: [],

  jobs: [],
  connected: false,
  toasts: [],
  logJobId: null,
  queueOpen: false,
  queueAuto: (() => {
    try {
      return localStorage.getItem('sgh.queueAuto') !== 'off'
    } catch {
      return true
    }
  })(),

  async bootstrap() {
    try {
      const [status, settings, presets] = await Promise.all([
        api.status(),
        api.settings(),
        api.presets(),
      ])
      set({ status, settings, presets, ready: true })
      await get().refreshLibrary()
      await get().refreshJobs()
    } catch (error) {
      get().toast(`Не удалось связаться с сервером: ${(error as Error).message}`, 'error')
      set({ ready: true })
    }
  },

  async refreshStatus(force = true) {
    try {
      set({ status: await api.status(force) })
    } catch (error) {
      if (force) get().toast((error as Error).message, 'error')
    }
  },

  async refreshSettings() {
    try {
      set({ settings: await api.settings() })
    } catch (error) {
      get().toast((error as Error).message, 'error')
    }
  },

  async refreshLibrary() {
    const { filter, search, settings, currentFolder, flat } = get()
    // Обход большой папки идёт секунды. Перешли за это время в другую папку
    // или допечатали поиск — прежний ответ придёт позже нового и затрёт его.
    // Берём только ответ на последний запрос.
    const mine = ++librarySeq
    set({ libraryLoading: true })
    try {
      // Поиск всегда идёт по всему дереву: иначе непонятно, почему файл
      // «не находится», хотя он лежит в соседней папке.
      const recursive = flat || Boolean(search)
      const data = await api.library({
        root: currentFolder ?? settings?.resolvedWorkspace,
        kind: filter,
        search: search || undefined,
        recursive,
      })
      if (mine !== librarySeq) return
      // Если файл на диске удалили и положили новый с тем же именем — сбрасываем
      // кэш его кадров и волны, чтобы редактор и таймлайн не показывали старый.
      const prevByPath = new Map(get().files.map((item) => [item.path, item]))
      for (const item of data.files) {
        const old = prevByPath.get(item.path)
        if (old && (old.modified !== item.modified || old.size !== item.size)) {
          invalidateScenes(item.path)
          invalidateWave(item.path)
        }
      }
      set({
        files: data.files,
        folders: data.folders ?? [],
        counts: data.counts,
        libraryRoot: data.root,
        folderPath: data.relative ?? '',
        parentFolder: data.parent ?? null,
        libraryMissing: data.exists === false,
      })

      // Если открытый файл исчез (удалили, переименовали) — снимаем выбор;
      // если под тем же именем лежит уже другой файл — перечитываем его.
      const active = get().activePath
      const activeInfo = get().activeInfo
      if (active) {
        const listed = data.files.find((file) => file.path === active)
        if (!listed) {
          const stillExists = await api.fileInfo(active).catch(() => null)
          if (!stillExists) {
            set({ activePath: null, activeInfo: null })
          } else if (
            activeInfo &&
            (stillExists.modified !== activeInfo.modified || stillExists.size !== activeInfo.size)
          ) {
            invalidateScenes(active)
            invalidateWave(active)
            if (get().activePath === active) set({ activeInfo: stillExists })
          }
        } else if (
          activeInfo &&
          (listed.modified !== activeInfo.modified || listed.size !== activeInfo.size)
        ) {
          invalidateScenes(active)
          invalidateWave(active)
          const fresh = await api.fileInfo(active).catch(() => null)
          if (fresh && get().activePath === active) set({ activeInfo: fresh })
        }
      }
    } catch (error) {
      if (mine === librarySeq) get().toast((error as Error).message, 'error')
    } finally {
      if (mine === librarySeq) set({ libraryLoading: false })
    }
  },

  dropFile(path) {
    const { files, counts } = get()
    const gone = files.find((item) => item.path === path)
    if (!gone) return
    const next = { ...counts }
    next.all = Math.max(0, (next.all ?? 0) - 1)
    next[gone.kind] = Math.max(0, (next[gone.kind] ?? 0) - 1)
    set({ files: files.filter((item) => item.path !== path), counts: next })
  },

  async refreshJobs() {
    try {
      const data = await api.jobs()
      set({ jobs: data.jobs })
    } catch {
      /* очередь подтянется со следующим событием */
    }
  },

  setFilter(filter) {
    set({ filter })
    void get().refreshLibrary()
  },

  setSearch(search) {
    set({ search })
    if (libraryTimer) clearTimeout(libraryTimer)
    libraryTimer = setTimeout(() => void get().refreshLibrary(), 250)
  },

  openFolder(path) {
    // Отметки снимаем вместе с папкой: они относятся к файлам, которых в
    // новом списке нет. Слева горело «Выбрано: 30», а кнопка обработки
    // видела только те файлы, что на экране, — и молча брала один.
    set({ currentFolder: path, checked: [] })
    void get().refreshLibrary()
  },

  async chooseWorkspace(path) {
    // Список строится по текущей подпапке, а не по рабочей папке. Не сбросив
    // её, мы бы показали прежнее содержимое, и смена папки выглядела бы как
    // будто ничего не произошло.
    await api.addWorkspace(path)
    set({ currentFolder: null, checked: [] })
    await get().refreshSettings()
    await get().refreshLibrary()
  },

  setFlat(flat) {
    localStorage.setItem('sgh.flatLibrary', flat ? '1' : '0')
    set({ flat })
    void get().refreshLibrary()
  },

  async openExternal(path) {
    // Перетащить могут и папку — тогда её надо открыть списком, а не пытаться
    // показать плеером: раньше редактор брался за неё как за файл и писал
    // «формат „.“ не показывается».
    const kind = await api.pathKind(path).catch(() => null)
    if (kind?.kind === 'folder') {
      try {
        await get().chooseWorkspace(kind.path)
      } catch (error) {
        get().toast((error as Error).message, 'error')
      }
      return
    }

    // Файл может лежать где угодно, а программа работает только внутри
    // рабочих папок. Поэтому сначала пробуем открыть как есть, и лишь если
    // не пустило — добавляем его папку в рабочие.
    const folder = parentDir(path)
    try {
      await api.fileInfo(path)
    } catch {
      try {
        await api.addWorkspace(folder)
        await get().refreshSettings()
      } catch (error) {
        get().toast((error as Error).message, 'error')
        return
      }
    }
    // Сам файл открываем сразу, а обход папки пускаем следом: в папке с
    // сотнями файлов ожидание списка растягивалось на секунды, и человек
    // успевал решить, что ничего не произошло.
    void get().select(path)
    // И переводим список на его папку: иначе слева остаётся прежняя, и
    // выходит, что открытого файла в медиатеке будто бы нет.
    get().openFolder(folder)
  },

  async select(path) {
    if (!path) {
      set({ activePath: null, activeInfo: null, infoLoading: false })
      return
    }
    const prev = get().activePath === path ? get().activeInfo : null
    // Всегда проверяем файл на диске: если старый файл удалили и положили
    // новый под тем же именем, кэш и плеер должны сразу подхватить новый.
    set({ activePath: path, infoLoading: !prev })
    try {
      const info = await api.fileInfo(path)
      if (get().activePath !== path) return
      if (prev && (prev.modified !== info.modified || prev.size !== info.size)) {
        invalidateScenes(path)
        invalidateWave(path)
      }
      if (!prev || prev.modified !== info.modified || prev.size !== info.size) {
        set({ activeInfo: info })
      }
    } catch (error) {
      if (get().activePath === path) {
        get().toast((error as Error).message, 'error')
        set({ activePath: null, activeInfo: null })
      }
    } finally {
      if (get().activePath === path) set({ infoLoading: false })
    }
  },

  toggleCheck(path, additive = true) {
    const { checked } = get()
    if (!additive) {
      set({ checked: [path] })
      return
    }
    set({
      checked: checked.includes(path) ? checked.filter((item) => item !== path) : [...checked, path],
    })
  },

  setChecked(paths) {
    set({ checked: paths })
  },

  clearChecked() {
    set({ checked: [] })
  },

  upsertJob(job) {
    const jobs = get().jobs
    if (job.meta?.ephemeral && job.status === 'done') {
      set({ jobs: jobs.filter((item) => item.id !== job.id) })
      return
    }
    const index = jobs.findIndex((item) => item.id === job.id)
    if (index === -1) {
      set({ jobs: [...jobs, job] })
    } else {
      const next = jobs.slice()
      next[index] = { ...next[index], ...job }
      set({ jobs: next })
    }
  },

  setConnected(connected) {
    set({ connected })
  },

  toast(text, tone = 'info', group) {
    const life = tone === 'error' ? 8000 : 4000

    // Пачка из сотни картинок присылает сотню сообщений подряд. Если каждое
    // показывать отдельной плашкой, они закрывают собой полэкрана — и кнопки
    // очереди, до которых человек как раз и тянется.
    if (group) {
      const existing = get().toasts.find((item) => item.group === group)
      if (existing) {
        clearTimeout(toastTimers.get(existing.id))
        set({
          toasts: get().toasts.map((item) =>
            item.id === existing.id ? { ...item, text, tone } : item,
          ),
        })
        toastTimers.set(existing.id, setTimeout(() => get().dismissToast(existing.id), life))
        return
      }
    }

    const id = ++toastId
    const next = [...get().toasts, { id, text, tone, group }]
    // Больше трёх штук разом всё равно не прочитать, а места они занимают
    // столько же, сколько вся правая панель.
    while (next.length > TOAST_LIMIT) {
      const dropped = next.shift()
      if (dropped) {
        clearTimeout(toastTimers.get(dropped.id))
        toastTimers.delete(dropped.id)
      }
    }
    set({ toasts: next })
    toastTimers.set(id, setTimeout(() => get().dismissToast(id), life))
  },

  dismissToast(id) {
    clearTimeout(toastTimers.get(id))
    toastTimers.delete(id)
    set({ toasts: get().toasts.filter((item) => item.id !== id) })
  },

  setQueueOpen(open) {
    set({ queueOpen: open })
  },

  setQueueAuto(value) {
    set({ queueAuto: value })
    try {
      localStorage.setItem('sgh.queueAuto', value ? 'on' : 'off')
    } catch {
      /* не запомнилось — не беда */
    }
  },

  revealQueue() {
    if (get().queueAuto) set({ queueOpen: true })
  },

  setLogJob(id) {
    set({ logJobId: id })
  },
}))

/**
 * Дебаунс перезагрузки медиатеки — вызывается из обработчика SSE.
 *
 * ``path`` — папка, где что-то изменилось. Медиатека перечитывается, только
 * если это открытая папка или что-то внутри неё: обход большой рабочей папки
 * занимает секунды, а готовая задача в чужой папке показать здесь ничего
 * нового не может. Без пути — перечитываем всегда.
 */
export function scheduleLibraryRefresh(path?: string) {
  if (path) {
    const norm = (value: string) => value.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
    const root = norm(useStore.getState().libraryRoot || '')
    const changed = norm(path)
    if (root && changed !== root && !changed.startsWith(root + '\\')) return
  }
  if (libraryTimer) clearTimeout(libraryTimer)
  libraryTimer = setTimeout(() => void useStore.getState().refreshLibrary(), 400)
}
