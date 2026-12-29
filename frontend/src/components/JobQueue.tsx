import { useMemo, memo, useCallback, useEffect, useRef, useState } from 'react'
import {
  AlertCircle,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Copy,
  Download,
  FolderOpen,
  Columns2,
  Image as ImageIcon,
  Loader2,
  ScrollText,
  Search,
  PanelBottomClose,
  PanelBottomOpen,
  Trash2,
  X,
} from 'lucide-react'
import { api } from '../lib/api'
import { fileName, humanSize, plural, savings, shrinkRatio } from '../lib/format'
import type { Job } from '../lib/types'
import { useStore } from '../store'
import { CompareModal } from './CompareModal'
import { IconButton, Modal } from './ui'

//: Сколько строк очереди показываем разом.
const ROW_LIMIT = 200
//: Под сколько строк раскрывается панель. Дальше список листают.
const ROWS_SHOWN = 3
//: Высота свёрнутой строки очереди и отступы списка, в пикселях.
const HEAD_HEIGHT = 42
const LIST_PADDING = 16
const ROW_GAP = 4
/** Высота пустой очереди — под одну строку «здесь пусто». */
const EMPTY_HEIGHT = 56
// Полоса очереди: своя высота (пользователь может тянуть за верхний край) или автовысота.
const FULL_HEIGHT = 290
const QUEUE_HEIGHT_KEY = 'sgh.queueHeight'
const MIN_QUEUE_HEIGHT = HEAD_HEIGHT + 72

function maxQueueHeight(): number {
  return Math.max(Math.floor(window.innerHeight * 0.6), 360)
}

function loadQueueHeight(): number | null {
  try {
    const raw = localStorage.getItem(QUEUE_HEIGHT_KEY)
    if (!raw) return null
    const value = Number(raw)
    return Number.isFinite(value) && value >= MIN_QUEUE_HEIGHT ? value : null
  } catch {
    return null
  }
}

