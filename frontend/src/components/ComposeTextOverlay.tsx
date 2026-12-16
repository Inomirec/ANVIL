import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { api } from '../lib/api'
import { fitGlyphs } from '../lib/glyphs'
import { TEXT_DEFAULTS, useCompose, type ComposeClip } from '../composeStore'
import { clipGuides, guidesOf, stick, type GridKind } from './ComposeFrameBox'
import { useHandles } from '../lib/handles'
import { BoxOutline, RotateHandle } from './BoxOutline'
import { moveAxis } from '../lib/moveAxis'
import { highlightRects, OVAL_LINE, plateTransform, shownAt, type HighlightRect, type TextHighlight } from '../lib/highlights'
import { buildStyledLines, type StyledLine } from '../lib/textSpans'
import { shownAt as valuesAt } from '../composeAnim'

/**
 * Надпись прямо на экране просмотра: её печатают и двигают на месте.
 *
 * Кадр под иглой собирает программа, и на каждое изменение уходит запрос —
 * пока он идёт, надпись стояла бы на старом месте со старым текстом. Поэтому,
 * пока надпись выделена, программа рисует её сама, обычным текстом поверх
 * кадра, а из собранного кадра её убирает. Так видно каждую букву и каждый
 * сдвиг сразу, а не когда отпустили мышь. Сняли выделение — надпись снова
 * рисует программа, ровно так, как она ляжет в файл.
 *
 * Размеры — в долях высоты кадра через `cqh`: кадр объявлен контейнером, и
 * надпись растёт и сжимается вместе с ним так же, как в готовом файле.
 */

/** Насколько надо сдвинуть мышь, чтобы нажатие стало перетаскиванием. */
const DRAG_START = 3

/** Цвет #rrggbb с прозрачностью — для тени и подложки. */
function withAlpha(hex: string, alpha: number): string {
  const clean = hex.replace('#', '')
  const r = parseInt(clean.slice(0, 2), 16)
  const g = parseInt(clean.slice(2, 4), 16)
  const b = parseInt(clean.slice(4, 6), 16)
  return `rgba(${r}, ${g}, ${b}, ${alpha})`
}

/** Место в долях кадра: как у программы, в долях высоты, но через `cqh`. */
const share = (value: number) => `calc(${value} * 100cqh)`

/** Отступ пунктирной рамки от букв, в точках. */
const FRAME_PAD = 5

/** Сколько теней кладём по кругу, чтобы из них сложилась обводка. */
const RING = 24

/**
 * Обводка из теней, разложенных по кругу.
 *
 * Обычная обводка текста в браузере строит контур с острыми стыками, и на
 * толстой обводке у острых углов букв торчали пики. Программа же обводит
 * скруглённо. Тени одного цвета, разложенные кольцом на толщину обводки, дают
 * ровно такой скруглённый край — и снаружи букв, как у программы.
 */
function ringStroke(width: number, colour: string): string[] {
  const shadows: string[] = []
  for (let step = 0; step < RING; step += 1) {
    const angle = (step / RING) * Math.PI * 2
    shadows.push(
      `${share(Math.cos(angle) * width)} ${share(Math.sin(angle) * width)} 0 ${colour}`,
    )
  }
  return shadows
}

/** Шрифт, загруженный из того же файла, что берёт сборка. */
export interface LoadedFace {
  family: string
  lineHeight: number
  /** Каких знаков в шрифте нет и чем их заменить (`fitGlyphs`). */
  swaps: Record<string, string>
}

/** Уже загруженные файлы шрифтов: один файл грузится один раз. */
const faces = new Map<string, Promise<LoadedFace>>()

function loadFace(name: string, bold: boolean, italic: boolean): Promise<LoadedFace> {
  const wanted = `${name}|${bold}|${italic}`
  const known = faces.get(wanted)
  if (known) return known
  const promise = api.fontFace(name, bold, italic).then(async (face) => {
    const family = `sgh-font-${face.key}`
    if (![...document.fonts].some((item) => item.family === family)) {
      const loaded = await new FontFace(family, `url(${face.url})`).load()
      document.fonts.add(loaded)
    }
    return { family, lineHeight: face.lineHeight, swaps: face.swaps ?? {} }
  })
  // Не вышло — забываем, чтобы при следующей попытке спросить заново.
  promise.catch(() => faces.delete(wanted))
  faces.set(wanted, promise)
  return promise
}

