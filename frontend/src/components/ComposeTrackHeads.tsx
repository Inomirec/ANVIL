/**
 * Колонка дорожек слева от таймлайна: цвет, номер, название, уровень,
 * кнопки M, S, Fx.
 */
import { useEffect, useRef, useState } from 'react'
import {
  type ComposeTrack,
  dbToGain,
  gainToDb,
  MAX_DB,
  MIN_DB,
  trackColor,
  trackNumber,
  useCompose,
  volumeLabel,
} from '../composeStore'
import {
  DRAG_START,
  HEAD_DEFAULT,
  HEAD_MAX,
  HEAD_MIN,
  heightOf,
  LEVEL_FROM,
  LEVEL_NARROW_FROM,
  NAME_FROM,
  rowAtOffset,
  TRACK_MAX,
  TRACK_MIN,
} from './ComposeTimelineShared'

/**
 * Колонка с названиями дорожек — слева от полотна.
 *
 * У каждой дорожки свой цвет и номер: когда дорожек много, только по ним и
 * понятно, где что. Название человек задаёт сам, по умолчанию его нет —
 * пустая дорожка не должна кричать о себе. Ползунок задаёт уровень всей
 * дорожки разом: у звука это громкость, у видео — насколько видно то, что на
 * ней лежит.
 *
 * Колонку тянут за правую границу. Чем она уже, тем меньше в ней остаётся:
 * сначала уходит ползунок, потом название, и остаются цвет с номером.
 */
