/**
 * Выделенные слова надписи: свой цвет букв и подложка под словом.
 *
 * Выделение — номера знаков в тексте (`start`…`end`, конец не входит).
 * Сборка рисует его так (`compose._highlight_marks`): буквы те же самые,
 * только в полосе выделения — другим цветом, поэтому перекрашенное слово
 * стоит ровно там, где стояло; полоса по бокам доходит до середины
 * пробела. Подложка — по ширине слова с отступом, по высоте — по высоте
 * букв строки. Окно считает то же самое теми же мерками шрифта.
 */

export interface TextHighlight {
  start: number
  end: number
  /** Цвет букв выделенного куска; пусто — как у всей надписи. */
  color: string
  /** Относительный размер букв выделенного куска (1 — как у всей надписи). */
  size?: number
  box: boolean
  boxColor: string
  boxAlpha: number
  /** Отступ подложки от букв, в долях размера букв. */
  boxPad: number
  /** Скругление подложки, в долях размера букв. */
  boxRadius: number
  /** Форма подложки (`PLATE_SHAPES`). */
  boxShape?: PlateShape
  /** Когда выделение видно: секунды от начала надписи; нет — с начала (до конца). */
  shownFrom?: number | null
  shownTo?: number | null
}

/** Выделения, видные в момент ``moment`` (секунды от начала надписи). */
export function shownAt(list: TextHighlight[], moment: number): TextHighlight[] {
  return list.filter(
    (item) =>
      (item.shownFrom == null || moment >= item.shownFrom - 1e-6) &&
      (item.shownTo == null || moment < item.shownTo - 1e-6),
  )
}

/**
 * Слово за словом: каждое слово надписи — своим выделением, по очереди на
 * всю длину надписи. Время делится по числу букв: длинное слово произносят
 * дольше короткого. Вид берётся у ``style``.
 */
export function wordByWord(
  text: string,
  duration: number,
  style: HighlightStyle,
): TextHighlight[] {
  // Тире и прочие знаки отдельно от слов — не слово: их не подсвечиваем.
  const words = [...text.matchAll(/\S+/g)]
    .filter((found) => /[\p{L}\p{N}]/u.test(found[0]))
    .map((found) => ({ start: found.index ?? 0, end: (found.index ?? 0) + found[0].length }))
  const letters = words.reduce((sum, word) => sum + (word.end - word.start), 0)
  if (!letters) return []
  let passed = 0
  return words.map((word, number) => {
    const from = (passed / letters) * duration
    passed += word.end - word.start
    const to = number === words.length - 1 ? null : (passed / letters) * duration
    return {
      ...style,
      ...word,
      shownFrom: Math.round(from * 100) / 100,
      shownTo: to === null ? null : Math.round(to * 100) / 100,
    }
  })
}

export type PlateShape = 'rect' | 'slant' | 'pill' | 'marker' | 'underline' | 'oval'

/** Формы подложки — в том порядке, в каком их предлагает список. */
export const PLATE_SHAPES: { value: PlateShape; label: string }[] = [
  { value: 'rect', label: 'Прямоугольник' },
  { value: 'slant', label: 'С наклоном' },
  { value: 'pill', label: 'Таблетка' },
  { value: 'marker', label: 'Маркер' },
  { value: 'underline', label: 'Подчёркивание' },
  { value: 'oval', label: 'Овал' },
]

/**
 * Наклон и поворот подложки «с наклоном», поворот и толщина линии овала —
 * те же, что у сборки (`compose.SLANT_SKEW` и соседние).
 */
export const PLATE_SLANT = { skew: -10, turn: -3 }
export const OVAL_TURN = -4
export const OVAL_LINE = 0.08

/** CSS-поворот и наклон фигуры подложки — как кладёт их сборка. */
export function plateTransform(shape: PlateShape | undefined): string | undefined {
  if (shape === 'slant') return `skewX(${PLATE_SLANT.skew}deg) rotate(${PLATE_SLANT.turn}deg)`
  if (shape === 'oval') return `rotate(${OVAL_TURN}deg)`
  return undefined
}

