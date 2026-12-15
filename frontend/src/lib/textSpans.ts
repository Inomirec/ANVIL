/**
 * Оформление произвольных кусков одной надписи: цвет букв и размер шрифта
 * (включая размер пустых строк — переводов строк `\n` для уменьшения зазора).
 */

import type { TextHighlight } from './highlights'

export interface TextSpan {
  start: number
  end: number
  color?: string
  fontSize?: number
}

export interface StyledRun {
  text: string
  colour: string
  fontSize: number
  selected: boolean
}

export interface StyledLine {
  empty: boolean
  lineFontSize: number
  selectedEmpty: boolean
  runs: StyledRun[]
}

function charArrays(
  text: string,
  spans: TextSpan[],
  base: { color: string; fontSize: number },
): { colours: string[]; sizes: number[] } {
  const colours = Array.from({ length: text.length }, () => '')
  const sizes = Array.from({ length: text.length }, () => 0)
  for (const span of spans) {
    const a = Math.max(0, span.start)
    const b = Math.min(text.length, span.end)
    for (let pos = a; pos < b; pos += 1) {
      if (span.color) colours[pos] = span.color === base.color ? '' : span.color
      if (span.fontSize && Math.abs(span.fontSize - base.fontSize) > 1e-5) sizes[pos] = span.fontSize
    }
  }
  return { colours, sizes }
}

/** Применяет цвет или размер шрифта к диапазону знаков и склеивает соседние одинаковые куски. */
export function applySpanPatch(
  text: string,
  spans: TextSpan[],
  range: [number, number],
  patch: { color?: string; fontSize?: number },
  base: { color: string; fontSize: number },
): TextSpan[] {
  const start = Math.max(0, Math.min(range[0], range[1]))
  const end = Math.min(text.length, Math.max(range[0], range[1]))
  if (end <= start) return spans
  const { colours, sizes } = charArrays(text, spans, base)
  for (let pos = start; pos < end; pos += 1) {
    if (patch.color !== undefined) {
      colours[pos] = patch.color === base.color ? '' : patch.color
    }
    if (patch.fontSize !== undefined) {
      sizes[pos] = Math.abs(patch.fontSize - base.fontSize) <= 1e-5 ? 0 : patch.fontSize
    }
  }
  const out: TextSpan[] = []
  let active: TextSpan | null = null
  for (let pos = 0; pos < text.length; pos += 1) {
    const col = colours[pos]
    const sz = sizes[pos]
    if (!col && !sz) {
      active = null
      continue
    }
    if (
      active &&
      active.end === pos &&
      (active.color ?? '') === col &&
      Math.abs((active.fontSize ?? 0) - sz) <= 1e-5
    ) {
      active.end = pos + 1
    } else {
      active = {
        start: pos,
        end: pos + 1,
        ...(col ? { color: col } : {}),
        ...(sz ? { fontSize: sz } : {}),
      }
      out.push(active)
    }
  }
  return out
}

/** Цвет и размер шрифта выделенного участка текста (для панели справа). */
export function selectionStyle(
  text: string,
  spans: TextSpan[],
  range: [number, number],
  base: { color: string; fontSize: number },
): { color: string; fontSize: number; mixedColor: boolean; mixedSize: boolean } {
  const start = Math.max(0, Math.min(range[0], range[1]))
  const end = Math.min(text.length, Math.max(range[0], range[1]))
  if (end <= start) return { color: base.color, fontSize: base.fontSize, mixedColor: false, mixedSize: false }
  const { colours, sizes } = charArrays(text, spans, base)
  const firstCol = colours[start] || base.color
  const firstSize = sizes[start] || base.fontSize
  let mixedColor = false
  let mixedSize = false
  for (let pos = start + 1; pos < end; pos += 1) {
    const col = colours[pos] || base.color
    const sz = sizes[pos] || base.fontSize
    if (col !== firstCol) mixedColor = true
    if (Math.abs(sz - firstSize) > 1e-5) mixedSize = true
  }
  return { color: firstCol, fontSize: firstSize, mixedColor, mixedSize }
}

