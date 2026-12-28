import { useEffect, useRef, useState } from 'react'
import { AlertTriangle, CheckCircle2, Clapperboard, Download, Film, FolderTree, Info, Settings as SettingsIcon, WifiOff, X } from 'lucide-react'
import { api } from './lib/api'
import { useEvents } from './hooks/useEvents'
import { useStore } from './store'
import { ComposeTab } from './components/ComposeTab'
import { DownloadPanel } from './components/DownloadPanel'
import { ExportPanel } from './components/ExportPanel'
import { FolderPicker } from './components/FolderPicker'
import { loadPrefs } from './lib/prefs'
import { setTooltipsEnabled } from './lib/tooltips'
import { GifView } from './components/GifView'
import { TopResizeEdge, WindowButtons, useWindowChrome } from './components/WindowBar'
import {
  ImageEditor,
  ImageFillPanel,
  ImagePanel,
  ImageTextPanel,
  emptyImageEdit,
  type ImageEdit,
  type ImageFocus,
} from './components/ImageEditor'
import { COLOR_KEY } from './components/ImageEditorTop'
import { ImageLayersSection } from './components/ImageLayers'
import type { FileInfo, ImagePreview } from './lib/types'
import { JobQueue } from './components/JobQueue'
import { AppUpdate } from './components/AppUpdate'
import { MediaEditor, type TrimState } from './components/MediaEditor'
import { emptyFades, type Fades } from './components/Timeline'
import { SettingsDialog, preloadSettingsData } from './components/SettingsDialog'
import { refreshOcr } from './lib/ocr'
import { refreshSpeech } from './lib/speech'
import { Sidebar } from './components/Sidebar'
import { TextContextMenu } from './components/TextContextMenu'
import { Empty, SideColumn, Spinner } from './components/ui'

type Tab = 'library' | 'download' | 'compose'

