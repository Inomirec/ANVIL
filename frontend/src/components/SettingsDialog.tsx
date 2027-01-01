import { useEffect, useRef, useState } from 'react'
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronDown,
  Download,
  Gauge,
  Loader2,
  RefreshCw,
  SlidersHorizontal,
  Sparkles,
  XCircle,
  type LucideIcon,
} from 'lucide-react'
import { api, type StorageSummary } from '../lib/api'
import { humanSize, plural } from '../lib/format'
import { loadPrefs, savePrefs } from '../lib/prefs'
import type { ToolInfo } from '../lib/types'
import { refreshOcr, useOcr } from '../lib/ocr'
import { refreshSpeech, useSpeech } from '../lib/speech'
import { useStore } from '../store'
import { Button, Dropdown, Modal, NumberField, QuietHints, Section, Segmented, Select, Spinner, Toggle } from './ui'

/** Инструменты, которые протухают и требуют обновления. */
const UPDATABLE = new Set(['yt-dlp', 'gallery-dl'])

type UpdateInfo = { current: string | null; latest: string | null; state: string }

/** Кэш фоновых данных настроек: прогреваются сразу после запуска, чтобы при
 * открытии настроек и переключении вкладок не мигали заглушки «Считаю…» /
 * «Проверяю…» / «Показать микрофоны». */
let knownVersions: Record<string, UpdateInfo> | null = null
let versionsCheckedAt = 0
let knownStorage: StorageSummary | null = null
let knownMics: { value: string; label: string }[] | null = null
let micsChecked = false
let preloaded = false

async function readAudioInputs() {
  if (!navigator.mediaDevices?.enumerateDevices) return []
  return (await navigator.mediaDevices.enumerateDevices()).filter(
    (item) => item.kind === 'audioinput' && item.deviceId !== 'default' && item.deviceId !== 'communications',
  )
}

/** Тихий прогрев данных настроек в фоне сразу после старта программы. */
export function preloadSettingsData(): void {
  if (preloaded) return
  preloaded = true
  void api
    .storage()
    .then((found) => {
      knownStorage = found
    })
    .catch(() => undefined)
  void readAudioInputs()
    .then((found) => {
      if (found.every((item) => item.label)) {
        knownMics = found.map((item) => ({ value: item.deviceId, label: item.label }))
      }
      micsChecked = true
    })
    .catch(() => {
      micsChecked = true
    })
  void api
    .toolUpdates()
    .then((found) => {
      knownVersions = found
      versionsCheckedAt = Date.now()
    })
    .catch(() => undefined)
}

/** Столбик замеров: сколько заняла пробная пачка при каждом значении. */
function MeasuredTable({
  title,
  rows,
  best,
  count,
  forms,
}: {
  title: string
  rows: { level: number; seconds: number }[]
  best: number
  count: number
  forms: [string, string, string]
}) {
  if (!rows.length) return null
  const slowest = Math.max(...rows.map((row) => row.seconds))
  return (
    <div>
      <span className="label">{title}</span>
      <div className="space-y-1">
        {rows.map((row) => (
          <div key={row.level} className="flex items-center gap-2 text-[11px]">
            <span className={`w-14 shrink-0 tabular-nums ${row.level === best ? 'text-ok' : 'text-ink-faint'}`}>
              по {row.level}
            </span>
            <span className="h-1.5 min-w-0 flex-1 overflow-hidden rounded-full bg-surface-3">
              <span
                className={`block h-full rounded-full ${row.level === best ? 'bg-ok' : 'bg-ink-faint/40'}`}
                style={{ width: `${(row.seconds / slowest) * 100}%` }}
              />
            </span>
            <span className="w-12 shrink-0 text-right tabular-nums text-ink-faint">
              {row.seconds.toFixed(1)} с
            </span>
          </div>
        ))}
      </div>
      <p className="mt-1 text-[11px] text-ink-faint">
        Одна и та же пачка из {count} {plural(count, forms)} при разном числе задач. Чем
        короче полоска, тем быстрее.
      </p>
    </div>
  )
}

type SettingsTab = 'main' | 'download' | 'speed' | 'neural'

const SETTINGS_TABS: { value: SettingsTab; label: string; icon: LucideIcon }[] = [
  { value: 'main', label: 'Основные', icon: SlidersHorizontal },
  { value: 'download', label: 'Скачивание', icon: Download },
  { value: 'speed', label: 'Быстродействие', icon: Gauge },
  { value: 'neural', label: 'Нейросети', icon: Sparkles },
]

function savedTab(): SettingsTab {
  try {
    const saved = localStorage.getItem('sgh.settingsTab')
    return SETTINGS_TABS.some((item) => item.value === saved) ? (saved as SettingsTab) : 'main'
  } catch {
    return 'main'
  }
}