export function JobQueue() {
  const everything = useStore((state) => state.jobs)
  // Временные фоновые задачи (распознавание речи/поиск текста в кадре) после
  // успешного завершения убираются сами; ошибки остаются, чтобы их увидели.
  const jobs = useMemo(
    () =>
      everything.filter(
        (job) =>
          !(
            (job.meta?.ephemeral || job.meta?.speech === 'transcribe' || job.meta?.ocr === 'scan') &&
            job.status === 'done'
          ),
      ),
    [everything],
  )
  const open = useStore((state) => state.queueOpen)
  const queueAuto = useStore((state) => state.queueAuto)
  const setQueueAuto = useStore((state) => state.setQueueAuto)
  const setOpen = useStore((state) => state.setQueueOpen)
  const toast = useStore((state) => state.toast)
  const refreshJobs = useStore((state) => state.refreshJobs)

  const expanded = useStore((state) => state.logJobId)
  const setExpanded = useStore((state) => state.setLogJob)
  const [compare, setCompare] = useState<Job | null>(null)
  const [errorsOpen, setErrorsOpen] = useState(false)
  const boxRef = useRef<HTMLDivElement>(null)
  const [customHeight, setCustomHeight] = useState<number | null>(loadQueueHeight)
  const [dragging, setDragging] = useState(false)

  // Незаконченное с прошлого запуска (программа вылетела или её закрыли
  // посреди пачки). Спрашиваем, а не продолжаем сами: человек мог закрыть
  // программу нарочно. Перечитываем и после переподключения к серверу.
  const connected = useStore((state) => state.connected)
  const [leftover, setLeftover] = useState<{ count: number; titles: string[] } | null>(null)
  useEffect(() => {
    if (!connected) return
    void api.leftover().then(setLeftover).catch(() => undefined)
  }, [connected])
  async function settleLeftover(go: boolean) {
    try {
      if (go) {
        const result = await api.leftoverResume()
        if (result.failed.length) {
          toast(
            `Не удалось продолжить ${result.failed.length}: ${result.failed[0].title} — ${result.failed[0].error}`,
            'error',
            'leftover',
          )
        }
        setOpen(true)
        await refreshJobs()
      } else {
        await api.leftoverForget()
      }
      setLeftover(null)
    } catch (error) {
      toast((error as Error).message, 'error')
    }
  }

  const active = jobs.filter((job) => job.status === 'queued' || job.status === 'running')
  const finished = jobs.filter((job) => job.status !== 'queued' && job.status !== 'running')
  const done = jobs.filter((job) => job.status === 'done').length
  const failed = jobs.filter((job) => job.status === 'error').length
  const working = active.length > 0

  const ordered = [...active].reverse().concat([...finished].reverse())
  // Больше двух сотен строк разом не рисуем: при очереди в полтысячи файлов
  // каждая новость от задачи заставляла перерисовывать весь список, и окно
  // переставало отзываться до конца обработки.
  const shown = ordered.slice(0, ROW_LIMIT)

  // Полоса считается по всей пачке, а не по тем задачам, что идут прямо
  // сейчас. Среднее по активным стояло на месте: при сотне файлов и одной
  // задаче за раз девяносто девять из них всегда лежат с нулём, а готовые
  // из счёта уходят — полоса так и не трогалась с места.
  const waveStart = useRef(finished.length)
  if (!working) waveStart.current = finished.length
  const behind = Math.max(0, finished.length - waveStart.current)
  const total = active.length + behind
  const overall = total
    ? (behind + active.reduce((sum, job) => sum + job.progress, 0)) / total
    : 0
  // Когда началась нынешняя пачка — по ней и оставшееся время всей очереди.
  // Прежде время обновлялось только при перерисовке в простое: если программа
  // стояла без задач 5 минут, а потом запустили одну задачу, шапка прибавляла
  // эти 5 минут простоя к времени работы и показывала «ещё ≈ 1.1 ч» вместо «6 мин».
  const wasWorking = useRef(false)
  const waveBegan = useRef<number | null>(null)
  if (!working) {
    wasWorking.current = false
    waveBegan.current = null
  } else {
    const earliestStarted = active.reduce<number | null>((min, job) => {
      if (!job.startedAt) return min
      const ms = job.startedAt * 1000
      return min === null ? ms : Math.min(min, ms)
    }, null)
    if (!wasWorking.current) {
      wasWorking.current = true
      waveBegan.current = earliestStarted ?? Date.now()
    } else if (waveBegan.current === null) {
      waveBegan.current = earliestStarted ?? Date.now()
    }
  }
  const singleJob = total === 1 && active.length === 1 ? active[0] : null
  const headerLeft = singleJob
    ? singleJob.status === 'running' && singleJob.startedAt
      ? timeLeft(Date.now() / 1000 - singleJob.startedAt, singleJob.progress)
      : ''
    : waveBegan.current !== null
      ? timeLeft((Date.now() - waveBegan.current) / 1000, overall)
      : ''

  // Счётчик готовых мигает на каждом новом файле. Раньше о том же говорила
  // всплывающая плашка, но она закрывала собой кнопки этой же строки, а при
  // длинной очереди — и полэкрана. Сигнал нужен там, где и так смотрят.
  const [blink, setBlink] = useState(0)
  const seenDone = useRef(done)
  useEffect(() => {
    if (done > seenDone.current) setBlink((value) => value + 1)
    seenDone.current = done
  }, [done])

  async function clearHistory() {
    try {
      await api.clearJobs()
      await refreshJobs()
    } catch (error) {
      toast((error as Error).message, 'error')
    }
  }

  // Раскрытая очередь занимает столько, сколько нужно её строкам, но не
  // больше трёх: на один сжатый файл разворачивать пол-окна незачем, а
  // дальше третьей строки список всё равно листают. Высоту строки меряем,
  // а не считаем: у строки с ошибкой есть объяснение, у раскрытой — журнал.
  const list = useRef<HTMLUListElement>(null)
  const [listHeight, setListHeight] = useState(0)
  useEffect(() => {
    const node = list.current
    if (!node || !open) return
    const measure = () => {
      const rows = Array.from(node.children) as HTMLElement[]
      const take = rows.slice(0, ROWS_SHOWN)
      const gaps = Math.max(0, take.length - 1) * ROW_GAP
      setListHeight(take.reduce((sum, row) => sum + row.offsetHeight, 0) + gaps)
    }
    measure()
    const watch = new ResizeObserver(measure)
    watch.observe(node)
    return () => watch.disconnect()
  }, [open, shown.length, expanded])

  // Пустая очередь раскрывается ровно под надпись «пусто», а не на весь
  // предел: смотреть там не на что. Пока строки не измерены (первая
  // отрисовка) — предел, чтобы они не мелькнули обрезанными.
  const autoHeight = Math.min(FULL_HEIGHT, listHeight ? listHeight + HEAD_HEIGHT + LIST_PADDING : FULL_HEIGHT)
  const height = !open
    ? HEAD_HEIGHT
    : !shown.length
      ? HEAD_HEIGHT + EMPTY_HEIGHT
      : customHeight !== null
        ? Math.min(maxQueueHeight(), Math.max(MIN_QUEUE_HEIGHT, customHeight))
        : autoHeight

  function startResize(event: React.MouseEvent) {
    if (event.button !== 0 || !open) return
    event.preventDefault()
    const startY = event.clientY
    const startH = boxRef.current?.offsetHeight ?? height
    let latest = startH
    setDragging(true)

    const onMove = (moveEvent: MouseEvent) => {
      const next = Math.min(maxQueueHeight(), Math.max(MIN_QUEUE_HEIGHT, startH + (startY - moveEvent.clientY)))
      latest = Math.round(next)
      setCustomHeight(latest)
    }
    const onUp = () => {
      setDragging(false)
      window.removeEventListener('mousemove', onMove)
      window.removeEventListener('mouseup', onUp)
      try {
        localStorage.setItem(QUEUE_HEIGHT_KEY, String(latest))
      } catch {
        // Запомнится до перезапуска.
      }
    }
    window.addEventListener('mousemove', onMove)
    window.addEventListener('mouseup', onUp)
  }

  function resetResize() {
    setCustomHeight(null)
    try {
      localStorage.removeItem(QUEUE_HEIGHT_KEY)
    } catch {
      // Игнорируем ошибку хранилища.
    }
  }

  return (
    <div
      ref={boxRef}
      className={`relative flex shrink-0 flex-col border-t border-line-soft bg-surface ${
        dragging ? '' : 'transition-[height] duration-200'
      }`}
      style={{ height }}
    >
      {open && (
        <div
          onMouseDown={startResize}
          onDoubleClick={resetResize}
          title="Потяните вверх или вниз, чтобы изменить высоту очереди. Двойной клик — автовысота"
          className="absolute inset-x-0 -top-1 z-10 h-2 cursor-ns-resize transition-colors hover:bg-accent/45"
        />
      )}
      <div className="flex h-[42px] shrink-0 items-center gap-3 px-4">
        {/* Разворот и очистка — разные действия, поэтому строка не может быть
            одной большой кнопкой: кнопку внутрь кнопки не положить. */}
        <button
          type="button"
          onClick={() => setOpen(!open)}
          className="-mx-2 flex min-w-0 flex-1 items-center gap-3 rounded-lg px-2 py-1.5 text-left hover:bg-surface-2"
        >
          {working ? (
            <Loader2 size={14} className="shrink-0 animate-spin text-accent-soft" />
          ) : (
            <ScrollText size={14} className="shrink-0 text-ink-faint" />
          )}
          <span className="shrink-0 text-[12.5px] font-medium">
            Очередь
            {working && (
              <span className="ml-2 rounded bg-accent/20 px-1.5 py-0.5 text-[11px] text-accent-soft">
                {active.length} в работе
              </span>
            )}
          </span>

          {working && (
            <>
              <div className="h-1 w-40 shrink-0 overflow-hidden rounded-full bg-surface-3">
                <div
                  className="h-full rounded-full bg-accent transition-all duration-300"
                  style={{ width: `${overall * 100}%` }}
                />
              </div>
              <span className="shrink-0 font-mono text-[11px] tabular-nums text-ink-faint">
                {Math.round(overall * 100)}%
                {headerLeft}
              </span>
            </>
          )}
        </button>

        {leftover && leftover.count > 0 && (
          <span
            className="flex shrink-0 items-center gap-1 rounded-md bg-warn/12 py-0.5 pl-2 pr-0.5 text-[11.5px] text-warn ring-1 ring-warn/25"
            title={`Программа закрылась, не доделав эти задачи:\n${leftover.titles.join('\n')}${
              leftover.count > leftover.titles.length ? '\n…' : ''
            }`}
          >
            Не доделано с прошлого раза: {leftover.count}
            <button
              type="button"
              onClick={() => void settleLeftover(true)}
              className="rounded px-1.5 py-0.5 font-medium hover:bg-warn/20"
            >
              Продолжить
            </button>
            <button
              type="button"
              onClick={() => void settleLeftover(false)}
              title="Забыть эти задачи. Недописанные файлы от них будут убраны"
              className="rounded px-1.5 py-0.5 text-ink-dim hover:bg-surface-3"
            >
              Забыть
            </button>
          </span>
        )}

        {done > 0 && (
          <span
            key={`${blink}-${working}`}
            className={`shrink-0 rounded-md px-2 py-1 text-[11.5px] font-medium ring-1 ${
              working
                ? 'animate-blink bg-ok/12 text-ok ring-ok/25'
                : 'bg-surface-2 text-ink-dim ring-line-soft'
            }`}
          >
            Готово: {done} {plural(done, ['файл', 'файла', 'файлов'])}
          </span>
        )}

        {failed > 0 && (
          <button
            type="button"
            onClick={() => setErrorsOpen(true)}
            title="Показать, какие файлы не прошли и почему"
            className="shrink-0 rounded-md bg-danger/12 px-2 py-1 text-[11.5px] font-medium text-danger ring-1 ring-danger/25 hover:bg-danger/20"
          >
            {failed === 1 ? '1 ошибка' : `Ошибок: ${failed}`}
          </button>
        )}

        {/* Раскрываться ли очереди самой при каждой обработке. Кто следит
            за работой по счётчику в строке, тому раскрытый список мешает. */}
        <button
          type="button"
          onClick={() => setQueueAuto(!queueAuto)}
          title={
            queueAuto
              ? 'Очередь раскрывается сама, когда начинается обработка. Нажмите, чтобы не раскрывалась'
              : 'Очередь не раскрывается сама. Нажмите, чтобы раскрывалась при каждой обработке'
          }
          className={`shrink-0 rounded-lg p-1.5 transition-colors ${
            queueAuto ? 'text-ink-faint hover:bg-surface-3 hover:text-ink-dim' : 'bg-accent/15 text-accent-soft'
          }`}
        >
          {queueAuto ? <PanelBottomOpen size={14} /> : <PanelBottomClose size={14} />}
        </button>

        {finished.length > 0 && (
          <button
            type="button"
            onClick={clearHistory}
            title="Очистить историю очереди — списка обработанных файлов, сами файлы останутся на месте"
            className="shrink-0 rounded-lg p-1.5 text-ink-faint hover:bg-surface-3 hover:text-ink-dim"
          >
            <Trash2 size={14} />
          </button>
        )}

        <button
          type="button"
          onClick={() => setOpen(!open)}
          title={open ? 'Свернуть очередь' : 'Развернуть очередь'}
          className="shrink-0 rounded-lg p-1.5 text-ink-faint hover:bg-surface-3 hover:text-ink-dim"
        >
          {open ? <ChevronDown size={14} /> : <ChevronUp size={14} />}
        </button>
      </div>

      {open && (
        <>
          <div className="min-h-0 flex-1 overflow-y-auto px-2 py-2">
            {ordered.length === 0 && (
              <p className="px-3 py-2.5 text-center text-[12px] text-ink-faint">
                Очередь пуста. Обработанные файлы появятся здесь.
              </p>
            )}
            <ul ref={list} className="space-y-1">
              {shown.map((job) => (
                <JobRow key={job.id} job={job} expanded={expanded === job.id} onCompare={setCompare} />
              ))}
            </ul>
            {ordered.length > shown.length && (
              <p className="px-3 py-3 text-center text-[11px] text-ink-faint">
                Показаны первые {shown.length} из {ordered.length}. Остальные видны по мере
                того, как список разбирается, — или очистите историю.
              </p>
            )}
          </div>
        </>
      )}

      <ErrorsModal
        open={errorsOpen}
        onClose={() => setErrorsOpen(false)}
        jobs={jobs.filter((job) => job.status === 'error')}
      />

      {compare && compare.source && compare.output && (
        <CompareModal
          open
          onClose={() => setCompare(null)}
          before={compare.source}
          after={compare.output}
          kind={compare.kind === 'image' ? 'image' : 'video'}
          sizeBefore={compare.meta?.sizeBefore}
          sizeAfter={compare.meta?.sizeAfter}
          trimStart={compare.meta?.trimStart}
          tempo={compare.meta?.tempo}
        />
      )}
    </div>
  )
}