/**
 * Файл шрифта для живой надписи.
 *
 * По имени браузер находит не всякий шрифт: «Pribambas-Regular» он не знал и
 * молча рисовал Arial, хотя в файл надпись уходила нужным шрифтом. Поэтому
 * окно берёт тот же файл, что и сборка, и из него же — шаг строк: иначе
 * строки в окне и в файле стояли бы на разной высоте.
 */
export function useFace(name: string, bold: boolean, italic: boolean): LoadedFace | null {
  const [face, setFace] = useState<LoadedFace | null>(null)
  useEffect(() => {
    let alive = true
    loadFace(name, bold, italic)
      .then((loaded) => {
        if (alive) setFace(loaded)
      })
      .catch(() => {
        if (alive) setFace(null)
      })
    return () => {
      alive = false
    }
  }, [name, bold, italic])
  return face
}

function useFaces(names: string[], bold: boolean, italic: boolean): Record<string, LoadedFace> {
  const [loaded, setLoaded] = useState<Record<string, LoadedFace>>({})
  const key = [...new Set(names.filter(Boolean))].sort().join('|')
  useEffect(() => {
    const unique = key ? key.split('|') : []
    if (!unique.length) {
      setLoaded({})
      return
    }
    let alive = true
    Promise.all(
      unique.map((name) =>
        loadFace(name, bold, italic)
          .then((face) => [name, face] as const)
          .catch(() => null),
      ),
    ).then((pairs) => {
      if (!alive) return
      const map: Record<string, LoadedFace> = {}
      for (const item of pairs) {
        if (item) map[item[0]] = item[1]
      }
      setLoaded(map)
    })
    return () => {
      alive = false
    }
  }, [key, bold, italic])
  return loaded
}

/** Холст для замеров букв — один на всё окно. */
let ruler: CanvasRenderingContext2D | null = null

/**
 * На сколько сдвинуть надпись вниз, чтобы посередине стояли сами буквы.
 *
 * Программа (`drawtext`) ставит в y середину нарисованных букв — от верха
 * первой строки до низа последней. Окно же ставит туда середину строк
 * шрифта, а буквы сидят в строке по-своему у каждого шрифта: у Arial почти
 * посередине, у узких заголовочных — заметно ниже. Поэтому меряем буквы на
 * холсте тем же шрифтом и выносим разницу. Строку браузер раскладывает по
 * тем же меркам шрифта, что отдаёт холст (`fontBoundingBox…`).
 */
export function inkShift(element: HTMLElement, text: string): number {
  return inkBounds(element, text).shift
}

/**
 * Где в поле надписи сами буквы: верх первой строки и низ последней, в
 * точках от верха строк, плюс сдвиг до их середины (`inkShift`).
 *
 * Подложку программа (`drawtext`) рисует вокруг букв, а не вокруг строк
 * шрифта: у шрифтов, где буквы сидят в строке низко (Pribambas), подложка по
 * строке выходила с большим выступом сверху.
 */
export function inkBounds(
  element: HTMLElement,
  text: string,
): { shift: number; top: number; bottom: number; side: number; baseline: number; line: number } {
  const none = { shift: 0, top: 0, bottom: 0, side: 0, baseline: 0, line: 0 }
  const style = getComputedStyle(element)
  const size = parseFloat(style.fontSize)
  const line = parseFloat(style.lineHeight)
  if (!size || !line) return none
  ruler ??= document.createElement('canvas').getContext('2d')
  if (!ruler) return none
  ruler.font = `${style.fontStyle} ${style.fontWeight} ${size}px ${style.fontFamily}`
  const lines = text.split('\n')
  const first = ruler.measureText(lines[0] || ' ')
  const last = ruler.measureText(lines[lines.length - 1] || ' ')
  const ascent = first.fontBoundingBoxAscent
  const descent = first.fontBoundingBoxDescent
  // Первая черта строки — от верха строк: половина запаса строки плюс
  // высота шрифта над чертой.
  const baseline = (line - (ascent + descent)) / 2 + ascent
  const top = baseline - first.actualBoundingBoxAscent
  const bottom = baseline + (lines.length - 1) * line + last.actualBoundingBoxDescent
  // Вбок буквы выступают из своих ячеек по-разному с двух сторон (у
  // Pribambas «Т» уходит влево), а подложка стоит по ячейкам. На сколько
  // середина букв правее середины ячеек — на столько сдвинуть подложку;
  // сборка меряет то же самое (`compose._ink_shift`).
  const measured = lines.map((item) => ruler!.measureText(item || ' '))
  const wide = Math.max(...measured.map((item) => item.width))
  const align = style.textAlign
  let left = Infinity
  let right = -Infinity
  for (const item of measured) {
    const start = align === 'center' ? (wide - item.width) / 2 : align === 'right' ? wide - item.width : 0
    left = Math.min(left, start - item.actualBoundingBoxLeft)
    right = Math.max(right, start + item.actualBoundingBoxRight)
  }
  const side = Number.isFinite(left) ? (left + right - wide) / 2 : 0
  return { shift: (line * lines.length) / 2 - (top + bottom) / 2, top, bottom, side, baseline, line }
}