/**
 * Прямоугольник подложки по форме, в точках: ``x0``/``x1`` — края букв с
 * отступом, ``middle`` — середина букв строки, ``band`` — их высота. У
 * овала — рамка самой линии по её середине, у наклонной — до наклона.
 * То же считает сборка (`compose.plate_geometry`, там в долях размера букв).
 */
export function plateGeometry(
  shape: PlateShape | undefined,
  x0: number,
  x1: number,
  middle: number,
  band: number,
  pad: number,
  size: number,
): { left: number; top: number; width: number; height: number } {
  let y0 = middle - band / 2 - pad
  let y1 = middle + band / 2 + pad
  if (shape === 'pill') {
    const grow = (y1 - y0) * 0.25
    x0 -= grow
    x1 += grow
  } else if (shape === 'slant') {
    const grow = Math.abs(Math.tan((PLATE_SLANT.skew * Math.PI) / 180)) * ((y1 - y0) / 2) * 0.7 + 0.02 * size
    x0 -= grow
    x1 += grow
  } else if (shape === 'marker') {
    y0 = middle
  } else if (shape === 'underline') {
    x0 += pad
    x1 -= pad
    y0 = middle + band / 2 + 0.06 * size
    y1 = y0 + 0.1 * size
  } else if (shape === 'oval') {
    const halfW = ((x1 - x0) / 2) * 1.1 + 0.12 * size
    const halfH = ((y1 - y0) / 2) * 1.35
    const centre = (x0 + x1) / 2
    x0 = centre - halfW
    x1 = centre + halfW
    y0 = middle - halfH
    y1 = middle + halfH
  }
  return { left: x0, top: y0, width: x1 - x0, height: y1 - y0 }
}

export type HighlightStyle = Pick<
  TextHighlight,
  'color' | 'size' | 'box' | 'boxColor' | 'boxAlpha' | 'boxPad' | 'boxRadius' | 'boxShape'
>

export const HIGHLIGHT_DEFAULTS: HighlightStyle = {
  color: '#ffd23f',
  size: 1,
  box: false,
  boxColor: '#ffd23f',
  boxAlpha: 1,
  boxPad: 0.12,
  boxRadius: 0.15,
  boxShape: 'rect',
}

const STYLE_KEY = 'sgh.highlightStyle'

/** Вид выделения без слова и времени. */
export function styleOf(item: TextHighlight): HighlightStyle {
  const { color, size = 1, box, boxColor, boxAlpha, boxPad, boxRadius, boxShape = 'rect' } = item
  return { color, size, box, boxColor, boxAlpha, boxPad, boxRadius, boxShape }
}

/** Все выделения надписи — одного вида: настраивают один раз на всю надпись. */
export function restyled(list: TextHighlight[], style: HighlightStyle): TextHighlight[] {
  return list.map((item) => ({ ...item, ...style }))
}

/**
 * Вид, который человек выбрал последним: с ним начинается выделение в
 * следующей надписи. Иначе в каждой новой надписи настраивать заново.
 */
export function savedStyle(): HighlightStyle {
  try {
    const saved = JSON.parse(localStorage.getItem(STYLE_KEY) ?? 'null')
    return saved && typeof saved === 'object' ? { ...HIGHLIGHT_DEFAULTS, ...saved } : HIGHLIGHT_DEFAULTS
  } catch {
    return HIGHLIGHT_DEFAULTS
  }
}

export function rememberStyle(style: HighlightStyle) {
  try {
    localStorage.setItem(STYLE_KEY, JSON.stringify(style))
  } catch {
    // Без памяти вид проживёт до перезапуска — это не беда.
  }
}

/** Кусок без пробелов по краям: выделяют слово, а не пробел за ним. */
export function trimmed(text: string, start: number, end: number): [number, number] {
  while (start < end && /\s/.test(text[start])) start += 1
  while (end > start && /\s/.test(text[end - 1])) end -= 1
  return [start, end]
}

