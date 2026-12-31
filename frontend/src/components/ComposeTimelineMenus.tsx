/**
 * Меню таймлайна по правой кнопке: клипа, дорожки, ключа, эффектов и
 * формы перехода.
 */
import { timeBySpeech, useSpeech } from '../lib/speech'
import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ChevronRight } from 'lucide-react'
import { EASES, groupOf, hasPlaceKeys, KEY_NEAR } from '../composeAnim'
import { type ComposeClip, type ComposeTrack, MAX_TRACKS, newMask, useCompose } from '../composeStore'
import { effectParams, EFFECTS, targetOf } from '../composeEffects'
import { CrossFadeMenu, FadeCurveMenu } from './FadeCurveMenu'
import { shownCurve } from '../lib/fades'
import { copied, pick } from './ComposeTimelineShared'

/**
 * Держит меню в пределах окна.
 *
 * Меню открывается под курсором, а у нижней дорожки курсор стоит у самого
 * низа окна — половина пунктов оказывалась за краем экрана. Поэтому после
 * появления меню сдвигается вверх или влево ровно настолько, чтобы влезть.
 */
export function useMenuPlace(at: { x: number; y: number }) {
  const box = useRef<HTMLDivElement>(null)
  const [place, setPlace] = useState({ left: at.x, top: at.y })

  useLayoutEffect(() => {
    const size = box.current?.getBoundingClientRect()
    if (!size) return
    const gap = 8
    setPlace({
      left: Math.max(gap, Math.min(at.x, window.innerWidth - size.width - gap)),
      top: Math.max(gap, Math.min(at.y, window.innerHeight - size.height - gap)),
    })
  }, [at.x, at.y])

  return { box, place }
}

/**
 * Меню ключа по правой кнопке: вырезать, удалить, копировать, вставить и вид
 * перехода к следующему ключу. Всё — с выбранными ключами; нажали по
 * невыбранному — он и выбирается.
 */
