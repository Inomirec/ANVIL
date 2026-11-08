import { useState } from 'react'
import { FileText } from 'lucide-react'
import { api } from '../lib/api'
import { openSettings, useSpeech } from '../lib/speech'
import { useStore } from '../store'
import { Button, Section, Segmented, Toggle } from './ui'
import { Choice } from './ComposeRender'
import { PhraseShapeFields, shapeFields, usePhraseShape } from './PhraseShape'

/**
 * Субтитры файлом .srt по речи ролика или звука — нейросетью Whisper.
 *
 * Язык — свой у каждого файла (панель пересоздаётся при смене файла), а
 * «фразами или по слову» и перевод запоминаются: это привычка, а не файл.
 * Каждый файл пачки — своя задача в очереди; готовый .srt ложится туда же,
 * куда и обработанные файлы.
 */
export function MediaSubtitles({ sources, beside }: { sources: string[]; beside: boolean }) {
  const { status } = useSpeech()
  const toast = useStore((state) => state.toast)
  const revealQueue = useStore((state) => state.revealQueue)
  const [language, setLanguage] = useState('auto')
  const [words, setWords] = useState(() => localStorage.getItem('sgh.speechWords') === '1')
  const [shape, setShape] = usePhraseShape()

  async function run() {
    try {
      await api.mediaSubtitles({ sources, language, words, beside, ...shapeFields(shape) })
      revealQueue()
    } catch (error) {
      toast((error as Error).message, 'error')
    }
  }

  return (
    <Section title="Субтитры · Whisper" id="export.subtitles" summary={status?.ready ? undefined : 'не установлено'}>
      {!status?.ready ? (
        <div className="space-y-2">
          <p className="text-[11.5px] leading-snug text-ink-faint">
            Субтитры .srt по речи — нейросетью Whisper. Она ставится по желанию, в настройках на
            вкладке «Нейросети».
          </p>
          <Button onClick={openSettings} className="w-full">
            Установить распознавание
          </Button>
        </div>
      ) : (
        <div className="space-y-2.5">
          <Choice
            label="Язык"
            hint="На каком языке говорят. «Автоматически» ошибается на коротких кусках и на музыке"
            value={language}
            options={status.languages.map((item) => ({ ...item, short: item.value === 'auto' ? 'Авто' : undefined }))}
            onChange={setLanguage}
          />
          <Segmented
            value={words ? 'words' : 'phrases'}
            onChange={(value) => {
              setWords(value === 'words')
              localStorage.setItem('sgh.speechWords', value === 'words' ? '1' : '0')
            }}
            options={[
              { value: 'phrases', label: 'Фразами' },
              { value: 'words', label: 'По слову' },
            ]}
          />
          {!words && <PhraseShapeFields shape={shape} onChange={setShape} />}
          <Button onClick={() => void run()} className="w-full">
            <FileText size={13} />
            {sources.length > 1 ? `Сохранить субтитры (${sources.length})` : 'Сохранить субтитры .srt'}
          </Button>
        </div>
      )}
    </Section>
  )
}
