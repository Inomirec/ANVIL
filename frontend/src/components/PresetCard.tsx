import { useEffect, useRef, useState } from 'react'
import { Plus, RotateCcw, Save, Trash2 } from 'lucide-react'

/**
 * Предельная длина названия шаблона: подбирается так, чтобы любое название
 * целиком помещалось без обрезки при раскрытой правой колонке до максимума
 * программы (`340 px`).
 */
const MAX_PRESET_NAME_LENGTH = 24
export function PresetCard({
  label,
  tech,
  hint,
  active,
  disabled = false,
  editable = true,
  isCustom = false,
  isModified = false,
  onSelect,
  onUpdate,
  onReset,
  onDelete,
  onRename,
}: {
  label: string
  tech?: string
  hint?: string
  active: boolean
  disabled?: boolean
  editable?: boolean
  isCustom?: boolean
  isModified?: boolean
  onSelect: () => void
  onUpdate?: () => void
  onReset?: () => void
  onDelete?: () => void
  onRename?: (nextLabel: string) => void
}) {
  const [editing, setEditing] = useState(false)
  const [draft, setDraft] = useState(label)
  const inputRef = useRef<HTMLInputElement>(null)
  const committedRef = useRef(false)

  useEffect(() => {
    if (!editing) return
    committedRef.current = false
    setDraft(label)
    const id = requestAnimationFrame(() => {
      inputRef.current?.focus()
      inputRef.current?.select()
    })
    return () => cancelAnimationFrame(id)
  }, [editing, label])

  const finishRename = (commit: boolean) => {
    if (committedRef.current) return
    committedRef.current = true
    setEditing(false)
    if (!commit || !onRename) return
    const trimmed = draft.trim()
    if (trimmed && trimmed !== label) {
      onRename(trimmed)
    }
  }

  const canRename = editable && Boolean(onRename) && !disabled

  return (
    <div
      role="button"
      tabIndex={disabled ? -1 : 0}
      aria-disabled={disabled}
      onClick={() => {
        if (disabled || editing) return
        onSelect()
      }}
      onKeyDown={(event) => {
        if (disabled || editing) return
        if (event.key === 'Enter' || event.key === ' ') {
          event.preventDefault()
          onSelect()
        }
      }}
      title={disabled ? 'Этот способ недоступен на вашем компьютере' : hint}
      className={`group flex w-full min-w-0 items-center gap-1.5 overflow-hidden rounded-xl border px-2.5 py-2 text-left transition-colors ${
        disabled
          ? 'cursor-not-allowed opacity-35'
          : 'cursor-pointer'
      } ${
        active
          ? 'border-accent/60 bg-accent/10 shadow-[0_0_8px_rgba(35,124,117,0.12)]'
          : 'border-line-soft bg-surface-2 hover:border-line hover:bg-surface-3'
      }`}
    >
      <div className="min-w-0 flex-1 overflow-hidden">
        {editing ? (
          <input
            ref={inputRef}
            value={draft}
            maxLength={MAX_PRESET_NAME_LENGTH}
            onChange={(event) => setDraft(event.target.value)}
            onClick={(event) => event.stopPropagation()}
            onDoubleClick={(event) => event.stopPropagation()}
            onBlur={() => finishRename(true)}
            onKeyDown={(event) => {
              event.stopPropagation()
              if (event.key === 'Enter') finishRename(true)
              if (event.key === 'Escape') finishRename(false)
            }}
            className="w-full cursor-text rounded bg-surface px-1 py-0 text-[12.5px] font-medium leading-tight text-ink outline-none ring-1 ring-accent/60"
          />
        ) : (
          <span
            data-always-tip=""
            onMouseEnter={(event) => {
              const el = event.currentTarget
              if (el.scrollWidth > el.clientWidth) {
                el.setAttribute('data-tip', label)
              } else {
                el.removeAttribute('data-tip')
              }
            }}
            onDoubleClick={(event) => {
              if (!canRename) return
              event.stopPropagation()
              setEditing(true)
            }}
            className="block truncate text-[12.5px] font-medium leading-tight text-ink"
          >
            {label}
          </span>
        )}
        {tech && !disabled && (
          <span
            data-always-tip=""
            onMouseEnter={(event) => {
              const el = event.currentTarget
              if (el.scrollWidth > el.clientWidth) {
                el.setAttribute('data-tip', tech)
              } else {
                el.removeAttribute('data-tip')
              }
            }}
            className="mt-0.5 block truncate font-mono text-[10px] leading-tight text-ink-faint/70"
          >
            {tech}
          </span>
        )}
      </div>

      {editable && !disabled && (
        <div
          className="-my-1 flex shrink-0 flex-col items-center justify-center gap-0.5"
          onClick={(event) => event.stopPropagation()}
          onDoubleClick={(event) => event.stopPropagation()}
        >
          {onUpdate && (
            <button
              type="button"
              onClick={onUpdate}
              title="Изменить — записать текущие «Ручные настройки» в этот шаблон"
              className="flex h-[15px] w-[18px] items-center justify-center rounded text-ink-faint transition-colors hover:bg-surface-3 hover:text-accent-soft"
            >
              <Save size={11} />
            </button>
          )}
          {isCustom ? (
            onDelete && (
              <button
                type="button"
                onClick={onDelete}
                title="Удалить пользовательский шаблон"
                className="flex h-[15px] w-[18px] items-center justify-center rounded text-ink-faint transition-colors hover:bg-danger/15 hover:text-danger"
              >
                <Trash2 size={11} />
              </button>
            )
          ) : (
            onReset && (
              <button
                type="button"
                disabled={!isModified}
                onClick={onReset}
                title={
                  isModified
                    ? 'Сбросить шаблон до стоковых настроек и названия'
                    : 'Шаблон уже со стоковыми настройками'
                }
                className="flex h-[15px] w-[18px] items-center justify-center rounded text-ink-faint transition-colors hover:bg-surface-3 hover:text-ink disabled:cursor-default disabled:opacity-25 disabled:hover:bg-transparent disabled:hover:text-ink-faint"
              >
                <RotateCcw size={11} />
              </button>
            )
          )}
        </div>
      )}
    </div>
  )
}

/** Кнопка «+» на всю ширину под шаблонами — создаёт пользовательский шаблон из ручных настроек. */
export function AddPresetButton({ onClick, hint }: { onClick: () => void; hint?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      title={hint ?? 'Создать свой шаблон из текущих «Ручных настроек»'}
      className="flex w-full items-center justify-center gap-1 rounded-xl border border-dashed border-line-soft bg-surface-2/60 px-3 py-1 text-[12px] font-medium text-ink-faint transition-colors hover:border-line hover:bg-surface-3 hover:text-ink"
    >
      <Plus size={13} />
    </button>
  )
}
