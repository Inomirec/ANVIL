// Measure in project pixels. The exported text uses the same explicit breaks.
export function fitCaption(text: string, width: number, height: number, fraction: number,
                           measure: (text: string) => number) {
  const max = width * 0.92
  const original = text.split('\n')
  if (original.length <= 3 && original.every(line => measure(line) <= max))
    return { text, fontSize: fraction }

  const flat = original.join(' ').trim()
  const tokens = flat.match(/[\u3040-\u30ff\u3400-\u9fff]|[^\s\u3040-\u30ff\u3400-\u9fff]+/gu) ?? []
  // Keep the original separators, including unspaced CJK.
  let offset = 0
  const parts = tokens.map(token => {
    const end = flat.indexOf(token, offset) + token.length
    const part = flat.slice(offset, end)
    offset = end
    return part
  })
  const wrap = (limit: number) => {
    const lines: string[] = []
    let line = ''
    for (const part of parts) {
      if (line && measure(line + part) > limit) {
        lines.push(line)
        line = ''
      }
      line += line ? part : part.trimStart()
    }
    if (line) lines.push(line)
    return lines
  }
  let lines = wrap(max)
  if (lines.length > 3) {
    // Find the narrowest three-line layout before reducing the type size.
    let low = max, high = measure(flat)
    for (let i = 0; i < 16; i++) {
      const mid = (low + high) / 2
      if (wrap(mid).length > 3) low = mid
      else high = mid
    }
    lines = wrap(high)
  }
  const widest = Math.max(max, ...lines.map(measure))
  return { text: lines.join('\n'), fontSize: Math.floor(height * fraction * max / widest * 100) / (100 * height) }
}
