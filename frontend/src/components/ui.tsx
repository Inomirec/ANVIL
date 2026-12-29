import {
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { createPortal } from 'react-dom'
import { Check, ChevronDown, ChevronsLeftRight, MoreHorizontal, Search, X, type LucideIcon } from 'lucide-react'

/* Мелкие переиспользуемые элементы интерфейса. */

/**
 * Подсказки только при наведении.
 *
 * В панелях обработки и загрузки описания под каждой галочкой и пресетом
 * занимали столько места, что важные кнопки уезжали за прокрутку, а человеку,
 * который знает, что делает переключатель, описание ничего не даёт. Внутри
 * `QuietHints` описание уходит во всплывающую подсказку — оно по-прежнему есть,
 * просто не занимает место. В диалогах (настройки, сборка) описания остаются
 * на виду: туда заходят редко и как раз затем, чтобы разобраться.
 */
const Quiet = createContext(false)

export function QuietHints({ children }: { children: ReactNode }) {
  return <Quiet.Provider value={true}>{children}</Quiet.Provider>
}

/** Подпись под полем — или ничего, если подсказки прячутся в наведение. */
/** Подсказка при наведении — только там, где она не написана под полем. */
export function useHintTitle(hint?: string): string | undefined {
  return useContext(Quiet) ? hint : undefined
}

function HintLine({ hint }: { hint?: string }) {
  const quiet = useContext(Quiet)
  if (!hint || quiet) return null
  return <p className="mt-1 text-[11px] leading-snug text-ink-faint">{hint}</p>
}

type ButtonTone = 'primary' | 'ghost' | 'subtle' | 'danger'

export function Button({
  children,
  onClick,
  tone = 'subtle',
  disabled,
  title,
  className = '',
  type = 'button',
}: {
  children: ReactNode
  onClick?: () => void
  tone?: ButtonTone
  disabled?: boolean
  title?: string
  className?: string
  type?: 'button' | 'submit'
}) {
  const tones: Record<ButtonTone, string> = {
    primary:
      'bg-accent-strong text-ink hover:bg-accent shadow-[0_0_10px_rgba(35,124,117,0.14),inset_0_1px_0_rgba(255,255,255,0.08)]',
    subtle: 'bg-surface-3 text-ink hover:bg-line',
    ghost: 'bg-transparent text-ink-dim hover:bg-surface-3 hover:text-ink',
    danger: 'bg-danger/15 text-danger hover:bg-danger/25',
  }
  return (
    <button
      type={type}
      title={title}
      disabled={disabled}
      onClick={onClick}
      className={`inline-flex items-center justify-center gap-2 rounded-lg px-3 py-2 text-[13px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${tones[tone]} ${className}`}
    >
      {children}
    </button>
  )
}

export function IconButton({
  children,
  onClick,
  title,
  active,
  disabled,
  className = '',
}: {
  children: ReactNode
  onClick?: () => void
  title?: string
  active?: boolean
  disabled?: boolean
  className?: string
}) {
  // Свой размер в className заменяет обычный, а не спорит с ним: из двух
  // «h-8» и «h-6» побеждал тот, что раньше в таблице стилей, — и «маленькие»
  // кнопки оставались обычными, вылезая за край колонки.
  const size = /(^|\s)h-/.test(className) ? '' : 'h-8 w-8'
  return (
    <button
      type="button"
      title={title}
      disabled={disabled}
      onClick={onClick}
      className={`inline-flex shrink-0 ${size} items-center justify-center rounded-lg transition-colors disabled:opacity-35 ${
        active ? 'bg-accent/20 text-accent-soft' : 'text-ink-dim hover:bg-surface-3 hover:text-ink'
      } ${className}`}
    >
      {children}
    </button>
  )
}

export function Toggle({
  checked,
  onChange,
  label,
  hint,
  disabled,
}: {
  checked: boolean
  onChange: (value: boolean) => void
  label: string
  hint?: string
  disabled?: boolean
}) {
  const quiet = useContext(Quiet)
  return (
    <label
      title={quiet ? hint : undefined}
      className={`flex items-start gap-3 rounded-lg px-1 py-1.5 ${
        disabled ? 'opacity-45' : 'cursor-pointer'
      }`}
    >
      <button
        type="button"
        role="switch"
        aria-checked={checked}
        disabled={disabled}
        onClick={() => !disabled && onChange(!checked)}
        className={`relative mt-0.5 h-[18px] w-[32px] shrink-0 rounded-full transition-colors ${
          checked ? 'bg-accent' : 'bg-surface-3'
        }`}
      >
        <span
          className={`absolute top-[2px] h-[14px] w-[14px] rounded-full transition-[left,background-color] ${
            checked ? 'left-[16px] bg-[#e8efee]' : 'left-[2px] bg-ink-dim'
          }`}
        />
      </button>
      <span className="min-w-0">
        <span className="block text-[13px] font-medium leading-tight text-ink-soft">{label}</span>
        {hint && !quiet && (
          <span className="mt-0.5 block text-[11px] leading-snug text-ink-faint">{hint}</span>
        )}
      </span>
    </label>
  )
}

export function Slider({
  label,
  value,
  min,
  max,
  step = 1,
  suffix,
  onChange,
  hint,
  disabled,
}: {
  label: string
  value: number
  min: number
  max: number
  step?: number
  suffix?: string
  onChange: (value: number) => void
  hint?: string
  disabled?: boolean
}) {
  const hintTitle = useHintTitle(hint)
  return (
    <div className={disabled ? 'opacity-45' : ''} title={hintTitle}>
      <div className="mb-1.5 flex items-baseline justify-between">
        <span className="label mb-0">{label}</span>
        <span className="font-mono text-[12px] text-ink">
          {value}
          {suffix}
        </span>
      </div>
      <input
        type="range"
        className="w-full"
        min={min}
        max={max}
        step={step}
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(Number(event.target.value))}
      />
      <HintLine hint={hint} />
    </div>
  )
}

