// node --experimental-strip-types tests/caption_fit.mjs
import assert from 'node:assert/strict'
import {fitCaption} from '../frontend/src/lib/captionFit.ts'

const measure = s => s.length * 10
for (const [source, width, count] of [
  ['Короткая фраза', 500, 1],
  ['one two three four', 130, 2],
  ['one two three four five', 112, 3],
  ['one two three four five six seven eight', 80, 3],
  ['узкоспециализированным', 80, 1],
  ['one\ntwo', 500, 2],
  ['こんにちは世界こんにちは', 50, 3],
]) {
  const result = fitCaption(source, width, 1080, 0.07, measure)
  assert.equal(result.text.split('\n').length, count, source)
  assert.equal(result.text.replace(/\s/g,''),source.replace(/\s/g,''))
  for (const line of result.text.split('\n'))
    assert.ok(measure(line) * result.fontSize / 0.07 <= width * 0.92 + 1e-6)
}