/**
 * Где в поле лежат выделенные слова (`lib/highlights.ts`): те же мерки, что
 * у подложки (`inkBounds`), — середина букв, шаг строк, высота букв строки.
 */
function fieldHighlights(
  element: HTMLElement,
  text: string,
  list: TextHighlight[],
  align: 'left' | 'center' | 'right',
  ink: { top: number; bottom: number },
): { cuts: HighlightRect[]; boxes: HighlightRect[] } {
  const empty = { cuts: [], boxes: [] }
  if (!list.length || !ruler) return empty
  const style = getComputedStyle(element)
  const size = parseFloat(style.fontSize)
  const line = parseFloat(style.lineHeight)
  if (!size || !line) return empty
  ruler.font = `${style.fontStyle} ${style.fontWeight} ${size}px ${style.fontFamily}`
  const count = text.split('\n').length
  return highlightRects(ruler, text, list, align, {
    middle: (ink.top + ink.bottom) / 2,
    line,
    band: Math.max(0, ink.bottom - ink.top - (count - 1) * line),
    size,
  })
}

/** Собирает текст построчно из DOM `contentEditable` (один `<div>` = одна строка). */
function extractEditableText(root: HTMLElement): string {
  const lines: string[] = []
  let inline = ''
  const pushInline = () => {
    lines.push(inline)
    inline = ''
  }
  const readInline = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) {
      inline += (node.textContent ?? '').replace(/\r/g, '').replace(/\n/g, '')
    } else if (node.nodeName === 'BR') {
      pushInline()
    } else {
      node.childNodes.forEach(readInline)
    }
  }
  const children = Array.from(root.childNodes)
  if (!children.length) return ''
  for (const child of children) {
    if (child.nodeName === 'DIV' || child.nodeName === 'P') {
      if (inline) pushInline()
      const inner = Array.from(child.childNodes)
      if (inner.length === 1 && inner[0].nodeName === 'BR') {
        lines.push('')
      } else {
        inner.forEach((n, idx) => {
          // Игнорируем замыкающий <br>, который браузер иногда подкладывает в конец непустого блока.
          if (n.nodeName === 'BR' && idx === inner.length - 1) return
          readInline(n)
        })
        lines.push(inline)
        inline = ''
      }
    } else if (child.nodeName === 'BR') {
      pushInline()
    } else {
      readInline(child)
    }
  }
  if (inline) pushInline()
  return lines.join('\n')
}

/** Считает смещение знака внутри `contentEditable` для сохранения/чтения выделения и курсора. */
function domOffset(root: HTMLElement, target: Node, targetOffset: number): number {
  let count = 0
  let found = false
  const countBlockText = (node: Node) => {
    if (node.nodeType === Node.TEXT_NODE) count += (node.textContent ?? '').replace(/\r|\n/g, '').length
    else node.childNodes.forEach(countBlockText)
  }
  const walkBlock = (node: Node) => {
    if (found) return
    if (node === target) {
      if (node.nodeType === Node.TEXT_NODE) {
        count += Math.min(targetOffset, (node.textContent ?? '').replace(/\r|\n/g, '').length)
        found = true
        return
      }
      const children = node.childNodes
      for (let i = 0; i < Math.min(targetOffset, children.length); i += 1) {
        countBlockText(children[i])
      }
      found = true
      return
    }
    if (node.nodeType === Node.TEXT_NODE) {
      count += (node.textContent ?? '').replace(/\r|\n/g, '').length
    } else {
      for (const child of Array.from(node.childNodes)) {
        walkBlock(child)
        if (found) return
      }
    }
  }

  if (target === root) {
    const blocks = Array.from(root.childNodes)
    for (let i = 0; i < Math.min(targetOffset, blocks.length); i += 1) {
      if (i > 0) count += 1
      countBlockText(blocks[i])
    }
    return count
  }

  const blocks = Array.from(root.childNodes)
  for (let i = 0; i < blocks.length; i += 1) {
    if (i > 0) count += 1
    walkBlock(blocks[i])
    if (found) return count
  }
  return count
}

