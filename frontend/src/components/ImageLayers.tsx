import { useEffect, useRef, useState } from 'react'
import { Plus, X } from 'lucide-react'
import type { ImageLayer } from '../lib/types'
import { renderLayerToCanvas } from '../lib/imageCanvas'
import type { ImageEdit } from './ImageEditorTop'

const CHECKER_STYLE: React.CSSProperties = {
  backgroundColor: '#222222',
  backgroundImage:
    'linear-gradient(45deg, #2b2b2b 25%, transparent 25%), linear-gradient(-45deg, #2b2b2b 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #2b2b2b 75%), linear-gradient(-45deg, transparent 75%, #2b2b2b 75%)',
  backgroundSize: '8px 8px',
  backgroundPosition: '0 0, 0 4px, 4px -4px, -4px 0',
}

function LayerThumb({
  layer,
  edit,
  baseImg,
  natural,
  paintColor,
  renderTick,
  onPatchLoad,
}: {
  layer: ImageLayer
  edit: ImageEdit
  baseImg: HTMLImageElement | null
  natural: { width: number; height: number }
  paintColor: string
  renderTick: number
  onPatchLoad?: () => void
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null)

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas || !natural.width || !natural.height) return
    const size = 64
    canvas.width = size
    canvas.height = size
    const ctx = canvas.getContext('2d')
    if (!ctx) return
    ctx.clearRect(0, 0, size, size)

    const fit = Math.min((size - 4) / natural.width, (size - 4) / natural.height)
    const drawW = natural.width * fit
    const drawH = natural.height * fit
    const ox = (size - drawW) / 2
    const oy = (size - drawH) / 2

    const offscreen = document.createElement('canvas')
    offscreen.width = natural.width
    offscreen.height = natural.height
    const octx = offscreen.getContext('2d')
    if (!octx) return
    renderLayerToCanvas(octx, layer, edit, baseImg, natural.width, natural.height, paintColor, {
      includeVectors: true,
      onPatchLoad,
    })

    ctx.drawImage(offscreen, ox, oy, drawW, drawH)
  }, [layer, edit, baseImg, natural.width, natural.height, paintColor, renderTick, onPatchLoad])

  return (
    <span className="relative h-8 w-8 overflow-hidden rounded-[5px]" style={CHECKER_STYLE}>
      <canvas ref={canvasRef} className="block h-full w-full" />
    </span>
  )
}

/**
 * Полупрозрачная панель слоёв справа на сцене: первый (нижний) слой — исходная
 * картинка, сверху — добавленные слои с мини-превью того, что на них лежит.
 */
export function ImageLayers({
  layers,
  activeLayerId,
  edit,
  baseImg,
  natural,
  paintColor,
  renderTick,
  onPatchLoad,
  onSelect,
  onAddLayer,
  onReorder,
  onRemove,
}: {
  layers: ImageLayer[]
  activeLayerId: string
  edit: ImageEdit
  baseImg: HTMLImageElement | null
  natural: { width: number; height: number }
  paintColor: string
  renderTick: number
  onPatchLoad?: () => void
  onSelect: (layerId: string) => void
  onAddLayer: () => void
  onReorder: (fromDisplayIdx: number, toDisplayIdx: number) => void
  onRemove: (layerId: string) => void
}) {
  // В панели верхний слой — первый в списке (наверху), нижний — внизу.
  const displayLayers = [...layers].reverse()
  const [dragging, setDragging] = useState<{ from: number; to: number } | null>(null)
  const itemRefs = useRef<(HTMLDivElement | null)[]>([])

  if (!natural.width || !natural.height || !displayLayers.length) return null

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
      for (let i = 0; i < displayLayers.length; i += 1) {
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
        onSelect(displayLayers[from].id)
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
      data-layers-panel
      className="absolute right-3 top-1/2 z-20 flex -translate-y-1/2 flex-col items-center gap-1 rounded-xl bg-surface/80 p-1.5 shadow-[0_12px_30px_rgba(0,0,0,0.45)] ring-1 ring-line-soft backdrop-blur-md"
      onMouseDown={(event) => event.stopPropagation()}
      onPointerDown={(event) => event.stopPropagation()}
    >
      <button
        type="button"
        title="Добавить новый пустой слой"
        onClick={onAddLayer}
        className="flex h-10 w-10 shrink-0 items-center justify-center rounded-lg border border-dashed border-line-soft text-ink-dim transition-colors hover:border-accent hover:text-accent-soft"
      >
        <Plus size={16} />
      </button>

      <div className="flex max-h-[calc(100vh-370px)] flex-col items-center gap-1 overflow-y-auto overflow-x-hidden">
        {displayLayers.map((layer, idx) => {
          const active = layer.id === activeLayerId
          const isDropTarget = dragging && dragging.to === idx && dragging.from !== idx
          const dropBefore = isDropTarget && dragging.to < dragging.from
          const dropAfter = isDropTarget && dragging.to > dragging.from
          const title = `${layer.name} — нажмите чтобы выбрать, перетащите чтобы поменять порядок`

          return (
            <div
              key={layer.id}
              ref={(node) => {
                itemRefs.current[idx] = node
              }}
              title={title}
              onPointerDown={(event) => startDrag(event, idx)}
              className={`group relative flex h-10 w-10 shrink-0 cursor-grab items-center justify-center rounded-lg border transition-colors active:cursor-grabbing ${
                active
                  ? 'border-accent bg-accent/15 ring-1 ring-accent'
                  : 'border-line-soft bg-surface-2/80 hover:border-line hover:bg-surface-3/80'
              } ${dragging?.from === idx ? 'opacity-50' : ''} ${
                dropBefore ? 'shadow-[inset_0_2px_0_0_var(--color-accent)]' : ''
              } ${dropAfter ? 'shadow-[inset_0_-2px_0_0_var(--color-accent)]' : ''}`}
            >
              <LayerThumb
                layer={layer}
                edit={edit}
                baseImg={baseImg}
                natural={natural}
                paintColor={paintColor}
                renderTick={renderTick}
                onPatchLoad={onPatchLoad}
              />

              {displayLayers.length > 1 && (
                <button
                  type="button"
                  data-remove
                  title="Удалить слой"
                  onClick={(event) => {
                    event.stopPropagation()
                    onRemove(layer.id)
                  }}
                  className="absolute -right-1 -top-1 flex h-3.5 w-3.5 items-center justify-center rounded-full bg-surface text-ink-faint opacity-0 ring-1 ring-line-soft transition-opacity hover:text-danger group-hover:opacity-100"
                >
                  <X size={9} />
                </button>
              )}
            </div>
          )
        })}
      </div>
    </div>
  )
}
