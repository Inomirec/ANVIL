import { useCallback, useEffect, useRef, useState } from 'react'
import { GripVertical, Pencil, Plus, X } from 'lucide-react'
import { fileStamp, mediaUrl } from '../lib/api'
import {
  DEFAULT_BASE_LAYER,
  getPatchImage,
  layersOf,
  mergeLayerDown,
  nextLayerName,
  renderLayerToCanvas,
} from '../lib/imageCanvas'
import type { FileInfo, ImageLayer } from '../lib/types'
import { COLOR_KEY, type ImageEdit } from './ImageEditorTop'
import { Section } from './ui'

const CHECKER_STYLE: React.CSSProperties = {
  backgroundColor: '#222222',
  backgroundImage:
    'linear-gradient(45deg, #2b2b2b 25%, transparent 25%), linear-gradient(-45deg, #2b2b2b 25%, transparent 25%), linear-gradient(45deg, transparent 75%, #2b2b2b 75%), linear-gradient(-45deg, transparent 75%, #2b2b2b 75%)',
  backgroundSize: '8px 8px',
  backgroundPosition: '0 0, 0 4px, 4px -4px, -4px 0',
}

function MergeDownIcon() {
  return (
    <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round">
      <path d="M12 3v9" />
      <path d="m8.5 8.5 3.5 3.5 3.5-3.5" />
      <path d="M4 15.5l8 4 8-4" />
      <path d="M4 19l8 3.5 8-3.5" opacity="0.55" />
    </svg>
  )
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
    const size = 56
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
    <span className="relative h-7 w-7 shrink-0 overflow-hidden rounded-[5px] border border-white/10" style={CHECKER_STYLE}>
      <canvas ref={canvasRef} className="block h-full w-full" />
    </span>
  )
}

/**
 * Сворачиваемая секция «Слои» в правой колонке (вариант 1):
 * кнопки «Объединить с нижним» и «+» в шапке секции, список ограничен
 * 3–4 строками с прокруткой, перетаскивание меняет порядок слоёв.
 */
