import { useEffect, useRef, useState } from 'react'
import { Brush, PaintBucket, Plus, Type, X } from 'lucide-react'
import type { Rect, Stroke } from '../lib/types'
import type { ImageTextMark } from './ImageTexts'

export type ImageLayerRef =
  | { kind: 'box'; index: number }
  | { kind: 'text'; index: number }
  | { kind: 'paint' }

export interface ImageLayerItem {
  id: string
  ref: ImageLayerRef
  z: number
  defaultOrder: number
}

/**
 * Собирает единый список слоёв сверху вниз (сначала те, что лежат выше).
 * Совпадает с порядком, в котором слои рисует окно и собирает сервер.
 */
export function buildLayerList(
  boxes: Rect[],
  texts: ImageTextMark[],
  strokes: Stroke[],
  paintZ = 0,
): ImageLayerItem[] {
  const items: ImageLayerItem[] = []
  if (strokes.length > 0) {
    items.push({ id: 'paint', ref: { kind: 'paint' }, z: paintZ, defaultOrder: 0 })
  }
  boxes.forEach((_, index) => {
    items.push({
      id: `box-${index}`,
      ref: { kind: 'box', index },
      z: boxes[index].z ?? 1 + index,
      defaultOrder: 1 + index,
    })
  })
  texts.forEach((mark, index) => {
    items.push({
      id: `text-${index}`,
      ref: { kind: 'text', index },
      z: mark.z ?? 1000 + index,
      defaultOrder: 10000 + index,
    })
  })
  // В интерфейсе верхний слой — первый в списке (наибольший z).
  items.sort((a, b) => b.z - a.z || b.defaultOrder - a.defaultOrder)
  return items
}

/**
 * Компактная плавающая панель слоёв справа на сцене: показывается только когда
 * на картинке есть хотя бы один слой, и растёт ровно по их числу + кнопка «+».
 */