export function TrackHeads({
  tracks,
  width,
  onWidth,
  onRename,
  onLevel,
  onMenu,
  onEmptyMenu,
  onEmptyMouseDown,
  onMoveTrack,
  compact,
  activeTrackId,
  selectedTracks = [],
  onSelectTrack,
}: {
  tracks: ComposeTrack[]
  width: number
  onWidth: (value: number) => void
  compact: boolean
  onRename: (id: string, name: string) => void
  onLevel: (id: string, level: number) => void
  onMenu: (event: React.MouseEvent, id: string) => void
  onEmptyMenu: (event: React.MouseEvent) => void
  onEmptyMouseDown?: (event: React.MouseEvent) => void
  onMoveTrack: (id: string, to: number) => void
  activeTrackId?: string | null
  selectedTracks?: string[]
  onSelectTrack?: (id: string, event?: React.MouseEvent) => void
}) {
  const updateTrack = useCompose((state) => state.updateTrack)
  const trackFx = useCompose((state) => state.trackFx)
  const setTrackFx = useCompose((state) => state.setTrackFx)
  const grab = useRef<{ from: number; width: number } | null>(null)
  // Дорожку переставляют, потянув её за колонку с названием. Строки одной
  // высоты, поэтому место под курсором считается делением.
  const carry = useRef<{ id: string; kind: 'video' | 'audio'; top: number } | null>(null)
  const [dragging, setDragging] = useState<string | null>(null)
  const [dropRow, setDropRow] = useState<number | null>(null)
  const [editingId, setEditingId] = useState<string | null>(null)

  useEffect(() => {
    const move = (event: MouseEvent) => {
      if (!grab.current) return
      const next = grab.current.width + (event.clientX - grab.current.from)
      onWidth(Math.round(Math.min(HEAD_MAX, Math.max(HEAD_MIN, next))))
    }
    const drop = () => {
      grab.current = null
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', drop)
    return () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', drop)
    }
  }, [onWidth])

  // Нажали на колонку дорожки — это может быть и правка названия, и
  // перетаскивание. Решаем по ходу мыши: сдвинулась по вертикали — тащим;
  // отпустили без сдвига по названию — открываем поле ввода.
  const pending = useRef<{
    id: string
    kind: 'video' | 'audio'
    top: number
    y: number
    editName?: boolean
  } | null>(null)
  useEffect(() => {
    const move = (event: MouseEvent) => {
      const held = pending.current
      if (!held || Math.abs(event.clientY - held.y) < DRAG_START) return
      pending.current = null
      ;(document.activeElement as HTMLElement | null)?.blur?.()
      window.getSelection()?.removeAllRanges()
      carry.current = { id: held.id, kind: held.kind, top: held.top }
      setDragging(held.id)
      setDropRow(tracks.findIndex((track) => track.id === held.id))
    }
    const up = () => {
      const held = pending.current
      pending.current = null
      if (held?.editName) setEditingId(held.id)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
    return () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
    }
  }, [tracks])

  // Перетаскивание самой дорожки — отдельно от растягивания колонки.
  useEffect(() => {
    if (!dragging) return
    const move = (event: MouseEvent) => {
      const held = carry.current
      if (!held) return
      const row = rowAtOffset(tracks, compact, event.clientY - held.top)
      setDropRow(Math.min(tracks.length - 1, Math.max(0, row)))
    }
    const drop = () => {
      const held = carry.current
      if (held && dropRow !== null) onMoveTrack(held.id, dropRow)
      carry.current = null
      setDragging(null)
      setDropRow(null)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', drop)
    return () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', drop)
    }
  }, [dragging, dropRow, compact, tracks, onMoveTrack])

  const roomy = width >= NAME_FROM

  // Высоту дорожки тянут только за нижний край её колонки: вниз — дорожка
  // выше, вверх — ниже. Двойное нажатие по краю возвращает обычную высоту.
  const resize = useRef<{ id: string; from: number; height: number } | null>(null)
  useEffect(() => {
    const move = (event: MouseEvent) => {
      const held = resize.current
      if (!held) return
      const next = held.height + (event.clientY - held.from)
      useCompose
        .getState()
        .setTrackHeight(held.id, Math.round(Math.min(TRACK_MAX, Math.max(TRACK_MIN, next))))
    }
    const drop = () => {
      resize.current = null
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', drop)
    return () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', drop)
    }
  }, [])
  const bottomEdge = (track: ComposeTrack) =>
    compact ? null : (
      <div
        className="absolute inset-x-0 bottom-0 z-10 h-[5px] cursor-ns-resize hover:bg-accent/40"
        title="Потяните за нижний край, чтобы сделать дорожку выше или ниже. Двойное нажатие — обычная высота"
        onMouseDown={(event) => {
          if (event.button !== 0) return
          event.preventDefault()
          event.stopPropagation()
          if (event.detail >= 2) {
            useCompose.getState().setTrackHeight(track.id, undefined)
            return
          }
          resize.current = { id: track.id, from: event.clientY, height: heightOf(track, false) }
        }}
      />
    )

  return (
    <div
      className="relative min-h-full shrink-0 border-r border-line bg-surface"
      style={{ width }}
      onMouseDown={(event) => {
        if (event.button === 0 && event.target === event.currentTarget) {
          onEmptyMouseDown?.(event)
        }
      }}
      onContextMenu={(event) => {
        // Пустое место под дорожками — меню новых дорожек.
        if (event.target === event.currentTarget) onEmptyMenu(event)
      }}
    >

      {tracks.map((track) => {
        const colour = trackColor(tracks, track.id)
        const sound = track.kind === 'audio'
        // В низких дорожках ползунок встаёт рядом с названием, поэтому места
        // ему нужно больше: иначе от названия остаётся пара букв.
        const narrow = heightOf(track, compact) < 56
        const withLevel = width >= (narrow ? LEVEL_NARROW_FROM : LEVEL_FROM)
        const active = activeTrackId === track.id
        const picked = selectedTracks.includes(track.id)
        const editing = editingId === track.id
        const defaultName = track.kind === 'audio' ? 'Звук' : 'Видео'
        return (
          <div
            key={track.id}
            className={`relative flex cursor-grab items-center gap-1.5 overflow-hidden border-b border-line-soft pr-1.5 transition-colors active:cursor-grabbing ${
              picked
                ? 'bg-accent/18 ring-1 ring-inset ring-accent/55'
                : active
                  ? 'bg-black/10 shadow-[inset_0_1px_3px_rgba(0,0,0,0.28)] ring-1 ring-inset ring-black/20'
                  : ''
            } ${
              dragging === track.id || track.ghost ? 'opacity-50' : ''
            } ${
              dropRow === tracks.indexOf(track) && dragging && dragging !== track.id
                ? 'ring-1 ring-inset ring-accent'
                : ''
            }`}
            style={{ height: heightOf(track, compact) }}
            onContextMenu={(event) => onMenu(event, track.id)}
            // Переставляют дорожку, потянув за любое место колонки: за номер,
            // за название, за пустоту рядом. Ползунок уровня — не в счёт.
            title="Потяните вверх или вниз, чтобы переставить дорожку · Ctrl/Shift + клик — выбрать несколько"
            onMouseDown={(event) => {
              if (event.button !== 0) return
              if (event.ctrlKey || event.metaKey || event.shiftKey) {
                event.preventDefault()
                onSelectTrack?.(track.id, event)
                return
              }
              onSelectTrack?.(track.id, event)
              const target = event.target as HTMLElement
              if (target instanceof HTMLInputElement && target.type === 'range') return
              if (target instanceof HTMLInputElement) return
              const isName = Boolean(target.closest('[data-track-name="1"]'))
              event.preventDefault()
              const box = event.currentTarget.parentElement?.getBoundingClientRect()
              pending.current = {
                id: track.id,
                kind: track.kind,
                top: box?.top ?? 0,
                y: event.clientY,
                editName: isName,
              }
            }}
          >
            {/* Цветная полоса с номером — то, что остаётся при любой ширине.
                За неё же дорожку и переставляют: потянул вверх или вниз —
                она встала на новое место. Видео и звук не смешиваются: слои
                считаются сверху вниз, и звук между картинками сбил бы
                порядок. */}
            <span
              className="flex h-full w-[18px] shrink-0 items-center justify-center font-mono text-[10px] font-semibold text-black/70"
              style={{ background: colour }}
            >
              {trackNumber(tracks, track.id)}
            </span>
            {bottomEdge(track)}

            {roomy && (
              /* В обычной высоте название и ползунок стоят друг под другом, а
                 в сжатой — в один ряд: на двадцать шесть пикселей два ряда не
                 помещаются. */
              <div
                className={`flex min-w-0 flex-1 gap-1.5 ${
                  narrow ? 'items-center' : 'flex-col justify-center py-1'
                }`}
              >
                <div className={`flex min-w-0 items-center gap-1 ${narrow ? 'flex-1' : 'w-full'}`}>
                  {editing ? (
                    <input
                      autoFocus
                      value={track.name ?? ''}
                      onChange={(event) => onRename(track.id, event.target.value)}
                      onBlur={() => setEditingId(null)}
                      onKeyDown={(event) => {
                        if (event.key === 'Enter' || event.key === 'Escape') {
                          event.preventDefault()
                          setEditingId(null)
                        }
                      }}
                      onContextMenu={(event) => event.stopPropagation()}
                      placeholder={defaultName}
                      className="min-w-0 flex-1 cursor-text truncate rounded bg-surface-2/80 px-1 text-[11.5px] text-ink outline-none ring-1 ring-accent/50 placeholder:text-ink-faint/60"
                    />
                  ) : (
                    <span
                      data-track-name="1"
                      title="Название дорожки — нажмите ЛКМ, чтобы переименовать; потяните, чтобы переставить"
                      className="min-w-0 flex-1 select-none truncate text-[11.5px] text-ink-dim"
                    >
                      {track.name?.trim() || defaultName}
                    </span>
                  )}
                  {width >= BUTTONS_FROM && (
                    <TrackButtons
                      track={track}
                      fxOpen={trackFx === track.id}
                      onMute={() => updateTrack(track.id, { muted: !track.muted })}
                      onSolo={() => updateTrack(track.id, { solo: !track.solo })}
                      onFx={() => setTrackFx(trackFx === track.id ? null : track.id)}
                    />
                  )}
                </div>
                {withLevel && sound && (
                  // Число стоит под ползунком, а не рядом: в узкой колонке
                  // подпись съедала половину его длины, и попасть в нужное
                  // значение было нечем.
                  <div
                    className={`flex gap-1.5 ${
                      narrow ? 'w-[92px] shrink-0 items-center' : 'flex-col'
                    }`}
                  >
                    <input
                      type="range"
                      min={sound ? MIN_DB : 0}
                      max={sound ? MAX_DB : 100}
                      step={sound ? 0.5 : 1}
                      value={sound ? gainToDb(track.level) : Math.round(track.level * 100)}
                      onChange={(event) => {
                        const value = Number(event.target.value)
                        onLevel(track.id, sound ? dbToGain(value) : value / 100)
                      }}
                      // Двойное нажатие возвращает обычный уровень: задеть
                      // ползунок легко, а вспомнить, каким он был, — нет.
                      // Перехватываем до прыжка ползунка под курсор.
                      onMouseDown={(event) => {
                        if (event.detail < 2) return
                        event.preventDefault()
                        onLevel(track.id, 1)
                      }}
                      onDoubleClick={() => onLevel(track.id, 1)}
                      title={
                        sound
                          ? `Громкость дорожки ${volumeLabel(track.level)}`
                          : `Насколько видно эту дорожку: ${Math.round(track.level * 100)}%`
                      }
                      className="min-w-0 flex-1"
                    />
                    <span
                      className={`shrink-0 font-mono text-[9.5px] leading-none tabular-nums text-ink-faint ${
                        narrow ? 'w-[46px] text-right' : 'w-full text-center'
                      }`}
                    >
                      {volumeLabel(track.level)}
                    </span>
                  </div>
                )}
              </div>
            )}
          </div>
        )
      })}

      {/* Граница, за которую колонку тянут. */}
      <div
        className="absolute inset-y-0 right-0 z-10 w-[5px] cursor-col-resize hover:bg-accent/30"
        title="Потяните, чтобы сделать колонку шире или уже"
        onMouseDown={(event) => {
          event.preventDefault()
          grab.current = { from: event.clientX, width }
        }}
        onDoubleClick={() => onWidth(width > HEAD_MIN ? HEAD_MIN : HEAD_DEFAULT)}
      />
    </div>
  )
}