export function KeyMenu({ at, onClose }: { at: { x: number; y: number }; onClose: () => void }) {
  const { box, place } = useMenuPlace(at)
  const chosen = useCompose((state) => state.selectedKeys)
  const tracks = useCompose((state) => state.tracks)
  const [sub, setSub] = useState(false)
  const leave = useRef<ReturnType<typeof setTimeout> | null>(null)

  useEffect(() => {
    const close = () => onClose()
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', close)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', close)
    }
  }, [onClose])

  // Какой вид перехода у выбранных — если у всех один, он отмечен.
  const clip = chosen && tracks.flatMap((track) => track.clips).find((item) => item.id === chosen.clipId)
  const group = clip && chosen ? groupOf(clip, chosen.group) : null
  const kinds = new Set<string>()
  if (clip && group && chosen) {
    for (const field of group.fields) {
      for (const key of clip.anim?.[field] ?? []) {
        if (chosen.times.some((time) => Math.abs(time - key.t) < KEY_NEAR / 2)) kinds.add(key.e ?? 'smooth')
      }
    }
  }
  const current = kinds.size === 1 ? [...kinds][0] : null
  // У правого края окна подменю раскрывается влево.
  const toLeft = place.left + 420 > window.innerWidth
  // У нижнего края — вверх: иначе подменю уходило за край окна.
  const upward = place.top + 280 > window.innerHeight

  const item = (label: string, hint: string, action: () => void, disabled = false) => (
    <button
      type="button"
      disabled={disabled}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={() => {
        action()
        onClose()
      }}
      className="flex w-full items-center justify-between gap-6 rounded-md px-2.5 py-1.5 text-left text-[12px] text-ink-dim transition-colors enabled:hover:bg-surface-3 enabled:hover:text-ink disabled:opacity-35"
    >
      {label}
      <span className="font-mono text-[10px] text-ink-faint">{hint}</span>
    </button>
  )
  const state = useCompose.getState()

  return (
    <div
      ref={box}
      className="fixed z-50 min-w-[200px] rounded-xl border border-line bg-surface-2 p-1 shadow-xl"
      style={place}
      onContextMenu={(event) => event.preventDefault()}
    >
      {item('Вырезать', 'Ctrl+X', () => {
        if (state.copyKeys()) {
          copied.kind = 'keys'
          state.deleteKeys()
        }
      })}
      {item('Удалить', 'Del', () => state.deleteKeys())}
      {item('Копировать', 'Ctrl+C', () => {
        if (state.copyKeys()) copied.kind = 'keys'
      })}
      {item('Вставить', 'Ctrl+V', () => state.pasteKeys(), !state.hasKeyCopy())}
      <div className="my-1 h-px bg-line-soft" />
      <div
        className="relative"
        onMouseEnter={() => {
          if (leave.current) clearTimeout(leave.current)
          setSub(true)
        }}
        onMouseLeave={() => {
          leave.current = setTimeout(() => setSub(false), 350)
        }}
      >
        <button
          type="button"
          onMouseDown={(event) => event.stopPropagation()}
          onClick={() => setSub(true)}
          className="flex w-full items-center justify-between rounded-md px-2.5 py-1.5 text-left text-[12px] text-ink-dim transition-colors hover:bg-surface-3 hover:text-ink"
        >
          Тип анимации
          <span className="text-[10px] text-ink-faint">
            {current ? EASES.find((ease) => ease.value === current)?.label : '…'} ▸
          </span>
        </button>
        {sub && (
          <div className={`absolute ${upward ? 'bottom-0' : 'top-0'} ${toLeft ? 'right-full pr-1' : 'left-full pl-1'}`}>
            <div className="min-w-[150px] rounded-xl border border-line bg-surface-2 p-1 shadow-xl">
              {EASES.map((ease) => (
                <button
                  key={ease.value}
                  type="button"
                  title={ease.hint}
                  onMouseDown={(event) => event.stopPropagation()}
                  onClick={() => {
                    state.setKeysEase(ease.value)
                    onClose()
                  }}
                  className={`flex w-full items-center gap-2 rounded-md px-2.5 py-1.5 text-left text-[12px] transition-colors ${
                    current === ease.value ? 'bg-accent/20 text-accent-soft' : 'text-ink-dim hover:bg-surface-3 hover:text-ink'
                  }`}
                >
                  <EaseCurve kind={ease.value} />
                  {ease.label}
                </button>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  )
}

/** Маленький рисунок кривой перехода — чтобы было видно, чем виды отличаются. */
export function EaseCurve({ kind }: { kind: (typeof EASES)[number]['value'] }) {
  const points = Array.from({ length: 21 }, (_, index) => {
    const s = index / 20
    const v =
      kind === 'linear' ? s
      : kind === 'fast' ? 1 - (1 - s) * (1 - s)
      : kind === 'slow' ? s * s
      : kind === 'sharp' ? (s < 0.5 ? 4 * s * s * s : 1 - Math.pow(2 - 2 * s, 3) / 2)
      : kind === 'hold' ? (s < 1 ? 0 : 1)
      : s * s * (3 - 2 * s)
    return `${(2 + s * 12).toFixed(1)},${(14 - v * 12).toFixed(1)}`
  })
  return (
    <svg width="16" height="16" viewBox="0 0 16 16" className="shrink-0">
      <polyline points={points.join(' ')} fill="none" stroke="currentColor" strokeWidth="1.3" />
    </svg>
  )
}

/**
 * Меню дорожки.
 *
 * По полотну — что положить туда, где нажали: надпись и заливку. По колонке
 * с названием — что сделать с самой дорожкой: добавить соседнюю или убрать
 * эту. Прежде всё было одним меню, и «Удалить дорожку и всё на ней» лежало в
 * одном щелчке от «Добавить надпись» — промахнуться было легко.
 */
export function TrackMenu({
  at,
  where,
  trackId,
  tracks,
  selectedTracks,
  onClose,
  onRemove,
  onRemoveSelected,
  onAdd,
  onFill,
  onText,
  onEffect,
  onPaste,
}: {
  at: { x: number; y: number }
  where: 'lane' | 'head' | 'empty'
  trackId: string
  tracks: ComposeTrack[]
  selectedTracks?: string[]
  onClose: () => void
  onRemove: () => void
  onRemoveSelected?: () => void
  onAdd: (kind: 'video' | 'audio') => void
  onFill: () => void
  onText: () => void
  onEffect: () => void
  /** Вставить скопированное туда, где нажали; нет — буфер пуст. */
  onPaste?: () => void
}) {
  useEffect(() => {
    const close = () => onClose()
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', close)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', close)
    }
  }, [onClose])

  const { box, place } = useMenuPlace(at)

  const track = tracks.find((item) => item.id === trackId)
  if (!track && where !== 'empty') return null
  const batchIds =
    selectedTracks && selectedTracks.length > 1 && track && selectedTracks.includes(track.id)
      ? selectedTracks
      : null
  const batchClips = batchIds
    ? tracks
        .filter((item) => batchIds.includes(item.id))
        .reduce((sum, item) => sum + item.clips.length, 0)
    : 0

  const item = (label: string, action: () => void, disabled = false) => (
    <button
      type="button"
      disabled={disabled}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={() => {
        action()
        onClose()
      }}
      className="flex w-full items-center rounded-md px-2.5 py-1.5 text-left text-[12px] text-ink-dim transition-colors enabled:hover:bg-surface-3 enabled:hover:text-ink disabled:opacity-35"
    >
      {label}
    </button>
  )

  return (
    <div
      ref={box}
      className="fixed z-50 min-w-[210px] rounded-xl border border-line bg-surface-2 p-1 shadow-xl"
      style={place}
      onContextMenu={(event) => event.preventDefault()}
    >
      {where === 'empty' || !track ? (
        // Пустое место под дорожками: новую дорожку заводят прямо там, где
        // её не хватает.
        <>
          {item('Добавить видеодорожку', () => onAdd('video'), tracks.length >= MAX_TRACKS)}
          {item('Добавить звуковую дорожку', () => onAdd('audio'), tracks.length >= MAX_TRACKS)}
        </>
      ) : where === 'lane' ? (
        <>
          {/* На звуковой дорожке надписи и заливке не место — они лягут на
              видеодорожку, в то же время. */}
          {item('Вставить', () => onPaste?.(), !onPaste)}
          {item(
            'Выделить всё на этом слое',
            () => useCompose.getState().select(track.clips.map((clip) => clip.id)),
            !track.clips.length,
          )}
          {/* Всё, что идёт от иглы и дальше, на всех дорожках, — чтобы
              разом подвинуть хвост монтажа. Клип, на котором стоит игла,
              тоже: он часть этого хвоста. */}
          {item('Выделить всё после иглы', () => {
            const state = useCompose.getState()
            const after = state.tracks
              .flatMap((item) => item.clips)
              .filter((clip) => clip.start + clip.duration > state.playhead + 1e-3)
              .map((clip) => clip.id)
            state.select(after)
          })}
          <div className="my-1 h-px bg-line-soft" />
          {item('Добавить надпись сюда', onText)}
          {item('Добавить заливку сюда', onFill)}
          {item('Добавить корректирующий клип сюда', onEffect)}
        </>
      ) : (
        <>
          {item('Добавить видеодорожку', () => onAdd('video'), tracks.length >= MAX_TRACKS)}
          {item('Добавить звуковую дорожку', () => onAdd('audio'), tracks.length >= MAX_TRACKS)}
          <div className="my-1 h-px bg-line-soft" />
          {item(
            'Выделить всё на этом слое',
            () => useCompose.getState().select(track.clips.map((clip) => clip.id)),
            !track.clips.length,
          )}
          {batchIds && onRemoveSelected
            ? item(
                batchClips
                  ? `Удалить выбранные дорожки (${batchIds.length}, клипов: ${batchClips})`
                  : `Удалить выбранные дорожки (${batchIds.length})`,
                onRemoveSelected,
              )
            : item(
                track.clips.length
                  ? `Удалить дорожку и всё на ней (${track.clips.length})`
                  : 'Удалить дорожку',
                onRemove,
              )}
        </>
      )}
    </div>
  )
}

/**
 * Меню по правой кнопке: всё, что можно сделать с клипом, в одном месте.
 *
 * Клавиши помнить необязательно — они подписаны рядом с пунктами.
 */
export function ClipMenu({
  at,
  clipId,
  onClose,
}: {
  at: { x: number; y: number }
  clipId: string
  onClose: () => void
}) {
  const state = useCompose()
  const { box, place } = useMenuPlace(at)
  const ownerTrack = state.tracks.find((track) => track.clips.some((item) => item.id === clipId))
  const clip = ownerTrack?.clips.find((item) => item.id === clipId)
  const many = state.selected.length > 1
  const speech = useSpeech()

  useEffect(() => {
    const close = () => onClose()
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', close)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', close)
    }
  }, [onClose])

  if (!clip) return null

  const item = (label: string, hint: string, action: () => void, disabled = false) => (
    <button
      type="button"
      disabled={disabled}
      onMouseDown={(event) => event.stopPropagation()}
      onClick={() => {
        action()
        onClose()
      }}
      className="flex w-full items-center justify-between gap-6 rounded-md px-2.5 py-1.5 text-left text-[12px] text-ink-dim transition-colors enabled:hover:bg-surface-3 enabled:hover:text-ink disabled:opacity-35"
    >
      {label}
      <span className="font-mono text-[10px] text-ink-faint">{hint}</span>
    </button>
  )

  return (
    <div
      ref={box}
      className="fixed z-50 min-w-[210px] rounded-xl border border-line bg-surface-2 p-1 shadow-xl"
      style={place}
      onContextMenu={(event) => event.preventDefault()}
    >
      {item('Разрезать под иглой', 'S', () => state.splitAtPlayhead())}
      {item(
        many ? `Удалить выбранное (${state.selected.length})` : 'Удалить клип',
        'Del',
        () => state.removeClips(state.selected.length ? state.selected : [clipId]),
      )}
      <div className="my-1 h-px bg-line-soft" />
      {item('Копировать', 'Ctrl+C', () => state.copyClips(state.selected.length ? state.selected : [clipId]))}
      {clip.groupId
        ? item('Убрать группу', 'U', () => state.ungroupClips(state.selected, clipId))
        : item('Сгруппировать', 'G', () => state.groupClips(state.selected), !many)}
      <div className="my-1 h-px bg-line-soft" />
      {ownerTrack &&
        item('Выделить всё на этом слое', '', () =>
          state.select(ownerTrack.clips.map((item) => item.id)),
        )}
      {item('Выделить всё после иглы', '', () => {
        const after = state.tracks
          .flatMap((track) => track.clips)
          .filter((item) => item.start + item.duration > state.playhead + 1e-3)
          .map((item) => item.id)
        state.select(after)
      })}
      <div className="my-1 h-px bg-line-soft" />
      {clip.kind === 'audio' &&
        item(clip.muted ? 'Вернуть звук' : 'Заглушить', '', () =>
          state.updateClip(clipId, { muted: !clip.muted }),
        )}

      {clip.kind === 'text' &&
        item(
          many ? `Вставить вид надписи (${state.selected.length})` : 'Вставить вид надписи',
          '',
          () => {
            const ids = state.selected.length ? state.selected : [clipId]
            state.pasteTextStyle(ids)
            // У образца время слов — по речи: у целей его тоже расставляем
            // по речи, каждой по своему звуку.
            if (state.textStyleSpeech() && speech.status?.ready) void timeBySpeech(ids)
          },
          !state.hasTextStyleCopy(),
        )}
      {clip.kind === 'text' &&
        item(
          many ? `Вставить позицию надписи (${state.selected.length})` : 'Вставить позицию надписи',
          '',
          () => state.pasteTextPlace(state.selected.length ? state.selected : [clipId]),
          !state.hasTextStyleCopy(),
        )}
      {clip.kind === 'text' &&
        speech.status?.ready && (
          <>
            <div className="my-1 h-px bg-line-soft" />
            {item(
              many ? `Подсветить слова по речи (${state.selected.length})` : 'Подсветить слова по речи',
              '',
              () => void timeBySpeech(state.selected.length ? state.selected : [clipId]),
              speech.busy,
            )}
          </>
        )}
      {(clip.kind === 'video' || clip.kind === 'image' || clip.kind === 'audio') && (
        <>
          <div className="my-1 h-px bg-line-soft" />
          <EffectsSubmenu clipId={clipId} onClose={onClose} />
          {item(
            many ? `Вставить эффекты (${state.selected.length})` : 'Вставить эффекты',
            '',
            () => state.pasteEffects(state.selected.length ? state.selected : [clipId]),
            !state.hasEffectCopy(),
          )}
          {clip.kind !== 'audio' && (
            <>
              {item('Отразить по горизонтали', '', () => state.flipClips(pick(state, clipId), 'h'))}
              {item('Отразить по вертикали', '', () => state.flipClips(pick(state, clipId), 'v'))}
              {item('Повернуть на 90°', '', () => state.rotateClips(pick(state, clipId)))}
              {item('Обрезать…', '', () => {
                state.select([clipId])
                state.setCropping(clipId)
              })}
              {item('Маска…', '', () => {
                state.select([clipId])
                if (!clip.mask) {
                  state.mark()
                  state.updateClip(clipId, { mask: newMask(clip) })
                }
                state.setMasking(clipId)
              })}
            </>
          )}
          {clip.kind !== 'image' &&
            item(
              clip.reverse ? 'Играть как обычно' : 'Задом наперёд',
              '',
              () => state.reverseClips(pick(state, clipId)),
            )}
        </>
      )}

      {/* Размер и место в кадре задаются рамкой прямо в окне просмотра —
          выбранный клип можно взять и перетащить. Здесь остаётся только
          быстрый возврат: наигравшись, человек хочет вернуть как было. */}
      {clip.kind !== 'audio' && (
        <>
          <div className="my-1 h-px bg-line-soft" />
          {item(
            'Вернуть в исходную позицию',
            '',
            () => {
              for (const id of pick(state, clipId)) state.resetPlace(id)
            },
            clip.size === 1 && clip.x === 0.5 && clip.y === 0.5 && !clip.sizeY && !hasPlaceKeys(clip),
          )}
        </>
      )}
    </div>
  )
}