export function SettingsDialog({
  open,
  onClose,
  tab: asked,
}: {
  open: boolean
  onClose: () => void
  /** Какую вкладку открыть — когда настройки открывают ради чего-то одного. */
  tab?: SettingsTab | null
}) {
  const [tab, setTab] = useState<SettingsTab>(savedTab)
  const panel = (name: SettingsTab) =>
    tab === name ? '' : 'invisible opacity-0 pointer-events-none [&_*]:!transition-none'
  useEffect(() => {
    if (open && asked) setTab(asked)
  }, [open, asked])
  const settings = useStore((state) => state.settings)
  const status = useStore((state) => state.status)
  const toast = useStore((state) => state.toast)
  const refreshSettings = useStore((state) => state.refreshSettings)
  const refreshStatus = useStore((state) => state.refreshStatus)
  const refreshLibrary = useStore((state) => state.refreshLibrary)

  const jobs = useStore((state) => state.jobs)
  const revealQueue = useStore((state) => state.revealQueue)

  const [benchId, setBenchId] = useState<string | null>(null)
  const [applying, setApplying] = useState(false)
  const [updating, setUpdating] = useState<string | null>(null)
  const [versions, setVersions] = useState<Record<string, UpdateInfo>>(() => knownVersions ?? {})
  const [checking, setChecking] = useState(false)

  // Если фоновый прогрев уже успел узнать версии, показываем их сразу без
  // мигания «проверяю свежесть…»; обновляем тихо, если прошло больше 10 минут.
  useEffect(() => {
    if (!open) return
    if (knownVersions) {
      setVersions(knownVersions)
      if (Date.now() - versionsCheckedAt < 10 * 60_000) return
    } else {
      setChecking(true)
    }
    let alive = true
    api
      .toolUpdates()
      .then((fresh) => {
        knownVersions = fresh
        versionsCheckedAt = Date.now()
        if (alive) setVersions(fresh)
      })
      .catch(() => {
        if (alive && !knownVersions) setVersions({})
      })
      .finally(() => {
        if (alive) setChecking(false)
      })
    return () => {
      alive = false
    }
  }, [open])

  // Замер идёт обычной задачей очереди, поэтому его состояние приходит
  // оттуда же, что и у остальных, — отдельного опроса не нужно.
  const bench = benchId ? jobs.find((job) => job.id === benchId) : undefined
  const benchRunning = bench?.status === 'queued' || bench?.status === 'running'
  const measured = bench?.status === 'done' ? bench.meta : null

  // Очереди получают своё число задач при запуске программы. Если настройку
  // с тех пор поменяли, показываем, чем живёт очередь сейчас, и предлагаем
  // применить — перезапускать программу ради этого не нужно.
  const pools = status?.pools
  const pending =
    Boolean(pools) &&
    (pools!.encode !== settings?.export.concurrency ||
      (pools!.gpu !== undefined && pools!.gpu !== settings?.export.gpu_concurrency) ||
      pools!.image !== settings?.export.image_concurrency)
  // Видеокарта есть — у неё своё число и своя строка замера.
  const gpu = Boolean(status?.gpuAvailable)
  // Видеокарту сервер проверяет только по просьбе — пара секунд пробного
  // кодирования. Открыли «Быстродействие», а проверки ещё не было — просим:
  // иначе строки про видеокарту не показались бы и у тех, у кого она есть.
  const hardwareKnown = Object.keys(status?.hardware ?? {}).length > 0
  useEffect(() => {
    if (open && tab === 'speed' && !hardwareKnown) void refreshStatus()
  }, [open, tab, hardwareKnown, refreshStatus])

  const [folderDraft, setFolderDraft] = useState<string | null>(null)
  const [suffixDraft, setSuffixDraft] = useState<string | null>(null)

  if (!settings) return null

  async function applyPools() {
    setApplying(true)
    try {
      await api.applyPools()
      await refreshStatus()
      toast('Настройки применены — перезапускать программу не нужно', 'ok')
    } catch (error) {
      toast((error as Error).message, 'error')
    } finally {
      setApplying(false)
    }
  }

  async function measure() {
    try {
      const job = await api.benchmark()
      setBenchId(job.id)
      revealQueue()
    } catch (error) {
      toast((error as Error).message, 'error')
    }
  }

  async function applyMeasured() {
    if (!measured) return
    await patch({
      export: {
        concurrency: measured.videoBest,
        ...(measured.gpuBest ? { gpu_concurrency: measured.gpuBest } : {}),
        image_concurrency: measured.imageBest,
      },
    })
    setBenchId(null)
    await applyPools()
  }

  async function patch(value: Record<string, unknown>) {
    try {
      await api.patchSettings(value)
      await refreshSettings()
      void refreshLibrary()
    } catch (error) {
      toast((error as Error).message, 'error')
    }
  }

  /** Перепроверяет инструменты и версии, а результат озвучивает. */
  async function recheck() {
    setChecking(true)
    try {
      await refreshStatus()
      const fresh = await api.toolUpdates(true)
      knownVersions = fresh
      versionsCheckedAt = Date.now()
      setVersions(fresh)

      const outdated = Object.entries(fresh)
        .filter(([, info]) => info.state === 'outdated')
        .map(([name]) => name)
      if (outdated.length) {
        toast(`Есть обновление: ${outdated.join(', ')}`, 'info')
      } else {
        toast('Все инструменты на месте и актуальны', 'ok')
      }
    } catch (error) {
      toast((error as Error).message, 'error')
    } finally {
      setChecking(false)
    }
  }

  async function upgrade(tool: string) {
    setUpdating(tool)
    try {
      const result = await api.updateTool(tool)
      toast(
        result.ok ? `${tool} обновлён до ${result.version}` : 'Обновление не удалось',
        result.ok ? 'ok' : 'error',
      )
      await refreshStatus()
      const fresh = await api.toolUpdates(true)
      knownVersions = fresh
      versionsCheckedAt = Date.now()
      setVersions(fresh)
    } catch (error) {
      toast((error as Error).message, 'error')
    } finally {
      setUpdating(null)
    }
  }

  return (
    <>
      <Modal open={open} onClose={onClose} title="Настройки" sidebar>
        <div className="flex gap-5">
        {/* Главы — колонкой слева, настройки главы — справа. В одном списке
            было намешано всё подряд, и найти нужное было трудно. Открытая
            глава запоминается; колонка стоит на месте при прокрутке. */}
        <nav className="w-40 shrink-0 border-r border-line-soft pr-3">
          <div className="sticky top-0 space-y-0.5">
            {SETTINGS_TABS.map(({ value, label, icon: Icon }) => (
              <button
                key={value}
                type="button"
                onClick={() => {
                  setTab(value)
                  try {
                    localStorage.setItem('sgh.settingsTab', value)
                  } catch {
                    // Без памяти откроется первая глава — не беда.
                  }
                }}
                className={`flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-[12.5px] transition-colors ${
                  tab === value
                    ? 'bg-surface-3 font-medium text-ink'
                    : 'text-ink-faint hover:bg-surface-2 hover:text-ink-dim'
                }`}
              >
                <Icon size={14} className={`shrink-0 ${tab === value ? 'text-accent-soft' : ''}`} />
                <span className="truncate">{label}</span>
              </button>
            ))}
          </div>
        </nav>
        {/* Строки главы прижаты к верху (``content-start``): иначе короткая
            глава растягивала их до высоты самой длинной — с дырами посередине.
            Все главы лежат в одной клетке сетки, видна одна: окно берёт
            высоту самой длинной и не прыгает при переключении, а пустоты под
            короткой главой не больше, чем нужно. Растёт само — до 86% экрана,
            дальше глава прокручивается внутри. */}
        <div className="grid min-w-0 flex-1">
          <div className={`grid content-start gap-7 ${panel('main')}`} style={{ gridArea: '1 / 1' }} aria-hidden={tab !== 'main'}>
            <div className="space-y-7">
            <Section title="Версия программы">
              <AppVersionRow open={open} currentFallback={status?.version} />
            </Section>

            <Section title="Название создаваемой подпапки">
              <input
                className="field font-mono text-[12px]"
                value={
                  folderDraft ??
                  (settings.export.output_folder === 'Обработанное'
                    ? ''
                    : settings.export.output_folder ?? '')
                }
                placeholder="Обработанное"
                onChange={(event) => setFolderDraft(event.target.value)}
                onBlur={() => {
                  if (folderDraft === null) return
                  void patch({ export: { output_folder: folderDraft.trim() } })
                  setFolderDraft(null)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') (event.target as HTMLInputElement).blur()
                }}
              />
            </Section>

            {/* Слово в приписке: пусто — «anvil». Название пресета идёт
                следом всегда: «_anvil_баланс», «_моё_баланс». В подсказке поля
                — одно слово, а не формула: по «_anvil_баланс, …» люди
                вписывали бы всю формулу целиком. */}
            <Section title="Приписка для обработанных файлов">
              <input
                className="field font-mono text-[12px]"
                value={suffixDraft ?? settings.export.file_suffix ?? ''}
                placeholder="anvil"
                onChange={(event) => setSuffixDraft(event.target.value)}
                onBlur={() => {
                  if (suffixDraft === null) return
                  void patch({ export: { file_suffix: suffixDraft } })
                  setSuffixDraft(null)
                }}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') (event.target as HTMLInputElement).blur()
                }}
              />
            </Section>

            </div>
            <div className="space-y-7">
            <Section title="Микрофон">
              <MicPicker />
            </Section>

            <Section title="Доп настройки">
              <Toggle
                checked={settings.hints ?? true}
                onChange={(value) => void patch({ hints: value })}
                label="Подсказки"
                hint="Включает или отключает отображение всплывающих подсказок при наведении на объект интерфейса."
              />
            </Section>

            <Section title="Место на диске">
              <StorageRow open={open} />
            </Section>

            </div>
          </div>
          <div className={`grid content-start gap-7 ${panel('download')}`} style={{ gridArea: '1 / 1' }} aria-hidden={tab !== 'download'}>
            <div className="space-y-7">
            <Section title="Инструменты">
              <div className="space-y-1.5">
                {/* Только то, что обновлять нужно: загрузчики ломаются вместе
                    с сайтами. ffmpeg и Deno от сайтов не зависят — их видно,
                    только если с ними беда. */}
                {Object.entries(status?.tools ?? {})
                  .filter(([name, tool]) => UPDATABLE.has(name) || !tool.available)
                  .map(([name, tool]) => (
                  <ToolRow
                    key={name}
                    tool={tool}
                    update={versions[name]}
                    checking={checking && UPDATABLE.has(name)}
                    updating={updating === name}
                    onUpdate={UPDATABLE.has(name) ? () => void upgrade(name) : undefined}
                  />
                ))}
              </div>
              <Button onClick={() => void recheck()} disabled={checking} className="w-full">
                {checking ? <Spinner size={13} /> : <RefreshCw size={13} />}
                Проверить обновления
              </Button>
            </Section>

            </div>
            <div className="space-y-7">
            <Section title="Загрузка">
              <CookiesField />

              <QuietHints>
                <Toggle
                  checked={settings.download.proxy_enabled}
                  onChange={(value) => void patch({ download: { proxy_enabled: value } })}
                  label="Качать через прокси"
                  hint="Адрес сохраняется, даже когда переключатель выключен — стирать его не нужно."
                />
              </QuietHints>
              <input
                className="field font-mono text-[12px]"
                value={settings.download.proxy ?? ''}
                placeholder="Пример: socks5://127.0.0.1:1080"
                disabled={!settings.download.proxy_enabled}
                onChange={(event) => void patch({ download: { proxy: event.target.value || null } })}
              />
            </Section>

            </div>
          </div>
          <div className={`grid content-start gap-7 ${panel('speed')}`} style={{ gridArea: '1 / 1' }} aria-hidden={tab !== 'speed'}>
            <div className="space-y-7">
            <Section title="Обработка">
              {/* Все числа — одной строкой: в них одна-две цифры, и отдельное
                  поле во всю ширину на каждое съедало место зря. Описания — в
                  подсказках при наведении. Видеокарты нет — её поля тоже. */}
              <QuietHints>
                <div className={`grid gap-2 ${gpu ? 'grid-cols-3' : 'grid-cols-2'}`}>
                  <div className={gpu ? 'col-span-2' : ''}>
                    <span className="label text-center">Видео одновременно</span>
                    <div className={`grid gap-2 ${gpu ? 'grid-cols-2' : ''}`}>
                      <NumberField
                        value={settings.export.concurrency}
                        min={1}
                        max={8}
                        suffix="процессор"
                        onChange={(value) => void patch({ export: { concurrency: value } })}
                        hint="Сколько видео кодировать разом на процессоре. Кодирование занимает его целиком, поэтому больше одного за раз помогает не всем."
                      />
                      {gpu && (
                        <NumberField
                          value={settings.export.gpu_concurrency}
                          min={1}
                          max={8}
                          suffix="видеокарта"
                          onChange={(value) => void patch({ export: { gpu_concurrency: value } })}
                          hint="Сколько видео кодировать разом на видеокарте — для видео с галочкой «Кодировать на видеокарте», у них своя очередь. Процессор при этом свободнее, и разом обычно идёт больше."
                        />
                      )}
                    </div>
                  </div>
                  <div>
                    <span className="label text-center">Картинок</span>
                    {/* Картинки видеокарта не сжимает — число одно. */}
                    <NumberField
                      value={settings.export.image_concurrency}
                      min={1}
                      max={16}
                      suffix="разом"
                      onChange={(value) => void patch({ export: { image_concurrency: value } })}
                      hint="Сколько картинок сжимать разом. Картинка маленькая, и на хорошем процессоре их идёт много. Видеокарта картинки не сжимает."
                    />
                  </div>
                </div>
              </QuietHints>

              {pending && (
                <div className="space-y-2 rounded-xl bg-warn/10 px-3 py-2.5 ring-1 ring-warn/25">
                  <p className="text-[11.5px] leading-snug text-warn">
                    Очередь пока работает по-старому: видео по {pools?.encode},
                    {gpu && ` на видеокарте по ${pools?.gpu},`} картинки по {pools?.image}. Новые
                    числа начнут действовать, когда вы их примените.
                  </p>
                  <Button
                    tone="primary"
                    onClick={() => void applyPools()}
                    disabled={applying}
                    className="w-full"
                  >
                    {applying ? <Spinner size={13} /> : <Check size={13} />}
                    Применить настройку
                  </Button>
                  <p className="text-[11px] leading-snug text-ink-faint">
                    Файлы, которые уже обрабатываются, спокойно дойдут до конца — новое
                    число подхватят следующие.
                  </p>
                </div>
              )}

              <div className="space-y-2 rounded-xl bg-surface-2 px-3 py-2.5">
                <Button
                  onClick={() => void measure()}
                  disabled={benchRunning}
                  className="w-full"
                >
                  {benchRunning ? <Spinner size={13} /> : <Gauge size={13} />}
                  {benchRunning ? 'Идёт замер…' : 'Подобрать под мой компьютер'}
                </Button>

                {benchRunning && (
                  <p className="text-[11px] leading-snug text-ink-faint">
                    {bench?.message || 'Запускаю'} · {Math.round((bench?.progress ?? 0) * 100)}%
                    <br />
                    Займёт около минуты. Программа прогонит пробную пачку при разном числе
                    задач и выберет, где прирост заканчивается.
                  </p>
                )}

                {bench?.status === 'error' && (
                  <p className="text-[11px] leading-snug text-danger">
                    Замер не удался: {bench.error}
                  </p>
                )}

                {measured && (
                  <div className="space-y-2">
                    <MeasuredTable
                      title="Видео"
                      rows={measured.video ?? []}
                      best={measured.videoBest}
                      count={measured.clips ?? 4}
                      forms={['ролик', 'ролика', 'роликов']}
                    />
                    {measured.gpuBest && (
                      <MeasuredTable
                        title="Видео на видеокарте"
                        rows={measured.gpu ?? []}
                        best={measured.gpuBest}
                        count={measured.gpuClips ?? 8}
                        forms={['ролик', 'ролика', 'роликов']}
                      />
                    )}
                    <MeasuredTable
                      title="Картинки"
                      rows={measured.image ?? []}
                      best={measured.imageBest}
                      count={measured.images ?? 12}
                      forms={['картинка', 'картинки', 'картинок']}
                    />
                    <p className="text-[11px] leading-snug text-ink-faint">
                      Выбрано не самое быстрое число, а самое маленькое из тех, что почти не
                      уступают: разница в пару процентов не стоит того, чтобы занимать
                      компьютер сильнее.
                    </p>
                    <div className="flex gap-2">
                      <Button tone="primary" onClick={() => void applyMeasured()} className="flex-1">
                        {measured.gpuBest
                          ? `Поставить ${measured.videoBest}, ${measured.gpuBest} и ${measured.imageBest}`
                          : `Поставить ${measured.videoBest} и ${measured.imageBest}`}
                      </Button>
                      <Button onClick={() => setBenchId(null)}>Не менять</Button>
                    </div>
                  </div>
                )}

                {!benchRunning && !measured && bench?.status !== 'error' && (
                  <p className="text-[11px] leading-snug text-ink-faint">
                    Программа сама прогонит пробную пачку и подберёт числа под ваш
                    компьютер{gpu && ' — процессор и видеокарту отдельно'}. Занимает около
                    минуты; очередь при этом должна быть пуста.
                  </p>
                )}
              </div>
            </Section>
            </div>
            <div className="space-y-7">
            <Section title="Кадры на таймлайне">
              <TimelineFrames />
            </Section>
            <Section title="Качество при ведении иглы">
              <ScrubQualityOption />
            </Section>
            <Section title="Просмотр монтажа">
              <PreviewOptions gpu={gpu} />
            </Section>

            </div>
          </div>
          <div className={`max-w-xl space-y-7 ${panel('neural')}`} style={{ gridArea: '1 / 1' }} aria-hidden={tab !== 'neural'}>
            <Section title="Распознавание речи">
              <SpeechPicker onPatch={patch} />
            </Section>
            <Section title="Текст в кадре · OCR">
              <OcrPicker />
            </Section>

          </div>
        </div>
        </div>
      </Modal>

    </>
  )
}