/**
 * Выделения после правки текста: всё, что стояло после правки, едет вместе
 * с текстом, выделение, внутри которого печатают, растягивается, а
 * стёртое целиком — пропадает.
 */
export function shiftHighlights(before: string, after: string, list: TextHighlight[]): TextHighlight[] {
  if (before === after || !list.length) return list
  let head = 0
  while (head < before.length && head < after.length && before[head] === after[head]) head += 1
  let tail = 0
  while (
    tail < before.length - head &&
    tail < after.length - head &&
    before[before.length - 1 - tail] === after[after.length - 1 - tail]
  ) {
    tail += 1
  }
  const cutEnd = before.length - tail
  const delta = after.length - before.length
  const move = (spot: number, isEnd: boolean) => {
    if (spot < head || (spot === head && !isEnd)) return spot
    if (spot >= cutEnd) return spot + delta
    // Внутри стёртого — к его краю.
    return isEnd ? after.length - tail : head
  }
  return list
    .map((item) => ({ ...item, start: move(item.start, false), end: move(item.end, true) }))
    .filter((item) => item.end > item.start)
}

export interface HighlightRect {
  index: number
  left: number
  top: number
  width: number
  height: number
}

/**
 * Где в поле надписи лежат выделения — в точках от начала строк.
 *
 * ``middle`` — середина букв всей надписи от верха строк поля, ``line`` —
 * шаг строк, ``band`` — высота букв одной строки, ``size`` — размер букв,
 * все в точках. Ширины кусков строк меряет холст тем же шрифтом.
 */
export function highlightRects(
  ruler: CanvasRenderingContext2D,
  text: string,
  list: TextHighlight[],
  align: 'left' | 'center' | 'right',
  geometry: { middle: number; line: number; band: number; size: number },
): { cuts: HighlightRect[]; boxes: HighlightRect[] } {
  const cuts: HighlightRect[] = []
  const boxes: HighlightRect[] = []
  const lines = text.split('\n')
  const widths = lines.map((line) => ruler.measureText(line).width)
  const wide = Math.max(0, ...widths)
  const advance = (line: string, spot: number) => ruler.measureText(line.slice(0, spot)).width
  let first = 0
  lines.forEach((line, number) => {
    const full = widths[number]
    const left = align === 'left' ? 0 : align === 'right' ? wide - full : (wide - full) / 2
    const middle = geometry.middle + (number - (lines.length - 1) / 2) * geometry.line
    list.forEach((item, index) => {
      const [a, b] = trimmed(
        line,
        Math.max(item.start, first) - first,
        Math.min(item.end, first + line.length) - first,
      )
      if (a >= b) return
      if (item.color) {
        const x0 =
          a === 0
            ? -1e4
            : /\s/.test(line[a - 1])
              ? left + (advance(line, a - 1) + advance(line, a)) / 2
              : left + advance(line, a)
        const x1 =
          b === line.length
            ? 1e4
            : /\s/.test(line[b])
              ? left + (advance(line, b) + advance(line, b + 1)) / 2
              : left + advance(line, b)
        const y0 = number === 0 ? -1e4 : middle - geometry.line / 2
        const y1 = number === lines.length - 1 ? 1e4 : middle + geometry.line / 2
        cuts.push({ index, left: x0, top: y0, width: x1 - x0, height: y1 - y0 })
      }
      if (item.box) {
        // По бокам — по самим буквам слова, а не по их ячейкам: у «?» справа
        // большой пустой запас, и подложка выходила кривой.
        const pad = item.boxPad * geometry.size
        const start = left + advance(line, a)
        const word = ruler.measureText(line.slice(a, b))
        boxes.push({
          index,
          ...plateGeometry(
            item.boxShape,
            start - word.actualBoundingBoxLeft - pad,
            start + word.actualBoundingBoxRight + pad,
            middle,
            geometry.band,
            pad,
            geometry.size,
          ),
        })
      }
    })
    first += line.length + 1
  })
  return { cuts, boxes }
}
