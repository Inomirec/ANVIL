import { useState } from 'react'
import { ChevronDown, Captions, FileText, Search } from 'lucide-react'
import {
  canTranslate,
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
import { Button, Dropdown, Section, Segmented, Spinner, Toggle } from './ui'
import { PhraseShapeFields, shapeFields, usePhraseShape } from './PhraseShape'

const WORDS_KEY = 'sgh.speechWords'
const TRANSLATE_KEY = 'sgh.speechTranslate'
const TIMED_KEY = 'sgh.speechTimed'

function remembered(key: string): boolean {
  try {
    return localStorage.getItem(key) === '1'
  } catch {
    return false
  }
}

function remember(key: string, value: boolean) {
  try {
    localStorage.setItem(key, value ? '1' : '0')
  } catch {
    // Без памяти выбор проживёт до перезапуска.
  }
}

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
  const [words, setWords] = useState(() => remembered(WORDS_KEY))
  const [translate, setTranslate] = useState(() => remembered(TRANSLATE_KEY))
  const [timed, setTimed] = useState(() => remembered(TIMED_KEY))
  const [shape, setShape] = usePhraseShape()
  const languageCode = useCompose((state) => state.speechLanguage)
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
    trackOptions.find((item) => item.value === listened)?.label ?? 'В монтаже нет звука'
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<{ time: number; text: string }[] | null>(null)

  const translating = translate && canTranslate(status)
  const language = status?.languages.find((item) => item.value === languageCode)

  async function find() {
    if (!query.trim()) return
    setHits(await searchSpeech(query))
  }

  return (
    <Section
      title="Субтитры · Whisper"
      id="compose.speech"
      summary={status?.ready ? language?.label : 'не установлено'}
    >
      {!status?.ready ? (
        <div className="space-y-2">
          <p className="text-[11.5px] leading-snug text-ink-faint">
            Субтитры по речи, поиск по словам и время слов у надписей — нейросетью Whisper. Она
            ставится по желанию, в настройках на вкладке «Нейросети».
          </p>
          <Button onClick={openSettings} className="w-full">
            Установить распознавание
          </Button>
        </div>
      ) : (
        <div className="space-y-2.5">
          <div className="flex items-center gap-2">
            <span className="shrink-0 text-[12px] text-ink-dim">Язык</span>
            <Dropdown
              value={languageCode}
              options={status.languages}
              onChange={setLanguage}
              className="field flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
            >
              <span className="truncate">{language?.label ?? languageCode}</span>
              <ChevronDown size={13} className="shrink-0 text-ink-faint" />
            </Dropdown>
          </div>
          {/* Какую дорожку слушать: в сложном монтаже звук разный — озвучка,
              музыка, звуки, вставки на другом языке. */}
          <div className="flex items-center gap-2">
            <span className="shrink-0 text-[12px] text-ink-dim">Слушать</span>
            <Dropdown
              value={listened ?? ''}
              options={trackOptions}
              onChange={setTrack}
              className="field flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
            >
              <span className="truncate">{listenedLabel}</span>
              <ChevronDown size={13} className="shrink-0 text-ink-faint" />
            </Dropdown>
          </div>
          <Segmented
            value={words ? 'words' : 'phrases'}
            onChange={(value) => {
              setWords(value === 'words')
              remember(WORDS_KEY, value === 'words')
            }}
            options={[
              { value: 'phrases', label: 'Фразами', title: 'Субтитр — фраза: до конца предложения, паузы или двух строк' },
              { value: 'words', label: 'По одному слову', title: 'Субтитр — одно слово, как в коротких роликах' },
            ]}
          />
          {!words && <PhraseShapeFields shape={shape} onChange={setShape} />}
          {!words && (
            <Toggle
              checked={timed && !translating}
              disabled={translating}
              onChange={(value) => {
                setTimed(value)
                remember(TIMED_KEY, value)
              }}
              label="Сразу подсветить слова по речи"
              hint="У каждой фразы слова подсвечиваются по очереди, когда их произносят. То же делает кнопка «Время по речи» в разделе «Выделение слов» у надписи — для уже готовых субтитров."
            />
          )}
          <Toggle
            checked={translating}
            disabled={!canTranslate(status)}
            onChange={(value) => {
              setTranslate(value)
              remember(TRANSLATE_KEY, value)
            }}
            label="Перевести на английский"
            hint={
              canTranslate(status)
                ? 'Субтитры будут на английском. Время слов у надписей и поиск — по речи как есть.'
                : 'Выбранная модель не переводит: Turbo вместо перевода отдаёт тот же текст. Переводят Large v3, Small и Base — их можно поставить в настройках.'
            }
          />
          <div className="grid grid-cols-2 gap-1.5">
            <Button
              disabled={busy}
              title={`Надписи по ${words ? 'словам' : 'фразам'} речи — новой дорожкой сверху${marked ? ', между флажками' : ''}. Вид потом переносится «Вставить вид надписи»`}
              onClick={() => void captionsFromSpeech({ translate: translating, words, timed, ...shapeFields(shape) })}
            >
              {busy ? <Spinner size={13} /> : <Captions size={13} />}
              На таймлайн
            </Button>
            <Button
              disabled={busy}
              title={`Субтитры файлом .srt — рядом с готовым роликом: ${directory ?? 'папка по умолчанию'}`}
              onClick={() => void srtFromSpeech({ translate: translating, words, directory, name, ...shapeFields(shape) })}
            >
              <FileText size={13} />
              Файлом .srt
            </Button>
          </div>
          <form
            className="flex items-center gap-1.5"
            onSubmit={(event) => {
              event.preventDefault()
              void find()
            }}
          >
            <input
              value={query}
              onChange={(event) => setQuery(event.target.value)}
              placeholder="Найти слово в речи"
              className="field min-w-0 flex-1"
            />
            <Button type="submit" disabled={busy || !query.trim()} title="Где в монтаже это говорят">
              <Search size={13} />
            </Button>
          </form>
          {hits && (
            <div className="max-h-48 overflow-y-auto rounded-lg border border-line-soft">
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
      )}
    </Section>
  )
}