export function ImageLayers({
  boxes,
  texts,
  strokes,
  paintZ,
  selected,
  onSelect,
  onReorder,
  onRemove,
  onAddFill,
  onAddText,
}: {
  boxes: Rect[]
  texts: ImageTextMark[]
  strokes: Stroke[]
  paintZ?: number
  selected: ImageLayerRef | null
  onSelect: (layer: ImageLayerRef) => void
  onReorder: (fromIndex: number, toIndex: number) => void
  onRemove: (layer: ImageLayerRef) => void
  onAddFill: () => void
  onAddText: () => void
}) {
  const layers = buildLayerList(boxes, texts, strokes, paintZ ?? 0)
  const [addOpen, setAddOpen] = useState(false)
  const [dragging, setDragging] = useState<{ from: number; to: number } | null>(null)
  const listRef = useRef<HTMLDivElement>(null)
  const addRef = useRef<HTMLDivElement>(null)
  const itemRefs = useRef<(HTMLDivElement | null)[]>([])

  useEffect(() => {
    if (!addOpen) return
    const away = (event: MouseEvent) => {
      if (addRef.current && !addRef.current.contains(event.target as Node)) setAddOpen(false)
    }
    const esc = (event: KeyboardEvent) => {
      if (event.key === 'Escape') setAddOpen(false)
    }
    window.addEventListener('mousedown', away)
    window.addEventListener('keydown', esc)
    return () => {
      window.removeEventListener('mousedown', away)
      window.removeEventListener('keydown', esc)
    }
  }, [addOpen])

  if (!layers.length) return null

  const isSelected = (ref: ImageLayerRef) => {
    if (!selected || selected.kind !== ref.kind) return false
    if (ref.kind === 'paint') return true
    return selected.kind === ref.kind && selected.index === ref.index
  }

  const startDrag = (event: React.PointerEvent, from: number) => {
    if (event.button !== 0) return
    if ((event.target as HTMLElement).closest('button[data-remove]')) return
    event.preventDefault()
    event.stopPropagation()

    const startY = event.clientY
    let moved = false
    let currentTo = from

    const targetIndexAt = (clientY: number): number => {
      let best = from
      let bestDist = Infinity
      for (let i = 0; i < layers.length; i += 1) {
        const node = itemRefs.current[i]
        if (!node) continue
        const r = node.getBoundingClientRect()
        const mid = r.top + r.height / 2
        const dist = Math.abs(clientY - mid)
        if (dist < bestDist) {
          bestDist = dist
          best = i
        }
      }
      return best
    }

    const onMove = (ev: PointerEvent) => {
      if (!moved && Math.abs(ev.clientY - startY) < 4) return
      moved = true
      currentTo = targetIndexAt(ev.clientY)
      setDragging({ from, to: currentTo })
    }

    const onUp = () => {
      window.removeEventListener('pointermove', onMove)
      window.removeEventListener('pointerup', onUp)
      window.removeEventListener('pointercancel', onUp)
      setDragging(null)
      if (!moved) {
        onSelect(layers[from].ref)
      } else if (currentTo !== from) {
        onReorder(from, currentTo)
      }
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  return (
    <div
      ref={addRef}
      className="absolute right-3 top-1/2 z-20 flex -translate-y-1/2 flex-col items-center gap-1 rounded-xl bg-surface/80 p-1.5 shadow-[0_12px_30px_rgba(0,0,0,0.45)] ring-1 ring-line-soft backdrop-blur-md"
      onMouseDown={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <div
        ref={listRef}
        className="flex max-h-[calc(100vh-370px)] flex-col items-center gap-1 overflow-y-auto overflow-x-hidden"
      >
        {layers.map((item, idx) => {
          const active = isSelected(item.ref)
          const isDropTarget = dragging && dragging.to === idx && dragging.from !== idx
          const dropBefore = isDropTarget && dragging.to < dragging.from
          const dropAfter = isDropTarget && dragging.to > dragging.from

          let title = 'Рисунок кистью — перетащите, чтобы поменять порядок'
          if (item.ref.kind === 'box') {
            const box = boxes[item.ref.index]
            title = `Заливка (${box.width}×${box.height}) — перетащите, чтобы поменять порядок`
          } else if (item.ref.kind === 'text') {
            const mark = texts[item.ref.index]
            const snippet = mark.text.trim().slice(0, 24) || 'Пустой текст'
            title = `Надпись «${snippet}» — перетащите, чтобы поменять порядок`
          }

          return (
            <div
              key={item.id}
              ref={(node) => {
                itemRefs.current[idx] = node
              }}
              title={title}
              onPointerDown={(event) => startDrag(event, idx)}
              className={`group relative flex h-9 w-9 shrink-0 cursor-grab items-center justify-center rounded-lg border transition-colors active:cursor-grabbing ${
                active
                  ? 'border-accent bg-accent/15 ring-1 ring-accent'
                  : 'border-line-soft bg-surface-2/80 hover:border-line hover:bg-surface-3/80'
              } ${dragging?.from === idx ? 'opacity-50' : ''} ${
                dropBefore ? 'shadow-[inset_0_2px_0_0_var(--color-accent)]' : ''
              } ${dropAfter ? 'shadow-[inset_0_-2px_0_0_var(--color-accent)]' : ''}`}
            >
              {item.ref.kind === 'box' && (() => {
                const box = boxes[item.ref.index]
                return (
                  <span
                    className="h-5 w-5 rounded-[4px]"
                    style={{
                      background: box.color ?? '#000000',
                      boxShadow: box.strokeOn
                        ? `0 0 0 1.5px ${box.strokeColor ?? '#ffffff'}`
                        : '0 0 0 1px rgba(255,255,255,0.2)',
                    }}
                  />
                )
              })()}
              {item.ref.kind === 'text' && (() => {
                const mark = texts[item.ref.index]
                return (
                  <span
                    className="flex h-6 w-6 items-center justify-center rounded-[4px] text-[13px] font-bold leading-none"
                    style={{
                      color: mark.color,
                      background: mark.box ? mark.boxColor ?? '#000000' : 'rgba(0,0,0,0.35)',
                      textShadow: '0 1px 2px rgba(0,0,0,0.8)',
                    }}
                  >
                    Т
                  </span>
                )
              })()}
              {item.ref.kind === 'paint' && <Brush size={15} className="text-ink-dim" />}

              <button
                type="button"
                data-remove
                title="Удалить слой"
                onClick={(event) => {
                  event.stopPropagation()
                  onRemove(item.ref)
                }}
                className="absolute -right-1 -top-1 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-surface text-ink-faint opacity-0 ring-1 ring-line-soft transition-opacity hover:text-danger group-hover:opacity-100"
              >
                <X size={9} />
              </button>
            </div>
          )
        })}
      </div>

      <div className="relative">
        <button
          type="button"
          title="Добавить новый слой"
          onClick={() => setAddOpen((was) => !was)}
          className={`flex h-9 w-9 items-center justify-center rounded-lg border border-dashed transition-colors ${
            addOpen
              ? 'border-accent bg-accent/15 text-accent-soft'
              : 'border-line-soft text-ink-dim hover:border-accent hover:text-accent-soft'
          }`}
        >
          <Plus size={16} />
        </button>

        {addOpen && (
          <div className="absolute bottom-0 right-full mr-2 flex flex-col gap-1 rounded-xl border border-line-soft bg-surface/95 p-1.5 text-[12px] shadow-xl backdrop-blur-md">
            <button
              type="button"
              onClick={() => {
                setAddOpen(false)
                onAddFill()
              }}
              className="flex items-center gap-2 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-left text-ink-dim transition-colors hover:bg-surface-3 hover:text-ink"
            >
              <PaintBucket size={13} className="text-accent-soft" />
              Заливка
            </button>
            <button
              type="button"
              onClick={() => {
                setAddOpen(false)
                onAddText()
              }}
              className="flex items-center gap-2 whitespace-nowrap rounded-lg px-2.5 py-1.5 text-left text-ink-dim transition-colors hover:bg-surface-3 hover:text-ink"
            >
              <Type size={13} className="text-accent-soft" />
              Текст
            </button>
          </div>
        )}
      </div>
    </div>
  )
}