export function Segmented<T extends string>({
  value,
  options,
  onChange,
  className = '',
  columns: forced,
  stacked = false,
  fit = false,
}: {
  value: T
  options: { value: T; label: string; badge?: ReactNode; title?: string; disabled?: boolean }[]
  onChange: (value: T) => void
  className?: string
  /** Сколько кнопок в ряду. Больше кнопок — перенесутся на следующий ряд. */
  columns?: number
  /** Подпись сверху, число снизу. Нужно там, где числа бывают большими:
      в строку «Кадры 909» не влезает, и название обрезается до «Кад…». */
  stacked?: boolean
  /**
   * Ширина кнопок — по подписи: каждая сначала получает своё слово, свободное
   * место делится поровну. В узкой колонке длинная подпись («Лучший») рядом
   * с короткими («VP9») иначе обрезалась до «Лучш…», хотя места хватало.
   */
  fit?: boolean
}) {
  // grid вместо flex: колонки одинаковой ширины делятся поровну и не
  // раздуваются под длинную подпись, поэтому переключатель никогда не вылезает
  // за пределы панели — и полосы прокрутки не нужны.
  const perRow = forced ?? options.length
  const columns =
    ['', 'grid-cols-1', 'grid-cols-2', 'grid-cols-3', 'grid-cols-4', 'grid-cols-5', 'grid-cols-6'][
      perRow
    ] ?? 'grid-cols-4'

  return (
    <div
      className={`${fit ? 'flex' : `grid ${columns}`} ${
        perRow > 4 ? 'gap-0.5' : 'gap-1'
      } rounded-xl bg-surface-2 p-1 ${className}`}
    >
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          title={option.title}
          disabled={option.disabled}
          onClick={() => onChange(option.value)}
          className={`flex min-w-0 ${fit ? 'flex-auto' : ''} rounded-lg font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-35 ${
            stacked
              ? 'flex-col items-center justify-center gap-0.5 px-1 py-2 text-[12px]'
              : `items-center justify-center gap-1 ${
                  perRow > 4
                    ? 'px-0.5 py-1.5 text-[11px] tracking-tight'
                    : 'px-1 py-1.5 text-[12px]'
                }`
          } ${
            value === option.value
              ? 'bg-surface-3 text-ink shadow-sm'
              : 'text-ink-dim hover:text-ink-soft'
          }`}
        >
          <span className="max-w-full truncate">{option.label}</span>
          {option.badge !== undefined &&
            (stacked ? (
              <span className="text-[12px] tabular-nums opacity-85">{option.badge}</span>
            ) : (
              <span className="shrink-0 rounded bg-base/60 px-1 text-[10px] tabular-nums">
                {option.badge}
              </span>
            ))}
        </button>
      ))}
    </div>
  )
}

export function Select<T extends string>({
  label,
  value,
  options,
  onChange,
  hint,
  disabled,
}: {
  label?: string
  value: T
  options: { value: T; label: string; disabled?: boolean }[]
  onChange: (value: T) => void
  hint?: string
  disabled?: boolean
}) {
  const hintTitle = useHintTitle(hint)
  return (
    <div title={hintTitle}>
      {label && <span className="label">{label}</span>}
      <select
        className="field cursor-pointer text-ink-soft"
        value={value}
        disabled={disabled}
        onChange={(event) => onChange(event.target.value as T)}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value} disabled={option.disabled}>
            {option.label}
          </option>
        ))}
      </select>
      <HintLine hint={hint} />
    </div>
  )
}

