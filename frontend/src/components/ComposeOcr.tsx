import { useState } from 'react'
import { Search, Sparkles, X } from 'lucide-react'
import {
  addOcrToTimeline,
  ocrRegionForTrack,
  openOcrSettings,
  pickVideoTrackId,
  searchOcr,
  srtFromOcr,
  useOcr,
  videoTracks,
  type OcrCoverMode,
  type OcrRegionMode,
} from '../lib/ocr'
import { frameCode } from '../lib/scenes'
import { useCompose } from '../composeStore'
import { Choice } from './ComposeRender'
import { Button, Section, Segmented, Spinner, Toggle } from './ui'

const LANG_KEY = 'sgh.ocrLanguage'
const REGION_KEY = 'sgh.ocrRegion'
const COVER_KEY = 'sgh.ocrCover'
const WM_KEY = 'sgh.ocrIgnoreWm'
const TARGET_KEY = 'sgh.ocrTarget'

type RegionMode = OcrRegionMode
type OcrTarget = 'timeline' | 'srt'

function readStored<T extends string>(key: string, fallback: T, allowed?: readonly T[]): T {
  try {
    const raw = localStorage.getItem(key) as T | null
    if (!raw) return fallback
    if (allowed && !allowed.includes(raw)) return fallback
    return raw
  } catch {
    return fallback
  }
}

function saveStored(key: string, value: string) {
  try {
    localStorage.setItem(key, value)
  } catch {
    // Без памяти выбор проживёт до перезапуска.
  }
}

/**
 * Поиск вшитого текста и субтитров в кадре видео (локальный OCR).
 *
 * По стилю и устройству повторяет блок «Субтитры · Whisper»: две компактные
 * строки Choice, выбор назначения («На таймлайн» / «Файлом .srt»), главная
 * кнопка «Создать субтитры» и строка поиска слова по кадрам.
 */