/** Сдвигает куски оформления при правке текста (по общему началу и хвосту строк). */
export function shiftTextSpans(before: string, after: string, spans: TextSpan[]): TextSpan[] {
  if (!spans.length || before === after) return spans
  let prefix = 0
  const maxPrefix = Math.min(before.length, after.length)
  while (prefix < maxPrefix && before[prefix] === after[prefix]) prefix += 1
  let suffix = 0
  const maxSuffix = Math.min(before.length - prefix, after.length - prefix)
  while (
    suffix < maxSuffix &&
    before[before.length - 1 - suffix] === after[after.length - 1 - suffix]
  ) {
    suffix += 1
  }
  const cut = before.length - suffix
  const delta = after.length - before.length
  const remap = (pos: number, isEnd: boolean): number => {
    if (pos < prefix || (pos === prefix && !isEnd && delta === 0)) return pos
    if (pos >= cut) return pos + delta
    return Math.min(prefix + Math.max(0, after.length - prefix - suffix), pos)
  }
  const next: TextSpan[] = []
  for (const span of spans) {
    const start = Math.max(0, Math.min(after.length, remap(span.start, false)))
    const end = Math.max(0, Math.min(after.length, remap(span.end, true)))
    if (end > start) next.push({ ...span, start, end })
  }
  return next
}

/** Разбивает текст на строки и куски с учётом ``textSpans``, ``highlights`` и текущего выделения. */
export function buildStyledLines(
  text: string,
  spans: TextSpan[],
  highlights: TextHighlight[],
  baseColor: string,
  baseFontSize: number,
  selection: [number, number] | null = null,
): StyledLine[] {
  const colours = Array.from({ length: text.length }, () => baseColor)
  const sizes = Array.from({ length: text.length }, () => baseFontSize)
  for (const span of spans) {
    const a = Math.max(0, span.start)
    const b = Math.min(text.length, span.end)
    for (let pos = a; pos < b; pos += 1) {
      if (span.color) colours[pos] = span.color
      if (span.fontSize && span.fontSize > 1e-6) sizes[pos] = span.fontSize
    }
  }
  for (const item of highlights) {
    const a = Math.max(0, item.start)
    const b = Math.min(text.length, item.end)
    for (let pos = a; pos < b; pos += 1) {
      if (item.color) colours[pos] = item.color
      if (item.size != null && Math.abs(item.size - 1) > 1e-4) sizes[pos] = sizes[pos] * item.size
    }
  }

  const selA = selection ? Math.max(0, Math.min(selection[0], selection[1])) : -1
  const selB = selection ? Math.min(text.length, Math.max(selection[0], selection[1])) : -1
  const lines = text.split('\n')
  const out: StyledLine[] = []
  let offset = 0

  for (const line of lines) {
    if (!line.length) {
      const nlIdx = offset < text.length ? offset : Math.max(0, offset - 1)
      const lineFontSize = text.length ? sizes[nlIdx] : baseFontSize
      const selectedEmpty = selB > selA && offset >= selA && offset < selB
      out.push({ empty: true, lineFontSize, selectedEmpty, runs: [] })
      offset += 1
      continue
    }

    let lineFontSize = 0
    const runs: StyledRun[] = []
    for (let i = 0; i < line.length; i += 1) {
      const pos = offset + i
      const col = colours[pos]
      const sz = sizes[pos]
      if (sz > lineFontSize) lineFontSize = sz
      const selected = selB > selA && pos >= selA && pos < selB
      const last = runs[runs.length - 1]
      if (
        last &&
        last.colour === col &&
        Math.abs(last.fontSize - sz) <= 1e-5 &&
        last.selected === selected
      ) {
        last.text += line[i]
      } else {
        runs.push({ text: line[i], colour: col, fontSize: sz, selected })
      }
    }
    out.push({ empty: false, lineFontSize: lineFontSize || baseFontSize, selectedEmpty: false, runs })
    offset += line.length + 1
  }
  return out
}
