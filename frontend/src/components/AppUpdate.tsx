import { useEffect, useState } from 'react'
import { ArrowUpCircle, ExternalLink } from 'lucide-react'
import { api } from '../lib/api'
import { useStore } from '../store'
import { Button, Modal } from './ui'

/**
 * Текст выпуска с GitHub — без разметки: заголовки, пункты списков и абзацы.
 * Строки внутри абзаца на GitHub перенесены вручную — склеиваем их обратно,
 * звёздочки и обратные кавычки убираем.
 */
function notesBlocks(markdown: string): { kind: 'head' | 'item' | 'text'; text: string }[] {
  const clean = (text: string) => text.replace(/\*\*|__|`/g, '').replace(/\[([^\]]+)\]\([^)]+\)/g, '$1').trim()
  const blocks: { kind: 'head' | 'item' | 'text'; text: string }[] = []
  for (const raw of markdown.replace(/\r/g, '').split('\n')) {
    const line = raw.trim()
    if (!line) {
      blocks.push({ kind: 'text', text: '' })
      continue
    }
    const head = /^#{1,6}\s+(.*)$/.exec(line)
    const item = /^[-*]\s+(.*)$/.exec(line)
    const last = blocks[blocks.length - 1]
    if (head) blocks.push({ kind: 'head', text: clean(head[1]) })
    else if (item) blocks.push({ kind: 'item', text: clean(item[1]) })
    else if (last && last.kind !== 'head' && last.text) last.text += ' ' + clean(line)
    else blocks.push({ kind: 'text', text: clean(line) })
  }
  return blocks.filter((block) => block.text)
}

interface UpdateInfo {
  current: string
  latest: string | null
  newer: boolean
  page: string | null
  notes: string
  canInstall: boolean
}

/**
 * Новая версия программы — отметкой рядом с номером версии в шапке.
 *
 * Программа сама спрашивает GitHub (сервер — не чаще раза в шесть часов).
 * Нажатие открывает окошко с тем, что нового, и кнопкой «Обновить»:
 * программа скачает новый ANVIL.exe, откроет его и закроется, а он обновит
 * файлы программы. Из папки с исходниками обновиться кнопкой нельзя — там
 * только ссылка на страницу выпуска.
 */
export function AppUpdate() {
  const toast = useStore((state) => state.toast)
  const revealQueue = useStore((state) => state.revealQueue)
  const [info, setInfo] = useState<UpdateInfo | null>(null)
  const [open, setOpen] = useState(false)
  const [busy, setBusy] = useState(false)

  useEffect(() => {
    // Не мешаем открытию окна: спрашиваем чуть позже.
    const timer = setTimeout(() => {
      void api.appUpdate().then(setInfo).catch(() => undefined)
    }, 4000)
    return () => clearTimeout(timer)
  }, [])

  if (!info?.newer) return null

  async function install() {
    setBusy(true)
    try {
      await api.appUpdateInstall()
      revealQueue()
      setOpen(false)
    } catch (error) {
      toast((error as Error).message, 'error')
    } finally {
      setBusy(false)
    }
  }

  return (
    <>
      <button
        type="button"
        data-no-drag
        onClick={() => setOpen(true)}
        title="Вышла новая версия программы — посмотреть, что нового"
        className="flex items-center gap-1 rounded-md bg-accent/15 px-1.5 py-0.5 text-[11px] text-accent-soft hover:bg-accent/25"
      >
        <ArrowUpCircle size={12} />
        Доступна {info.latest}
      </button>
      <Modal open={open} onClose={() => setOpen(false)} title={`Вышла версия ${info.latest}`}>
        <div className="space-y-3">
          <p className="text-[12.5px] text-ink-dim">
            Сейчас у вас {info.current}.
            {info.canInstall
              ? ' Программа скачает обновление, закроется и откроет окно обновления: меняются только файлы программы, настройки, проекты, ffmpeg и загрузчики остаются.'
              : ' Эта копия запущена из папки с исходниками — обновите её через git или скачайте выпуск со страницы.'}
          </p>
          {info.notes && (
            <div className="max-h-[45vh] space-y-1.5 overflow-y-auto rounded-xl bg-surface-2 px-3 py-2.5 text-[12px] leading-relaxed text-ink-dim select-text">
              {notesBlocks(info.notes).map((block, index) =>
                block.kind === 'head' ? (
                  <p key={index} className="pt-1 font-medium text-ink">{block.text}</p>
                ) : block.kind === 'item' ? (
                  <p key={index} className="pl-3 -indent-3">• {block.text}</p>
                ) : (
                  <p key={index}>{block.text}</p>
                ),
              )}
            </div>
          )}
          <div className="flex gap-2">
            {info.canInstall && (
              <Button tone="primary" onClick={() => void install()} disabled={busy} className="flex-1">
                <ArrowUpCircle size={14} />
                {busy ? 'Скачиваю…' : 'Обновить'}
              </Button>
            )}
            {info.page && (
              <Button
                onClick={() => void api.openLink('release-page').catch(() => undefined)}
                className={info.canInstall ? '' : 'flex-1'}
              >
                <ExternalLink size={14} />
                Страница выпуска
              </Button>
            )}
          </div>
        </div>
      </Modal>
    </>
  )
}