/**
 * Пункт «Эффекты» с подменю сбоку.
 *
 * Все эффекты сразу в основном меню были бы перегрузом — поэтому они
 * раскрываются при наведении, как в обычных программах. У ролика со звуком
 * в подменю и эффекты картинки, и эффекты звука: каждый ляжет на свою
 * половину. Добавленный эффект сразу видно справа — клип выделяется.
 */
export function EffectsSubmenu({ clipId, onClose }: { clipId: string; onClose: () => void }) {
  const state = useCompose()
  const [open, setOpen] = useState(false)
  const [left, setLeft] = useState(false)
  const row = useRef<HTMLDivElement>(null)
  const closing = useRef<ReturnType<typeof setTimeout> | null>(null)
  useEffect(() => () => {
    if (closing.current) clearTimeout(closing.current)
  }, [])
  const clip = state.findClip(clipId)?.clip
  if (!clip) return null
  const partner = state.partnerOf(clipId)
  const parts = [clip, partner].filter(Boolean) as ComposeClip[]

  const groups = (['video', 'audio'] as const)
    .map((target) => ({
      target,
      clip: parts.find((item) => targetOf(item.kind) === target),
    }))
    .filter((group) => group.clip)

  return (
    <div
      ref={row}
      className="relative"
      onMouseEnter={() => {
        if (closing.current) clearTimeout(closing.current)
        // У правого края окна подменю раскрывается влево, иначе уйдёт за экран.
        const box = row.current?.getBoundingClientRect()
        setLeft(Boolean(box && box.right + 240 > window.innerWidth))
        setOpen(true)
      }}
      // Закрываем не сразу: курсор, уходящий к подменю наискосок, успевает
      // задеть соседний пункт — и подменю пропадало, не дав себя выбрать.
      onMouseLeave={() => {
        closing.current = setTimeout(() => setOpen(false), 350)
      }}
    >
      <div
        className={`flex w-full items-center justify-between gap-6 rounded-md px-2.5 py-2 text-left text-[12px] ${
          open ? 'bg-surface-3 text-ink' : 'text-ink-dim'
        }`}
      >
        Эффекты
        <ChevronRight size={12} className="text-ink-faint" />
      </div>
      {open && (
        // Подменю стоит вплотную, а зазор между ним и строкой — прозрачный
        // отступ самого подменю: курсор по пути не выходит «в пустоту», и
        // подменю не закрывается.
        <div
          className={`absolute top-[-8px] z-10 ${left ? 'right-full pr-1' : 'left-full pl-1'}`}
        >
        <div className="min-w-[220px] rounded-xl border border-line bg-surface-2 p-1 shadow-xl">
          {groups.map((group, index) => {
            const taken = new Set((group.clip!.effects ?? []).map((effect) => effect.type))
            return (
              <div key={group.target}>
                {groups.length > 1 && (
                  <div
                    className={`px-2.5 pb-0.5 text-[10px] font-semibold uppercase tracking-[0.08em] text-ink-faint ${
                      index ? 'mt-1 border-t border-line-soft pt-1.5' : 'pt-1'
                    }`}
                  >
                    {group.target === 'video' ? 'Картинка' : 'Звук'}
                  </div>
                )}
                {EFFECTS.filter((effect) => effect.target === group.target).map((effect) => (
                  <button
                    key={effect.type}
                    type="button"
                    disabled={taken.has(effect.type)}
                    title={taken.has(effect.type) ? 'Уже добавлен' : effect.hint}
                    onMouseDown={(event) => event.stopPropagation()}
                    onClick={() => {
                      state.addEffect(group.clip!.id, effect.type, effectParams(effect.type))
                      // Выделяем клип: его эффекты откроются справа, где их и
                      // настраивают.
                      state.select([clipId])
                      onClose()
                    }}
                    className="flex w-full items-center rounded-md px-2.5 py-1.5 text-left text-[12px] text-ink-dim transition-colors enabled:hover:bg-surface-3 enabled:hover:text-ink disabled:opacity-35"
                  >
                    {effect.name}
                  </button>
                ))}
              </div>
            )
          })}
        </div>
        </div>
      )}
    </div>
  )
}