function ToolRow({
  tool,
  update,
  checking,
  updating,
  onUpdate,
}: {
  tool: ToolInfo
  update?: UpdateInfo
  checking: boolean
  updating: boolean
  onUpdate?: () => void
}) {
  const outdated = update?.state === 'outdated'

  let note: string
  if (!tool.available) note = tool.error ?? 'не найден'
  else if (!onUpdate) note = tool.version ?? ''
  else if (checking) note = `${tool.version} · проверяю свежесть…`
  else if (outdated) note = `${tool.version} → доступна ${update?.latest}`
  else if (update?.state === 'current') note = `${tool.version} · актуальная версия`
  else note = tool.version ?? ''

  return (
    <div className="flex items-center gap-2.5 rounded-lg bg-surface-2 px-3 py-2">
      {tool.available ? (
        <CheckCircle2 size={14} className={`shrink-0 ${outdated ? 'text-warn' : 'text-ok'}`} />
      ) : (
        <XCircle size={14} className="shrink-0 text-danger" />
      )}
      <div className="min-w-0 flex-1">
        <p className="text-[12.5px] font-medium">{tool.name}</p>
        <p
          className={`truncate text-[10.5px] ${outdated ? 'text-warn' : 'text-ink-faint'}`}
          title={tool.path ?? tool.error ?? ''}
        >
          {note}
        </p>
      </div>
      {/* Кнопка появляется только когда обновляться действительно есть куда. */}
      {onUpdate && (outdated || !tool.available) && (
        <button
          type="button"
          onClick={onUpdate}
          disabled={updating}
          className="shrink-0 rounded-lg bg-accent/20 px-2 py-1 text-[11px] text-accent-soft hover:bg-accent/30 disabled:opacity-40"
        >
          {updating ? <Spinner size={11} /> : 'Обновить'}
        </button>
      )}
    </div>
  )
}


/**
 * Доступ к сайтам, которые не отдают файлы кому попало.
 *
 * Слово «куки» человеку знакомо только по всплывашкам «сайт использует
 * cookie», поэтому объясняем не термин, а причину: сайты научились отличать
 * браузер от программы и требуют доказательства, что запрос от вошедшего
 * пользователя. Способа три — войти в YouTube окном программы, прочитать
 * Firefox или взять файл, и они разведены переключателем, а не свалены в
 * один список.
 */