/**
 * Строка очереди.
 *
 * Обёрнута в memo, а обработчики берёт из хранилища сама: если передавать их
 * сверху, на каждый рендер создавались бы новые функции, и memo не спасал бы
 * от перерисовки всего списка на каждую новость от задачи.
 */
const JobRow = memo(function JobRow({
  job,
  expanded,
  onCompare,
}: {
  job: Job
  expanded: boolean
  onCompare: (job: Job) => void
}) {
  const toast = useStore((state) => state.toast)
  const setExpanded = useStore((state) => state.setLogJob)
  const onToggle = useCallback(
    () => setExpanded(expanded ? null : job.id),
    [expanded, job.id, setExpanded],
  )
  const onCancel = useCallback(async () => {
    try {
      await api.cancelJob(job.id)
    } catch (error) {
      toast((error as Error).message, 'error')
    }
  }, [job.id, toast])
  const running = job.status === 'running' || job.status === 'queued'
  // Одни субтитры или извлечённый звук — не сжатая копия видео: «−99%» про них ничего не значит.
  const subtitlesOnly = Boolean(
    job.meta?.subtitlesOnly || job.meta?.speech === 'subtitles' || job.meta?.ocr === 'subtitles',
  )
  const audioExtract = Boolean(job.meta?.audioExtract)
  const extractOnly = subtitlesOnly || audioExtract
  const compression = extractOnly ? null : savings(job.meta?.sizeBefore, job.meta?.sizeAfter)
  // Файл мог и потяжелеть. Зелёным такое показывать нельзя: цвет читается
  // как «всё хорошо», а тут ровно наоборот.
  const grew = Boolean(
    job.meta?.sizeBefore && job.meta?.sizeAfter && job.meta.sizeAfter >= job.meta.sizeBefore,
  )
  // Сравнивать есть смысл только там, где остались оба файла: у скачивания
  // «до» просто не существует.
  const canCompare =
    job.status === 'done' &&
    job.kind !== 'download' &&
    Boolean(job.source) &&
    Boolean(job.output) &&
    // Исходник ушёл в корзину — сравнивать не с чем. Раньше кнопка
    // оставалась, а в окне сквозь пустую половину просвечивал сжатый файл,
    // и выходило, будто разницы нет вовсе.
    !job.meta?.sourceRemoved &&
    !extractOnly &&
    // Снимок кадра — не сжатая копия ролика: сравнивать картинку с видео
    // нечего.
    !job.meta?.frame

  const statusIcon = {
    queued: <Loader2 size={13} className="text-ink-faint" />,
    running: <Loader2 size={13} className="animate-spin text-accent-soft" />,
    done: <CheckCircle2 size={13} className="text-ok" />,
    error: <AlertCircle size={13} className="text-danger" />,
    canceled: <X size={13} className="text-ink-faint" />,
  }[job.status]

  const kindIcon = {
    download: <Download size={12} />,
    image: <ImageIcon size={12} />,
    encode: <ScrollText size={12} />,
  }[job.kind]

  const elapsedText =
    job.status === 'done'
      ? formatElapsed(
          typeof job.meta?.elapsed === 'number'
            ? job.meta.elapsed
            : job.startedAt != null && job.finishedAt != null
              ? Math.max(0, job.finishedAt - job.startedAt)
              : null,
        )
      : ''

  return (
    <li className="rounded-lg bg-surface-2 px-3 py-2">
      <div className="flex items-center gap-2.5">
        <span className="shrink-0">{statusIcon}</span>
        <span className="shrink-0 text-ink-faint">{kindIcon}</span>

        <div className="min-w-0 flex-1">
          {/* У скачанного — имя готового файла, а не ссылка: по ссылке на
              картинку «.jpg» в конце строки выглядел как имя результата,
              хотя качали видео или звук. Ссылка — в подсказке. */}
          <p className="truncate text-[12.5px]" title={job.kind === 'download' ? job.source ?? job.title : undefined}>
            {job.kind === 'download' && job.status === 'done' && job.output ? fileName(job.output) : job.title}
          </p>
          <p className="truncate text-[11px] text-ink-faint">
            {job.status === 'error'
              ? // В строке очереди помещается одна строка — берём первую фразу
                // объяснения, а весь вывод лежит в списке ошибок и в журнале.
                (job.hint ?? job.error ?? '').split('\n')[0]
              : job.message}
            {job.status === 'running' && job.startedAt
              ? timeLeft(Date.now() / 1000 - job.startedAt, job.progress)
              : ''}
            {elapsedText ? ` · ${elapsedText}` : ''}
            {job.meta?.preset ? ` · ${job.meta.preset}` : ''}
          </p>
        </div>

        {/* Сколько весит то, что получилось. При сжатии вес виден по чипу
            «до и после», а у собранного начисто монтажа сравнивать не с чем,
            и узнать вес было негде — разве что выйдя из программы. */}
        {!compression && job.status === 'done' && job.meta?.sizeAfter ? (
          <span
            className="chip shrink-0 bg-surface-3 text-ink-dim"
            title={
              audioExtract
                ? job.meta?.subtitlesExtracted
                  ? 'Извлечены звук и субтитры без копии видео'
                  : 'Извлечён звук без копии видео'
                : subtitlesOnly
                  ? 'Сохранены только субтитры: видео не менялось, и копия его не нужна'
                  : 'Сколько весит готовый файл'
            }
          >
            {audioExtract
              ? job.meta?.subtitlesExtracted
                ? 'звук и сабы · '
                : 'звук · '
              : subtitlesOnly
                ? 'субтитры · '
                : ''}
            {humanSize(job.meta.sizeAfter)}
          </span>
        ) : null}

        {compression && job.status === 'done' && (
          <span
            className={`chip shrink-0 ${grew ? 'bg-warn/15 text-warn' : 'bg-ok/15 text-ok'}`}
            title={[
              `${humanSize(job.meta.sizeBefore)} → ${humanSize(job.meta.sizeAfter)}`,
              shrinkRatio(job.meta.sizeBefore, job.meta.sizeAfter),
            ]
              .filter(Boolean)
              .join(' · ')}
          >
            {compression}
          </span>
        )}

        {job.meta?.formatSwitched && (
          <span
            className="chip shrink-0 bg-accent/15 text-accent-soft"
            title="Движение сохраняет только WebP — в других форматах остался бы один кадр"
            >
            в {job.meta.formatSwitched}
          </span>
        )}

        {job.meta?.keptOriginal && (
          <span
            className="chip shrink-0 bg-warn/15 text-warn"
            title="Результат оказался тяжелее исходника, поэтому оригинал остался на месте"
          >
            оригинал оставлен
          </span>
        )}

        {job.meta?.quietKept && (
          <span
            className="chip shrink-0 bg-surface-3 text-ink-dim"
            title="В файле тишина или фон без речи: выравнивание подняло бы шум до громкости голоса, поэтому громкость оставлена как есть"
          >
            громкость как была
          </span>
        )}

        {job.meta?.subtitlesMissing && (
          <span
            className="chip shrink-0 bg-warn/15 text-warn"
            title={`${job.meta.subtitlesMissing} — ролик скачан без субтитров`}
          >
            {job.meta.subtitlesMissing}
          </span>
        )}

        {running && (
          <span className="w-24 shrink-0">
            <span className="block h-1 overflow-hidden rounded-full bg-surface-3">
              <span
                className="block h-full rounded-full bg-accent transition-all duration-300"
                style={{ width: `${job.progress * 100}%` }}
              />
            </span>
          </span>
        )}

        <div className="flex shrink-0 items-center">
          {canCompare && (
            <IconButton
              className="h-7 w-7"
              title="Сравнить до и после"
              onClick={() => onCompare(job)}
            >
              <Columns2 size={13} />
            </IconButton>
          )}
          {job.output && job.status === 'done' && (
            <IconButton
              className="h-7 w-7"
              title="Показать в проводнике"
              onClick={async () => {
                try {
                  await api.reveal(job.output!)
                } catch (error) {
                  toast((error as Error).message, 'error')
                }
              }}
            >
              <FolderOpen size={13} />
            </IconButton>
          )}
          {running && (
            <IconButton className="h-7 w-7" title="Отменить" onClick={onCancel}>
              <X size={13} />
            </IconButton>
          )}
          <IconButton className="h-7 w-7" title="Журнал" onClick={onToggle} active={expanded}>
            <ScrollText size={13} />
          </IconButton>
        </div>
      </div>

      {expanded && <JobLog job={job} />}
    </li>
  )
})