export function NumberField({
  label,
  value,
  onChange,
  min,
  max,
  step = 1,
  suffix,
  hint,
  disabled,
}: {
  /** Без подписи — когда общая подпись стоит над рядом полей. */
  label?: string
  value: number
  onChange: (value: number) => void
  min?: number
  max?: number
  step?: number
  suffix?: string
  hint?: string
  disabled?: boolean
}) {
  const hintTitle = useHintTitle(hint)
  return (
    <div className={disabled ? 'opacity-45' : ''} title={hintTitle}>
      {label && <span className="label">{label}</span>}
      <div className="relative">
        <input
          type="number"
          className="field pr-10"
          value={value}
          min={min}
          max={max}
          step={step}
          disabled={disabled}
          onChange={(event) => {
            const next = Number(event.target.value)
            if (Number.isFinite(next)) onChange(next)
          }}
        />
        {suffix && (
          <span className="pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-[11px] text-ink-faint">
            {suffix}
          </span>
        )}
      </div>
      <HintLine hint={hint} />
    </div>
  )
}

/**
 * Раздел правой колонки.
 *
 * С `id` раздел сворачивается нажатием на заголовок, и это запоминается.
 * Свёрнутый раздел показывает рядом с заголовком `summary` — что в нём
 * выбрано: иначе, свернув «Разрешение», человек забыл бы, что там стоит.
 * `hint` — пояснение ко всему разделу, при наведении.
 */
export type ColumnTab = 'main' | 'tools'

/**
 * Какая вкладка правой колонки открыта — своя у каждого места (`id`) и
 * запоминается: человек, работающий с субтитрами, не ищет их заново после
 * каждого нового файла.
 */
export function useColumnTab(id: string): [ColumnTab, (tab: ColumnTab) => void] {
  const key = `sgh.columnTab.${id}`
  const [tab, setTab] = useState<ColumnTab>(() => {
    try {
      return localStorage.getItem(key) === 'tools' ? 'tools' : 'main'
    } catch {
      return 'main'
    }
  })
  const choose = (next: ColumnTab) => {
    setTab(next)
    try {
      localStorage.setItem(key, next)
    } catch {
      // Не запомним — не беда.
    }
  }
  return [tab, choose]
}

/**
 * «Настройки / Инструменты» над правой колонкой: в «Настройках» — то, чем
 * обрабатывается или собирается файл, в «Инструментах» — отдельные дела
 * (субтитры по речи и подобное), которым в основной колонке было тесно.
 * Вкладками с чертой, а не кнопками: кнопок такой формы в колонке и так
 * много, и переключатель среди них терялся.
 */
export function ColumnTabs({ value, onChange }: { value: ColumnTab; onChange: (tab: ColumnTab) => void }) {
  const tabs: { value: ColumnTab; label: string }[] = [
    { value: 'main', label: 'Настройки' },
    { value: 'tools', label: 'Инструменты' },
  ]
  return (
    // Две равные половины во всю ширину колонки: переключатель главнее всего,
    // что под ним, и в углу он терялся.
    <div className="flex shrink-0 border-b border-line-soft px-4" role="tablist">
      {tabs.map((tab) => (
        <button
          key={tab.value}
          type="button"
          role="tab"
          aria-selected={value === tab.value}
          onClick={() => onChange(tab.value)}
          className={`-mb-px flex-1 border-b-2 py-2.5 text-center text-[13.5px] font-semibold transition-colors ${
            value === tab.value
              ? 'border-accent text-ink'
              : 'border-transparent text-ink-dim hover:text-ink'
          }`}
        >
          {tab.label}
        </button>
      ))}
    </div>
  )
}