function CookiesField() {
  const settings = useStore((state) => state.settings)
  const refreshSettings = useStore((state) => state.refreshSettings)
  const toast = useStore((state) => state.toast)
  const [busy, setBusy] = useState(false)
  // Окно входа открыто: запрос ждёт, пока человек войдёт или закроет его.
  const [loggingIn, setLoggingIn] = useState(false)
  const inputRef = useRef<HTMLInputElement>(null)

  // Что ответил сам YouTube на проверку. Разбор файла говорит лишь о том, что
  // в нём лежит; действителен ли вход, знает только сайт. Состояние объявлено
  // до выхода по пустым настройкам: хуки нельзя прятать за условием.
  const [checked, setChecked] = useState<{ state: string; message: string } | null>(null)
  const [checking, setChecking] = useState(false)

  async function check() {
    setChecking(true)
    setChecked(null)
    try {
      setChecked(await api.checkCookies())
    } catch (error) {
      setChecked({ state: 'unknown', message: (error as Error).message })
    } finally {
      setChecking(false)
    }
  }

  if (!settings) return null
  const file = settings.download.cookies_file
  // «Годится» — это не «файл есть»: YouTube смотрит на свою метку входа, а
  // его собственный ответ на проверку важнее любого разбора файла.
  const youtubeReady = checked
    ? checked.state === 'ok'
    : settings.cookiesYoutube === 'ok'
  const browser = settings.download.cookies_from_browser
  const mode: 'off' | 'login' | 'firefox' | 'file' = settings.cookiesLogin
    ? 'login'
    : file
      ? 'file'
      : browser
        ? 'firefox'
        : 'off'

  async function login() {
    setChecked(null)
    setLoggingIn(true)
    try {
      const result = await api.loginYoutube()
      await refreshSettings()
      // Вошли — сразу спрашиваем YouTube, как и после замены файла.
      if (result.ok) void check()
    } catch (error) {
      toast((error as Error).message, 'error')
    } finally {
      setLoggingIn(false)
    }
  }

  async function choose(next: 'off' | 'login' | 'firefox' | 'file') {
    setChecked(null)
    if (next === 'login') {
      void login()
      return
    }
    if (next === 'file') {
      inputRef.current?.click()
      return
    }
    setBusy(true)
    try {
      if (file) await api.clearCookies()
      await api.patchSettings({
        download: { cookies_from_browser: next === 'firefox' ? 'firefox' : null },
      })
      await refreshSettings()
    } catch (error) {
      toast((error as Error).message, 'error')
    } finally {
      setBusy(false)
    }
  }

  async function upload(chosen: File) {
    setBusy(true)
    // Ответ на прежний файл к новому отношения не имеет: он висел и после
    // замены кук, и выходило, что программа ругается на то, чего уже нет.
    setChecked(null)
    try {
      const result = await api.uploadCookies(chosen)
      await refreshSettings()
      toast(`Файл принят (${Math.round(result.size / 1024)} КБ)`, 'ok')
      // Меняют куки ровно затем, чтобы вход заработал, — значит и спросить
      // YouTube надо сразу, не дожидаясь неудачной загрузки.
      void check()
    } catch (error) {
      toast((error as Error).message, 'error')
    } finally {
      setBusy(false)
      if (inputRef.current) inputRef.current.value = ''
    }
  }

  return (
    <div>
      <p className="mb-3 text-[11px] leading-snug text-ink-faint">
        YouTube очень внимательно следит за тем, чтобы видео с их платформы никто
        не мог скачать. Все подозрительные запросы тут же отклоняются. Чтобы
        обойти систему защиты, программе необходимо притвориться пользователем.
        Здесь-то и пригодятся cookies.
      </p>

      <span className="label">Откуда программе брать cookies?</span>
      {/* Переключение убирает загруженный файл — так задумано, чтобы не
          гадать, какой из двух способов сработал. Об этом — в подсказке. */}
      {/* Ширина по подписи: «Вход в YouTube» длиннее соседей и в равной
          доле обрезался до «Вход в YouTu…». */}
      <Segmented<'off' | 'login' | 'firefox' | 'file'>
        fit
        value={loggingIn ? 'login' : mode}
        onChange={(value) => void choose(value)}
        options={[
          { value: 'off', label: 'Без них', title: 'Пока всё качается — можно не трогать' },
          ...(settings.canLogin
            ? [
                {
                  value: 'login' as const,
                  label: 'Вход в YouTube',
                  title: 'Войти в свой аккаунт YouTube прямо в окне программы — ни расширение, ни второй браузер не нужны. Открывает скачивание только с YouTube: для других сайтов нужен Firefox или файл',
                },
              ]
            : []),
          {
            value: 'firefox',
            label: 'Firefox',
            title: 'Программа сама прочитает ваш Firefox. Загруженный файл при этом убирается из программы',
          },
          {
            value: 'file',
            label: 'Файл',
            title: 'Подходит любому браузеру. Выбор другого способа потом уберёт файл из программы — ваш исходный файл останется на месте',
          },
        ]}
      />

      {mode === 'file' && !loggingIn && (
        <>
          <div
            className={`mt-2 flex items-center gap-2 rounded-lg px-3 py-2 text-[12px] text-ink-dim ring-1 ${
              youtubeReady ? 'bg-ok/10 ring-ok/25' : 'bg-warn/10 ring-warn/30'
            }`}
          >
            {youtubeReady ? (
              <CheckCircle2 size={14} className="shrink-0 text-ok" />
            ) : (
              <AlertTriangle size={14} className="shrink-0 text-warn" />
            )}
            <span className="min-w-0 flex-1">
              {settings.cookiesYoutube === 'missing'
                ? 'Файл не найден — выберите его заново'
                : youtubeReady
                  ? 'Файл загружен и используется'
                  : 'Файл загружен, но YouTube его не примет'}
            </span>
            <button
              type="button"
              onClick={() => void check()}
              disabled={busy || checking}
              className="shrink-0 text-ink-faint hover:text-ink disabled:opacity-40"
            >
              {checking ? 'Спрашиваю…' : 'Проверить'}
            </button>
            <button
              type="button"
              onClick={() => inputRef.current?.click()}
              disabled={busy}
              className="shrink-0 text-ink-faint hover:text-ink disabled:opacity-40"
            >
              Заменить
            </button>
          </div>
          {/* Ответ самого YouTube. Куки стареют молча: в файле они значатся
              годными ещё год, а вход уже отозван — понять это можно только
              спросив у сайта. */}
          {checked && (
            <p
              className={`mt-1.5 text-[11px] leading-snug ${
                checked.state === 'ok' ? 'text-ok' : 'text-warn'
              }`}
            >
              {checked.message}
            </p>
          )}
          {/* Сказать про это надо здесь и сразу: иначе человек узнаёт о беде
              только когда ролик не скачался, и думает на программу. */}
          {!youtubeReady && !checked && settings.cookiesYoutube !== 'missing' && (
            <p className="mt-1.5 text-[11px] leading-snug text-ink-faint">
              В файле нет метки входа в YouTube — по таким кукам он видит гостя.
              Она появляется, только если куки выгружены прямо со страницы
              youtube.com, где выполнен вход: откройте её, проверьте, что вверху
              справа ваш значок, и выгрузите куки заново.
            </p>
          )}
        </>
      )}

      {(mode === 'login' || loggingIn) && (
        <>
          <div
            className={`mt-2 flex items-center gap-2 rounded-lg px-3 py-2 text-[12px] text-ink-dim ring-1 ${
              loggingIn ? 'ring-line' : youtubeReady ? 'bg-ok/10 ring-ok/25' : 'bg-warn/10 ring-warn/30'
            }`}
          >
            {loggingIn ? (
              <Loader2 size={14} className="shrink-0 animate-spin text-accent-soft" />
            ) : youtubeReady ? (
              <CheckCircle2 size={14} className="shrink-0 text-ok" />
            ) : (
              <AlertTriangle size={14} className="shrink-0 text-warn" />
            )}
            <span className="min-w-0 flex-1">
              {loggingIn
                ? 'Войдите в открывшемся окне — оно закроется само'
                : youtubeReady
                  ? 'Вход в YouTube выполнен'
                  : 'YouTube не видит вход — войдите заново'}
            </span>
            {!loggingIn && (
              <>
                <button
                  type="button"
                  onClick={() => void check()}
                  disabled={busy || checking}
                  className="shrink-0 text-ink-faint hover:text-ink disabled:opacity-40"
                >
                  {checking ? 'Спрашиваю…' : 'Проверить'}
                </button>
                <button
                  type="button"
                  onClick={() => void login()}
                  disabled={busy}
                  className="shrink-0 text-ink-faint hover:text-ink disabled:opacity-40"
                >
                  Войти заново
                </button>
              </>
            )}
          </div>
          {checked && (
            <p
              className={`mt-1.5 text-[11px] leading-snug ${
                checked.state === 'ok' ? 'text-ok' : 'text-warn'
              }`}
            >
              {/* Совет проверки написан для файла — у входа окном свой. */}
              {checked.state === 'rejected'
                ? 'YouTube видит гостя: вход отозван. Нажмите «Войти заново».'
                : checked.message}
            </p>
          )}
        </>
      )}

      {mode === 'firefox' && (
        <p className="mt-2 text-[11px] leading-snug text-ink-faint">
          Недостаточно лишь скачать браузер. Для корректной работы вы также
          должны быть авторизованы на странице, откуда собираетесь скачивать
          медиафайл. К сожалению, другие браузеры шифруют cookies, так что они
          не подойдут.
        </p>
      )}

      <input
        ref={inputRef}
        type="file"
        accept=".txt,text/plain"
        className="hidden"
        onChange={(event) => {
          const chosen = event.target.files?.[0]
          if (chosen) void upload(chosen)
        }}
      />

      {/* При входе окном файл не нужен — и объяснять, как его добыть, незачем. */}
      {mode !== 'login' && !loggingIn && (
        <details className="mt-2 text-[11px] leading-snug text-ink-faint" open={mode === 'file' && !file}>
          <summary className="cursor-pointer select-none hover:text-ink-dim">
            Как получить файл
          </summary>
          <ol className="mt-1.5 list-decimal space-y-1.5 pl-4">
            <li>
              Установите расширение{' '}
              <button
                type="button"
                onClick={() => void api.openLink('cookies-extension-chrome')}
                className="text-accent-soft underline decoration-dotted underline-offset-2 hover:text-accent"
              >
                Get cookies.txt LOCALLY
              </button>{' '}
              для браузера. Для Firefox есть своя{' '}
              <button
                type="button"
                onClick={() => void api.openLink('cookies-extension-firefox')}
                className="text-accent-soft underline decoration-dotted underline-offset-2 hover:text-accent"
              >
                версия
              </button>
              .
            </li>
            <li>Откройте расширение.</li>
            <li>
              Нажмите <span className="text-ink-dim">«Export All Cookies»</span>.
            </li>
            <li>Скачанный файл скормите программе через кнопку «Файл».</li>
          </ol>
        </details>
      )}
    </div>
  )
}