export function ComposeOcr({ directory, name }: { directory: string | null; name: string }) {
  const { status, busy } = useOcr()
  const setPlayhead = useCompose((state) => state.setPlayhead)
  const fps = useCompose((state) => state.fps)
  const marked = useCompose((state) => state.renderIn !== null || state.renderOut !== null)
  // Дорожки и размер кадра перечитываем при правках: могли добавить ролик или сменить ориентацию.
  useCompose((state) => state.tracks)
  useCompose((state) => state.width)
  useCompose((state) => state.height)

  const [language, setLanguage] = useState<string>(() => {
    const saved = readStored<string>(LANG_KEY, 'ru')
    return saved === 'auto' ? 'ru' : saved
  })
  const [chosenTrack, setChosenTrack] = useState<string | null>(null)
  const [regionMode, setRegionMode] = useState<RegionMode>(() =>
    readStored<RegionMode>(REGION_KEY, 'bottom', ['bottom', 'top', 'full']),
  )
  const [coverMode, setCoverMode] = useState<OcrCoverMode>(() =>
    readStored<OcrCoverMode>(COVER_KEY, 'solid', ['none', 'solid', 'blur', 'retouch']),
  )
  const [ignoreWm, setIgnoreWm] = useState(() => readStored<string>(WM_KEY, '1') !== '0')
  const [target, setTarget] = useState<OcrTarget>(() =>
    readStored<OcrTarget>(TARGET_KEY, 'timeline', ['timeline', 'srt']),
  )
  const [query, setQuery] = useState('')
  const [hits, setHits] = useState<{ time: number; text: string }[] | null>(null)

  const tracks = videoTracks()
  const trackId = pickVideoTrackId(chosenTrack)
  const trackOptions = tracks.map(({ track, number }) => ({
    value: track.id,
    label: `${number} · ${track.name || 'Видео'}`,
  }))
  const trackLabel = trackOptions.find((item) => item.value === trackId)?.label ?? 'Отсутствует'

  const region = ocrRegionForTrack(trackId, regionMode)

  async function find() {
    if (!query.trim()) return
    setHits(await searchOcr(query, { trackId, language, region, ignoreWatermarks: ignoreWm }))
  }

  const handleCreate = () => {
    if (target === 'timeline') {
      void addOcrToTimeline({
        trackId,
        language,
        region,
        ignoreWatermarks: ignoreWm,
        coverMode,
      })
    } else {
      void srtFromOcr({
        trackId,
        language,
        region,
        ignoreWatermarks: ignoreWm,
        directory,
        name,
      })
    }
  }

  return (
    <Section
      title="Текст в кадре · OCR"
      id="compose.ocr"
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
            Находит вшитые субтитры и надписи в кадре: переносит на таймлайн с перекрытием или в .srt,
            ищет слова по кадрам. Ставится по желанию в разделе «Нейросети».
          </p>
          <Button onClick={openOcrSettings} className="w-full">
            Установить распознавание
          </Button>
        </div>
      ) : (
        <div className="space-y-2.5">
          <div className="space-y-2.5 rounded-xl bg-surface-2 px-3 py-2.5">
            <div className="flex gap-2">
              <Choice
                label="Язык"
                hint="Язык текста в кадре"
                value={language}
                options={status.languages.map((item) => ({
                  ...item,
                  short:
                    item.value === 'ru'
                      ? 'RU + EN'
                      : item.value === 'zh'
                        ? 'ZH + EN'
                        : undefined,
                }))}
                onChange={(val) => {
                  setLanguage(val)
                  saveStored(LANG_KEY, val)
                }}
              />
              <Choice
                label="Дорожка"
                hint="Видеодорожка, на которой искать вшитый текст"
                value={trackId ?? ''}
                options={trackOptions.length ? trackOptions : [{ value: '', label: trackLabel }]}
                onChange={setChosenTrack}
              />
            </div>

            <Choice
              label="Область"
              hint="Где в кадре искать вшитый текст"
              value={regionMode}
              options={[
                {
                  value: 'bottom',
                  label: 'Нижняя часть',
                  title: 'Сканируется нижняя зона субтитров, а для вертикальных роликов она автоматически берётся шире',
                },
                {
                  value: 'top',
                  label: 'Верхняя часть',
                  title: 'Искать только в верхней части кадра — удобно для мемных шапок и верхних подписей',
                },
                { value: 'full', label: 'Весь кадр', title: 'Искать по всему кадру целиком' },
              ]}
              onChange={(val) => {
                setRegionMode(val as RegionMode)
                saveStored(REGION_KEY, val)
              }}
            />

            <Toggle
              checked={ignoreWm}
              onChange={(value) => {
                setIgnoreWm(value)
                saveStored(WM_KEY, value ? '1' : '0')
              }}
              label="Игнорировать вотермарки"
              hint="Отфильтровывать статичные логотипы, плавающие подписи и @ники автора"
            />
          </div>

          <div className="space-y-2.5 rounded-xl bg-surface-2 px-3 py-2.5">
            <span className="label">Субтитры</span>
            <Segmented<OcrTarget>
              value={target}
              onChange={(next) => {
                setTarget(next)
                saveStored(TARGET_KEY, next)
              }}
              options={[
                {
                  value: 'timeline',
                  label: 'На таймлайн',
                  title: 'Надписи и перекрытие вшитого текста — новыми дорожками сверху монтажа',
                },
                {
                  value: 'srt',
                  label: 'Файлом .srt',
                  title: 'Субтитры отдельным файлом рядом с готовым роликом',
                },
              ]}
            />
            <Choice
              label="Перекрытие"
              hint="Чем перекрывать исходные надписи при добавлении на таймлайн"
              value={coverMode}
              options={[
                { value: 'none', label: 'Без плашки', title: 'Только текстовые клипы поверх кадра' },
                { value: 'solid', label: 'Чёрная плашка', title: 'Чёрная заливка под каждой надписью' },
                { value: 'blur', label: 'Размытие', title: 'Размытый корректирующий клип поверх оригинала' },
                { value: 'retouch', label: 'Ретушь', title: 'Закрасить область от её краёв корректирующим клипом' },
              ]}
              onChange={(val) => {
                setCoverMode(val as OcrCoverMode)
                saveStored(COVER_KEY, val)
              }}
            />
            <Button
              tone="primary"
              disabled={busy}
              onClick={handleCreate}
              className="w-full py-2.5 font-medium"
              title={
                target === 'timeline'
                  ? `Найти текст в кадре и разложить на таймлайн${marked ? ' (между флажками)' : ''}`
                  : `Сохранить найденный текст отдельным файлом .srt в ${directory ?? 'папку по умолчанию'}`
              }
            >
              {busy ? <Spinner size={14} /> : <Sparkles size={14} className="text-white" />}
              Создать субтитры
            </Button>
          </div>

          <div className="space-y-2 rounded-xl bg-surface-2 px-3 py-2.5">
            <span className="label">Поиск по кадрам</span>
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
                    if (!event.target.value.trim()) setHits(null)
                  }}
                  placeholder="Найти слово в кадре"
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
              <Button type="submit" disabled={busy || !query.trim()} title="Где в кадре появляется это слово">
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