export function Section({
  title,
  children,
  action,
  hideActionWhenFolded = false,
  id,
  summary,
  hint,
  defaultFolded = false,
}: {
  title: string
  children: ReactNode
  action?: ReactNode
  hideActionWhenFolded?: boolean
  /** Ключ для запоминания свёрнутости. Без него раздел не сворачивается. */
  id?: string
  /** Что показать у заголовка, пока раздел свёрнут. */
  summary?: ReactNode
  hint?: string
  /** Свёрнут, пока человек сам его не раскрыл. */
  defaultFolded?: boolean
}) {
  const key = id ? `sgh.section.${id}` : null
  const [folded, setFolded] = useState(() => {
    if (!key) return false
    try {
      const saved = localStorage.getItem(key)
      return saved === null ? defaultFolded : saved === '1'
    } catch {
      return false
    }
  })
  const toggle = () => {
    if (!key) return
    const next = !folded
    setFolded(next)
    try {
      localStorage.setItem(key, next ? '1' : '0')
    } catch {
      /* запомнить не вышло — не беда */
    }
  }
  const heading = (
    <h3 className="text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-faint">{title}</h3>
  )
  return (
    <section className={folded ? '' : 'space-y-3'} title={hint}>
      <header className="flex items-center justify-between gap-2">
        {key ? (
          <button
            type="button"
            onClick={toggle}
            title={folded ? 'Развернуть' : 'Свернуть'}
            className="group flex min-w-0 flex-1 items-center gap-1.5 text-left"
          >
            <ChevronDown
              size={12}
              className={`shrink-0 text-accent-soft transition-transform group-hover:text-ink ${
                folded ? '-rotate-90' : ''
              }`}
            />
            <span className="shrink-0 whitespace-nowrap">{heading}</span>
            {/* Сводка уступает место заголовку и в узкой колонке обрезается
                многоточием, а не уезжает за край: текст внутри flex сам не
                сжимается, поэтому строку оборачиваем в свой truncate. */}
            {folded && summary && (
              <span
                title={typeof summary === 'string' ? summary : undefined}
                className="ml-auto flex min-w-0 items-center justify-end gap-1.5 overflow-hidden text-[11px] text-ink-dim"
              >
                {typeof summary === 'string' ? <span className="truncate">{summary}</span> : summary}
              </span>
            )}
          </button>
        ) : (
          heading
        )}
        {(!folded || !hideActionWhenFolded) && action}
      </header>
      {!folded && children}
    </section>
  )
}