export default function App() {
  useEvents()

  const bootstrap = useStore((state) => state.bootstrap)
  const ready = useStore((state) => state.ready)
  const status = useStore((state) => state.status)
  // Подсказки при наведении можно выключить в настройках.
  const hints = useStore((state) => state.settings?.hints ?? true)
  useEffect(() => setTooltipsEnabled(hints), [hints])
  const connected = useStore((state) => state.connected)
  const activeInfo = useStore((state) => state.activeInfo)
  const activePath = useStore((state) => state.activePath)
  const infoLoading = useStore((state) => state.infoLoading)
  const toasts = useStore((state) => state.toasts)
  const dismissToast = useStore((state) => state.dismissToast)
  const refreshLibrary = useStore((state) => state.refreshLibrary)
  const openExternal = useStore((state) => state.openExternal)
  const toast = useStore((state) => state.toast)
  const refreshSettings = useStore((state) => state.refreshSettings)
  const chooseWorkspace = useStore((state) => state.chooseWorkspace)

  const [tab, setTab] = useState<Tab>('library')
  // Обработчики на window видят снимок из прошлого рендера — текущую вкладку
  // берём из ссылки, иначе бросок всегда считал бы открытой медиатеку.
  const tabRef = useRef(tab)
  tabRef.current = tab
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [settingsTab, setSettingsTab] = useState<'neural' | null>(null)
  // Настройки просят открыть и из глубины вкладок — например, «Установить»
  // в разделе субтитров монтажа (`lib/speech.ts`): сразу на «Нейросетях».
  useEffect(() => {
    const open = () => {
      setSettingsTab('neural')
      setSettingsOpen(true)
    }
    window.addEventListener('anvil:settings', open)
    return () => window.removeEventListener('anvil:settings', open)
  }, [])
  const [workspacePicker, setWorkspacePicker] = useState(false)
  const [trim, setTrim] = useState<TrimState>({ in: null, out: null })
  const [imageEdit, setImageEdit] = useState<ImageEdit>(emptyImageEdit)
  const [imageFormat, setImageFormat] = useState<string>(() => loadPrefs().image?.format ?? 'avif')
  // Превью считает панель справа, а показывает холст слева — состояние общее.
  const [imagePreview, setImagePreview] = useState<ImagePreview | null>(null)
  // Выбранная на картинке надпись или заливка: колонка справа показывает её
  // настройки, как в монтаже. «Запомнить для Ctrl+Z» даёт сам редактор.
  const [imageFocus, setImageFocus] = useState<ImageFocus>(null)
  const [activeLayerId, setActiveLayerId] = useState<string>('base')
  const imageCommit = useRef<(() => void) | null>(null)
  const [fades, setFades] = useState<Fades>(emptyFades)
  // Громкость дорожки: 1 — как есть, 0 — совсем без звука.
  const [trackVolume, setTrackVolume] = useState(1)
  // Выбран ли пресет «Без сжатия» — тогда на таймлайне видео показываем белые границы ключевых кадров.
  const [streamCopy, setStreamCopy] = useState(false)
  // Выбранная звуковая дорожка из боковой панели — проигрывается в плеере (0 = первая).
  const [audioTrack, setAudioTrack] = useState(0)

  useEffect(() => {
    void bootstrap()
  }, [bootstrap])

  // Как только интерфейс готов и отрисовался — сообщаем окну программы, чтобы
  // оно закрыло компактный экран запуска и показало главное окно без мигания.
  useEffect(() => {
    if (!ready) return
    const notify = () => {
      const bridge = (
        window as unknown as { pywebview?: { api?: { appReady?: () => void } } }
      ).pywebview?.api
      bridge?.appReady?.()
    }
    const raf = requestAnimationFrame(notify)
    window.addEventListener('pywebviewready', notify, { once: true })
    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener('pywebviewready', notify)
    }
  }, [ready])

  // После показа интерфейса тихо прогреваем в фоне статус нейросетей и данные
  // настроек: когда человек откроет «Инструменты» или «Настройки», всё уже на
  // месте и не мигает заглушками вроде «не установлено» / «Считаю…».
  useEffect(() => {
    if (!ready) return
    void refreshSpeech()
    void refreshOcr()
    preloadSettingsData()
  }, [ready])

  // Файлы, перетащенные из проводника. Путь приходит от окна программы:
  // сама страница его не видит, браузеры путей не отдают.
  //
  // Куда именно упал файл, окно не сообщает — точку берём из обычного
  // броска, который страница видит сама: он приходит в то же мгновение.
  const dropAt = useRef({ x: 0, y: 0 })
  useEffect(() => {
    const onDrop = (event: Event) => {
      const paths = (event as CustomEvent<string[]>).detail
      if (!Array.isArray(paths) || !paths.length) return
      // Работали в монтаже — там и остаёмся: файл ложится на дорожку под
      // курсором. Уводить человека в медиатеку, чтобы он возвращался обратно
      // руками, незачем.
      if (tabRef.current === 'compose') {
        window.dispatchEvent(
          new CustomEvent('sgh:drop-compose', {
            detail: { paths, at: dropAt.current },
          }),
        )
        return
      }
      setTab('library')
      void openExternal(paths[0])
      if (paths.length > 1) {
        toast(`Открыт первый файл из ${paths.length} — остальные ищите во вкладке «Обработка»`, 'info')
      }
    }
    // Пока окно не сказало «беру», Windows рисует перечёркнутый курсор и
    // события броска не будет вовсе. Плюс без этого браузер просто откроет
    // файл вместо страницы.
    const allow = (event: DragEvent) => {
      if (!event.dataTransfer?.types.includes('Files')) return
      dropAt.current = { x: event.clientX, y: event.clientY }
      event.preventDefault()
      event.dataTransfer.dropEffect = 'copy'
    }
    // Окно получило бросок, но не смогло узнать путь к файлу.
    const onLost = (event: Event) => {
      const names = (event as CustomEvent<string[]>).detail ?? []
      toast(
        `Не удалось принять «${names[0] ?? 'файл'}» из проводника. Откройте его папку в медиатеке и перетащите оттуда`,
        'error',
      )
    }
    window.addEventListener('sgh:drop', onDrop)
    window.addEventListener('sgh:drop-lost', onLost)
    document.addEventListener('dragenter', allow)
    document.addEventListener('dragover', allow)
    document.addEventListener('drop', allow)
    return () => {
      window.removeEventListener('sgh:drop', onDrop)
      window.removeEventListener('sgh:drop-lost', onLost)
      document.removeEventListener('dragenter', allow)
      document.removeEventListener('dragover', allow)
      document.removeEventListener('drop', allow)
    }
  }, [openExternal, toast])

  // Наша верхняя панель — она же строка заголовка окна.
  const chrome = useWindowChrome()

  // Метки In/Out и правки кадра привязаны к конкретному файлу — сбрасываем
  // ровно в момент смены открытого файла (activeInfo), чтобы старый редактор
  // не дёргался, пока грузятся сведения нового.
  useEffect(() => {
    const total = activeInfo?.media?.duration ?? 0
    setTrim(total > 0 ? { in: 0, out: total } : { in: null, out: null })
    setImageEdit(emptyImageEdit)
    setImageFocus(null)
    setImagePreview(null)
    setActiveLayerId('base')
    setFades(emptyFades)
    setTrackVolume(1)
    setAudioTrack(0)
  }, [activeInfo?.path, activeInfo?.modified, activeInfo?.size, activeInfo?.media?.duration])

  // Выбор файла в медиатеке всегда возвращает на вкладку редактора.
  useEffect(() => {
    if (activePath) setTab((current) => (current === 'download' ? 'library' : current))
  }, [activePath])

  if (!ready) {
    // Пока программа запускается, строку заголовка всё равно надо держать:
    // системной уже нет, а окно должно таскаться и закрываться.
    return (
      <div className="flex h-full flex-col">
        <div
          className="relative flex h-12 shrink-0 select-none items-center justify-end px-4"
          onMouseDown={chrome.onMouseDown}
        >
          <TopResizeEdge show={chrome.custom && !chrome.maximized} />
          {chrome.custom && <WindowButtons maximized={chrome.maximized} />}
        </div>
        <div className="flex flex-1 items-center justify-center gap-3 text-ink-dim">
          <Spinner size={18} />
          Запуск…
        </div>
      </div>
    )
  }

  const missingTools = Object.values(status?.tools ?? {}).filter((tool) => !tool.available)

  return (
    <div className="flex h-full flex-col">
      {/* Верхняя панель */}
      {/* Она же строка заголовка окна: за пустое место окно таскают, справа
          кнопки окна (см. WindowBar). */}
      <header
        className="relative flex h-12 shrink-0 select-none items-center gap-3 border-b border-line-soft bg-surface px-4"
        onMouseDown={chrome.onMouseDown}
      >
        <TopResizeEdge show={chrome.custom && !chrome.maximized} />
        <div className="flex items-center gap-2">
          <img src="/icon.png?v=anvil" alt="" draggable={false} className="h-[19px] w-[19px] rounded-[5px]" />
          <span className="text-[14px] font-semibold tracking-tight">ANVIL</span>
          {status?.version && (
            <span className="font-mono text-[11px] text-ink-faint">{status.version}</span>
          )}
          <AppUpdate />
        </div>

        {/* Вкладки по центру: в углу их принимали за украшение и не замечали,
            что они вообще что-то переключают. */}
        <nav className="absolute left-1/2 flex -translate-x-1/2 gap-1">
          <TabButton
            active={tab === 'library'}
            onClick={() => setTab('library')}
            icon={<FolderTree size={14} />}
            label="Обработка"
          />
          <TabButton
            active={tab === 'download'}
            onClick={() => setTab('download')}
            icon={<Download size={14} />}
            label="Загрузка"
          />
          <TabButton
            active={tab === 'compose'}
            onClick={() => setTab('compose')}
            icon={<Film size={14} />}
            label="Монтаж"
          />
        </nav>

        <div className="ml-auto flex items-center gap-3 text-[11px] text-ink-faint">
          {/* Показываем только то, что требует внимания: когда всё в порядке,
              лишние индикаторы лишь отвлекают. */}
          {missingTools.length > 0 && (
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              className="flex items-center gap-1.5 rounded-lg bg-warn/12 px-2 py-1 text-warn"
              title={missingTools.map((tool) => `${tool.name}: ${tool.error}`).join(' · ')}
            >
              <AlertTriangle size={12} />
              Не найдено: {missingTools.map((tool) => tool.name).join(', ')}
            </button>
          )}
          {!connected && (
            <span className="flex items-center gap-1.5 text-warn" title="Связь с сервером потеряна — переподключаемся">
              <WifiOff size={12} />
              Нет связи
            </span>
          )}
          <button
            type="button"
            onClick={() => setSettingsOpen(true)}
            className="rounded-lg p-1.5 text-ink-dim hover:bg-surface-3 hover:text-ink"
            title="Настройки"
          >
            <SettingsIcon size={15} />
          </button>
          {chrome.custom && <WindowButtons maximized={chrome.maximized} />}
        </div>
      </header>

      {/* Рабочая область */}
      <div className="flex min-h-0 flex-1">
        <Sidebar onPickWorkspace={() => setWorkspacePicker(true)} />

        <main className="min-w-0 flex-1 overflow-hidden">
          {tab === 'download' ? (
            <DownloadPanel />
          ) : tab === 'compose' ? (
            <ComposeTab />
          ) : activeInfo ? (
            <div className="h-full">
              {isGif(activeInfo) ? (
                <GifView file={activeInfo} />
              ) : activeInfo.kind === 'image' ? (
                <ImageEditor
                  file={activeInfo}
                  edit={imageEdit}
                  preview={imagePreview}
                  squareCrop={imageFormat === 'ico'}
                  activeLayerId={activeLayerId}
                  onActiveLayerChange={setActiveLayerId}
                  onEditChange={setImageEdit}
                  onFocusChange={setImageFocus}
                  commitRef={imageCommit}
                />
              ) : (
                <MediaEditor
                  file={activeInfo}
                  trim={trim}
                  onTrimChange={setTrim}
                  fades={fades}
                  trackVolume={trackVolume}
                  onTrackVolumeChange={setTrackVolume}
                  onFadesChange={setFades}
                  streamCopy={streamCopy}
                  audioTrack={audioTrack}
                />
              )}
            </div>
          ) : infoLoading ? (
            <div className="flex h-full items-center justify-center">
              <Spinner size={20} />
            </div>
          ) : (
            <Empty
              icon={<Clapperboard size={44} />}
              title="Выберите файл слева"
              hint="Видео и звук откроются в плеере с таймлайном и метками In/Out, картинки — в панели оптимизации. Нужного файла ещё нет? Загляните на вкладку «Загрузка»."
            />
          )}
        </main>

        {/* Правая панель настроек экспорта: видна на вкладке «Обработка» всегда
            и не пересоздаётся при смене файла — без скачков ширины и мигания. */}
        {tab === 'library' && (
          <SideColumn side="right" min={260} max={340} className="flex shrink-0 flex-col border-l border-line-soft bg-surface">
            {activeInfo && activeInfo.kind === 'image' && !isGif(activeInfo) ? (
              <>
                <ImageObjectColumn
                  file={activeInfo}
                  edit={imageEdit}
                  focus={imageFocus}
                  activeLayerId={activeLayerId}
                  onActiveLayerChange={setActiveLayerId}
                  onEditChange={setImageEdit}
                  commit={() => imageCommit.current?.()}
                />
                {/* Панель сжатия не убираем, пока выбран объект, а прячем: она
                    держит просчитанное превью и выбор человека. */}
                <div className={imageFocus ? 'hidden' : 'flex min-h-0 flex-1 flex-col'}>
                  <ImagePanel
                    file={activeInfo}
                    edit={imageEdit}
                    activeLayerId={activeLayerId}
                    onActiveLayerChange={setActiveLayerId}
                    onEditChange={setImageEdit}
                    commit={() => imageCommit.current?.()}
                    onPreview={setImagePreview}
                    onFormatChange={setImageFormat}
                  />
                </div>
              </>
            ) : (
              <ExportPanel
                file={activeInfo}
                trim={trim}
                fades={fades}
                trackVolume={trackVolume}
                onStreamCopyChange={setStreamCopy}
                onAudioTrackChange={setAudioTrack}
              />
            )}
          </SideColumn>
        )}
      </div>

      <JobQueue />

      <TextContextMenu />

      <SettingsDialog
        open={settingsOpen}
        tab={settingsTab}
        onClose={() => {
          setSettingsOpen(false)
          setSettingsTab(null)
        }}
      />
      <FolderPicker
        open={workspacePicker}
        onClose={() => setWorkspacePicker(false)}
        title="Рабочая папка"
        onPick={(path) => void chooseWorkspace(path)}
      />

      {/* Всплывающие уведомления.

          Висят сверху по центру, а не в углу: справа внизу они ложились
          ровно на кнопки очереди — сравнение, папку и журнал, — и до них
          нельзя было дотянуться, пока плашки не пропадут сами. */}
      <div className="pointer-events-none fixed left-1/2 top-[58px] z-50 flex w-80 -translate-x-1/2 flex-col gap-2">
        {toasts.map((item) => (
          <div
            key={item.id}
            className={`animate-in-down pointer-events-auto flex items-start gap-2.5 rounded-xl border px-3 py-2.5 shadow-lg backdrop-blur ${
              item.tone === 'error'
                ? 'border-danger/40 bg-danger/12 text-danger'
                : item.tone === 'ok'
                  ? 'border-ok/35 bg-ok/10 text-ok'
                  : 'border-line bg-surface-2 text-ink-dim'
            }`}
          >
            {item.tone === 'error' ? (
              <AlertTriangle size={14} className="mt-0.5 shrink-0" />
            ) : item.tone === 'ok' ? (
              <CheckCircle2 size={14} className="mt-0.5 shrink-0" />
            ) : (
              <Info size={14} className="mt-0.5 shrink-0" />
            )}
            <p className="min-w-0 flex-1 select-text break-words text-[12px] leading-snug">{item.text}</p>
            <button
              type="button"
              onClick={() => dismissToast(item.id)}
              className="shrink-0 opacity-60 hover:opacity-100"
            >
              <X size={13} />
            </button>
          </div>
        ))}
      </div>
    </div>
  )
}

