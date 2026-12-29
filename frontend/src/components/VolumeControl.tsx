import { useEffect, useRef, useState } from 'react'
import { HeadphoneOff, Headphones } from 'lucide-react'
import { IconButton } from './ui'

/**
 * Громкость просмотра: значок, а над ним при наведении — вертикальный
 * ползунок. Отдельный ползунок в строке на узком окне прятался, и оставалось
 * только «есть звук / нет звука». Нажатие по значку — выключить и включить.
 */
export function VolumeControl({
  volume,
  muted,
  onMute,
  onChange,
  title,
  small = false,
  popupClassName = '',
}: {
  volume: number
  muted: boolean
  onMute: () => void
  onChange: (value: number) => void
  /** Что это за громкость — в подсказке у значка. */
  title?: string
  /** Кнопка помельче — для плотной панели таймлайна монтажа. */
  small?: boolean
  /**
   * Классы всплывающего ползунка. Панель монтажа прячет его, когда рядом со
   * значком помещается обычная полоска: значок при этом остаётся тем же.
   */
  popupClassName?: string
}) {
  const [open, setOpen] = useState(false)
  const [dragging, setDragging] = useState(false)
  const hovering = useRef(false)
  const closeTimer = useRef<number | null>(null)
  const bar = useRef<HTMLDivElement>(null)
  const shown = muted ? 0 : volume

  const clearClose = () => {
    if (closeTimer.current !== null) {
      window.clearTimeout(closeTimer.current)
      closeTimer.current = null
    }
  }

  const scheduleClose = () => {
    clearClose()
    closeTimer.current = window.setTimeout(() => {
      closeTimer.current = null
      if (!hovering.current) setOpen(false)
    }, 400)
  }

  useEffect(() => () => clearClose(), [])

  const stopDrag = () => {
    setDragging(false)
    if (!hovering.current) scheduleClose()
  }

  const setFrom = (clientY: number) => {
    const box = bar.current?.getBoundingClientRect()
    if (!box) return
    const value = Math.min(1, Math.max(0, 1 - (clientY - box.top) / box.height))
    onChange(Math.round(value * 100) / 100)
  }

  return (
    <span
      className="relative flex shrink-0"
      onMouseEnter={() => {
        hovering.current = true
        clearClose()
        setOpen(true)
      }}
      onMouseLeave={() => {
        hovering.current = false
        if (!dragging) scheduleClose()
      }}
    >
      <IconButton
        onClick={onMute}
        className={small ? 'h-7 w-7' : ''}
        title={title ?? `Громкость просмотра ${Math.round(shown * 100)}% — на файл не влияет. Нажмите, чтобы ${muted ? 'включить' : 'выключить'} (M)`}
      >
        {shown === 0 ? <HeadphoneOff size={14} /> : <Headphones size={14} />}
      </IconButton>
      {(open || dragging) && (
        <span className={`absolute bottom-full left-1/2 z-40 -translate-x-1/2 px-2 pb-2 ${popupClassName}`}>
          <span className="group/vol flex w-7 select-none flex-col items-center rounded-lg border border-line bg-surface-2 py-2.5 shadow-xl">
            <div
              ref={bar}
              className="relative flex h-20 w-5 cursor-pointer justify-center"
              onPointerDown={(event) => {
                event.currentTarget.setPointerCapture(event.pointerId)
                clearClose()
                setDragging(true)
                setFrom(event.clientY)
              }}
              onPointerMove={(event) => {
                if (dragging) setFrom(event.clientY)
              }}
              onPointerUp={stopDrag}
              onLostPointerCapture={stopDrag}
            >
              <div className="relative h-full w-1 rounded-full bg-surface-3">
                <div className="absolute inset-x-0 bottom-0 rounded-full bg-accent" style={{ height: `${shown * 100}%` }} />
                <div
                  className="absolute left-1/2 h-[14px] w-[14px] -translate-x-1/2 translate-y-1/2 rounded-full border-2 border-base bg-accent transition-transform group-hover/vol:scale-110"
                  style={{ bottom: `${shown * 100}%` }}
                />
              </div>
            </div>
          </span>
        </span>
      )}
    </span>
  )
}