export function Modal({
  open,
  onClose,
  title,
  children,
  wide,
  sidebar,
  steady,
  fit,
}: {
  open: boolean
  onClose: () => void
  title: string
  children: ReactNode
  wide?: boolean
  /** Окно с колонкой глав слева и одной колонкой настроек справа: узкое и
      высокое, а не широкое — две колонки настроек выглядели тесно. */
  sidebar?: boolean
  /**
   * Постоянная высота: окно не растёт, когда внутри раскрывают подсказку, а
   * прокручивается внутри. Иначе окно с длинным списком прыгало по экрану.
   */
  steady?: boolean
  /** Подстраивает ширину окна под содержимое (например, чтобы кнопки не переносились на две строки). */
  fit?: boolean
}) {
  useEffect(() => {
    if (!open) return
    const onKey = (event: KeyboardEvent) => {
      if (event.key === 'Escape') onClose()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [open, onClose])

  if (!open) return null
  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/60 p-6 backdrop-blur-sm"
      onMouseDown={(event) => event.target === event.currentTarget && onClose()}
    >
      <div
        className={`animate-in-up flex max-h-[86vh] flex-col overflow-hidden rounded-2xl border border-line bg-surface shadow-2xl ${
          fit
            ? 'w-fit min-w-[min(460px,calc(100vw-3rem))] max-w-[min(640px,calc(100vw-3rem))]'
            : `w-full ${sidebar ? 'max-w-2xl' : wide ? 'max-w-4xl' : 'max-w-lg'}`
        } ${steady ? 'h-[86vh]' : ''}`}
      >
        <header className="flex items-center justify-between border-b border-line-soft px-5 py-3.5">
          <h2 className="text-[15px] font-semibold">{title}</h2>
          <IconButton onClick={onClose} title="Закрыть">
            <X size={16} />
          </IconButton>
        </header>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
      </div>
    </div>
  )
}

/**
 * Небольшой список выбора в стиле программы.
 *
 * Обычный ``select`` рисует список силами Windows: белый, с чужими шрифтами и
 * отступами — посреди тёмного окна он выглядит заплаткой. Здесь список свой,
 * как меню по правой кнопке на таймлайне.
 *
 * Кнопку рисует тот, кто вызывает: где-то это значок со стрелкой, где-то
 * подпись с нынешним значением.
 */
function matchesSearch(label: string, title: string | undefined, query: string): boolean {
  const tokens = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  if (tokens.length === 0) return true
  const hay = `${label} ${title ?? ''}`.toLowerCase()
  return tokens.every((token) => hay.includes(token))
}

export function Dropdown<T extends string>({
  value,
  options,
  onChange,
  children,
  align = 'left',
  title,
  searchable = false,
  className = '',
}: {
  value: T
  /** ``title`` — пояснение пункта при наведении. */
  /** ``disabled`` — пункт виден, но выбрать его нельзя. */
  /** ``preview`` — образец перед названием: что получится, видно сразу. */
  options: {
    value: T
    label: string
    hint?: string
    title?: string
    disabled?: boolean
    preview?: ReactNode
    /** Прятать служебный пункт (например, «Выкл») при вводе поиска. */
    skipOnSearch?: boolean
  }[]
  onChange: (value: T) => void
  /** Кнопка, по которой список открывается. */
  children: ReactNode
  align?: 'left' | 'right'
  title?: string
  /** Показать компактную строку поиска вверху всплывающего списка. */
  searchable?: boolean
  className?: string
}) {
  const [open, setOpen] = useState(false)
  const [wide, setWide] = useState(false)
  const [query, setQuery] = useState('')
  const queryRef = useRef('')
  queryRef.current = query
  const trigger = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const [place, setPlace] = useState({ left: 0, top: 0 })

  useEffect(() => {
    if (!open) {
      setQuery('')
      setWide(false)
      return
    }
    if (searchable) {
      const id = window.setTimeout(() => searchInput.current?.focus(), 0)
      return () => window.clearTimeout(id)
    }
  }, [open, searchable])

  useLayoutEffect(() => {
    if (!open) return
    const from = trigger.current?.getBoundingClientRect()
    const size = list.current?.getBoundingClientRect()
    if (!from || !size) return
    const gap = 6
    const left = align === 'right' ? from.right - size.width : from.left
    setPlace({
      left: Math.max(gap, Math.min(left, window.innerWidth - size.width - gap)),
      top: Math.max(
        gap,
        Math.min(from.bottom + 4, window.innerHeight - size.height - gap),
      ),
    })
  }, [open, align, wide])

  useEffect(() => {
    if (!open) return
    const close = (event: Event) => {
      if (
        event.type === 'mousedown' &&
        (trigger.current?.contains(event.target as Node) || list.current?.contains(event.target as Node))
      ) {
        return
      }
      if (event.type === 'keydown') {
        if ((event as KeyboardEvent).key !== 'Escape') return
        if (queryRef.current) {
          setQuery('')
          return
        }
      }
      setOpen(false)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', close)
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', close)
      window.removeEventListener('resize', close)
    }
  }, [open])

  const filtering = searchable && query.trim().length > 0
  const visible = filtering
    ? options.filter((item) => !item.skipOnSearch && matchesSearch(item.label, item.title, query))
    : options

  return (
    <>
      <button
        ref={trigger}
        type="button"
        title={title}
        onClick={() => setOpen((was) => !was)}
        className={className}
      >
        {children}
      </button>
      {/* Список — в корне страницы, а не рядом с кнопкой: у плашки над
          кадром полупрозрачный размытый фон, а внутри такого блока
          «прилипший к окну» список меряется от самого блока и уезжал
          в сторону — казалось, что кнопка не работает. */}
      {open && createPortal(
        <div
          ref={list}
          className={`fixed z-50 flex max-h-[min(320px,calc(100vh-16px))] flex-col rounded-xl border border-line bg-surface-2 shadow-xl ${
            wide
              ? 'w-max min-w-[260px] max-w-[min(780px,calc(100vw-24px))]'
              : 'min-w-[150px] max-w-[min(340px,calc(100vw-16px))]'
          }`}
          style={place}
          // Нажатия по списку не всплывают к окну, рядом с которым он открыт.
          onPointerDown={(event) => event.stopPropagation()}
        >
          {searchable && (
            <div
              className="flex shrink-0 items-center gap-1.5 border-b border-line-soft px-2.5 py-1.5"
              onMouseDown={(event) => event.stopPropagation()}
            >
              <Search size={12} className="shrink-0 text-ink-faint" />
              <input
                ref={searchInput}
                type="text"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Поиск…"
                className="min-w-0 flex-1 bg-transparent text-[12px] text-ink placeholder:text-ink-faint focus:outline-none"
              />
              {query && (
                <button
                  type="button"
                  title="Очистить поиск"
                  onClick={() => {
                    setQuery('')
                    searchInput.current?.focus()
                  }}
                  className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-ink-faint hover:bg-surface-3 hover:text-ink"
                >
                  <X size={11} />
                </button>
              )}
              <button
                type="button"
                data-always-tip=""
                title={wide ? 'Свернуть список по ширине' : 'Развернуть список по ширине'}
                onClick={() => setWide((was) => !was)}
                className={`flex h-5 w-5 shrink-0 items-center justify-center rounded transition-colors ${
                  wide
                    ? 'bg-accent/20 text-accent-soft'
                    : 'text-ink-faint hover:bg-surface-3 hover:text-ink'
                }`}
              >
                <ChevronsLeftRight size={12} />
              </button>
            </div>
          )}
          <div className="min-h-0 flex-1 overflow-y-auto p-1">
            {visible.length === 0 ? (
              <div className="px-2.5 py-2 text-center text-[11.5px] text-ink-faint">Ничего не найдено</div>
            ) : (
              visible.map((item) => (
                <button
                  key={item.value}
                  type="button"
                  data-always-tip={searchable ? '' : undefined}
                  title={item.title ?? item.label}
                  disabled={item.disabled}
                  onMouseDown={(event) => event.stopPropagation()}
                  onClick={() => {
                    onChange(item.value)
                    setOpen(false)
                  }}
                  className={`flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[12px] transition-colors disabled:cursor-not-allowed disabled:opacity-35 ${
                    item.value === value
                      ? 'bg-accent/20 text-accent-soft'
                      : 'text-ink-dim hover:bg-surface-3 hover:text-ink'
                  }`}
                >
                  <span className="w-3 shrink-0">
                    {item.value === value && <Check size={12} />}
                  </span>
                  {item.preview}
                  <span className={wide ? 'flex-1 whitespace-nowrap' : 'flex-1 truncate'}>{item.label}</span>
                  {item.hint && (
                    <span className="shrink-0 font-mono text-[10px] text-ink-faint">{item.hint}</span>
                  )}
                </button>
              ))
            )}
          </div>
        </div>,
        document.body,
      )}
    </>
  )
}

export interface MultiDropdownOption {
  value: string
  label: string
  checked: boolean
  title?: string
  disabled?: boolean
  /** Отделитель сверху — например между встроенными дорожками и файлами папки. */
  separatorBefore?: boolean
  /** Прятать служебный пункт («Все встроенные», «Все из папки») при поиске. */
  skipOnSearch?: boolean
}

/**
 * Выпадающий список с галочками-квадратиками, поиском и прокруткой.
 * При клике по пункту остаётся открытым, чтобы можно было отметить сразу
 * несколько дорожек или файлов; закрывается кликом мимо или клавишей Escape.
 */
export function MultiDropdown({
  options,
  onToggle,
  footerAction,
  single = false,
  searchable = false,
  children,
  align = 'right',
  title,
  className = '',
}: {
  options: MultiDropdownOption[]
  onToggle: (value: string) => void
  footerAction?: { label: string; onClick: () => void; icon?: ReactNode }
  /** Одиночный выбор (например, для вжигания субтитров в кадр): закрывается по клику. */
  single?: boolean
  /** Показать компактную строку поиска вверху всплывающего списка. */
  searchable?: boolean
  children: ReactNode
  align?: 'left' | 'right'
  title?: string
  className?: string
}) {
  const [open, setOpen] = useState(false)
  const [wide, setWide] = useState(false)
  const [query, setQuery] = useState('')
  const queryRef = useRef('')
  queryRef.current = query
  const trigger = useRef<HTMLButtonElement>(null)
  const list = useRef<HTMLDivElement>(null)
  const searchInput = useRef<HTMLInputElement>(null)
  const [place, setPlace] = useState({ left: 0, top: 0 })

  useEffect(() => {
    if (!open) {
      setQuery('')
      setWide(false)
      return
    }
    if (searchable) {
      const id = window.setTimeout(() => searchInput.current?.focus(), 0)
      return () => window.clearTimeout(id)
    }
  }, [open, searchable])

  useLayoutEffect(() => {
    if (!open) return
    const from = trigger.current?.getBoundingClientRect()
    const size = list.current?.getBoundingClientRect()
    if (!from || !size) return
    const gap = 6
    const left = align === 'right' ? from.right - size.width : from.left
    setPlace({
      left: Math.max(gap, Math.min(left, window.innerWidth - size.width - gap)),
      top: Math.max(
        gap,
        Math.min(from.bottom + 4, window.innerHeight - size.height - gap),
      ),
    })
  }, [open, align, wide])

  useEffect(() => {
    if (!open) return
    const close = (event: Event) => {
      if (
        event.type === 'mousedown' &&
        (trigger.current?.contains(event.target as Node) || list.current?.contains(event.target as Node))
      ) {
        return
      }
      if (event.type === 'keydown') {
        if ((event as KeyboardEvent).key !== 'Escape') return
        if (queryRef.current) {
          setQuery('')
          return
        }
      }
      setOpen(false)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', close)
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', close)
      window.removeEventListener('resize', close)
    }
  }, [open])

  const filtering = searchable && query.trim().length > 0
  const visible = filtering
    ? options.filter((item) => !item.skipOnSearch && matchesSearch(item.label, item.title, query))
    : options

  return (
    <>
      <button
        ref={trigger}
        type="button"
        data-always-tip=""
        title={title}
        onClick={() => setOpen((was) => !was)}
        className={className}
      >
        {children}
      </button>
      {open && createPortal(
        <div
          ref={list}
          className={`fixed z-50 flex max-h-[min(320px,calc(100vh-16px))] flex-col rounded-xl border border-line bg-surface-2 shadow-xl ${
            wide
              ? 'w-max min-w-[260px] max-w-[min(780px,calc(100vw-24px))]'
              : 'min-w-[200px] max-w-[min(340px,calc(100vw-16px))]'
          }`}
          style={place}
          onPointerDown={(event) => event.stopPropagation()}
        >
          {searchable && (
            <div
              className="flex shrink-0 items-center gap-1.5 border-b border-line-soft px-2.5 py-1.5"
              onMouseDown={(event) => event.stopPropagation()}
            >
              <Search size={12} className="shrink-0 text-ink-faint" />
              <input
                ref={searchInput}
                type="text"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Поиск…"
                className="min-w-0 flex-1 bg-transparent text-[12px] text-ink placeholder:text-ink-faint focus:outline-none"
              />
              {query && (
                <button
                  type="button"
                  title="Очистить поиск"
                  onClick={() => {
                    setQuery('')
                    searchInput.current?.focus()
                  }}
                  className="flex h-4 w-4 shrink-0 items-center justify-center rounded text-ink-faint hover:bg-surface-3 hover:text-ink"
                >
                  <X size={11} />
                </button>
              )}
              <button
                type="button"
                data-always-tip=""
                title={wide ? 'Свернуть список по ширине' : 'Развернуть список по ширине'}
                onClick={() => setWide((was) => !was)}
                className={`flex h-5 w-5 shrink-0 items-center justify-center rounded transition-colors ${
                  wide
                    ? 'bg-accent/20 text-accent-soft'
                    : 'text-ink-faint hover:bg-surface-3 hover:text-ink'
                }`}
              >
                <ChevronsLeftRight size={12} />
              </button>
            </div>
          )}
          <div className="min-h-0 flex-1 overflow-y-auto p-1">
            {visible.length === 0 ? (
              <div className="px-2.5 py-2 text-center text-[11.5px] text-ink-faint">Ничего не найдено</div>
            ) : (
              visible.map((item) => (
                <div key={item.value}>
                  {!filtering && item.separatorBefore && <div className="my-1 border-t border-line-soft" />}
                  <button
                    type="button"
                    data-always-tip=""
                    title={item.title ?? item.label}
                    disabled={item.disabled}
                    onMouseDown={(event) => event.stopPropagation()}
                    onClick={() => {
                      onToggle(item.value)
                      if (single) setOpen(false)
                    }}
                    className={`flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] transition-colors disabled:cursor-not-allowed disabled:opacity-35 ${
                      item.checked
                        ? 'bg-accent/15 text-ink'
                        : 'text-ink-dim hover:bg-surface-3 hover:text-ink'
                    }`}
                  >
                    {single ? (
                      <span className="w-3 shrink-0 text-accent-soft">
                        {item.checked && <Check size={12} />}
                      </span>
                    ) : (
                      <span
                        className={`flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[4px] border transition-colors ${
                          item.checked
                            ? 'border-accent bg-accent text-[#0d1413]'
                            : 'border-line bg-surface text-transparent'
                        }`}
                      >
                        <Check size={10} strokeWidth={3} />
                      </span>
                    )}
                    <span className={wide ? 'min-w-0 flex-1 whitespace-nowrap' : 'min-w-0 flex-1 truncate'}>
                      {item.label}
                    </span>
                  </button>
                </div>
              ))
            )}
          </div>
          {footerAction && (
            <div className="shrink-0 border-t border-line-soft p-1">
              <button
                type="button"
                onMouseDown={(event) => event.stopPropagation()}
                onClick={() => {
                  setOpen(false)
                  footerAction.onClick()
                }}
                className="flex w-full items-center gap-2 rounded-md px-2 py-1.5 text-left text-[12px] text-accent-soft transition-colors hover:bg-surface-3"
              >
                {footerAction.icon && <span className="shrink-0">{footerAction.icon}</span>}
                <span className="min-w-0 flex-1 truncate">{footerAction.label}</span>
              </button>
            </div>
          )}
        </div>,
        document.body,
      )}
    </>
  )
}

export function Empty({ icon, title, hint }: { icon: ReactNode; title: string; hint?: string }) {
  return (
    <div className="flex h-full flex-col items-center justify-center gap-3 px-8 text-center">
      <div className="text-ink-faint/50">{icon}</div>
      <p className="text-[15px] font-medium text-ink-dim">{title}</p>
      {hint && <p className="max-w-sm text-[13px] leading-relaxed text-ink-faint">{hint}</p>}
    </div>
  )
}

export function Spinner({ size = 16 }: { size?: number }) {
  return (
    <span
      className="inline-block animate-spin rounded-full border-2 border-line border-t-accent"
      style={{ width: size, height: size }}
    />
  )
}

/** Включённая галочка в свёрнутом разделе: значок и что он значит. */
export interface Mark {
  icon: LucideIcon
  label: string
  /** Опасное (удаление оригинала) — красным, чтобы не забыть. */
  danger?: boolean
}

/**
 * Значки всех включённых галочек — для заголовка свёрнутого раздела.
 *
 * Прежде там стоял один-два значка из нескольких, и по свёрнутому разделу
 * нельзя было понять, что в нём включено. Теперь видны все, а если в одну
 * строку с названием раздела они не помещаются — лишние уходят под «…», и
 * их список — в подсказке. Опасные стоят первыми: их нельзя прятать.
 */
export function MarkIcons({ marks, max = 4 }: { marks: Mark[]; max?: number }) {
  const sorted = [...marks.filter((mark) => mark.danger), ...marks.filter((mark) => !mark.danger)]
  const shown = sorted.length > max ? sorted.slice(0, max - 1) : sorted
  const hidden = sorted.slice(shown.length)
  return (
    <>
      {shown.map((mark) => (
        <span
          key={mark.label}
          title={mark.label}
          className={
            mark.danger
              ? 'flex items-center rounded bg-danger/15 px-1 py-0.5 text-danger'
              : 'flex items-center text-accent-soft'
          }
        >
          <mark.icon size={13} />
        </span>
      ))}
      {hidden.length > 0 && (
        <span title={hidden.map((mark) => mark.label).join('\n')} className="flex items-center text-accent-soft">
          <MoreHorizontal size={14} />
        </span>
      )}
    </>
  )
}

/** Где лежит ширина колонок: левая одна на все вкладки, правая — тоже. */
const COLUMN_KEYS = { left: 'sgh.leftWidth', right: 'sgh.rightWidth' } as const

/**
 * Боковая колонка, которую тянут за край.
 *
 * По умолчанию открывается в самом узком виде (``min``), чтобы отдать
 * максимум места середине — окну просмотра и таймлайну. Потянул за край —
 * ширина запоминается (от ``min`` до ``max``). Двойное нажатие по краю
 * возвращает узкий вид по умолчанию.
 */
export function SideColumn({
  side,
  min,
  max,
  className = '',
  children,
}: {
  side: 'left' | 'right'
  min: number
  max: number
  className?: string
  children: ReactNode
}) {
  const key = COLUMN_KEYS[side]
  const [width, setWidth] = useState<number | null>(() => {
    try {
      const saved = Number(localStorage.getItem(key))
      return saved > 0 ? saved : null
    } catch {
      return null
    }
  })
  const box = useRef<HTMLDivElement>(null)
  const fit = (value: number) => Math.round(Math.min(max, Math.max(min, value)))

  const grab = (event: React.MouseEvent) => {
    if (event.button !== 0) return
    event.preventDefault()
    if (event.detail >= 2) {
      setWidth(null)
      try {
        localStorage.removeItem(key)
      } catch {
        /* не запомнилось — не беда */
      }
      return
    }
    const from = event.clientX
    const start = box.current?.offsetWidth ?? min
    let last = start
    const move = (moved: MouseEvent) => {
      const shift = moved.clientX - from
      last = fit(side === 'left' ? start + shift : start - shift)
      setWidth(last)
    }
    const drop = () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', drop)
      try {
        localStorage.setItem(key, String(last))
      } catch {
        /* не запомнилось — не беда */
      }
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', drop)
  }

  // Ручка — снаружи колонки, на её границе: внутри она ложилась на полосу
  // прокрутки списка, и листать его было неудобно. Поэтому колонка — в
  // обёртке без обрезки, а ручка торчит из неё. У правой колонки ручка
  // заходит наружу не целиком: там у середины своя полоса прокрутки
  // (дорожки таймлайна).
  return (
    <div
      ref={box}
      className="relative flex shrink-0"
      style={{ width: fit(width ?? min) }}
    >
      <aside className={`min-w-0 flex-1 ${className}`}>{children}</aside>
      <div
        onMouseDown={grab}
        title="Потяните, чтобы сделать колонку шире или уже. Двойное нажатие — ширина по умолчанию"
        className={`absolute inset-y-0 z-40 w-[6px] cursor-col-resize hover:bg-accent/30 ${
          side === 'left' ? '-right-[6px]' : '-left-[4px]'
        }`}
      />
    </div>
  )
}