/** С какой ширины колонки у дорожки видны кнопки M, S и Fx. */
export const BUTTONS_FROM = 120

/**
 * Кнопки дорожки, как в монтажных программах: M — выключить дорожку, S —
 * оставить только её (среди дорожек того же вида), Fx — эффекты на всю
 * дорожку. Подсвечены, когда включены; у Fx — когда эффекты есть.
 */
export function TrackButtons({
  track,
  fxOpen,
  onMute,
  onSolo,
  onFx,
}: {
  track: ComposeTrack
  fxOpen: boolean
  onMute: () => void
  onSolo: () => void
  onFx: () => void
}) {
  const sound = track.kind === 'audio'
  const hasFx = (track.effects ?? []).some((effect) => effect.on)
  const base =
    'flex h-[18px] shrink-0 items-center justify-center rounded font-caps text-[9px] font-bold leading-none transition-colors'
  const idle = 'bg-surface-3/70 text-ink-faint hover:bg-surface-3 hover:text-ink'
  // Нажатие по кнопке не должно начинать перетаскивание дорожки.
  const stop = (event: React.MouseEvent) => {
    event.stopPropagation()
    event.preventDefault()
  }
  return (
    <div className="flex shrink-0 items-center gap-0.5" onMouseDown={stop}>
      <button
        type="button"
        onClick={onMute}
        title={
          sound
            ? 'Заглушить дорожку: её звук не слышно ни при просмотре, ни в готовом файле'
            : 'Скрыть дорожку: всё, что на ней лежит, пропадёт из кадра и из готового файла'
        }
        className={`${base} w-[18px] ${track.muted ? 'bg-danger/85 text-white' : idle}`}
      >
        M
      </button>
      <button
        type="button"
        onClick={onSolo}
        title={
          sound
            ? 'Только эта дорожка: остальные звуковые дорожки замолкают. Можно включить у нескольких'
            : 'Только эта дорожка: остальные видеодорожки пропадают из кадра. Можно включить у нескольких'
        }
        className={`${base} w-[18px] ${track.solo ? 'bg-accent-strong text-white' : idle}`}
      >
        S
      </button>
      <button
        type="button"
        onClick={onFx}
        title={
          sound
            ? 'Эффекты звука на всю дорожку — откроются в колонке справа'
            : 'Эффекты картинки на всю дорожку — откроются в колонке справа'
        }
        className={`${base} w-[22px] ${
          fxOpen
            ? 'bg-accent-strong text-white'
            : hasFx
              ? 'bg-accent/25 text-accent-soft hover:bg-accent/35'
              : idle
        }`}
      >
        Fx
      </button>
    </div>
  )
}