/**
 * Кадры на дорожке видео в медиатеке. По склейкам программа читает ролик
 * целиком — на часовом фильме это минуты работы процессора (кадров не
 * больше полутора тысяч, так что памяти это не съест). «Редко» берёт только
 * опорные кадры и готово почти сразу.
 */
/**
 * Микрофон для записи голоса в монтаже.
 *
 * Названия микрофонов браузер отдаёт, только когда микрофон уже включали.
 * Поэтому список сначала тот, что есть; без названий — кнопка, которая на
 * мгновение включает микрофон и узнаёт их. Сама по себе настройка микрофон
 * не трогает: иначе он загорался бы при каждом открытии настроек.
 */
/**
 * Список микрофонов, узнанный в прошлый раз. Windows отдаёт его не сразу, и
 * строка сначала показывала кнопку «Показать микрофоны», а через миг —
 * список: при каждом открытии настроек она дёргалась.
 */
function MicPicker() {
  const [device, setDevice] = useState(() => loadPrefs().micDevice ?? '')
  const [list, setShownList] = useState<{ value: string; label: string }[] | null>(() => knownMics)
  const [checked, setChecked] = useState(() => micsChecked)
  const setList = (value: { value: string; label: string }[]) => {
    knownMics = value
    micsChecked = true
    setShownList(value)
    setChecked(true)
  }
  const [error, setError] = useState<string | null>(null)

  useEffect(() => {
    let alive = true
    void readAudioInputs()
      .then((found) => {
        if (!alive) return
        if (found.every((item) => item.label)) {
          setList(found.map((item) => ({ value: item.deviceId, label: item.label })))
        } else {
          micsChecked = true
          setChecked(true)
        }
      })
      .catch(() => {
        micsChecked = true
        if (alive) setChecked(true)
      })
    return () => {
      alive = false
    }
  }, [])

  const options = [{ value: '', label: 'Как в Windows (по умолчанию)' }, ...(list ?? [])]
  const shown = options.find((item) => item.value === device)?.label ?? 'Выбранный раньше (сейчас не подключён)'

  return (
    <div className="space-y-2">
      {list || !checked ? (
        <Dropdown
          value={device}
          options={options}
          onChange={(value) => {
            setDevice(value)
            savePrefs({ micDevice: value })
          }}
          className="field flex w-full items-center justify-between gap-2 text-left text-ink-soft hover:text-ink"
        >
          <span className="truncate">{shown}</span>
          <ChevronDown size={13} className="shrink-0 text-ink-faint" />
        </Dropdown>
      ) : (
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1 truncate text-[12.5px] text-ink">{shown}</span>
          <Button
            onClick={async () => {
              setError(null)
              try {
                const stream = await navigator.mediaDevices.getUserMedia({ audio: true })
                stream.getTracks().forEach((track) => track.stop())
                const found = await readAudioInputs()
                setList(found.map((item, index) => ({ value: item.deviceId, label: item.label || `Микрофон ${index + 1}` })))
              } catch (problem) {
                setError(
                  (problem as Error).name === 'NotAllowedError'
                    ? 'Windows не даёт программе микрофон: «Параметры» → «Конфиденциальность и защита» → «Микрофон»'
                    : `Микрофоны не найдены: ${(problem as Error).message}`,
                )
              }
            }}
          >
            Показать микрофоны
          </Button>
        </div>
      )}
      {error && <p className="select-text text-[11.5px] leading-snug text-danger">{error}</p>}
    </div>
  )
}

