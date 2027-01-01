import { useState } from 'react'
import { Search, Sparkles, X } from 'lucide-react'
import {
  captionsFromSpeech,
  openSettings,
  searchSpeech,
  soundTracks,
  speechTrackId,
  srtFromSpeech,
  useSpeech,
} from '../lib/speech'
import { frameCode } from '../lib/scenes'
import { useCompose } from '../composeStore'
import { Button, Section, Segmented, Spinner, Toggle } from './ui'
import { Choice } from './ComposeRender'
import { PhraseShapeFields, shapeFields, usePhraseShape } from './PhraseShape'

const TIMED_KEY = 'sgh.speechTimed'
const TARGET_KEY = 'sgh.speechTarget'

function remembered(key: string, fallback = false): boolean {
  try {
    const val = localStorage.getItem(key)
    return val !== null ? val === '1' : fallback
  } catch {
    return fallback
  }
}

function remember(key: string, value: boolean) {
  try {
    localStorage.setItem(key, value ? '1' : '0')
  } catch {
    // Без памяти выбор проживёт до перезапуска.
  }
}

type SpeechTarget = 'timeline' | 'srt'

/**
 * Речь монтажа: субтитры на таймлайн и файлом, поиск по словам.
 *
 * Работает по всему звуку монтажа, а если поставлены флажки — только между
 * ними (`soundPieces`). Распознавание одно на всё (`core/speech.py`): файл
 * расшифровывается один раз, дальше всё мгновенно.
 */