export function ImageLayersSection({
  file,
  edit,
  activeLayerId,
  onActiveLayerChange,
  onEditChange,
  commit,
}: {
  file: FileInfo
  edit: ImageEdit
  activeLayerId: string
  onActiveLayerChange: (layerId: string) => void
  onEditChange: (edit: ImageEdit) => void
  commit: () => void
}) {
  const [renderTick, setRenderTick] = useState(0)
  const bumpRender = useCallback(() => setRenderTick((n) => n + 1), [])
  const [dragging, setDragging] = useState<{ from: number; to: number } | null>(null)
  const itemRefs = useRef<(HTMLDivElement | null)[]>([])
  const [editingId, setEditingId] = useState<string | null>(null)
  const [draftName, setDraftName] = useState('')
  const renameInputRef = useRef<HTMLInputElement>(null)

  useEffect(() => {
    if (!editingId) return
    const input = renameInputRef.current
    if (input) {
      input.focus()
      input.select()
    }
  }, [editingId])

  const layers = layersOf(edit)
  const activeIdx = layers.findIndex((item) => item.id === activeLayerId)
  const activeLayer =
    (activeIdx >= 0 ? layers[activeIdx] : layers[layers.length - 1]) ?? DEFAULT_BASE_LAYER
  const currentLayerId = activeLayer.id
  const resolvedIdx = activeIdx >= 0 ? activeIdx : layers.length - 1
  const canMergeDown = resolvedIdx > 0

  // В панели верхний слой — первый в списке (наверху), нижний — внизу.
  const displayLayers = [...layers].reverse()
  const natural = { width: file.media?.width ?? 0, height: file.media?.height ?? 0 }
  const baseImg = getPatchImage(mediaUrl(file.path, fileStamp(file)), bumpRender)
  const paintColor = (() => {
    try {
      return localStorage.getItem(COLOR_KEY) || '#000000'
    } catch {
      return '#000000'
    }
  })()

  const handleAddLayer = () => {
    const newLayer: ImageLayer = {
      id: `layer-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      kind: 'layer',
      name: nextLayerName(layers),
    }
    commit()
    onEditChange({
      ...edit,
      layers: [...layers, newLayer],
    })
    onActiveLayerChange(newLayer.id)
  }

  const handleMergeDown = () => {
    if (!canMergeDown) return
    const result = mergeLayerDown(
      edit,
      currentLayerId,
      baseImg,
      natural.width,
      natural.height,
      paintColor,
    )
    if (!result) return
    commit()
    onEditChange(result.edit)
    onActiveLayerChange(result.nextActiveLayerId)
  }

  const handleRemoveLayer = (layerId: string) => {
    if (layers.length <= 1) return
    const idx = layers.findIndex((item) => item.id === layerId)
    if (idx < 0) return
    commit()
    const nextLayers = layers.filter((item) => item.id !== layerId)
    onEditChange({
      ...edit,
      layers: nextLayers,
      boxes: edit.boxes.filter((box) => (box.layerId ?? 'base') !== layerId),
      texts: (edit.texts ?? []).filter((mark) => (mark.layerId ?? 'base') !== layerId),
      strokes: edit.strokes.filter((stroke) => (stroke.layerId ?? 'base') !== layerId),
    })
    if (currentLayerId === layerId) {
      const fallback = nextLayers[Math.min(idx, nextLayers.length - 1)]
      if (fallback) onActiveLayerChange(fallback.id)
    }
  }

  const handleReorder = (fromDisplay: number, toDisplay: number) => {
    const from = layers.length - 1 - fromDisplay
    const to = layers.length - 1 - toDisplay
    if (from < 0 || to < 0 || from >= layers.length || to >= layers.length || from === to) return
    commit()
    const nextLayers = [...layers]
    const [moved] = nextLayers.splice(from, 1)
    nextLayers.splice(to, 0, moved)
    onEditChange({ ...edit, layers: nextLayers })
  }

  const beginRename = (layer: ImageLayer) => {
    setEditingId(layer.id)
    setDraftName(layer.name)
  }

  const finishRename = (save: boolean) => {
    if (!editingId) return
    const targetId = editingId
    setEditingId(null)
    if (!save) return
    const trimmed = draftName.trim()
    const target = layers.find((item) => item.id === targetId)
    if (!target || !trimmed || trimmed === target.name) return
    commit()
    onEditChange({
      ...edit,
      layers: layers.map((item) => (item.id === targetId ? { ...item, name: trimmed } : item)),
    })
  }

  const startDrag = (event: React.PointerEvent, from: number) => {
    if (event.button !== 0 || event.detail >= 2) return
    if (editingId === displayLayers[from]?.id) return
    if ((event.target as HTMLElement).closest('button[data-remove], button[data-rename], input')) return
    event.preventDefault()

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
        onActiveLayerChange(displayLayers[from].id)
      } else if (currentTo !== from) {
        handleReorder(from, currentTo)
      }
    }

    window.addEventListener('pointermove', onMove)
    window.addEventListener('pointerup', onUp)
    window.addEventListener('pointercancel', onUp)
  }

  return (
    <Section
      title="Слои"
      id="image.layers"
      hideActionWhenFolded
      summary={`${layers.length} · ${activeLayer.name}`}
      action={
        <div className="flex items-center gap-1">
          <button
            type="button"
            disabled={!canMergeDown}
            onClick={handleMergeDown}
            title="Объединить выбранный слой с нижним"
            className="flex h-6 w-6 items-center justify-center rounded-md border border-line bg-surface-2 text-ink-dim transition-colors hover:border-accent/60 hover:text-ink disabled:pointer-events-none disabled:opacity-35"
          >
            <MergeDownIcon />
          </button>
          <button
            type="button"
            onClick={handleAddLayer}
            title="Добавить новый пустой слой"
            className="flex h-6 w-6 items-center justify-center rounded-md border border-line bg-surface-2 text-ink-dim transition-colors hover:border-line hover:bg-surface-3 hover:text-ink"
          >
            <Plus size={13} />
          </button>
        </div>
      }
    >
      <div className="rounded-[9px] border border-line-soft bg-[#171717] p-1.5">
        <div className="max-h-[154px] space-y-1 overflow-y-auto overflow-x-hidden pr-0.5">
          {displayLayers.map((layer, idx) => {
            const active = layer.id === currentLayerId
            const isDropTarget = dragging && dragging.to === idx && dragging.from !== idx
            const dropBefore = isDropTarget && dragging.to < dragging.from
            const dropAfter = isDropTarget && dragging.to > dragging.from

            return (
              <div
                key={layer.id}
                ref={(node) => {
                  itemRefs.current[idx] = node
                }}
                title={`${layer.name} — нажмите чтобы выбрать, перетащите чтобы поменять порядок`}
                onPointerDown={(event) => startDrag(event, idx)}
                className={`group relative flex h-[38px] shrink-0 cursor-grab select-none items-center gap-2 rounded-[7px] border px-2 transition-colors active:cursor-grabbing ${
                  active
                    ? 'border-accent/65 bg-accent/15 text-ink'
                    : 'border-line-soft bg-surface-2 text-ink-dim hover:border-line hover:bg-surface-3'
                } ${dragging?.from === idx ? 'opacity-50' : ''} ${
                  dropBefore ? 'shadow-[inset_0_2px_0_0_var(--color-accent)]' : ''
                } ${dropAfter ? 'shadow-[inset_0_-2px_0_0_var(--color-accent)]' : ''}`}
              >
                <GripVertical size={12} className="shrink-0 text-ink-faint" />
                <LayerThumb
                  layer={layer}
                  edit={edit}
                  baseImg={baseImg}
                  natural={natural}
                  paintColor={paintColor}
                  renderTick={renderTick}
                  onPatchLoad={bumpRender}
                />
                {editingId === layer.id ? (
                  <input
                    ref={renameInputRef}
                    value={draftName}
                    onChange={(event) => setDraftName(event.target.value)}
                    onBlur={() => finishRename(true)}
                    onPointerDown={(event) => event.stopPropagation()}
                    onMouseDown={(event) => event.stopPropagation()}
                    onClick={(event) => event.stopPropagation()}
                    onKeyDown={(event) => {
                      event.stopPropagation()
                      if (event.key === 'Enter') finishRename(true)
                      if (event.key === 'Escape') finishRename(false)
                    }}
                    className="min-w-0 flex-1 rounded border border-accent bg-surface px-1.5 py-0.5 text-[12px] font-medium text-ink outline-none"
                  />
                ) : (
                  <>
                    <span
                      onDoubleClick={(event) => {
                        event.stopPropagation()
                        beginRename(layer)
                      }}
                      title={`${layer.name} — двойной клик чтобы переименовать`}
                      className="min-w-0 flex-1 truncate text-[12px] font-medium"
                    >
                      {layer.name}
                    </span>
                    <button
                      type="button"
                      data-rename
                      title="Переименовать слой"
                      onClick={(event) => {
                        event.stopPropagation()
                        beginRename(layer)
                      }}
                      className="shrink-0 rounded p-0.5 text-ink-faint opacity-0 transition-opacity hover:text-ink group-hover:opacity-100"
                    >
                      <Pencil size={11} />
                    </button>
                  </>
                )}
                {displayLayers.length > 1 && editingId !== layer.id && (
                  <button
                    type="button"
                    data-remove
                    title="Удалить слой"
                    onClick={(event) => {
                      event.stopPropagation()
                      handleRemoveLayer(layer.id)
                    }}
                    className="shrink-0 rounded p-0.5 text-ink-faint opacity-0 transition-opacity hover:text-danger group-hover:opacity-100"
                  >
                    <X size={12} />
                  </button>
                )}
              </div>
            )
          })}
        </div>
      </div>
    </Section>
  )
}