/**
 * Сколько времени заняла обработка — «0.8 с», «14 с», «2 мин 5 с», «1 ч 4 мин».
 */
function formatElapsed(seconds: number | null): string {
  if (seconds === null || !Number.isFinite(seconds) || seconds < 0) return ''
  if (seconds < 0.1) return '< 0.1 с'
  if (seconds < 10) return `${seconds.toFixed(1)} с`
  const whole = Math.round(seconds)
  if (whole < 60) return `${whole} с`
  const mins = Math.floor(whole / 60)
  const secs = whole % 60
  if (mins < 60) return secs ? `${mins} мин ${secs} с` : `${mins} мин`
  const hours = Math.floor(mins / 60)
  const remMins = mins % 60
  return remMins ? `${hours} ч ${remMins} мин` : `${hours} ч`
}

/**
 * Сколько ещё ждать — « · ещё ≈ 2 мин»: по тому, как быстро шло до сих пор.
 * Первые секунды и первые проценты молчим — оценка по ним скачет.
 */
function timeLeft(spent: number, progress: number): string {
  if (progress < 0.03 || progress >= 0.995 || spent < 5) return ''
  const left = (spent * (1 - progress)) / progress
  const text =
    left < 60
      ? `${Math.max(5, Math.round(left / 5) * 5)} с`
      : left < 3600
        ? `${Math.round(left / 60)} мин`
        : `${(left / 3600).toFixed(1)} ч`
  return ` · ещё ≈ ${text}`
}

