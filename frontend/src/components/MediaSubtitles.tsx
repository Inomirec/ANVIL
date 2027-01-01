import { useEffect, useState } from 'react'
import { FileText } from 'lucide-react'
import { api } from '../lib/api'
import { openSettings, useSpeech } from '../lib/speech'
import type { MediaInfo } from '../lib/types'
import { useStore } from '../store'
import { Button, Section, Spinner } from './ui'
import { Choice } from './ComposeRender'
import { audioLabel } from './TracksSection'

/**
 * Субтитры файлом .srt по речи ролика или звука — нейросетью Whisper, TinyASR или GigaAM.
 *
 * Здесь язык и выбор звуковой дорожки (если у видео их 2 и больше): файл делают
 * «чтобы был», а вид субтитров тонко подбирают в монтаже.
 */
export function MediaSubtitles({
  sources,
  beside,
  audioTracks = [],
}: {
  sources: string[]
  beside: boolean
  audioTracks?: MediaInfo['audioTracks']
}) {
  const { status } = useSpeech()
  const toast = useStore((state) => state.toast)
  const revealQueue = useStore((state) => state.revealQueue)
  const [language, setLanguage] = useState('auto')
  const [audioTrack, setAudioTrack] = useState(0)

  const firstSource = sources[0] ?? ''
  useEffect(() => {
    setAudioTrack(0)
  }, [firstSource, audioTracks.length])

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
        audio_track: audioTrack < audioTracks.length ? audioTrack : 0,
      })
      revealQueue()
    } catch (error) {
      toast((error as Error).message, 'error')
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
      id="export.subtitles"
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
            Субтитры .srt по речи — нейросетью (Whisper, TinyASR или GigaAM). Она ставится по желанию, в
            настройках на вкладке «Нейросети».
          </p>
          <Button onClick={openSettings} className="w-full">
            Установить распознавание
          </Button>
        </div>
      ) : (
        <div className="space-y-2.5 rounded-xl bg-surface-2 px-3 py-2.5">
          {status.activeBackend === 'gigaam' ? (
            <p className="text-[11.5px] leading-snug text-ink-faint">
              Модель GigaAM v4 распознаёт русскую и английскую речь автоматически.
            </p>
          ) : (
            <Choice
              label="Язык"
              hint={status.activeBackend === 'tinyasr' ? 'Выберите язык записи' : 'На каком языке говорят. «Автоматически» ошибается на коротких кусках и на музыке'}
              value={status.languages.some(item => item.value === language) ? language : status.languages[0].value}
              options={status.languages.map((item) => ({ ...item, short: item.value === 'auto' ? 'Авто' : undefined }))}
              onChange={setLanguage}
            />
          )}
          {audioTracks.length >= 2 && (
            <Choice
              label="Дорожка"
              hint="С какой звуковой дорожки распознавать речь."
              value={String(audioTrack < audioTracks.length ? audioTrack : 0)}
              options={audioTracks.map((track) => ({
                value: String(track.index),
                label: audioLabel(track),
              }))}
              onChange={(next) => setAudioTrack(Number(next))}
            />
          )}
          <Button
            tone="primary"
            disabled={sources.length === 0}
            title={sources.length === 0 ? 'Выберите файл в списке слева' : undefined}
            onClick={() => void run()}
            className="w-full px-2.5 py-2.5 font-medium"
          >
            <FileText size={14} className="shrink-0" />
            <span className="truncate">
              {sources.length > 1 ? `Сохранить субтитры (${sources.length})` : 'Сохранить субтитры .srt'}
            </span>
          </Button>
        </div>
      )}
    </Section>
  )
}