function readEditableRange(root: HTMLElement, textLength: number): [number, number] | null {
  const sel = window.getSelection()
  if (!sel || sel.rangeCount === 0) return null
  const range = sel.getRangeAt(0)
  if (!root.contains(range.startContainer) || !root.contains(range.endContainer)) return null
  const start = Math.max(0, Math.min(textLength, domOffset(root, range.startContainer, range.startOffset)))
  const end = Math.max(0, Math.min(textLength, domOffset(root, range.endContainer, range.endOffset)))
  return [Math.min(start, end), Math.max(start, end)]
}

/** Восстанавливает курсор или выделение по позициям знаков в каноническом DOM. */
function restoreEditableRange(root: HTMLElement, start: number, end: number): void {
  const locate = (targetPos: number): [Node, number] => {
    const blocks = Array.from(root.childNodes)
    if (!blocks.length) return [root, 0]
    let pos = 0
    for (let i = 0; i < blocks.length; i += 1) {
      if (i > 0) {
        if (targetPos <= pos) return [blocks[i - 1], blocks[i - 1].childNodes.length]
        pos += 1
      }
      const block = blocks[i]
      let blockLen = 0
      const measure = (n: Node) => {
        if (n.nodeType === Node.TEXT_NODE) blockLen += (n.textContent ?? '').length
        else n.childNodes.forEach(measure)
      }
      measure(block)
      if (targetPos <= pos + blockLen || i === blocks.length - 1) {
        if (blockLen === 0) return [block, 0]
        let innerPos = pos
        let result: [Node, number] | null = null
        const findText = (n: Node) => {
          if (result) return
          if (n.nodeType === Node.TEXT_NODE) {
            const len = (n.textContent ?? '').length
            if (targetPos <= innerPos + len) {
              result = [n, Math.max(0, targetPos - innerPos)]
              return
            }
            innerPos += len
          } else {
            n.childNodes.forEach(findText)
          }
        }
        findText(block)
        return result ?? [block, block.childNodes.length]
      }
      pos += blockLen
    }
    return [root, root.childNodes.length]
  }

  const sel = window.getSelection()
  if (!sel) return
  const [n0, o0] = locate(start)
  const [n1, o1] = locate(end)
  const range = document.createRange()
  range.setStart(n0, o0)
  range.setEnd(n1, o1)
  sel.removeAllRanges()
  sel.addRange(range)
}

/** Перестраивает содержимое `contentEditable` так, чтобы размеры и цвета никогда не скакали при клике. */
function renderEditableDOM(
  root: HTMLElement,
  lines: StyledLine[],
  lineHeight: number,
  align: 'left' | 'center' | 'right',
  share: (fraction: number) => string,
  baseFont: string,
  facesMap: Record<string, LoadedFace>,
): void {
  const frag = document.createDocumentFragment()
  for (const line of lines) {
    const div = document.createElement('div')
    const lineFace = line.lineFont ? facesMap[line.lineFont] : undefined
    const lh = lineFace?.lineHeight ?? lineHeight
    div.style.fontSize = share(line.lineFontSize)
    div.style.lineHeight = String(lh)
    div.style.minHeight = `calc(${share(line.lineFontSize)} * ${lh})`
    if (line.lineFont && line.lineFont !== baseFont) {
      div.style.fontFamily = lineFace ? `"${lineFace.family}"` : `"${line.lineFont}", Arial, sans-serif`
    }
    if (line.empty) {
      if (line.selectedEmpty) {
        div.style.background =
          align === 'left'
            ? 'linear-gradient(90deg, rgba(59, 130, 246, 0.45) 0 0.45em, transparent 0.45em)'
            : align === 'right'
              ? 'linear-gradient(270deg, rgba(59, 130, 246, 0.45) 0 0.45em, transparent 0.45em)'
              : 'linear-gradient(90deg, transparent calc(50% - 0.22em), rgba(59, 130, 246, 0.45) calc(50% - 0.22em) calc(50% + 0.22em), transparent calc(50% + 0.22em))'
      }
      div.appendChild(document.createElement('br'))
    } else {
      for (const run of line.runs) {
        const span = document.createElement('span')
        span.style.color = run.colour
        if (Math.abs(run.fontSize - line.lineFontSize) > 1e-5) {
          span.style.fontSize = share(run.fontSize)
        }
        if (run.font && run.font !== baseFont) {
          const rf = facesMap[run.font]
          span.style.fontFamily = rf ? `"${rf.family}"` : `"${run.font}", Arial, sans-serif`
        }
        if (run.selected) {
          span.style.backgroundColor = 'rgba(59, 130, 246, 0.35)'
        }
        span.textContent = run.text
        div.appendChild(span)
      }
    }
    frag.appendChild(div)
  }
  root.replaceChildren(frag)
}