function LocalModelPicker({ id, path, file }: { id: string; path?: string; file?: boolean }) {
  const toast = useStore((state) => state.toast)
  const [busy, setBusy] = useState(false)
  const [draft, setDraft] = useState<string | null>(null)

  async function bind(value?: string) {
    setBusy(true)
    try {
      if (value === undefined) {
        const picked = file ? await api.pickFile(null, [id === 'tinyasr' ? 'TinyASR (*.tzf;*.gz)' : 'Whisper (*.bin)']) : await api.pickFolder()
        if (!picked.supported) {
          setDraft(path ?? '')
          return
        }
        if (!picked.path) return
        value = picked.path
      }
      await api.bindLocalModel(id, value)
      await (id === 'ocr' ? refreshOcr() : refreshSpeech())
      setDraft(null)
    } catch (error) {
      toast((error as Error).message, 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="space-y-1.5">
      <p className="break-all text-[11px] text-ink-faint">
        {path || (id === 'tinyasr' ? 'Модель en-ru-uk.tzf или en-ru-uk.tzf.gz' : file ? 'Файл модели Whisper.cpp (.bin)' : id === 'ocr'
          ? 'Папка RapidOCR с PP-OCRv6_det_small.onnx и моделью языка (для русского — eslav_PP-OCRv5_rec_mobile.onnx)'
          : 'Папка GigaAM с файлами ONNX, словарём и config.json')}
      </p>
      {draft !== null && (
        <input className="field w-full" aria-label="Полный путь к модели" placeholder="Полный путь к модели"
          value={draft} onChange={(event) => setDraft(event.target.value)} />
      )}
      <div className="flex gap-2">
        <Button disabled={busy || (draft !== null && !draft.trim())} onClick={() => void bind(draft?.trim())}>
          {draft !== null ? 'Привязать' : path ? 'Изменить путь' : file ? 'Выбрать файл модели' : 'Выбрать папку модели'}
        </Button>
        {draft !== null ? (
          <Button onClick={() => setDraft(null)}>Отмена</Button>
        ) : path && (
          <Button disabled={busy} onClick={() => void bind('')}>Отвязать</Button>
        )}
      </div>
    </div>
  )
}

/**
 * Распознавание речи: модель выбирают из своего проверенного списка, а
 * скачивается она кнопкой рядом — вместе с программой распознавания, если
 * её ещё нет (для видеокарты NVIDIA, если она есть). Всё ложится в папку
 * программы (`bin\whisper`), установка идёт обычной задачей очереди.
 */
function TinyLanguages({ status }: { status: import('../lib/speech').SpeechStatus }) {
  const toast = useStore((state) => state.toast)
  const [selected, setSelected] = useState(status.tinyLanguages)
  const [query, setQuery] = useState('')
  const [pending, setPending] = useState(false)
  const options = status.tinyPacks.flatMap(pack =>
    Object.entries(pack.languages).map(([code, label]) => ({ code, label, pack })),
  ).sort((a, b) => a.label.localeCompare(b.label, 'ru'))
  const missing = status.tinyPacks.filter(pack =>
    !pack.installed && Object.keys(pack.languages).some(code => selected.includes(code)),
  )
  const bytes = missing.reduce((sum, pack) => sum + pack.size, status.tinyReady ? 0 : 2822838)
  const changed = selected.length !== status.tinyLanguages.length ||
    selected.some(code => !status.tinyLanguages.includes(code))

  async function apply() {
    setPending(true)
    try {
      await api.speechInstall('model', 'tinyasr', selected)
    } catch (error) {
      toast((error as Error).message, 'error')
    } finally {
      setPending(false)
    }
  }

  return (
    <details className="rounded-lg bg-white/[0.03] p-2 text-[12px] text-ink-soft">
      <summary className="cursor-pointer">Дополнительные настройки · Языки ({selected.length})</summary>
      <input className="field my-2 w-full" aria-label="Поиск языка" placeholder="Поиск языка"
        value={query} onChange={event => setQuery(event.target.value)} />
      <div className="max-h-44 overflow-y-auto">
        {options.filter(({ label, code }) => (label + ' ' + code).toLowerCase().includes(query.trim().toLowerCase()))
          .map(({ code, label, pack }) => (
            <label key={code} className="flex cursor-pointer items-center gap-2 rounded px-1 py-1 hover:bg-white/5">
              <input type="checkbox" checked={selected.includes(code)}
                onChange={event => setSelected(event.target.checked ? [...selected, code] : selected.filter(c => c !== code))} />
              <span className="flex-1">{label}</span>
              <span className="text-[11px] text-ink-faint">{pack.installed ? 'На диске' : humanSize(pack.size)}</span>
            </label>
          ))}
      </div>
      <p className="my-2 text-[11px] text-ink-faint">
        Общие файлы загружаются один раз. Снятие галочки сохраняет файлы на диске.
      </p>
      <Button tone="primary" className="w-full" disabled={pending || !selected.length || (!changed && !bytes)}
        onClick={() => void apply()}>
        {!selected.length ? 'Выберите язык' : bytes ? 'Скачать · ' + humanSize(bytes) : changed ? 'Применить' : 'Языки установлены'}
      </Button>
    </details>
  )
}

function SpeechPicker({ onPatch }: { onPatch: (value: Record<string, unknown>) => Promise<void> }) {
  const { status } = useSpeech()
  const jobs = useStore((state) => state.jobs)
  const toast = useStore((state) => state.toast)
  const [doomed, setDoomed] = useState(false)

  // Установка закончилась — список надо перечитать.
  const finished = jobs.filter((job) => job.meta?.speechId && job.status === 'done').length
  const prevFinished = useRef(finished)
  useEffect(() => {
    if (finished !== prevFinished.current) {
      prevFinished.current = finished
      void refreshSpeech()
    }
  }, [finished])

  if (!status) return <p className="text-[11.5px] text-ink-faint">Узнаю, что установлено…</p>

  const running = (id: string) =>
    jobs.find((job) => job.meta?.speechId === id && (job.status === 'queued' || job.status === 'running'))
  const chosen = status.models.find((item) => item.id === status.chosen) ?? status.models[0]
  const engine = status.engines.find((item) => item.id === (status.nvidia ? 'cuda' : 'cpu'))
  const job = running(chosen.id)
  const gpuJob = running('cuda')

  async function install(kind: 'engine' | 'model', id: string) {
    try {
      await api.speechInstall(kind, id)
    } catch (error) {
      toast((error as Error).message, 'error')
    }
  }

  async function remove() {
    if (!doomed) {
      setDoomed(true)
      return
    }
    setDoomed(false)
    try {
      await api.speechRemove('model', chosen.id)
      await refreshSpeech()
    } catch (error) {
      toast((error as Error).message, 'error')
    }
  }

  return (
    <div className="space-y-3">
      <p className="text-[11.5px] leading-snug text-ink-faint">
        Распознавание речи (Whisper, TinyASR или GigaAM от Сбера): субтитры, поиск по словам и время слов у
        надписей монтажа. Ставится по желанию в папку программы.
      </p>
      <div className="space-y-1.5">
        <span className="label">Модель</span>
        <Dropdown
          value={chosen.id}
          options={status.models.map((item) => ({
            value: item.id,
            label: item.runtimeLabel ?? item.label,
            hint: item.localPath ? "локальная модель" : item.installed
              ? `установлено · ${humanSize(item.diskSize || item.size)}`
              : humanSize(item.size),
            title: item.hint,
          }))}
          onChange={(value) => {
            setDoomed(false)
            void onPatch({ speech: { model: value } }).then(() => refreshSpeech())
          }}
          className="field flex w-full items-center justify-between gap-2 text-left text-ink-soft hover:text-ink"
        >
          <span className="truncate">{chosen.runtimeLabel ?? chosen.label}</span>
          <ChevronDown size={13} className="shrink-0 text-ink-faint" />
        </Dropdown>
        <p className="text-[11px] leading-snug text-ink-faint">
          {chosen.hint}
        </p>
        {!job && chosen.backend === 'tinyasr' && (
          <TinyLanguages key={status.tinyLanguages.join(',')} status={status} />
        )}
        {!job && <LocalModelPicker key={chosen.id} id={chosen.id} path={chosen.localPath} file={chosen.backend !== 'gigaam'} />}
        {job ? (
          <p className="flex items-center gap-2 text-[11.5px] text-ink-dim">
            <Spinner size={12} />
            {job.message || 'Скачиваю'} · {Math.round((job.progress ?? 0) * 100)}%
          </p>
        ) : chosen.runtimeLabel ? null : chosen.backend === 'tinyasr' && (!chosen.installed || !status.tinyReady || chosen.localPath) ? null : chosen.localPath ? (
          (chosen.backend === 'gigaam' ? status.gigaamReady : status.engine) ? null : (
            <Button tone="primary" onClick={() => void install('model', chosen.id)}>Установить движок</Button>
          )
        ) : chosen.installed ? (
          <div className="flex items-center gap-2">
            <span className="flex flex-1 items-center gap-1.5 text-[11.5px] text-ok">
              <CheckCircle2 size={13} />
              Установлено · {humanSize(chosen.diskSize || chosen.size)}
            </span>
            <Button onClick={() => void remove()} className="!h-7 !px-2 text-[11.5px]">
              {doomed ? 'Точно удалить?' : 'Удалить'}
            </Button>
          </div>
        ) : (
          <Button
            tone="primary"
            onClick={() => void install('model', chosen.id)}
            className="w-full"
          >
            Скачать ·{' '}
            {humanSize(
              chosen.size +
                (chosen.backend === 'gigaam'
                  ? status.gigaamReady
                    ? 0
                    : (status.gigaamRuntimeSize ?? 118_000_000)
                  : status.engine
                    ? 0
                    : (engine?.size ?? 0)),
            )}
          </Button>
        )}
        {!job && !chosen.localPath && !chosen.installed && chosen.backend === 'gigaam' && !status.gigaamReady && (
          <p className="text-[11px] leading-snug text-ink-faint">
            Вместе с моделью скачается лёгкий ONNX-движок и детектор речи Silero (работает на процессоре).
          </p>
        )}
        {!job && !chosen.localPath && !chosen.installed && chosen.backend === 'whisper' && !status.engine && (
          <p className="text-[11px] leading-snug text-ink-faint">
            Вместе с моделью скачается программа распознавания —{' '}
            {status.nvidia ? 'для видеокарты NVIDIA' : 'для процессора'}.
          </p>
        )}
      </div>
      {chosen.runtimeLabel || chosen.backend === 'tinyasr' ? null : chosen.backend === 'gigaam' ? (
        status.gigaamReady && (
          <p className="text-[11.5px] text-ink-dim">
            GigaAM работает на процессоре (русский и английский)
            {status.gigaamRuntimeSize ? ` · движок ${humanSize(status.gigaamRuntimeSize)}` : ''}.
          </p>
        )
      ) : (
        status.engine &&
        (() => {
          const activeEngine = status.engines.find((item) => item.id === status.engine)
          const engineSize = activeEngine?.diskSize
          return (
            <div className="space-y-1.5">
              <p className="text-[11.5px] text-ink-dim">
                Whisper распознаёт на {status.engine === 'cuda' ? 'видеокарте NVIDIA' : 'процессоре'}
                {engineSize ? ` · ${humanSize(engineSize)}` : ''}.
              </p>
              {status.nvidia &&
                status.engine === 'cpu' &&
                (gpuJob ? (
                  <p className="flex items-center gap-2 text-[11.5px] text-ink-dim">
                    <Spinner size={12} />
                    {Math.round((gpuJob.progress ?? 0) * 100)}%
                  </p>
                ) : (
                  <Button onClick={() => void install('engine', 'cuda')} className="w-full">
                    Распознавать на видеокарте · {humanSize(status.engines.find((item) => item.id === 'cuda')?.size ?? 0)}
                  </Button>
                ))}
            </div>
          )
        })()
      )}
    </div>
  )
}

/** Локальный OCR: находит вшитые субтитры и надписи прямо в кадре видео. */
function OcrPicker() {
  const { status } = useOcr()
  const jobs = useStore((state) => state.jobs)
  const toast = useStore((state) => state.toast)
  const [doomed, setDoomed] = useState(false)

  const finished = jobs.filter((job) => job.meta?.ocr === 'install' && job.status === 'done').length
  const prevFinished = useRef(finished)
  useEffect(() => {
    if (finished !== prevFinished.current) {
      prevFinished.current = finished
      void refreshOcr()
    }
  }, [finished])

  if (!status) return <p className="text-[11.5px] text-ink-faint">Узнаю, что установлено…</p>

  const job = jobs.find(
    (item) => item.meta?.ocr === 'install' && (item.status === 'queued' || item.status === 'running'),
  )

  async function install(reinstall = false) {
    try {
      await api.ocrInstall(['ru', 'en'], reinstall)
    } catch (error) {
      toast((error as Error).message, 'error')
    }
  }

  async function remove() {
    if (!doomed) {
      setDoomed(true)
      return
    }
    setDoomed(false)
    try {
      await api.ocrRemove()
      await refreshOcr()
    } catch (error) {
      toast((error as Error).message, 'error')
    }
  }

  return (
    <div className="space-y-3">
      <p className="text-[11.5px] leading-snug text-ink-faint">
        Находит вшитые субтитры и надписи прямо в кадре видео — работает локально (на Windows использует видеокарту через DirectML, иначе процессор).
      </p>
      {job ? (
        <p className="flex items-center gap-2 text-[11.5px] text-ink-dim">
          <Spinner size={12} />
          {job.message || 'Устанавливаю'} · {Math.round((job.progress ?? 0) * 100)}%
        </p>
      ) : status.localPath ? (
        status.ready ? null : <Button tone="primary" onClick={() => void install(false)}>Установить движок OCR</Button>
      ) : status.ready ? (
        <div className="flex items-center gap-2">
          <span className="flex flex-1 items-center gap-1.5 text-[11.5px] text-ok">
            <CheckCircle2 size={13} />
            Установлено · {status.gpu ? 'GPU' : 'CPU'} · {humanSize(status.sizeBytes)}
          </span>
          {status.gpuCapable && !status.gpu && (
            <Button onClick={() => void install(true)} className="!h-7 !px-2 text-[11.5px]">
              На GPU
            </Button>
          )}
          <Button onClick={() => void remove()} className="!h-7 !px-2 text-[11.5px]">
            {doomed ? 'Точно удалить?' : 'Удалить'}
          </Button>
        </div>
      ) : (
        <Button tone="primary" onClick={() => void install(false)} className="w-full">
          Установить · ~310 МБ
        </Button>
      )}
      {!job && <LocalModelPicker id="ocr" path={status.localPath} />}
    </div>
  )
}

/**
 * Живое превью дорожки видео в Настройках → «Кадры на таймлайне»:
 * наглядно показывает разницу между «По склейкам», «Редко», «Без кадров»
 * и качеством плиток («Низкое» vs «Хорошее») в реальном времени.
 */
function TimelineFramesPreview({ mode, quality }: { mode: 'scenes' | 'sparse' | 'off'; quality: 'low' | 'high' }) {
  const blurred = quality === 'low'
  // 4 выразительные мини-сцены (ночь, закат, неон, туман), чтобы сразу была
  // видна разница между частыми склейками, редкими плитками и режимом без кадров.
  const renderScene = (scene: number, variant: number, key: string, faded = false) => {
    const bg =
      scene === 0
        ? 'linear-gradient(180deg, #1b2a44 0%, #2b4865 62%, #132030 62%, #0c1420 100%)'
        : scene === 1
          ? 'linear-gradient(180deg, #4b233c 0%, #b5523b 58%, #2a1824 58%, #180e16 100%)'
          : scene === 2
            ? 'linear-gradient(180deg, #132e2e 0%, #196b64 56%, #122026 56%, #0b1418 100%)'
            : 'linear-gradient(180deg, #272244 0%, #5c4d8a 58%, #1c182c 58%, #100e1b 100%)'
    const orbX = scene === 0 ? 22 + variant * 6 : scene === 1 ? 66 - variant * 5 : scene === 2 ? 46 + variant * 4 : 32 + variant * 6
    const orbY = scene === 0 ? 26 : scene === 1 ? 42 : scene === 2 ? 30 : 24
    const orbColor = scene === 0 ? '#d9ecff' : scene === 1 ? '#ffd08a' : scene === 2 ? '#7ef3e8' : '#e4ccff'
    const hillShift = variant * 4
    return (
      <div
        key={key}
        className={`relative h-full flex-1 overflow-hidden ${faded ? 'opacity-45' : ''}`}
        style={{ background: bg }}
      >
        <div
          className={`absolute inset-0 transition-[filter] duration-150 ${blurred && !faded ? 'blur-[1.3px]' : ''}`}
          style={{ background: bg }}
        >
          <div
            className="absolute rounded-full"
            style={{
              left: `${orbX}%`,
              top: `${orbY}%`,
              width: scene === 1 ? 11 : 7,
              height: scene === 1 ? 11 : 7,
              background: orbColor,
              boxShadow: `0 0 8px ${orbColor}`,
            }}
          />
          <svg className="absolute inset-0 h-full w-full" viewBox="0 0 100 50" preserveAspectRatio="none">
            {scene === 0 ? (
              <path d={`M0,50 L0,34 L${28 + hillShift},21 L${60 + hillShift},33 L100,24 L100,50 Z`} fill="rgba(10,16,28,0.85)" />
            ) : scene === 1 ? (
              <path d={`M0,50 L0,32 Q${38 + hillShift},24 ${66 + hillShift},34 T100,30 L100,50 Z`} fill="rgba(28,12,22,0.88)" />
            ) : scene === 2 ? (
              <>
                <rect x={16 + hillShift} y="16" width="14" height="34" fill="rgba(8,18,22,0.85)" />
                <rect x={36 + hillShift} y="10" width="18" height="40" fill="rgba(10,24,28,0.9)" />
                <rect x={60 + hillShift} y="20" width="16" height="30" fill="rgba(8,18,22,0.85)" />
              </>
            ) : (
              <path d={`M0,50 L0,30 L${22 + hillShift},18 L${48 + hillShift},29 L${76 + hillShift},16 L100,28 L100,50 Z`} fill="rgba(14,12,26,0.88)" />
            )}
          </svg>
        </div>
      </div>
    )
  }

  return (
    <div className="space-y-1">
      <div className="relative h-[44px] w-full overflow-hidden rounded-lg border border-line-soft bg-surface-2">
        {mode === 'off' ? (
          /* Как реально выглядит клип на таймлайне без ленты кадров:
             приглушённый первый кадр видео на всю длину клипа. */
          <div className="relative flex h-full w-full">
            {renderScene(0, 0, 'off-0', true)}
          </div>
        ) : mode === 'scenes' ? (
          <div className="relative flex h-full w-full">
            {[
              { scene: 0, v: 0 },
              { scene: 0, v: 1 },
              { scene: 0, v: 2 },
              { scene: 1, v: 0 },
              { scene: 1, v: 1 },
              { scene: 1, v: 2 },
              { scene: 2, v: 0 },
              { scene: 2, v: 1 },
              { scene: 2, v: 2 },
              { scene: 3, v: 0 },
              { scene: 3, v: 1 },
              { scene: 3, v: 2 },
            ].map((item, idx) => renderScene(item.scene, item.v, `s-${idx}`))}
            {/* Черты склеек ровно на границах сцен */}
            <div className="pointer-events-none absolute inset-y-0 left-[25%] w-px bg-white/55" />
            <div className="pointer-events-none absolute inset-y-0 left-[50%] w-px bg-white/55" />
            <div className="pointer-events-none absolute inset-y-0 left-[75%] w-px bg-white/55" />
          </div>
        ) : (
          <div className="relative flex h-full w-full">
            {/* Редкие кадры: всего несколько крупных опорных плиток без склеек */}
            {[
              { scene: 0, v: 0 },
              { scene: 1, v: 0 },
              { scene: 2, v: 0 },
            ].map((item, idx) => renderScene(item.scene, item.v, `r-${idx}`))}
          </div>
        )}
        <div className="pointer-events-none absolute inset-x-0 top-0 flex items-center justify-between bg-gradient-to-b from-black/65 to-transparent px-2 py-0.5">
          <span className="text-[9.5px] font-medium text-white/90">sample.mp4</span>
          <span className="font-mono text-[9px] text-white/65">
            {mode === 'off'
              ? 'первый кадр'
              : `${mode === 'scenes' ? 'склейки' : 'редко'} · ${quality === 'low' ? '36 px' : '72 px'}`}
          </span>
        </div>
      </div>
    </div>
  )
}

function TimelineFrames() {
  const [mode, setMode] = useState(() => loadPrefs().timelineFrames ?? 'scenes')
  // Прежнее «normal» значило обычные кадры — то же, что теперь «хорошее».
  const [quality, setQuality] = useState<'low' | 'high'>(() =>
    loadPrefs().timelineQuality === 'low' ? 'low' : 'high',
  )
  return (
    <div className="space-y-2">
      <Segmented<'scenes' | 'sparse' | 'off'>
        value={mode}
        onChange={(value) => {
          setMode(value)
          savePrefs({ timelineFrames: value })
        }}
        options={[
          {
            value: 'scenes',
            label: 'По склейкам',
            title: 'Каждая сцена начинается своим кадром — видно, где склейки. Программа читает ролик целиком: на длинном фильме это несколько минут работы процессора',
          },
          {
            value: 'sparse',
            label: 'Редко',
            title: 'По одному опорному кадру примерно каждые 30 секунд (на коротких роликах чаще). Быстро прогружается слева направо и почти не грузит компьютер, но склеек не видно',
          },
          { value: 'off', label: 'Без кадров', title: 'Дорожка видео пустая. Ролик не читается вовсе' },
        ]}
      />
      {mode !== 'off' && (
        <Segmented<'low' | 'high'>
          value={quality}
          onChange={(value) => {
            setQuality(value)
            savePrefs({ timelineQuality: value })
          }}
          options={[
            { value: 'low', label: 'Низкое качество', title: 'Кадры вдвое мельче дорожки: мягче на вид, зато готовятся быстрее и почти не занимают памяти' },
            { value: 'high', label: 'Хорошее качество', title: 'Кадры во всю высоту дорожки, на растянутой дорожке в монтаже — ещё крупнее' },
          ]}
        />
      )}
      <TimelineFramesPreview mode={mode} quality={quality} />
    </div>
  )
}

let knownAppUpdate: {
  current: string
  latest: string | null
  newer: boolean
  page: string | null
  notes: string
  canInstall: boolean
  downloadedVersion?: string | null
} | null = null

function AppVersionRow({ open, currentFallback }: { open: boolean; currentFallback?: string }) {
  const toast = useStore((state) => state.toast)
  const jobs = useStore((state) => state.jobs)
  const revealQueue = useStore((state) => state.revealQueue)
  const [info, setInfo] = useState(() => knownAppUpdate)
  const [checking, setChecking] = useState(false)
  const [updating, setUpdating] = useState(false)

  const downloading = jobs.some(
    (job) => job.meta?.update && (job.status === 'queued' || job.status === 'running'),
  )
  const doneUpdates = jobs.filter((job) => job.meta?.update && job.status === 'done').length

  useEffect(() => {
    if (!open) return
    let alive = true
    if (knownAppUpdate) setInfo(knownAppUpdate)
    else setChecking(true)
    void api
      .appUpdate()
      .then((fresh) => {
        knownAppUpdate = fresh
        if (alive) setInfo(fresh)
      })
      .catch(() => undefined)
      .finally(() => {
        if (alive) setChecking(false)
      })
    return () => {
      alive = false
    }
  }, [open, doneUpdates])

  async function recheck() {
    setChecking(true)
    try {
      const fresh = await api.appUpdate(true)
      knownAppUpdate = fresh
      setInfo(fresh)
      if (fresh.downloadedVersion) {
        toast(`Обновление ANVIL ${fresh.downloadedVersion} уже скачано и готово к установке`, 'ok')
      } else if (fresh.newer && fresh.latest) {
        toast(`Доступна новая версия ANVIL ${fresh.latest}`, 'info')
      } else if (fresh.latest) {
        toast(`Установлена актуальная версия ANVIL ${fresh.current}`, 'ok')
      } else {
        toast('Не удалось проверить обновления на GitHub', 'info')
      }
    } catch (error) {
      toast((error as Error).message, 'error')
    } finally {
      setChecking(false)
    }
  }

  async function download() {
    setUpdating(true)
    try {
      await api.appUpdateInstall()
      revealQueue()
    } catch (error) {
      toast((error as Error).message, 'error')
    } finally {
      setUpdating(false)
    }
  }

  async function apply() {
    setUpdating(true)
    try {
      await api.appUpdateApply()
    } catch (error) {
      toast((error as Error).message, 'error')
      setUpdating(false)
    }
  }

  const current = info?.current ?? currentFallback ?? '—'
  const readyToApply = Boolean(info?.downloadedVersion && info?.canInstall)
  let note = ''
  let tone = 'text-ink-faint'
  if (checking) {
    note = 'проверяю…'
  } else if (readyToApply && info?.downloadedVersion) {
    note = `скачано ${info.downloadedVersion}`
    tone = 'text-ok/90'
  } else if (info?.newer && info.latest) {
    note = `доступна ${info.latest}`
    tone = 'text-accent-soft'
  } else if (info?.latest) {
    note = 'актуальная версия'
    tone = 'text-ok/85'
  }

  return (
    <div className="flex items-center justify-between gap-2">
      <div className="min-w-0 text-[12.5px] text-ink-dim">
        ANVIL <span className="font-mono text-ink">{current}</span>
        {note && <span className={`ml-1.5 text-[11.5px] ${tone}`}>· {note}</span>}
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        {(info?.newer || readyToApply) && (
          info?.canInstall ? (
            <Button
              tone="primary"
              disabled={updating || downloading}
              onClick={() => (readyToApply ? void apply() : void download())}
              className="!h-7 !px-2.5 text-[11.5px]"
            >
              {downloading ? 'Скачиваю…' : readyToApply ? 'Применить' : 'Скачать'}
            </Button>
          ) : info?.page ? (
            <Button
              onClick={() => void api.openLink('release-page').catch(() => undefined)}
              className="!h-7 !px-2.5 text-[11.5px]"
            >
              Выпуск
            </Button>
          ) : null
        )}
        <Button
          disabled={checking || updating || downloading}
          onClick={() => void recheck()}
          title="Проверить наличие новой версии ANVIL на GitHub"
          className="!h-7 !px-2 text-[11.5px]"
        >
          <RefreshCw size={12} className={checking ? 'animate-spin' : ''} />
        </Button>
      </div>
    </div>
  )
}

function ScrubQualityOption() {
  const [scrubHeight, setScrubHeight] = useState<'360' | '480' | '720' | 'full'>(() => {
    const saved = loadPrefs().composeScrubHeight
    if (saved === 0) return 'full'
    if (saved === 360 || saved === 720) return String(saved) as '360' | '720'
    return '480'
  })
  return (
    <Segmented<'360' | '480' | '720' | 'full'>
      value={scrubHeight}
      onChange={(value) => {
        setScrubHeight(value)
        savePrefs({
          composeScrubHeight:
            value === 'full' ? 0 : (Number(value) as 360 | 480 | 720),
        })
      }}
      options={[
        { value: '360', label: '360p', title: 'Самое быстрое листание на тяжёлых проектах' },
        { value: '480', label: '480p', title: 'Баланс чёткости и плавности при ведении иглы' },
        { value: '720', label: '720p', title: 'Чёткая картинка в движении, чуть выше нагрузка' },
        { value: 'full', label: 'Полное', title: 'Всегда в выбранном качестве просмотра (вплоть до Full HD)' },
      ]}
    />
  )
}

function PreviewOptions({ gpu }: { gpu: boolean }) {
  const [prebuild, setPrebuild] = useState(() => loadPrefs().composePrebuild !== false)
  const [half, setHalf] = useState(() => loadPrefs().composeHalfFps === true)
  const [gpuPreview, setGpuPreview] = useState(() => loadPrefs().composeGpuPreview === true)
  const [stereoWave, setStereoWave] = useState(() => loadPrefs().stereoWaveform === true)
  // Описания — в подсказках: с ними глава не влезала в окно 1150 × 720.
  return (
    <QuietHints>
    <div className="space-y-1">
      <Toggle
        checked={prebuild}
        onChange={(value) => {
          setPrebuild(value)
          savePrefs({ composePrebuild: value })
        }}
        label="Готовить просмотр заранее"
        hint="Пока вы правите монтаж, программа тихо собирает кусок под иглой — «Смотреть» начинает сразу. На слабом компьютере процессор после каждой правки занят пару секунд: тогда можно выключить"
      />
      <Toggle
        checked={half}
        onChange={(value) => {
          setHalf(value)
          savePrefs({ composeHalfFps: value })
        }}
        label="Просмотр в половинной частоте кадров"
        hint="Монтаж в 60 кадров в секунду смотрится в 30 (50 — в 25): просмотр собирается быстрее и реже встаёт на слабом компьютере. Готовый файл, кадр под иглой и снимок — в частоте проекта. Проекты в 30 кадров и меньше смотрятся как есть"
      />
      {gpu && (
        <Toggle
          checked={gpuPreview}
          onChange={(value) => {
            setGpuPreview(value)
            savePrefs({ composeGpuPreview: value })
          }}
          label="Ускорять предпросмотр видеокартой"
          hint="Сжатие кусков предпросмотра переносится на видеокарту — это разгружает процессор при сложных эффектах и почти вдвое уменьшает размер временных файлов. Сами видеофильтры и наложения слоёв по-прежнему считает процессор"
        />
      )}
      <Toggle
        checked={stereoWave}
        onChange={(value) => {
          setStereoWave(value)
          savePrefs({ stereoWaveform: value })
        }}
        label="Стерео-волна звука (2 канала)"
        hint="Показывать на звуковых дорожках левый и правый каналы раздельно — сверху и снизу. Для моно-записей остаётся одна волна"
      />
    </div>
    </QuietHints>
  )
}

/**
 * Сколько занимают запасы программы (миниатюры, кадры, надписи, просмотр
 * монтажа, копии стабилизатора) и кнопка, которая их стирает. Всё это
 * программа сделает заново, когда понадобится; проекты, настройки и модели
 * распознавания не трогаются.
 */
function StorageRow({ open }: { open: boolean }) {
  const toast = useStore((state) => state.toast)
  const [data, setData] = useState<StorageSummary | null>(() => knownStorage)
  const [busy, setBusy] = useState(false)
  useEffect(() => {
    if (!open) return
    if (knownStorage) setData(knownStorage)
    let alive = true
    void api
      .storage()
      .then((found) => {
        knownStorage = found
        if (alive) setData(found)
      })
      .catch(() => undefined)
    return () => {
      alive = false
    }
  }, [open])
  const clear = async () => {
    setBusy(true)
    try {
      const result = await api.storageClear()
      knownStorage = result
      setData(result)
      toast(`Освобождено ${humanSize(result.freed)}`, 'ok')
    } catch (error) {
      toast((error as Error).message, 'error')
    } finally {
      setBusy(false)
    }
  }
  // Без окна по запасам: одна строка, разбивка — в подсказке. Окно
  // настроек на 1150 × 720 должно обходиться без прокрутки.
  const own = data ? data.total - (data.groups.find((group) => group.id === 'window')?.size ?? 0) : 0
  const details = data
    ? data.groups.map((group) => `${group.label}: ${humanSize(group.size)}`).join('\n') +
      '\n\nВсё это программа сделает заново, когда понадобится: первое открытие файла или просмотр монтажа будут чуть дольше. Проекты, настройки и модели распознавания не трогаются. Кэш окна программы подрезается сам при запуске.'
    : undefined
  return (
    <div className="flex items-center justify-between gap-3">
      <span className="text-[12.5px] text-ink-dim" title={details}>
        {data ? (
          <>
            Временные файлы: <span className="font-mono text-ink">{humanSize(own)}</span>
          </>
        ) : (
          <span className="flex items-center gap-2 text-ink-faint">
            <Spinner size={12} /> Считаю…
          </span>
        )}
      </span>
      <Button onClick={() => void clear()} disabled={busy || !data || own === 0} title={details}>
        {busy ? 'Очищаю…' : 'Очистить'}
      </Button>
    </div>
  )
}