/** Меню формы: у уголка затухания — столбик, у перехода — сетка. */
export function FadeMenuFor({
  menu,
  onClose,
}: {
  menu: { x: number; y: number; id: string; side: 'in' | 'out' } | { x: number; y: number; lower: string; upper: string }
  onClose: () => void
}) {
  const state = useCompose.getState()
  if ('side' in menu) {
    const found = state.findClip(menu.id)?.clip
    if (!found) return null
    const field = menu.side === 'in' ? 'fadeInCurve' : 'fadeOutCurve'
    return (
      <FadeCurveMenu
        at={menu}
        side={menu.side}
        current={shownCurve(found[field], menu.side, found.kind === 'audio')}
        onPick={(curve) => {
          const now = useCompose.getState()
          now.mark()
          now.updateClip(menu.id, { [field]: curve })
        }}
        onClose={onClose}
      />
    )
  }
  const lower = state.findClip(menu.lower)?.clip
  const upper = state.findClip(menu.upper)?.clip
  if (!lower || !upper) return null
  return (
    <CrossFadeMenu
      at={menu}
      out={shownCurve(lower.fadeOutCurve, 'out', lower.kind === 'audio')}
      into={shownCurve(upper.fadeInCurve, 'in', upper.kind === 'audio')}
      onPick={(out, into) => {
        const now = useCompose.getState()
        now.mark()
        now.updateClip(menu.lower, { fadeOutCurve: out })
        now.updateClip(menu.upper, { fadeInCurve: into })
      }}
      onClose={onClose}
    />
  )
}
