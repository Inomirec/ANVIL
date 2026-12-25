import { useEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { ArrowUpCircle, ExternalLink, X } from 'lucide-react'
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

export interface AppUpdateInfo {
  current: string
  latest: string | null
  newer: boolean
  page: string | null
  notes: string
  canInstall: boolean
  downloadedVersion?: string | null
}

/**
 * Двухшаговое обновление программы:
 * 1) При запуске тихо проверяется GitHub; если вышла новая версия, сверху на
 *    5 секунд всплывает уведомление с кнопкой «Скачать» (не прерывает работу).
 * 2) После завершения скачивания появляется уведомление «Применить обновление»
 *    (второе подтверждение) — программа закроется и откроет мастер обновления
 *    только тогда, когда человек сам нажмёт «Применить».
 */
export function AppUpdate() {
  const toast = useStore((state) => state.toast)
  const jobs = useStore((state) => state.jobs)
  const revealQueue = useStore((state) => state.revealQueue)
  const [info, setInfo] = useState<AppUpdateInfo | null>(null)
  const [open, setOpen] = useState(false)
  const [banner, setBanner] = useState(false)
  const [hovered, setHovered] = useState(false)
  const [busy, setBusy] = useState(false)
  const shownOnce = useRef(false)
  const prevDoneCount = useRef(0)

  useEffect(() => {
    // Не мешаем открытию окна: спрашиваем чуть позже.
    const timer = setTimeout(() => {
      void api
        .appUpdate()
        .then((data) => {
          setInfo(data)
          if ((data.newer || data.downloadedVersion) && !shownOnce.current) {
            shownOnce.current = true
            setBanner(true)
          }
        })
        .catch(() => undefined)
    }, 2500)
    return () => clearTimeout(timer)
  }, [])

  // Как только задача скачивания обновления завершилась — показываем второе
  // подтверждение «Применить обновление».
  const doneUpdates = jobs.filter((job) => job.meta?.update && job.status === 'done').length
  const downloading = jobs.some(
    (job) => job.meta?.update && (job.status === 'queued' || job.status === 'running'),
  )
  useEffect(() => {
    if (doneUpdates > prevDoneCount.current) {
      prevDoneCount.current = doneUpdates
      void api
        .appUpdate()
        .then((fresh) => {
          setInfo(fresh)
          if (fresh.downloadedVersion) setBanner(true)
        })
        .catch(() => undefined)
    } else {
      prevDoneCount.current = doneUpdates
    }
  }, [doneUpdates])

  useEffect(() => {
    // Пока обновление не скачано — плашка прячется через 5 с; когда уже скачано
    // и ждёт подтверждения «Применить» — даём чуть больше времени (8 с).
    if (!banner || hovered) return
    const ms = info?.downloadedVersion ? 8000 : 5000
    const timer = setTimeout(() => setBanner(false), ms)
    return () => clearTimeout(timer)
  }, [banner, hovered, info?.downloadedVersion])

  if (!info?.newer && !info?.downloadedVersion) return null
  const readyToApply = Boolean(info.downloadedVersion && info.canInstall)
  const targetVersion = info.downloadedVersion || info.latest

  async function download() {
    setBusy(true)
    try {
      await api.appUpdateInstall()
      revealQueue()
      setOpen(false)
      setBanner(false)
      toast(`Скачиваю ANVIL ${info?.latest} в фоне — вы можете продолжать работу`, 'info')
    } catch (error) {
      toast((error as Error).message, 'error')
    } finally {
      setBusy(false)
    }
  }

  async function apply() {
    setBusy(true)
    try {
      await api.appUpdateApply()
      setOpen(false)
      setBanner(false)
    } catch (error) {
      toast((error as Error).message, 'error')
      setBusy(false)
    }
  }

  return (
    <>
      <button
        type="button"
        data-no-drag
        onClick={() => {
          setBanner(false)
          setOpen(true)
        }}
        title={
          readyToApply
            ? 'Обновление скачано — нажмите, чтобы перезапустить и применить'
            : 'Вышла новая версия программы — посмотреть, что нового'
        }
        className="flex items-center gap-1 rounded-md bg-accent/15 px-1.5 py-0.5 text-[11px] text-accent-soft hover:bg-accent/25"
      >
        <ArrowUpCircle size={12} />
        {readyToApply ? `Применить ${targetVersion}` : `Доступна ${targetVersion}`}
      </button>

      {banner &&
        createPortal(
          <div
            onMouseEnter={() => setHovered(true)}
            onMouseLeave={() => setHovered(false)}
            className="animate-in-down fixed left-1/2 top-[56px] z-50 flex -translate-x-1/2 items-center gap-2.5 rounded-xl border border-accent/35 bg-surface-2/95 px-3 py-2 shadow-xl backdrop-blur"
          >
            <ArrowUpCircle size={15} className="shrink-0 text-accent-soft" />
            <button
              type="button"
              onClick={() => {
                setBanner(false)
                setOpen(true)
              }}
              className="text-left text-[12px] text-ink hover:text-accent-soft"
              title="Посмотреть список изменений"
            >
              {readyToApply ? (
                <>
                  Обновление <span className="font-mono font-medium">ANVIL {targetVersion}</span> готово к установке
                </>
              ) : (
                <>
                  Доступна новая версия <span className="font-mono font-medium">ANVIL {targetVersion}</span>
                </>
              )}
            </button>
            <Button
              tone="primary"
              disabled={busy || downloading}
              onClick={() => {
                if (readyToApply) void apply()
                else if (info.canInstall) void download()
                else {
                  setBanner(false)
                  setOpen(true)
                }
              }}
              className="!h-7 !px-2.5 text-[11.5px]"
            >
              {busy
                ? readyToApply
                  ? 'Запускаю…'
                  : 'Запускаю…'
                : downloading
                  ? 'Скачиваю…'
                  : readyToApply
                    ? 'Применить обновление'
                    : 'Скачать'}
            </Button>
            <button
              type="button"
              onClick={() => setBanner(false)}
              title="Скрыть (вернуться можно в шапке или в Настройках → Основные)"
              className="rounded p-1 text-ink-faint hover:bg-surface-3 hover:text-ink"
            >
              <X size={13} />
            </button>
          </div>,
          document.body,
        )}

      <Modal open={open} onClose={() => setOpen(false)} title={`Вышла версия ${targetVersion}`}>
        <div className="space-y-3">
          <p className="text-[12.5px] text-ink-dim">
            Сейчас у вас {info.current}.
            {readyToApply
              ? ' Файл обновления уже скачан. Нажмите «Перезапустить и обновить» — программа закроется и откроет мастер обновления (настройки, проекты, ffmpeg и модели останутся на месте).'
              : info.canInstall
                ? ' Сначала программа тихо скачает обновление в фоне — вы сможете продолжать работу. Когда загрузка завершится, появится кнопка для перезапуска и установки.'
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
              <Button
                tone="primary"
                onClick={() => (readyToApply ? void apply() : void download())}
                disabled={busy || downloading}
                className="flex-1"
              >
                <ArrowUpCircle size={14} />
                {downloading
                  ? 'Скачиваю обновление…'
                  : readyToApply
                    ? 'Перезапустить и обновить'
                    : 'Скачать обновление'}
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