export function ComposeTextOverlay({
  clip,
  grid,
  hideInk = false,
  passive = false,
}: {
  clip: ComposeClip
  grid: GridKind
  hideInk?: boolean
  passive?: boolean
}) {
  const box = useRef<HTMLDivElement>(null)
  const fit = useHandles(box)
  const field = useRef<HTMLDivElement>(null)
  const [focused, setFocused] = useState(false)
  const lastRenderKey = useRef('')
  const pendingCaret = useRef<[number, number] | null>(null)
  // Нажатие по ещё не редактируемой надписи: станет перетаскиванием, если
  // мышь поедет, и началом правки, если отпустят на месте.
  const press = useRef<{
    fromX: number
    fromY: number
    x: number
    y: number
    moving: boolean
  } | null>(null)
  const rotateDrag = useRef<{ centerX: number; centerY: number } | null>(null)

  const v = { ...TEXT_DEFAULTS, ...clip }
  const face = useFace(v.font, v.bold, v.italic)

  // Видны только выделения, которые видны под иглой: слово за словом.
  const playhead = useCompose((state) => state.playhead)
  const highlights = shownAt(v.highlights ?? [], playhead - clip.start)
  // Сдвиг до середины букв — меряем после каждой отрисовки: он зависит от
  // текста, шрифта и размера, а шрифт приходит не сразу.
  const spans = v.textSpans ?? []
  const spanFonts = useMemo(() => spans.map((s) => s.font ?? '').filter(Boolean), [spans])
  const extraFaces = useFaces(spanFonts, v.bold, v.italic)
  const allFaces = face ? { ...extraFaces, [v.font]: face } : extraFaces
  const hasSizeSpans =
    spans.some((s) => (s.fontSize ?? 0) > 1e-6) ||
    highlights.some((item) => item.size != null && Math.abs(item.size - 1) > 1e-4)
  const hasRichSpans = spans.length > 0 || hasSizeSpans
  const textSelection = useCompose((state) => state.textSelection)
  const activeSel =
    textSelection &&
    textSelection.clipId === clip.id &&
    textSelection.end > textSelection.start &&
    textSelection.start < v.text.length
      ? ([textSelection.start, Math.min(v.text.length, textSelection.end)] as [number, number])
      : null
  const showSelection = Boolean(activeSel && !focused)
  const [ink, setInk] = useState({ shift: 0, top: 0, bottom: 0, side: 0 })
  const lift = hasRichSpans ? 0 : ink.shift
  // Видимость — сразу в окне, с ключами. Надпись рисует окно, а не кадр
  // программы, поэтому без этого ползунок «Видимость» откликался только
  // после следующего кадра — с задержкой или после нажатия по таймлайну.
  const opacity = Math.min(1, Math.max(0, valuesAt(v, playhead).opacity ?? 1))
  const [marks, setMarks] = useState<{ cuts: HighlightRect[]; boxes: HighlightRect[] }>({
    cuts: [],
    boxes: [],
  })
  const lineHeight = face?.lineHeight ?? 1.2
  const loadedFontKey = Object.entries(allFaces)
    .map(([k, item]) => `${k}:${item.family}`)
    .sort()
    .join(',')
  const renderKey = JSON.stringify([
    clip.id,
    v.text,
    spans,
    highlights.map((h) => [h.start, h.end, h.color, h.size]),
    v.textColor,
    v.fontSize,
    v.font,
    v.align,
    lineHeight,
    loadedFontKey,
    showSelection ? activeSel : null,
  ])

  useLayoutEffect(() => {
    const node = field.current
    if (!node) return
    if (lastRenderKey.current !== renderKey) {
      const wasActive = document.activeElement === node
      const caret = pendingCaret.current ?? (wasActive ? readEditableRange(node, v.text.length) : null)
      pendingCaret.current = null
      const lines = buildStyledLines(
        v.text,
        spans,
        highlights,
        v.textColor,
        v.fontSize,
        v.font,
        showSelection ? activeSel : null,
      )
      renderEditableDOM(node, lines, lineHeight, v.align, share, v.font, allFaces)
      lastRenderKey.current = renderKey
      if (wasActive && caret) {
        restoreEditableRange(node, caret[0], caret[1])
      }
    }
    const next = inkBounds(node, v.text)
    if (
      Math.abs(next.shift - ink.shift) > 0.05 ||
      Math.abs(next.top - ink.top) > 0.05 ||
      Math.abs(next.bottom - ink.bottom) > 0.05 ||
      Math.abs(next.side - ink.side) > 0.05
    ) {
      setInk(next)
    }
    const placed = fieldHighlights(node, v.text, highlights, v.align, next)
    if (JSON.stringify(placed.boxes) !== JSON.stringify(marks.boxes)) setMarks(placed)
  })

  // Обработчики висят на окне, поэтому клип берут из хранилища сами: иначе
  // они запомнили бы снимок из прошлой отрисовки, и надпись прыгала бы.
  useEffect(() => {
    const move = (event: MouseEvent) => {
      if (rotateDrag.current) {
        const { centerX, centerY } = rotateDrag.current
        let deg = (Math.atan2(event.clientY - centerY, event.clientX - centerX) * 180) / Math.PI + 90
        deg = ((((deg + 180) % 360) + 360) % 360) - 180
        if (event.shiftKey) deg = Math.round(deg / 15) * 15
        else deg = Math.round(deg * 2) / 2
        useCompose.getState().applyValues(clip.id, { angle: deg })
        return
      }
      const held = press.current
      const node = box.current
      const frame = node?.parentElement
      if (!held || !node || !frame) return
      if (!held.moving) {
        const far = Math.hypot(event.clientX - held.fromX, event.clientY - held.fromY)
        if (far < DRAG_START) return
        held.moving = true
        useCompose.getState().mark()
      }
      const area = frame.getBoundingClientRect()
      const width = node.offsetWidth / frame.offsetWidth
      const height = node.offsetHeight / frame.offsetHeight
      const align = v.align
      // Прилипают и края надписи, и её середина — как у картинок.
      const across =
        align === 'left'
          ? [held.x, held.x + width / 2, held.x + width]
          : align === 'right'
            ? [held.x - width, held.x - width / 2, held.x]
            : [held.x - width / 2, held.x, held.x + width / 2]
      const guides = guidesOf(grid)
      const others = clipGuides(clip.id)
      const axis = moveAxis()
      const shiftX =
        axis === 'y' ? 0 : stick(across, (event.clientX - held.fromX) / area.width, [...guides, ...others.x])
      const shiftY =
        axis === 'x'
          ? 0
          : stick(
              [held.y - height / 2, held.y, held.y + height / 2],
              (event.clientY - held.fromY) / area.height,
              [...guides, ...others.y],
            )
      // Через ключи: у надписи с часиками положения правка ляжет в ключ
      // под иглой.
      useCompose.getState().applyValues(clip.id, {
        x: Math.min(2, Math.max(-1, held.x + shiftX)),
        y: Math.min(2, Math.max(-1, held.y + shiftY)),
      })
    }
    const drop = (event: MouseEvent) => {
      if (rotateDrag.current) {
        rotateDrag.current = null
        return
      }
      const held = press.current
      press.current = null
      if (!held || held.moving) return
      // Отпустили на месте — значит, хотели писать: ставим курсор туда, куда
      // нажали, а не в начало строки.
      const node = field.current
      if (!node) return
      node.focus()
      const spot = document.caretRangeFromPoint?.(event.clientX, event.clientY)
      if (spot && node.contains(spot.startContainer)) {
        const range = window.getSelection()
        range?.removeAllRanges()
        range?.addRange(spot)
      }
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', drop)
    return () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', drop)
    }
  }, [clip.id, grid, v.align])

  const begin = (event: React.MouseEvent) => {
    if (event.button !== 0) return
    event.preventDefault()
    event.stopPropagation()
    press.current = {
      fromX: event.clientX,
      fromY: event.clientY,
      x: v.x,
      y: v.y,
      moving: false,
    }
  }

  // Выравнивание у программы задаёт, какая точка надписи стоит в x: левый
  // край, середина или правый край. Здесь то же самое.
  const shiftX = v.align === 'left' ? '0%' : v.align === 'right' ? '-100%' : '-50%'
  // Но в x стоит край самих букв, а не пунктирной рамки вокруг них: между
  // ними отступ рамки, её линия и подложка. Программа ставит в x буквы, а
  // подложку рисует наружу, — поэтому при выравнивании по краю рамку
  // выносим за x ровно на этот отступ. Иначе надпись в окне стояла левее
  // (или правее), чем в готовом кадре.
  const edge = `calc(${FRAME_PAD + 1}px + ${v.box ? v.boxPad : 0} * 100cqh)`
  const nudge = v.align === 'left' ? `calc(-1 * ${edge})` : v.align === 'right' ? edge : '0px'

  const stroke = v.strokeOn && v.stroke > 0
  const shadow = v.shadowOn && v.shadowAlpha > 0

  // Следим за выделением мышью/клавиатурой прямо на превью.
  useEffect(() => {
    if (!focused) return
    const sync = () => {
      const node = field.current
      if (!node || document.activeElement !== node) return
      const range = readEditableRange(node, v.text.length)
      useCompose
        .getState()
        .setTextSelection(range && range[1] > range[0] ? { clipId: clip.id, start: range[0], end: range[1] } : null)
    }
    document.addEventListener('selectionchange', sync)
    return () => document.removeEventListener('selectionchange', sync)
  }, [clip.id, focused, v.text.length])
  // Пока файл шрифта не пришёл — по имени, как получится. Пришёл — ровно
  // им. Жирность и наклон тогда уже в самом файле: добавлять их поверх
  // значило бы нарисовать жирнее, чем в готовом видео.
  const fontStyle = {
    fontFamily: face ? `"${face.family}"` : `"${v.font}", Arial, sans-serif`,
    fontWeight: face ? 400 : v.bold ? 700 : 400,
    fontStyle: face ? 'normal' : v.italic ? 'italic' : 'normal',
    fontSize: share(v.fontSize),
    lineHeight: face?.lineHeight ?? 1.2,
    textAlign: v.align,
    padding: v.box ? share(v.boxPad) : undefined,
  } as const
  // Обводка и тень — одним списком теней: сначала кольцо обводки, под ним
  // тень. Порядок важен, первая в списке лежит сверху.
  const textShadow =
    [
      ...(stroke ? ringStroke(v.stroke, v.strokeColor) : []),
      ...(shadow
        ? [
            // Размытие в CSS задаётся радиусом — это примерно две сигмы
            // размытия, которым тень размывает сборка.
            `${share(v.shadowX)} ${share(v.shadowY)} ${share(2 * (v.shadowBlur ?? 0))} ${withAlpha(v.shadowColor, v.shadowAlpha)}`,
          ]
        : []),
    ].join(', ') || undefined
  // Где начинаются строки поля в рамке: отступ рамки и, с подложкой, её отступ.
  const inside = `calc(${FRAME_PAD}px + ${v.box ? v.boxPad : 0} * 100cqh)`
  const sizePx = field.current ? parseFloat(getComputedStyle(field.current).fontSize) || 0 : 0
  const angle = v.angle ?? 0

  return (
    <div
      ref={box}
      className={`absolute z-10 ${passive ? 'pointer-events-none' : 'cursor-move'}`}
      style={{
        left: `calc(${v.x * 100}% + ${nudge})`,
        top: `${v.y * 100}%`,
        marginTop: lift,
        transform: `translate(${shiftX}, -50%)${angle ? ` rotate(${angle}deg)` : ''}`,
        transformOrigin: 'center center',
        opacity,
        // Рамка чуть шире букв: за неё надпись и таскают, когда в неё уже
        // пишут и нажатие внутри ставит курсор.
        padding: FRAME_PAD,
      }}
      onMouseDown={(event) => {
        if (!passive && event.target === box.current) begin(event)
      }}
    >
      {!passive && (
        <>
          <RotateHandle
            color={focused ? 'var(--color-accent)' : 'var(--color-accent-soft)'}
            unit={fit.unit}
            title="Потяните — повернуть текст (Shift — шаг 15°, двойной клик — сбросить)"
            onDoubleClick={(event) => {
              event.stopPropagation()
              useCompose.getState().mark()
              useCompose.getState().applyValues(clip.id, { angle: 0 })
            }}
            onMouseDown={(event) => {
              if (event.button !== 0) return
              event.preventDefault()
              event.stopPropagation()
              const rect = box.current?.getBoundingClientRect()
              if (!rect) return
              useCompose.getState().mark()
              rotateDrag.current = {
                centerX: rect.left + rect.width / 2,
                centerY: rect.top + rect.height / 2,
              }
            }}
          />
          <BoxOutline
            color={focused ? 'var(--color-accent)' : 'var(--color-accent-soft)'}
            dashed
            unit={fit.unit}
          />
        </>
      )}
      {/* Подложка — вокруг самих букв, как у программы, а не вокруг строк
          шрифта. По бокам — по ширине строки, как и у программы. */}
      {v.box && (
        <div
          aria-hidden
          className="pointer-events-none absolute"
          style={
            hasRichSpans
              ? {
                  inset: FRAME_PAD,
                  opacity: hideInk ? 0 : undefined,
                  background: withAlpha(v.boxColor, v.boxAlpha),
                  borderRadius: v.boxRadius ? share(v.boxRadius) : undefined,
                }
              : {
                  left: FRAME_PAD + ink.side,
                  right: FRAME_PAD - ink.side,
                  top: FRAME_PAD + ink.top,
                  height: `calc(${Math.max(0, ink.bottom - ink.top)}px + 2 * ${share(v.boxPad)})`,
                  opacity: hideInk ? 0 : undefined,
                  background: withAlpha(v.boxColor, v.boxAlpha),
                  borderRadius: v.boxRadius ? share(v.boxRadius) : undefined,
                }
          }
        />
      )}
      {/* Подложки под выделенными словами — под буквами. */}
      {marks.boxes.map((rect, number) => {
        const item = highlights[rect.index]
        if (!item) return null
        const colour = withAlpha(item.boxColor, item.boxAlpha)
        const half = Math.min(rect.height / 2, rect.width / 2)
        // Овал — линией по середине своей рамки: рамка шире на полтолщины.
        const line = item.boxShape === 'oval' ? Math.max(1.5, OVAL_LINE * sizePx) : 0
        return (
          <div
            key={`hb${number}`}
            aria-hidden
            className="pointer-events-none absolute"
            style={{
              left: `calc(${inside} + ${rect.left - line / 2}px)`,
              top: `calc(${inside} + ${rect.top - line / 2}px)`,
              width: rect.width + line,
              height: rect.height + line,
              opacity: hideInk ? 0 : undefined,
              background: line ? undefined : colour,
              border: line ? `${line}px solid ${colour}` : undefined,
              borderRadius: line
                ? '50%'
                : item.boxShape === 'pill' || item.boxShape === 'underline'
                  ? half
                  : Math.min(item.boxRadius * sizePx, half),
              transform: plateTransform(item.boxShape),
            }}
          />
        )
      })}
      <div
        ref={field}
        contentEditable={!passive}
        suppressContentEditableWarning
        spellCheck={false}
        className={`relative min-w-[1ch] select-text whitespace-pre outline-none ${
          passive ? '' : focused ? 'cursor-text' : 'cursor-move'
        }`}
        style={{
          ...fontStyle,
          color: v.textColor,
          caretColor: v.textColor,
          textShadow,
          opacity: hideInk ? 0 : undefined,
        }}
        onMouseDown={(event) => {
          // В редактируемой надписи нажатие ставит курсор и выделяет слова,
          // а в ещё не редактируемой — может оказаться перетаскиванием.
          if (!passive && !focused) begin(event)
        }}
        onFocus={() => {
          setFocused(true)
          // Весь сеанс набора — одно действие: Ctrl+Z после него вернёт
          // надпись целиком, а не по букве.
          useCompose.getState().mark()
        }}
        onBlur={() => setFocused(false)}
        onKeyDown={(event) => {
          if (event.key === 'Escape') (event.target as HTMLElement).blur()
        }}
        onPaste={(event) => {
          event.preventDefault()
          const plain = event.clipboardData.getData('text/plain')
          document.execCommand('insertText', false, plain)
        }}
        onInput={(event) => {
          const node = event.currentTarget as HTMLDivElement
          const caret = readEditableRange(node, 1_000_000)
          const raw = extractEditableText(node)
          // Кавычки, которых нет в шрифте, — сразу парными: иначе в окне они
          // видны чужим шрифтом, а в готовом кадре пропадают.
          const text = fitGlyphs(raw, face?.swaps)
          pendingCaret.current = caret
          lastRenderKey.current = ''
          useCompose.getState().updateClip(clip.id, {
            text,
            // Подпись на таймлайне — первая строка надписи.
            name: text.split('\n')[0] || 'Текст',
          })
        }}
      />
    </div>
  )
}