/**
 * Разбор ошибок пачки.
 *
 * При очереди в несколько сотен файлов «5 ошибок» в строке очереди ничего не
 * говорят: искать их глазами по всему списку — занятие на полчаса. Здесь
 * сразу видно, что не прошло, где лежит и что сказала программа.
 */
/**
 * Текст ошибки: понятное объяснение и под ним вывод ffmpeg.
 *
 * Объяснение приходит отдельным полем, а не склеенным с выводом: иначе
 * пришлось бы угадывать, где кончается одно и начинается другое — а в самом
 * объяснении тоже есть пустые строки. Показывать оба куска одинаково красным
 * нельзя: самое полезное тонет в наборе английских строк, из-за которых
 * человек сюда и пришёл.
 */
function ErrorText({ hint, text }: { hint?: string | null; text: string | null }) {
  if (!hint && !text) {
    return (
      <p className="mt-1 text-[11.5px] leading-snug text-ink-dim">
        Причина неизвестна — загляните в журнал задачи.
      </p>
    )
  }
  return (
    <div className="mt-1 select-text space-y-1.5">
      {hint && (
        <p className="whitespace-pre-wrap break-words text-[12px] leading-snug text-ink">
          {hint}
        </p>
      )}
      {text && (
        <p
          className={`whitespace-pre-wrap break-words font-mono text-[10.5px] leading-snug ${
            hint ? 'text-ink-faint' : 'text-danger'
          }`}
        >
          {text}
        </p>
      )}
    </div>
  )
}

