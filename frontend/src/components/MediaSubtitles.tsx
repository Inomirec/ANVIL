import { useState } from 'react'
import { ChevronDown, FileText } from 'lucide-react'
import { api } from '../lib/api'
import { canTranslate, openSettings, useSpeech } from '../lib/speech'
import { useStore } from '../store'
import { Button, Dropdown, Section, Segmented, Toggle } from './ui'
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
  const [translate, setTranslate] = useState(() => localStorage.getItem('sgh.speechTranslate') === '1')
  const translating = translate && canTranslate(status)
  const [shape, setShape] = usePhraseShape()

  async function run() {
    try {
      await api.mediaSubtitles({ sources, language, translate: translating, words, beside, ...shapeFields(shape) })
      revealQueue()
    } catch (error) {
      toast((error as Error).message, 'error')
    }
  }

  const label = status?.languages.find((item) => item.value === language)?.label ?? language
  return (
    <Section title="Субтитры · Whisper" id="export.subtitles" summary={status?.ready ? label : 'не установлено'}>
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
          <div className="flex items-center gap-2">
            <span className="shrink-0 text-[12px] text-ink-dim">Язык</span>
            <Dropdown
              value={language}
              options={status.languages}
              onChange={setLanguage}
              className="field flex min-w-0 flex-1 items-center justify-between gap-2 text-left"
            >
              <span className="truncate">{label}</span>
              <ChevronDown size={13} className="shrink-0 text-ink-faint" />
            </Dropdown>
          </div>
          <Segmented
            value={words ? 'words' : 'phrases'}
            onChange={(value) => {
              setWords(value === 'words')
              localStorage.setItem('sgh.speechWords', value === 'words' ? '1' : '0')
            }}
            options={[
              { value: 'phrases', label: 'Фразами' },
              { value: 'words', label: 'По одному слову' },
            ]}
          />
          {!words && <PhraseShapeFields shape={shape} onChange={setShape} />}
          <Toggle
            checked={translating}
            disabled={!canTranslate(status)}
            onChange={(value) => {
              setTranslate(value)
              localStorage.setItem('sgh.speechTranslate', value ? '1' : '0')
            }}
            label="Перевести на английский"
            hint={
              canTranslate(status)
                ? 'Субтитры будут на английском.'
                : 'Выбранная модель не переводит. Переводят Large v3, Small и Base — их можно поставить в настройках.'
            }
          />
          <Button onClick={() => void run()} className="w-full">
            <FileText size={13} />
            {sources.length > 1 ? `Сохранить субтитры (${sources.length})` : 'Сохранить субтитры .srt'}
          </Button>
        </div>
      )}
    </Section>
  )
}
