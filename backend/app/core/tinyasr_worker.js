// Deno, single-threaded tinyasr file API. Input: mono PCM16, 16 kHz.
const [wasm, vad, model, language, audio, output] = Deno.args
const { instance } = await WebAssembly.instantiate(await Deno.readFile(wasm), {
  env: { now: () => performance.now() / 1000 },
})
const api = instance.exports
const memory = () => new Uint8Array(api.memory.buffer)
const decoder = new TextDecoder()
function stringAt(ptr) {
  const view = memory()
  return decoder.decode(view.subarray(ptr, view.indexOf(0, ptr)))
}
function copy(bytes) {
  const ptr = api.tinyasr_alloc(bytes.length)
  memory().set(bytes, ptr)
  return [ptr, bytes.length]
}
async function load(path) {
  const bytes = await Deno.readFile(path)
  if (bytes[0] !== 31 || bytes[1] !== 139) return copy(bytes)
  const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"))
  return copy(new Uint8Array(await new Response(stream).arrayBuffer()))
}
const err = api.tinyasr_alloc(512)
const weights = await load(model)
const detector = await load(vad)
const engine = api.tinyasr_load(...weights, ...detector, err, 512)
if (!engine) throw new Error(stringAt(err))
api.tinyasr_dealloc(...weights)
api.tinyasr_dealloc(...detector)
const [lang] = copy(new TextEncoder().encode(language + "\0"))
const file = api.tinyasr_file_new(engine, lang, 4, err, 512)
if (!file) throw new Error(stringAt(err))
const words = []
const segments = []
function drain() {
  for (let ptr; (ptr = api.tinyasr_file_next(file));) {
    const group = JSON.parse(stringAt(ptr))
    if (!group.length) continue
    for (const w of group) words.push({word: w.text, start: w.start, end: w.end})
    segments.push({text: group.map(w => w.text).join(" "), start: group[0].start, end: group.at(-1).end})
  }
}
const input = await Deno.open(audio)
const size = (await input.stat()).size
const chunk = new Uint8Array(160000)
const ptr = api.tinyasr_alloc(chunk.length * 2)
let done = 0
while (done < size) {
  let n = 0
  while (n < chunk.length && done + n < size) {
    const count = await input.read(chunk.subarray(n))
    if (!count) throw new Error("Unexpected end of PCM")
    n += count
  }
  const samples = new Int16Array(chunk.buffer, 0, n / 2)
  const pcm = new Float32Array(api.memory.buffer, ptr, samples.length)
  for (let i = 0; i < samples.length; i++) pcm[i] = samples[i] / 32768
  api.tinyasr_file_push(file, ptr, samples.length)
  drain()
  done += n
  console.error("progress = " + Math.floor(98 * done / size) + "%")
}
input.close()
api.tinyasr_file_finish(file)
drain()
api.tinyasr_file_free(file)
await Deno.writeTextFile(output, JSON.stringify({words, segments}))
