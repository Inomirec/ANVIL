import { useState } from 'react'
import { Film } from 'lucide-react'
import { api } from '../lib/api'
import { timecode } from '../lib/format'
import { loadPrefs, savePrefs } from '../lib/prefs'
import { useStore } from '../store'
import { Button, Section } from './ui'
import { Choice } from './ComposeRender'

type Format = 'webp' | 'gif'

const FORMATS: { value: Format; label: string; title: string }[] = [
  {
    value: 'webp',
    label: 'WebP',
    title: 'Обычно в разы легче GIF того же отрезка и без потери цветов. Открывается в браузерах, мессенджерах и Windows',
  },
  {
    value: 'gif',
    label: 'GIF',
    title: 'Открывается вообще везде, но держит только 256 цветов и весит больше',
  },
]

const WIDTHS = [
  { value: '320', label: '320 px' },
  { value: '480', label: '480 px' },
  { value: '640', label: '640 px' },
  { value: '0', label: 'Как у ролика', short: 'Оригинал' },
]

const RATES = [
  { value: '10', label: '10 к/с' },
  { value: '15', label: '15 к/с' },
  { value: '24', label: '24 к/с' },
]

/** Дольше этого картинку из ролика сервер не делает (`ANIMATION_LIMIT`). */
const LIMIT = 60

/**
 * Движущаяся картинка из отрезка ролика — WebP или GIF. Отрезок — метки I и
 * O открытого файла, без меток — весь ролик. Готовое ложится туда же, куда
 * обычная обработка. Формат, ширина и частота запоминаются.
 */
export function MediaAnimation({
  source,
  start,
  end,
  total,
  outputDir,
}: {
  source: string
  start: number | null
  end: number | null
  total: number
  outputDir: string | null
}) {
  const toast = useStore((state) => state.toast)
  const revealQueue = useStore((state) => state.revealQueue)
  const prefs = loadPrefs()
  const [format, setFormat] = useState<Format>(prefs.animFormat ?? 'webp')
  const [width, setWidth] = useState(String(prefs.animWidth ?? 480))
  const [fps, setFps] = useState(String(prefs.animFps ?? 15))
  // Метки по краям ролика ничего не отрезают — это «весь ролик».
  const whole = (start === null || start <= 0.05) && (end === null || total <= 0 || end >= total - 0.05)
  const from = whole ? 0 : (start ?? 0)
  const to = whole ? total : (end ?? total)
  const span = Math.max(0, to - from)
  const tooLong = span > LIMIT + 0.01

  async function run() {
    try {
      await api.exportAnimation({
        source,
        start: whole ? null : start,
        end: whole ? null : end,
        format,
        width: Number(width),
        fps: Number(fps),
        output_dir: outputDir,
      })
      revealQueue()
    } catch (error) {
      toast((error as Error).message, 'error')
    }
  }

  return (
    <Section title="GIF / WebP из отрезка" id="export.animation" summary={format.toUpperCase()}>
      <div className="space-y-2.5">
        <div className="grid grid-cols-[minmax(0,1fr)_minmax(0,1fr)] gap-2">
          <Choice
            label="Формат"
            value={format}
            options={FORMATS}
            onChange={(value) => {
              setFormat(value as Format)
              savePrefs({ animFormat: value as Format })
            }}
          />
          <Choice
            label="Ширина"
            value={width}
            options={WIDTHS}
            onChange={(value) => {
              setWidth(value)
              savePrefs({ animWidth: Number(value) })
            }}
          />
        </div>
        <Choice
          label="Кадров в секунду"
          hint="Меньше кадров — легче картинка, но движение дёрганее"
          value={fps}
          options={RATES}
          onChange={(value) => {
            setFps(value)
            savePrefs({ animFps: Number(value) })
          }}
        />
        {span < 0.1 ? (
          <p className="text-[11px] leading-snug text-ink-faint">
            Отрезок пустой — поставьте метки I и O там, где начинается и кончается нужный кусок.
          </p>
        ) : tooLong ? (
          <p className="text-[11px] leading-snug text-warn">
            Отрезок {timecode(span, true)} — длиннее минуты. Поставьте метки I и O покороче: картинка
            из длинного куска весит десятки мегабайт.
          </p>
        ) : (
          <Button onClick={() => void run()} className="w-full">
            <Film size={13} />
            {whole
              ? 'Сделать из всего ролика'
              : `Сделать из ${timecode(from, true)}–${timecode(to, true)}`}
          </Button>
        )}
      </div>
    </Section>
  )
}