function TabButton({
  active,
  onClick,
  icon,
  label,
}: {
  active: boolean
  onClick: () => void
  icon: React.ReactNode
  label: string
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={`relative isolate flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-[12.5px] font-medium transition-colors ${
        active ? 'text-ink' : 'text-ink-faint hover:bg-surface-2 hover:text-ink-dim'
      }`}
    >
      {/* Открытая вкладка выделена маркером, как слово в роликах. */}
      {active && (
        <span className="absolute inset-x-[-1px] top-px bottom-0 -z-10 rotate-[-1.6deg] skew-x-[-4deg] rounded-[5px] bg-accent-strong" />
      )}
      {icon}
      {label}
    </button>
  )
}

/** GIF перегоняют в видео — у него своя панель, а не панель картинок. */
function isGif(file: FileInfo): boolean {
  return file.kind === 'image' && file.ext.toLowerCase() === 'gif'
}

/** Настройки выбранной на картинке надписи или заливки. */
function ImageObjectColumn({
  file,
  edit,
  focus,
  activeLayerId,
  onActiveLayerChange,
  onEditChange,
  commit,
}: {
  file: FileInfo
  edit: ImageEdit
  focus: ImageFocus
  activeLayerId: string
  onActiveLayerChange: (layerId: string) => void
  onEditChange: (edit: ImageEdit) => void
  commit: () => void
}) {
  const natural = { width: file.media?.width ?? 0, height: file.media?.height ?? 0 }
  const mark = focus?.type === 'text' ? edit.texts[focus.index] : undefined
  const box = focus?.type === 'box' ? edit.boxes[focus.index] : undefined
  if (!mark && !box) return null
  return (
    <div className="min-h-0 flex-1 overflow-y-auto px-4 py-4">
      {mark && focus && (
        <ImageTextPanel
          mark={mark}
          natural={natural}
          onCommit={commit}
          onChange={(patch) =>
            onEditChange({
              ...edit,
              texts: edit.texts.map((item, index) => (index === focus.index ? { ...item, ...patch } : item)),
            })
          }
        />
      )}
      {box && focus && (
        <ImageFillPanel
          box={box}
          natural={natural}
          onCommit={commit}
          onChange={(patch) => {
            // Цвет заливки запоминается: следующая встанет того же цвета.
            if (patch.color) localStorage.setItem(COLOR_KEY, patch.color)
            onEditChange({
              ...edit,
              boxes: edit.boxes.map((item, index) => (index === focus.index ? { ...item, ...patch } : item)),
            })
          }}
        />
      )}
      <div className="mt-6 border-t border-line-soft pt-5">
        <ImageLayersSection
          file={file}
          edit={edit}
          activeLayerId={activeLayerId}
          onActiveLayerChange={onActiveLayerChange}
          onEditChange={onEditChange}
          commit={commit}
        />
      </div>
    </div>
  )
}
