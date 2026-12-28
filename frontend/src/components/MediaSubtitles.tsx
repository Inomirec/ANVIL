import { useState } from 'react'
import { FileText } from 'lucide-react'
import { api } from '../lib/api'
import { openSettings, useSpeech } from '../lib/speech'
import { useStore } from '../store'
import { Button, Section, Spinner } from './ui'
import { Choice } from './ComposeRender'

/**
 * Субтитры файлом .srt по речи ролика или звука — нейросетью Whisper.
 *
 * Здесь только язык: файл делают «чтобы был», а вид субтитров тонко
 * подбирают в монтаже. Нарезка — сама: фразами по предложениям и паузам,
 * длинные в две строки, как принято в файлах субтитров. Отдельные
 * настройки «фразами / по слову», размер фразы и две строки отсюда убраны —
 * вернём, если о них попросят.
 *
 * Язык — свой у каждого файла (панель пересоздаётся при смене файла).
 * Каждый файл пачки — своя задача в очереди; готовый .srt ложится туда же,
 * куда и обработанные файлы.
 */
export function MediaSubtitles({
  sources,
  beside,
  audioTrack = 0,
}: {
  sources: string[]
  beside: boolean
  audioTrack?: number
}) {
  const { status } = useSpeech()
  const toast = useStore((state) => state.toast)
  const revealQueue = useStore((state) => state.revealQueue)
  const [language, setLanguage] = useState('auto')

  async function run() {
    try {
      await api.mediaSubtitles({
        sources,
        language,
        beside,
        words: false,
        unit: 'words',
        limit: 0,
        two_lines: true,
        audio_track: audioTrack,
      })
      revealQueue()
    } catch (error) {
      toast((error as Error).message, 'error')
    }
  }

  const title =
    status?.activeBackend === 'gigaam'
      ? 'Субтитры · GigaAM'
      : status?.ready
        ? 'Субтитры · Whisper'
        : 'Субтитры по речи'

  return (
    <Section
      title={title}
      id="export.subtitles"
      summary={status === null || status.ready ? undefined : 'не установлено'}
    >
      {status === null ? (
        <p className="flex items-center gap-2 text-[11.5px] text-ink-faint">
          <Spinner size={12} />
          Проверяю…
        </p>
      ) : !status.ready ? (
        <div className="space-y-2">
          <p className="text-[11.5px] leading-snug text-ink-faint">
            Субтитры .srt по речи — нейросетью (Whisper или GigaAM). Она ставится по желанию, в
            настройках на вкладке «Нейросети».
          </p>
          <Button onClick={openSettings} className="w-full">
            Установить распознавание
          </Button>
        </div>
      ) : (
        <div className="space-y-2.5">
          {status.activeBackend === 'gigaam' ? (
            <p className="text-[11.5px] leading-snug text-ink-faint">
              Модель GigaAM v4 распознаёт русскую и английскую речь автоматически.
            </p>
          ) : (
            <Choice
              label="Язык"
              hint="На каком языке говорят. «Автоматически» ошибается на коротких кусках и на музыке"
              value={language}
              options={status.languages.map((item) => ({ ...item, short: item.value === 'auto' ? 'Авто' : undefined }))}
              onChange={setLanguage}
            />
          )}
          <Button
            tone="primary"
            disabled={sources.length === 0}
            title={sources.length === 0 ? 'Выберите файл в списке слева' : undefined}
            onClick={() => void run()}
            className="w-full py-2.5 font-medium"
          >
            <FileText size={14} />
            {sources.length > 1 ? `Сохранить субтитры (${sources.length})` : 'Сохранить субтитры .srt'}
          </Button>
        </div>
      )}
    </Section>
  )
}