function ErrorsModal({
  open,
  onClose,
  jobs,
}: {
  open: boolean
  onClose: () => void
  jobs: Job[]
}) {
  const toast = useStore((state) => state.toast)

  return (
    <Modal open={open} onClose={onClose} title={`Не удалось обработать: ${jobs.length}`} wide>
      <div className="space-y-2">
        {jobs.length === 0 && (
          <p className="py-6 text-center text-[12px] text-ink-faint">Ошибок нет.</p>
        )}
        {jobs.map((job) => (
          <div key={job.id} className="rounded-xl bg-surface-2 px-3 py-2.5">
            <div className="flex items-start gap-2">
              <AlertCircle size={14} className="mt-0.5 shrink-0 text-danger" />
              {/* Всё в карточке выделяется: из неё копируют ссылку, имя
                  файла, кусок ошибки. Длинные строки переносятся, а не
                  обрезаются многоточием — иначе не видно, что копируешь. */}
              <div className="min-w-0 flex-1 select-text">
                <p className="break-all text-[12.5px] text-ink">{job.title}</p>
                {job.source && job.source !== job.title && (
                  <p className="break-all font-mono text-[10.5px] text-ink-faint">{job.source}</p>
                )}
                <ErrorText hint={job.hint} text={job.error} />
              </div>
              {/* Файла при ошибке обычно нет — показывать в проводнике
                  нечего. Зато ошибку можно скопировать или сразу поискать. */}
              {job.error && (
                <>
                  <IconButton
                    className="h-7 w-7 shrink-0"
                    title="Скопировать текст ошибки"
                    onClick={async () => {
                      try {
                        await navigator.clipboard.writeText(job.error ?? '')
                        toast('Ошибка скопирована', 'ok')
                      } catch {
                        toast('Не удалось скопировать', 'error')
                      }
                    }}
                  >
                    <Copy size={13} />
                  </IconButton>
                  <IconButton
                    className="h-7 w-7 shrink-0"
                    title="Найти эту ошибку в интернете — откроется браузер"
                    onClick={async () => {
                      try {
                        await api.searchWeb(searchQuery(job))
                      } catch (error) {
                        toast((error as Error).message, 'error')
                      }
                    }}
                  >
                    <Search size={13} />
                  </IconButton>
                </>
              )}
            </div>
          </div>
        ))}
      </div>

    </Modal>
  )
}

