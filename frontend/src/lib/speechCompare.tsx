import { useEffect, useRef, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { api, type SpeechPiece } from './api'
import { Button } from '../components/ui'

export interface ComparedLine {
  start: number
  end: number
  text: string
  source: string
  begin: number
  until: number
  options: { label: string; text: string }[]
}

function time(seconds: number) {
  return new Date(Math.round(seconds * 1000)).toISOString().slice(11, 23)
}

function Listen({ line }: { line: ComparedLine }) {
  const player = useRef<HTMLAudioElement>(null)
  const [error, setError] = useState(false)
  const [ready, setReady] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    const audio = player.current!
    let url = ''
    async function load() {
      const { source, begin, until } = line
      const response = await fetch('/api/compose/speech/listen', {
        method: 'POST', signal: controller.signal, headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({source, begin, until}),
      })
      if (!response.ok) throw new Error()
      const data = await response.blob()
      if (controller.signal.aborted) return
      url = URL.createObjectURL(data)
      audio.src = url
      setReady(true)
    }
    void load().catch(() => { if (!controller.signal.aborted) setError(true) })
    return () => {
      controller.abort()
      audio.pause()
      if (url) URL.revokeObjectURL(url)
    }
  }, [line])
  return <div className="flex items-center gap-3">
    <Button disabled={!ready} onClick={() => {
      const audio = player.current!
      audio.currentTime = 0
      void audio.play().catch(() => setError(true))
    }}>Прослушать</Button>
    <audio ref={player} controls className="h-8 min-w-0 flex-1" />
    {error && <span className="text-warn">Звук недоступен</span>}
  </div>
}

function Choices({lines, close}: { lines: ComparedLine[]; close: (save: boolean) => void }) {
  const differences = lines.filter(line => new Set(line.options.map(o =>
    o.text.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, ' ').trim())).size > 1)
  const [all, setAll] = useState(!differences.length)
  const shown = all ? lines : differences
  const [pos, setPos] = useState(0)
  const [picks, setPicks] = useState(new Map<ComparedLine, number>())
  const [drafts, setDrafts] = useState(new Map<ComparedLine, string>())
  const line = shown[pos]
  const selected = picks.get(line) ?? line.options.findIndex(o => o.text === line.text)
  const invalid = [...picks].some(([row, choice]) => choice === -1 && !(drafts.get(row) ?? row.text).trim())
  function choose(index: number) {
    setPicks(new Map(picks).set(line, index))
  }
  function save() {
    for (const [row, choice] of picks)
      row.text = choice === -1 ? (drafts.get(row) ?? row.text).trim() : row.options[choice].text
    close(true)
  }
  return <div className="space-y-4 text-[13px]" onKeyDown={e => e.stopPropagation()}>
    <div className="flex items-center justify-between">
      <h2 className="text-base font-semibold">Сравнение расшифровок</h2>
      <span className="text-ink-dim">Расхождения в словах · {differences.length} из {lines.length}</span>
    </div>
    <div className="flex items-center justify-between text-ink-dim">
      <span>{time(line.start)} — {time(line.end)}</span>
      <label className="flex items-center gap-2"><input type="checkbox" checked={all} disabled={!differences.length}
        onChange={e => { setAll(e.target.checked); setPos(0) }} />Все фразы</label>
    </div>
    <Listen key={lines.indexOf(line)} line={line} />
    <div className="max-h-[42vh] space-y-2 overflow-auto">
      {line.options.map((o, i) => <label key={i} className={'flex cursor-pointer gap-3 rounded-lg border p-3 ' +
        (selected === i ? 'border-accent bg-accent/10' : 'border-line')}>
        <input type="radio" name="candidate" disabled={!o.text} checked={selected === i} onChange={() => choose(i)} />
        <span><span className="block text-[11px] text-ink-dim">{o.label}</span>
          <span className="whitespace-pre-line">{o.text || 'Нет слов в этом интервале'}</span></span>
      </label>)}
      <label className="flex items-center gap-3 px-3">
        <input type="radio" name="candidate" checked={selected === -1} onChange={() => choose(-1)} />Свой вариант
      </label>
      <textarea className="field w-full" aria-label="Свой вариант" rows={2}
        value={drafts.get(line) ?? line.text}
        onFocus={() => { if (!drafts.has(line)) setDrafts(new Map(drafts).set(line, line.text)); choose(-1) }}
        onChange={e => { setDrafts(new Map(drafts).set(line, e.target.value)); choose(-1) }} />
    </div>
    <p className="text-xs text-ink-dim">{invalid ? 'Заполните свой вариант или выберите модель.' :
      'Для остальных фраз сохранится первый непустой вариант. Время останется прежним.'}</p>
    <div className="flex flex-wrap items-center gap-2">
      <Button disabled={!pos} onClick={() => setPos(pos - 1)}>Назад</Button>
      <span>{pos + 1} / {shown.length}</span>
      <Button disabled={pos + 1 >= shown.length} onClick={() => setPos(pos + 1)}>Далее</Button>
      <span className="flex-1" />
      <Button onClick={() => close(false)}>Отмена</Button>
      <Button tone="primary" disabled={invalid} onClick={save}>Создать субтитры</Button>
    </div>
  </div>
}

export async function compareCaptions(payload: { pieces: SpeechPiece[]; language: string; models: string[] }) {
  const { lines } = await api.speechCompare(payload)
  if (lines.length) {
    const dialog = document.createElement('dialog')
    dialog.className = 'm-auto w-[680px] max-w-[94vw] rounded-xl bg-surface-2 p-5 text-ink shadow-xl backdrop:bg-black/60'
    document.body.append(dialog)
    const root = createRoot(dialog)
    const accepted = await new Promise<boolean>(resolve => {
      dialog.oncancel = e => { e.preventDefault(); resolve(false) }
      root.render(<Choices lines={lines} close={resolve} />)
      dialog.showModal()
    })
    root.unmount()
    dialog.close()
    dialog.remove()
    if (!accepted) return null
  }
  return { lines: lines.map(({ start, end, text }) => ({ start, end, text })) }
}