export function ComposeSpeech({ directory, name }: { directory: string | null; name: string }) {
  const { status, busy } = useSpeech()
  const setPlayhead = useCompose((state) => state.setPlayhead)
  const fps = useCompose((state) => state.fps)
  const marked = useCompose((state) => state.renderIn !== null || state.renderOut !== null)
  const [compare, setCompare] = useState(false)
  const [disabledModels, setDisabledModels] = useState<string[]>([])
  const [comparisonLang, setComparisonLang] = useState<'ru' | 'en'>('ru')
  const candidates = (status?.models ?? []).filter(m => m.compareLanguages?.includes(comparisonLang))
    .sort((a, b) => Number(b.id === status?.model) - Number(a.id === status?.model))
  const engines = candidates.filter((m, i) => candidates.findIndex(n => n.backend === m.backend) === i)
  const selectedIds = engines.filter(m => !disabledModels.includes(m.id)).map(m => m.id)
  const languageCode = useCompose((state) => state.speechLanguage)
  const activeLanguage = status?.languages.find(l => l.value === languageCode)?.value ?? status?.languages[0]?.value
  const [fitWidth, setFitWidth] = useState(() => remembered('sgh.fitWidth'))
  const [timed, setTimed] = useState(() => remembered(TIMED_KEY))
  const [target, setTarget] = useState<SpeechTarget>(() => {
    try {
      return localStorage.getItem(TARGET_KEY) === 'srt' ? 'srt' : 'timeline'
    } catch {
      return 'timeline'
    }
  })
  const [shape, setShape] = usePhraseShape()
  const setLanguage = useCompose((state) => state.setSpeechLanguage)
  // Дорожки перечитываем при каждой правке монтажа: могли добавить звук.
  useCompose((state) => state.tracks)
  useCompose((state) => state.speechTrack)
  const setTrack = useCompose((state) => state.setSpeechTrack)
  const tracks = soundTracks()
  const listened = speechTrackId()
  // Подпись — как у дорожки на таймлайне: её номер и имя.
  const trackOptions = tracks.map(({ track, number }) => ({
    value: track.id,
    label: `${number} · ${track.name || (track.kind === 'audio' ? 'Звук' : 'Видео')}`,
  }))
  const listenedLabel =
    trackOptions.find((item) => item.value === listened)?.label ?? 'Отсутствует'
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<{ time: number; text: string }[] | null>(null)

  async function find() {
    if (!query.trim()) return
    setHits(await searchSpeech(query))
  }

  const chooseTarget = (next: SpeechTarget) => {
    setTarget(next)
    try {
      localStorage.setItem(TARGET_KEY, next)
    } catch {
      // Без памяти выбор проживёт до перезапуска.
    }
  }

  const handleCreate = () => {
    if (compare && selectedIds.length < 2) return
    const comparison = compare ? { language: comparisonLang, models: selectedIds } : undefined
    const isOneWord = shape.unit === 'words' && shape.limit === 1
    if (target === 'timeline') {
      void captionsFromSpeech({
        words: isOneWord,
        timed: timed && !isOneWord,
        ...shapeFields(shape),
        fitWidth,
        compare: comparison,
      })
    } else {
      void srtFromSpeech({
        words: isOneWord,
        directory,
        name,
        ...shapeFields(shape),
        fitWidth,
        compare: comparison,
      })
    }
  }

  const title =
    status?.activeBackend === 'gigaam'
      ? 'Транскрибация · GigaAM'
      : status?.ready
        ? (status.activeBackend === 'tinyasr' ? 'Транскрибация · TinyASR' : 'Транскрибация · Whisper')
        : 'Транскрибация речи'

  return (
    <Section
      title={title}
      id="compose.speech"
      summary={status === null || status.ready ? undefined : 'не установлено'}
    >
      {status === null ? (
        <div className="rounded-xl bg-surface-2 px-3 py-2.5">
          <p className="flex items-center gap-2 text-[11.5px] text-ink-faint">
            <Spinner size={12} />
            Проверяю…
          </p>
        </div>
      ) : !status.ready ? (
        <div className="space-y-2 rounded-xl bg-surface-2 px-3 py-2.5">
          <p className="text-[11.5px] leading-snug text-ink-faint">
            Субтитры по речи, поиск по словам и время слов у надписей — нейросетью (Whisper, TinyASR или GigaAM). Ставится по желанию в настройках на вкладке «Нейросети».
          </p>
          <Button onClick={openSettings} className="w-full">
            Установить распознавание
          </Button>
        </div>
      ) : (
        <div className="space-y-2.5">
          {/* Язык и дорожка — общие для субтитров и поиска по речи. */}
          <div className="flex gap-2 rounded-xl bg-surface-2 px-3 py-2.5">
            {compare ? (
              <Choice label="Язык сравнения" value={comparisonLang}
                options={[{ value: 'ru', label: 'Русский' }, { value: 'en', label: 'Английский' }]}
                onChange={value => setComparisonLang(value === 'en' ? 'en' : 'ru')} />
            ) : status.activeBackend === 'gigaam' ? (
              <div className="min-w-0 flex-1">
                <span className="label">Язык</span>
                <div
                  className="field flex h-[34px] items-center truncate text-[12.5px] text-ink-soft"
                  title="GigaAM v4 автоматически распознаёт русский и английский"
                >
                  RU + EN
                </div>
              </div>
            ) : (
              <Choice
                label="Язык"
                hint={status.activeBackend === 'tinyasr' ? 'Выберите язык записи' : 'На каком языке говорят. «Автоматически» ошибается на коротких кусках и на музыке'}
                value={status.languages.some(item => item.value === languageCode) ? languageCode : status.languages[0].value}
                options={status.languages.map((item) => ({ ...item, short: item.value === 'auto' ? 'Авто' : undefined }))}
                onChange={setLanguage}
              />
            )}
            <Choice
              label="Дорожка"
              hint="Какую дорожку слушать: озвучку, а не музыку и звуки"
              value={listened ?? ''}
              options={trackOptions.length ? trackOptions : [{ value: '', label: listenedLabel }]}
              onChange={setTrack}
            />
          </div>

          <div className="space-y-2.5 rounded-xl bg-surface-2 px-3 py-2.5">
            <span className="label">Субтитры</span>
            <PhraseShapeFields shape={shape} onChange={setShape} />
            <Toggle checked={fitWidth}
              onChange={value => { setFitWidth(value); remember('sgh.fitWidth', value) }}
              label="Вписать в ширину видео"
              hint="До трёх строк с полями по краям. Если места мало, на таймлайне шрифт уменьшится. В SRT сохраняются только переносы."
            />

            <Toggle checked={compare} onChange={value => {
              if (value) setComparisonLang(activeLanguage === 'en' ? 'en' : 'ru')
              setCompare(value)
            }} label="Сравнить модели"
              hint="Сравнить расшифровки по времени и вручную выбрать текст." />
            {compare && <div className="space-y-1.5 text-[11px] text-ink-dim">
              {engines.map(m => <label key={m.id} className="flex items-center gap-2">
                <input type="checkbox" checked={selectedIds.includes(m.id)} onChange={e =>
                  setDisabledModels(e.target.checked ? disabledModels.filter(id => id !== m.id) : [...disabledModels, m.id])} />
                {m.runtimeLabel ?? m.label}
              </label>)}
              {selectedIds.length < 2 ? <p className="text-warn">Нужны хотя бы два движка. Проверьте выбор и настройки нейросетей.</p>
                : <p>Время субтитров задаёт первая выбранная модель. Вы сможете прослушать расхождения.</p>}
            </div>}
            {!(shape.unit === 'words' && shape.limit === 1) && (
              <Toggle
                checked={timed}
                onChange={(value) => {
                  setTimed(value)
                  remember(TIMED_KEY, value)
                }}
                label="Подсветка слов"
                hint="У каждой фразы слова подсвечиваются по очереди, когда их произносят. То же делает кнопка «Время по речи» в разделе «Выделение слов» у надписи — для уже готовых субтитров."
              />
            )}

            <div className="space-y-1.5 pt-0.5">
              <Segmented<SpeechTarget>
                value={target}
                onChange={chooseTarget}
                options={[
                  {
                    value: 'timeline',
                    label: 'На таймлайн',
                    title: 'Надписи фразами речи — новой дорожкой сверху монтажа',
                  },
                  {
                    value: 'srt',
                    label: 'Файлом .srt',
                    title: 'Субтитры отдельным файлом рядом с готовым роликом',
                  },
                ]}
              />
              <Button
                tone="primary"
                disabled={busy || (compare && selectedIds.length < 2)}
                onClick={handleCreate}
                className="w-full py-2.5 font-medium"
                title={
                  target === 'timeline'
                    ? `Надписи по речи — новой дорожкой сверху${marked ? ', между флажками' : ''}. Вид потом переносится «Вставить вид надписи»`
                    : `Субтитры файлом .srt — рядом с готовым роликом: ${directory ?? 'папка по умолчанию'}`
                }
              >
                {busy ? <Spinner size={14} /> : <Sparkles size={14} className="text-white" />}
                Создать субтитры
              </Button>
            </div>
          </div>

          <div className="space-y-2 rounded-xl bg-surface-2 px-3 py-2.5">
            <span className="label">Поиск по речи</span>
            <form
              className="flex items-center gap-1.5"
              onSubmit={(event) => {
                event.preventDefault()
                void find()
              }}
            >
              <span className="relative min-w-0 flex-1">
                <input
                  value={query}
                  onChange={(event) => {
                    setQuery(event.target.value)
                    // Стёрли искомое — прежние находки больше ни к чему.
                    if (!event.target.value.trim()) setHits(null)
                  }}
                  placeholder="Найти слово в речи"
                  className={`field w-full ${query ? 'pr-7' : ''}`}
                />
                {query && (
                  <button
                    type="button"
                    title="Очистить"
                    onClick={() => {
                      setQuery('')
                      setHits(null)
                    }}
                    className="absolute right-1.5 top-1/2 flex h-5 w-5 -translate-y-1/2 items-center justify-center rounded text-ink-faint hover:text-ink"
                  >
                    <X size={13} />
                  </button>
                )}
              </span>
              <Button type="submit" disabled={busy || !query.trim()} title="Где в монтаже это говорят">
                <Search size={13} />
              </Button>
            </form>
            {hits && (
              <div className="max-h-48 overflow-y-auto rounded-lg border border-line bg-surface/50">
                {hits.length ? (
                  hits.map((hit, index) => (
                    <button
                      key={index}
                      type="button"
                      onClick={() => setPlayhead(hit.time)}
                      className="flex w-full items-baseline gap-2 px-2 py-1 text-left hover:bg-surface-3/60"
                    >
                      <span className="shrink-0 font-mono text-[11px] tabular-nums text-accent-soft">
                        {frameCode(hit.time, fps)}
                      </span>
                      <span className="truncate text-[11.5px] text-ink-dim" title={hit.text}>
                        {hit.text}
                      </span>
                    </button>
                  ))
                ) : (
                  <p className="px-2 py-1.5 text-[11.5px] text-ink-faint">Не нашлось</p>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </Section>
  )
}