/**
 * Что искать в интернете: первая содержательная строка ошибки, без ссылок и
 * путей — они у каждого свои и только мешают поиску. Спереди — чья это
 * ошибка: так поиск находит обсуждения нужной программы.
 */
function searchQuery(job: Job): string {
  const lines = (job.error ?? '')
    .split('\n')
    .map((line) =>
      line
        .replace(/https?:\/\/\S+/g, '')
        .replace(/[A-Za-z]:[\\/][^\s'"]*/g, '')
        .replace(/'[^']*[\\/][^']*'/g, '')
        .trim(),
    )
    .filter((line) => line.length > 6)
  const line = lines.find((item) => /error|ошибк|invalid|unable|failed|not /i.test(item)) ?? lines[0] ?? ''
  const tool = job.kind === 'download' ? 'yt-dlp' : 'ffmpeg'
  return `${tool} ${line}`.slice(0, 300)
}

function JobLog({ job }: { job: Job }) {
  const [lines, setLines] = useState<string[] | null>(job.log ?? null)

  // Полный журнал держится на сервере — подтягиваем его при первом раскрытии.
  useEffect(() => {
    if (job.log?.length) {
      setLines(job.log)
      return
    }
    let cancelled = false
    api
      .job(job.id)
      .then((detail) => !cancelled && setLines(detail.log ?? []))
      .catch(() => !cancelled && setLines([]))
    return () => {
      cancelled = true
    }
  }, [job.id, job.log])

  return (
    <div className="mt-2 space-y-2">
      {job.output && (
        <p className="truncate font-mono text-[10.5px] text-ink-faint" title={job.output}>
          → {fileName(job.output)}
        </p>
      )}
      <pre className="max-h-36 overflow-auto rounded-lg bg-base p-2.5 font-mono text-[10.5px] leading-relaxed text-ink-faint">
        {lines?.length ? lines.join('\n') : 'Записей пока нет.'}
      </pre>
    </div>
  )
}
