import { useEffect, useState, type ReactNode } from 'react'
import {
  ChevronDown,
  Crop,
  FlipHorizontal2,
  FlipVertical2,
  Gauge,
  Blend,
  Move,
  Plus,
  RotateCw,
  SquareDashed,
  Undo2,
  Volume2,
  X,
} from 'lucide-react'
import {
  MIN_DB,
  dbToGain,
  gainToDb,
  isCropped,
  newMask,
  speedOf,
  trackNumber,
  useCompose,
  type ClipEffect,
  type ClipMask,
  type ComposeClip,
} from '../composeStore'
import { keyTimes, POINTS, shownAt, valueAt, withoutGroup, type AnimKey } from '../composeAnim'
import {
  EFFECTS,
  effectKind,
  effectParams,
  parseDelogoPoints,
  serializeDelogoPoints,
  targetOf,
  type EffectTarget,
} from '../composeEffects'
import { api } from '../lib/api'
import { AnimClock, OpacityRow, PlaceFields } from './ComposeAnimUi'
import { ColorSquare, SliderNumber } from './ComposeTextPanel'
import { Button, Dropdown, Modal } from './ui'

/**
 * Правая колонка, пока выбран один файл на таймлайне: его место в кадре,
 * обрезка, маска и эффекты.
 *
 * Каждый раздел — карточка, которая сворачивается до заголовка: у маски
 * настроек много, и места в колонке на всё не хватает. Нажатие по карточке
 * выбирает её — на таймлайне видны ключи именно её, а кнопки ключей под
 * окном просмотра работают с ней.
 *
 * Добавить эффект, обрезку или маску — кнопками внизу колонки (`ClipAddBar`),
 * над настройками сборки. Ролик со звуком — это два клипа, картинка и звук,
 * поэтому и списков эффектов два.
 */
export function ComposeClipPanel({ clip }: { clip: ComposeClip }) {
  const partnerOf = useCompose((state) => state.partnerOf)
  const updateClip = useCompose((state) => state.updateClip)
  const mark = useCompose((state) => state.mark)
  // Подписка на дорожки: панель должна перерисоваться, когда у клипа или его
  // половины поменялись эффекты.
  useCompose((state) => state.tracks)
  const partner = partnerOf(clip.id)
  const visual = clip.kind === 'audio' ? partner : clip
  const sound = clip.kind === 'audio' ? clip : partner

  const parts: { clip: ComposeClip; target: EffectTarget; title: string }[] = []
  if (visual && targetOf(visual.kind)) parts.push({ clip: visual, target: 'video', title: 'Картинка' })
  if (sound) parts.push({ clip: sound, target: 'audio', title: 'Звук' })
  const both = parts.length > 1
  const picture = visual && (visual.kind === 'video' || visual.kind === 'image') ? visual : null
  const layered = visual && (visual.kind === 'video' || visual.kind === 'image' || visual.kind === 'effect') ? visual : null

  const showPicture = Boolean(
    layered && (layered.panels?.includes('picture') || (layered.anim?.opacity?.length ?? 0) > 0),
  )
  const showPlace = Boolean(
    layered &&
      (layered.panels?.includes('place') ||
        ['x', 'y', 'size', 'sizeY'].some((k) => (layered.anim?.[k]?.length ?? 0) > 0)),
  )
  const showSound = Boolean(sound && (sound.panels?.includes('sound') || Math.abs(sound.pan ?? 0) > 1e-4))

  const videoPart = parts.find((p) => p.target === 'video')
  const audioPart = parts.find((p) => p.target === 'audio')
  const videoEffects = videoPart?.clip.effects ?? []
  const audioEffects = audioPart?.clip.effects ?? []
  const videoOrdinals = effectOrdinals(videoEffects)
  const audioOrdinals = effectOrdinals(audioEffects)
  const hasVideoCards = Boolean(videoEffects.length || showPicture || showPlace)
  const hasAudioCards = Boolean(showSound || audioEffects.length)

  return (
    <div className="space-y-3">
      {(picture || sound) && <Transforms clip={(picture ?? sound)!} />}

      {picture && <CropCard clip={picture} />}

      {layered && <MaskCard clip={layered} mask={layered.mask ?? null} />}

      {videoPart && (videoEffects.length > 0 || showPicture || showPlace) && (
        <div className="space-y-2">
          {both && hasAudioCards && (
            <h4 className="pt-1 text-[10.5px] font-semibold uppercase tracking-[0.08em] text-ink-faint">
              Картинка
            </h4>
          )}
          {showPicture && layered && (
            <PictureCard
              clip={layered}
              onRemove={() => {
                mark()
                updateClip(layered.id, {
                  panels: (layered.panels ?? []).filter((p) => p !== 'picture'),
                  anim: withoutGroup(layered.anim, ['opacity']),
                })
              }}
            />
          )}
          {showPlace && layered && (
            <Card
              id="place"
              title="Место в кадре"
              icon={<Move size={13} />}
              focusGroup="position"
              actions={
                <button
                  type="button"
                  onClick={() => {
                    mark()
                    updateClip(layered.id, {
                      panels: (layered.panels ?? []).filter((p) => p !== 'place'),
                      anim: withoutGroup(layered.anim, ['x', 'y', 'size', 'sizeY']),
                    })
                  }}
                  title="Скрыть карточку и убрать ключи положения/размера"
                  className="rounded p-1 text-ink-faint hover:bg-surface-3 hover:text-danger"
                >
                  <X size={13} />
                </button>
              }
            >
              <PlaceFields clip={layered} opacity={false} />
            </Card>
          )}
          {videoEffects.map((effect) => (
            <EffectCard
              key={effect.id}
              clipId={videoPart.clip.id}
              effect={effect}
              ordinal={videoOrdinals.get(effect.id)}
            />
          ))}
        </div>
      )}

      {audioPart && (showSound || audioEffects.length > 0) && (
        <div className="space-y-2">
          {both && (hasVideoCards || Boolean(picture || layered)) && (
            <h4 className="pt-1 text-[10.5px] font-semibold uppercase tracking-[0.08em] text-ink-faint">
              Звук
            </h4>
          )}
          {showSound && sound && (
            <SoundCard
              clip={sound}
              onRemove={() => {
                mark()
                updateClip(sound.id, {
                  pan: 0,
                  panels: (sound.panels ?? []).filter((p) => p !== 'sound'),
                })
              }}
            />
          )}
          {audioEffects.map((effect) => (
            <EffectCard
              key={effect.id}
              clipId={audioPart.clip.id}
              effect={effect}
              ordinal={audioOrdinals.get(effect.id)}
            />
          ))}
        </div>
      )}

      {/* Эффектов пока нет — колонка не должна выглядеть пустой и сломанной. */}
      {!hasVideoCards && !hasAudioCards && (
        <p className="px-1 pt-1 text-center text-[11.5px] leading-snug text-ink-faint/70">
          Здесь появятся эффекты клипа — их добавляют кнопкой «Добавить эффект» внизу
          колонки.
        </p>
      )}
    </div>
  )
}

/** Считает порядковый номер эффекта среди эффектов того же типа (или undefined, если он один). */
function effectOrdinals(effects: ClipEffect[]): Map<string, number> {
  const totals = new Map<string, number>()
  for (const e of effects) totals.set(e.type, (totals.get(e.type) ?? 0) + 1)
  const seen = new Map<string, number>()
  const result = new Map<string, number>()
  for (const e of effects) {
    if ((totals.get(e.type) ?? 0) > 1) {
      const n = (seen.get(e.type) ?? 0) + 1
      seen.set(e.type, n)
      result.set(e.id, n)
    }
  }
  return result
}

/**
 * Эффекты на всю дорожку — колонка справа после кнопки Fx у дорожки.
 *
 * Те же карточки, что у клипа, только действуют на каждый клип дорожки:
 * один раз подобрать цвет для всех кусков записи, а не копировать эффект
 * по клипам. Ключей у них нет — у дорожки нет своего времени. Стабилизатора
 * в списке нет: он считает каждый ролик отдельно и долго.
 */
export function ComposeTrackFxPanel({ trackId }: { trackId: string }) {
  const tracks = useCompose((state) => state.tracks)
  const setTrackFx = useCompose((state) => state.setTrackFx)
  const [picking, setPicking] = useState(false)
  const track = tracks.find((item) => item.id === trackId)
  if (!track) return null
  const effects = track.effects ?? []
  const target: EffectTarget = track.kind === 'audio' ? 'audio' : 'video'
  const label = track.name?.trim() || (track.kind === 'audio' ? 'Звук' : 'Видео')
  return (
    <div className="space-y-3">
      <div className="flex items-center gap-2">
        <h3 className="min-w-0 flex-1 truncate text-[13px] font-medium text-ink">
          Эффекты дорожки {trackNumber(tracks, track.id)} · {label}
        </h3>
        <button
          type="button"
          onClick={() => setTrackFx(null)}
          title="Закрыть — вернуться к настройкам сборки"
          className="rounded p-1 text-ink-faint hover:bg-surface-3 hover:text-ink"
        >
          <X size={14} />
        </button>
      </div>
      <p className="px-0.5 text-[11.5px] leading-snug text-ink-faint">
        Действуют на каждый клип этой дорожки — и на те, что положите на неё
        потом. Свои эффекты клипа идут раньше.
      </p>
      {(() => {
        const ordinals = effectOrdinals(effects)
        return effects.map((effect) => (
          <EffectCard
            key={effect.id}
            clipId={track.id}
            effect={effect}
            ordinal={ordinals.get(effect.id)}
          />
        ))
      })()}
      <button
        type="button"
        className="flex h-8 w-full items-center justify-center gap-1.5 rounded-lg border border-line-soft bg-surface-2 px-2 text-[11.5px] text-ink-dim transition-colors hover:border-line hover:text-ink"
        onClick={() => setPicking(true)}
      >
        <Plus size={13} />
        Добавить эффект
      </button>
      <EffectPicker
        open={picking}
        onClose={() => setPicking(false)}
        parts={[{ clip: { id: track.id, effects }, target }]}
        exclude={['stabilize']}
      />
    </div>
  )
}

/**
 * Куда идёт звук. Уходящая сторона переливается в другую: ролик со звуком
 * только в левом ухе выводится вправо, а копия клипа на соседней дорожке,
 * выведенная в другую сторону, даёт звук в оба уха.
 */
const PAN_MARKS = [
  { value: -100, label: 'Л', hint: 'Весь звук — в левое ухо' },
  { value: 0, label: 'C', hint: 'Как в файле' },
  { value: 100, label: 'П', hint: 'Весь звук — в правое ухо' },
]

/**
 * Громкость, появление и уход звука — числами. На самом клипе их тянут на
 * глаз (шторка и уголки), здесь — ставят точно. Колонка у звукового клипа
 * без этого была совсем пустой.
 */
function SoundCard({ clip, onRemove }: { clip: ComposeClip; onRemove?: () => void }) {
  const updateClip = useCompose((state) => state.updateClip)
  const mark = useCompose((state) => state.mark)
  // Появление и уход вместе — не длиннее клипа: без ухода появление
  // может идти через весь клип, и наоборот.
  const whole = Math.max(0, Math.floor(clip.duration * 100) / 100)
  const put = (patch: Partial<ComposeClip>) => updateClip(clip.id, patch)
  return (
    <Card
      id="sound"
      title="Звук"
      icon={<Volume2 size={13} />}
      actions={
        onRemove && (
          <button
            type="button"
            onClick={onRemove}
            title="Скрыть карточку звука"
            className="rounded p-1 text-ink-faint hover:bg-surface-3 hover:text-danger"
          >
            <X size={13} />
          </button>
        )
      }
    >
      <div className="space-y-2" onMouseDownCapture={() => mark()}>
        <SliderNumber
          label="Громкость"
          unit="дБ"
          value={Math.round(gainToDb(Math.min(clip.volume, 1)) * 10) / 10}
          min={MIN_DB}
          max={0}
          step={0.5}
          reset={0}
          onChange={(db) => put({ volume: Math.min(1, dbToGain(db)) })}
        />
        <SliderNumber
          label="Панорама"
          unit="%"
          value={Math.round((clip.pan ?? 0) * 100)}
          min={-100}
          max={100}
          step={5}
          reset={0}
          marks={PAN_MARKS}
          onChange={(value) => put({ pan: Math.min(1, Math.max(-1, value / 100)) })}
        />
        <SliderNumber
          label="Появление"
          unit="с"
          value={clip.fadeIn}
          min={0}
          max={whole}
          step={0.05}
          reset={0}
          onChange={(fadeIn) => put({ fadeIn: Math.min(whole - clip.fadeOut, Math.max(0, fadeIn)) })}
        />
        <SliderNumber
          label="Уход"
          unit="с"
          value={clip.fadeOut}
          min={0}
          max={whole}
          step={0.05}
          reset={0}
          onChange={(fadeOut) => put({ fadeOut: Math.min(whole - clip.fadeIn, Math.max(0, fadeOut)) })}
        />
      </div>
    </Card>
  )
}

/**
 * Видимость картинки или ролика: непрозрачность (с часиками), появление и
 * уход — числами, как у звука. На самом клипе их тянут за линию уровня и
 * уголки, здесь ставят точно. Стоит первой: это то, что правят чаще всего.
 */
function PictureCard({ clip, onRemove }: { clip: ComposeClip; onRemove?: () => void }) {
  const updateClip = useCompose((state) => state.updateClip)
  const mark = useCompose((state) => state.mark)
  // Появление и уход вместе — не длиннее клипа: без ухода появление
  // может идти через весь клип, и наоборот.
  const whole = Math.max(0, Math.floor(clip.duration * 100) / 100)
  const put = (patch: Partial<ComposeClip>) => updateClip(clip.id, patch)
  return (
    <Card
      id="picture"
      title="Видимость"
      icon={<Blend size={13} />}
      actions={
        onRemove && (
          <button
            type="button"
            onClick={onRemove}
            title="Скрыть карточку видимости и убрать ключи непрозрачности"
            className="rounded p-1 text-ink-faint hover:bg-surface-3 hover:text-danger"
          >
            <X size={13} />
          </button>
        )
      }
    >
      <div className="mb-2">
        <OpacityRow clip={clip} label="Непрозрачность" wide />
      </div>
      <div className="space-y-2" onMouseDownCapture={() => mark()}>
        <SliderNumber
          label="Появление"
          unit="с"
          value={clip.fadeIn}
          min={0}
          max={whole}
          step={0.05}
          reset={0}
          onChange={(fadeIn) => put({ fadeIn: Math.min(whole - clip.fadeOut, Math.max(0, fadeIn)) })}
        />
        <SliderNumber
          label="Уход"
          unit="с"
          value={clip.fadeOut}
          min={0}
          max={whole}
          step={0.05}
          reset={0}
          onChange={(fadeOut) => put({ fadeOut: Math.min(whole - clip.fadeIn, Math.max(0, fadeOut)) })}
        />
      </div>
    </Card>
  )
}

/**
 * Кнопки внизу колонки: добавить эффект, обрезать, маска.
 *
 * Стоят над настройками сборки и нарочно неброские: раньше большая яркая
 * кнопка эффекта наверху колонки забирала на себя всё внимание.
 */
export function ClipAddBar({ clip }: { clip: ComposeClip }) {
  const partnerOf = useCompose((state) => state.partnerOf)
  useCompose((state) => state.tracks)
  const [picking, setPicking] = useState(false)
  const partner = partnerOf(clip.id)
  const visual = clip.kind === 'audio' ? partner : clip
  const sound = clip.kind === 'audio' ? clip : partner
  const parts: { clip: ComposeClip; target: EffectTarget }[] = []
  if (visual && targetOf(visual.kind)) parts.push({ clip: visual, target: 'video' })
  if (sound) parts.push({ clip: sound, target: 'audio' })
  const small =
    'flex h-8 min-w-0 flex-1 items-center justify-center gap-1.5 rounded-lg border border-line-soft px-2 text-[11.5px] transition-colors'
  const idle = 'bg-surface-2 text-ink-dim hover:border-line hover:text-ink'
  const exclude = visual?.kind === 'effect' ? ['stabilize', 'blurfill', 'chromakey'] : []
  const layered = visual && (visual.kind === 'video' || visual.kind === 'image' || visual.kind === 'effect') ? visual : null
  const placedEffectLayer = Boolean(
    visual?.kind === 'effect' && (visual.size < 1 || (visual.sizeY ?? 0) > 0),
  )
  return (
    <div className="flex gap-1.5">
      <button type="button" className={`${small} ${idle}`} onClick={() => setPicking(true)} title="Добавить эффект">
        <Plus size={13} />
        Добавить эффект
      </button>
      <EffectPicker
        open={picking}
        onClose={() => setPicking(false)}
        parts={parts}
        exclude={exclude}
        placedEffectLayer={placedEffectLayer}
        visualClip={layered}
        soundClip={sound}
      />
    </div>
  )
}

/** Свёрнута ли карточка — помним между запусками, по виду карточки. */
function useFolded(id: string, defaultFolded = false): [boolean, (value: boolean) => void] {
  const key = `sgh.card.${id}`
  const [folded, setFolded] = useState(() => {
    try {
      const saved = localStorage.getItem(key)
      if (saved === '1') return true
      if (saved === '0') return false
      return defaultFolded
    } catch {
      return defaultFolded
    }
  })
  return [
    folded,
    (value: boolean) => {
      setFolded(value)
      try {
        localStorage.setItem(key, value ? '1' : '0')
      } catch {
        /* не запомнилось — не беда */
      }
    },
  ]
}

/**
 * Карточка раздела: заголовок со стрелкой сворачивания, справа — действия.
 * Нажатие по карточке выбирает её группу ключей.
 */
function Card({
  id,
  title,
  icon,
  focusGroup,
  actions,
  tone = 'line',
  defaultFolded = false,
  children,
}: {
  id: string
  title: string
  icon?: React.ReactNode
  focusGroup?: string
  actions?: React.ReactNode
  tone?: 'line' | 'warn' | 'accent'
  defaultFolded?: boolean
  children: React.ReactNode
}) {
  const [folded, setFolded] = useFolded(id, defaultFolded)
  const focus = useCompose((state) => state.animFocus)
  // Подсвечена карточка, чьи часики сейчас включены.
  const chosen = focusGroup !== undefined && focus === focusGroup
  const ring = chosen
    ? 'ring-accent/70'
    : tone === 'warn'
      ? 'ring-warn/35'
      : tone === 'accent'
        ? 'ring-accent/35'
        : 'ring-line-soft'
  return (
    <div className={`rounded-xl bg-surface-2 ring-1 ${ring}`}>
      <div className="flex items-center gap-1.5 px-2 py-1.5">
        <button
          type="button"
          onClick={() => setFolded(!folded)}
          title={folded ? 'Развернуть' : 'Свернуть'}
          className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
        >
          <ChevronDown size={13} className={`shrink-0 text-ink-faint transition-transform ${folded ? '-rotate-90' : ''}`} />
          {icon && <span className="shrink-0 text-ink-faint">{icon}</span>}
          <span className="truncate text-[12.5px] font-medium text-ink">{title}</span>
        </button>
        {actions}
      </div>
      {!folded && <div className="space-y-2.5 border-t border-line-soft px-3 py-2.5">{children}</div>}
    </div>
  )
}

/** Отражение, поворот, скорость и «задом наперёд» — видно, что включено, и можно снять. */
function Transforms({ clip }: { clip: ComposeClip }) {
  const state = useCompose()
  const marks: { label: string; icon: React.ReactNode; off: () => void }[] = []
  if (clip.flipH) {
    marks.push({
      label: 'Отражено по горизонтали',
      icon: <FlipHorizontal2 size={12} />,
      off: () => state.flipClips([clip.id], 'h'),
    })
  }
  if (clip.flipV) {
    marks.push({
      label: 'Отражено по вертикали',
      icon: <FlipVertical2 size={12} />,
      off: () => state.flipClips([clip.id], 'v'),
    })
  }
  if (clip.rotate) {
    marks.push({
      label: `Повёрнуто на ${clip.rotate}°`,
      icon: <RotateCw size={12} />,
      off: () => {
        // Доворачиваем до нуля: каждый поворот — на 90°.
        for (let turn = clip.rotate ?? 0; turn % 360; turn += 90) state.rotateClips([clip.id])
      },
    })
  }
  if (Math.abs(speedOf(clip) - 1) > 1e-3) {
    marks.push({
      label: `Скорость ×${Math.round(speedOf(clip) * 100) / 100}`,
      icon: <Gauge size={12} />,
      off: () => state.resetSpeed(clip.id),
    })
  }
  if (clip.reverse) {
    marks.push({
      label: 'Задом наперёд',
      icon: <Undo2 size={12} />,
      off: () => state.reverseClips([clip.id]),
    })
  }
  if (!marks.length) return null
  return (
    <div className="flex flex-wrap gap-1.5">
      {marks.map((mark) => (
        <span
          key={mark.label}
          className="flex items-center gap-1.5 rounded-md bg-surface-2 py-1 pl-2 pr-1 text-[11px] text-ink-dim ring-1 ring-line-soft"
        >
          {mark.icon}
          {mark.label}
          <button
            type="button"
            onClick={mark.off}
            title="Отменить"
            className="rounded p-0.5 text-ink-faint hover:bg-surface-3 hover:text-ink"
          >
            <X size={11} />
          </button>
        </span>
      ))}
    </div>
  )
}

/**
 * Обрезка: сколько отрезано с каждой стороны, кнопка правки в кадре.
 *
 * Обрезка всегда держится на ключах: нажали «Обрезать» — под иглой встал
 * ключ. Один ключ — одна обрезка на весь клип. Поставили иглу в другое место
 * и поправили — там второй ключ, и между ними обрезка плавно меняется: так
 * подстраивают кадр под разные сцены.
 */
function CropCard({ clip }: { clip: ComposeClip }) {
  const playhead = useCompose((state) => state.playhead)
  const cropping = useCompose((state) => state.cropping)
  const setCropping = useCompose((state) => state.setCropping)
  const removeCrop = useCompose((state) => state.removeCrop)
  const applyValues = useCompose((state) => state.applyValues)
  const now = shownAt(clip, playhead)
  const used = isCropped(clip) || cropping === clip.id
  const side = (label: string, field: 'cropLeft' | 'cropTop' | 'cropRight' | 'cropBottom') => (
    <SliderNumber
      label={label}
      value={Math.round((now[field] ?? 0) * 1000) / 10}
      min={0}
      max={95}
      step={0.5}
      unit="%"
      reset={0}
      onChange={(value) => applyValues(clip.id, { [field]: value / 100 })}
    />
  )
  return (
    <Card
      id="crop"
      title="Обрезка"
      icon={<Crop size={13} />}
      focusGroup="crop"
      defaultFolded
      actions={
        used && (
        <>
          <AnimClock clip={clip} group="crop" />
          <button
            type="button"
            onClick={() => {
              if (cropping === clip.id) setCropping(null)
              removeCrop(clip.id)
            }}
            title="Убрать обрезку вместе с её ключами"
            className="rounded p-1 text-ink-faint hover:bg-surface-3 hover:text-danger"
          >
            <X size={13} />
          </button>
        </>
        )
      }
    >
      {used && (
        <>
          {side('Слева', 'cropLeft')}
          {side('Сверху', 'cropTop')}
          {side('Справа', 'cropRight')}
          {side('Снизу', 'cropBottom')}
        </>
      )}
      {/* Обрезать — один раз, дальше рамка обрезки в кадре видна, пока
          горят часики карточки: отдельная кнопка «изменить» только путала. */}
      {!used && (
        <Button tone="subtle" className="w-full" onClick={() => setCropping(clip.id)}>
          <Crop size={14} />
          Обрезать в кадре
        </Button>
      )}
    </Card>
  )
}

/**
 * Маска: форма, что видно, где действуют эффекты, мягкость края.
 *
 * Два переключателя видимости — «внутри» и «снаружи»: включены оба — маска
 * ничего не прячет и нужна только эффектам; один — видна только эта часть.
 * Эффекты клипа можно оставить только внутри маски или только снаружи —
 * так размывают лицо, не заводя второй слой.
 */
export function MaskCard({ clip, mask }: { clip: ComposeClip; mask: ClipMask | null }) {
  const updateClip = useCompose((state) => state.updateClip)
  const mark = useCompose((state) => state.mark)
  const masking = useCompose((state) => state.masking)
  const setMasking = useCompose((state) => state.setMasking)
  const removeMask = useCompose((state) => state.removeMask)
  const put = (patch: Partial<ClipMask>) => {
    if (!mask) return
    mark()
    updateClip(clip.id, { mask: { ...mask, ...patch } })
  }
  const effects = (clip.effects ?? []).some((effect) => effect.on)
  const playhead = useCompose((state) => state.playhead)
  const applyValues = useCompose((state) => state.applyValues)

  if (!mask) {
    // Маски ещё нет — карточка с одной кнопкой: так её место в колонке
    // постоянное, и добавлять её не нужно искать.
    return (
      <Card id="mask" title="Маска" icon={<SquareDashed size={13} />} defaultFolded>
        <Button
          tone="subtle"
          className="w-full"
          onClick={() => {
            mark()
            updateClip(clip.id, { mask: newMask(clip) })
            setMasking(clip.id)
          }}
          title="Овал, прямоугольник или своя форма: показать только часть картинки или применить эффекты только к ней"
        >
          <SquareDashed size={14} />
          Добавить маску
        </Button>
      </Card>
    )
  }

  // Мягкость края — с ключами маски, поэтому показываем ту, что под иглой.
  const shown = shownAt(clip, playhead).mask ?? mask

  const choice = (
    label: string,
    value: string,
    options: { value: string; label: ReactNode; hint: string }[],
    onPick: (value: string) => void,
  ) => (
    <div className="space-y-1">
      <span className="block text-[11.5px] text-ink-dim">{label}</span>
      <div
        className="grid gap-1 rounded-lg bg-surface-3/40 p-0.5"
        style={{ gridTemplateColumns: `repeat(${options.length}, minmax(0, 1fr))` }}
      >
        {options.map((option) => (
          <button
            key={option.value}
            type="button"
            title={option.hint}
            onClick={() => onPick(option.value)}
            className={`flex items-center justify-center rounded-md py-1 text-[11px] transition-colors ${
              value === option.value ? 'bg-surface-3 text-ink shadow-sm' : 'text-ink-faint hover:text-ink-dim'
            }`}
          >
            {option.label}
          </button>
        ))}
      </div>
    </div>
  )

  return (
    <Card
      id="mask"
      title={mask.on ? 'Маска' : 'Маска (выключена)'}
      icon={<SquareDashed size={13} />}
      focusGroup="mask"
      defaultFolded
      actions={
        <>
          <input
            type="checkbox"
            checked={mask.on}
            title={mask.on ? 'Выключить маску — настройки останутся' : 'Включить маску'}
            onChange={(event) => put({ on: event.target.checked })}
            className="h-3.5 w-3.5 cursor-pointer accent-[var(--color-accent)]"
          />
          <AnimClock clip={clip} group="mask" />
          <button
            type="button"
            onClick={() => removeMask(clip.id)}
            title="Убрать маску вместе с её ключами"
            className="rounded p-1 text-ink-faint hover:bg-surface-3 hover:text-danger"
          >
            <X size={13} />
          </button>
        </>
      }
    >
      <div className={`space-y-2.5 ${mask.on ? '' : 'opacity-50'}`}>
        {choice('Форма', mask.shape, [
          {
            value: 'ellipse',
            label: (
              <svg width="18" height="12" viewBox="0 0 18 12" fill="none" aria-label="Овал">
                <ellipse cx="9" cy="6" rx="7" ry="4.5" stroke="currentColor" strokeWidth="1.5" />
              </svg>
            ),
            hint: 'Овал с мягким краем — для лица',
          },
          {
            value: 'rect',
            label: (
              <svg width="16" height="12" viewBox="0 0 16 12" fill="none" aria-label="Прямоугольник">
                <rect x="1.5" y="1.5" width="13" height="9" rx="1" stroke="currentColor" strokeWidth="1.5" />
              </svg>
            ),
            hint: 'Прямоугольник — для номера, надписи, угла кадра',
          },
          {
            value: 'custom',
            label: 'Своя',
            hint: 'Своя форма: ставьте точки прямо на картинке, замкните на первой',
          },
        ], (value) => {
          put({ shape: value as ClipMask['shape'] })
          if (masking !== clip.id) setMasking(clip.id)
        })}
        {choice(
          'Что видно',
          mask.showInside && mask.showOutside ? 'all' : mask.showOutside ? 'outside' : 'inside',
          [
            { value: 'inside', label: 'Внутри', hint: 'Видно только то, что внутри маски' },
            { value: 'outside', label: 'Снаружи', hint: 'Видно всё, кроме того, что внутри маски' },
            { value: 'all', label: 'Всё', hint: 'Видно всё — маска нужна только эффектам (например, размыть лицо)' },
          ],
          (value) => put({ showInside: value !== 'outside', showOutside: value !== 'inside' }),
        )}
        {choice('Эффекты клипа действуют', mask.effectsArea, [
          { value: 'all', label: 'Везде', hint: 'Маска на эффекты не влияет' },
          { value: 'inside', label: 'Внутри', hint: 'Эффекты — только внутри маски: так размывают лицо или номер' },
          { value: 'outside', label: 'Снаружи', hint: 'Эффекты — везде, кроме маски' },
        ], (value) => put({ effectsArea: value as ClipMask['effectsArea'] }))}
        {mask.effectsArea !== 'all' && !effects && (
          <p className="text-[11px] leading-snug text-warn">
            У клипа нет эффектов — добавьте, например, размытие: оно подействует только там, где выбрано.
          </p>
        )}
        <SliderNumber
          stacked
          label="Мягкость края"
          value={Math.round(shown.feather * 100)}
          min={0}
          max={100}
          unit="%"
          reset={0}
          marks={[
            { value: 0, label: 'X', hint: 'резко' },
            { value: 15, label: 'M', hint: 'обычно' },
            { value: 50, label: 'H', hint: 'мягко' },
          ]}
          // Мягкость — часть ключей маски: часики у карточки.
          onChange={(next) => applyValues(clip.id, { 'mask.feather': next / 100 })}
        />
      </div>
    </Card>
  )
}

/**
 * Один эффект в колонке: заголовок с галочкой и крестиком, под ним ползунки.
 * Подсказок при наведении нет: настройки названы понятно, а всплывающие
 * описания мешали, пока подбираешь значение.
 */
function EffectCard({ clipId, effect, ordinal }: { clipId: string; effect: ClipEffect; ordinal?: number }) {
  const updateEffect = useCompose((state) => state.updateEffect)
  const removeEffect = useCompose((state) => state.removeEffect)
  const mark = useCompose((state) => state.mark)
  const kind = effectKind(effect.type)
  const owner = useCompose((state) => state.findClip(clipId)?.clip)
  const playhead = useCompose((state) => state.playhead)
  const applyValues = useCompose((state) => state.applyValues)
  const focus = useCompose((state) => state.animFocus)
  if (!kind) return null
  const folded = Boolean(effect.folded)
  const delogoGroup = effect.type === 'delogo' ? `fx.${effect.id}.area` : null
  const delogoFocused = delogoGroup !== null && focus === delogoGroup
  const setParam = (patch: Record<string, number | string>) =>
    updateEffect(clipId, effect.id, {
      params: effect.type === 'stabilize' ? { ...patch, applied: 0 } : patch,
    })

  return (
    <div className={`rounded-xl bg-surface-2 ring-1 ${delogoFocused ? 'ring-accent/70' : 'ring-line-soft'}`}>
      <div className="flex items-center gap-1.5 px-2 py-1.5">
        <button
          type="button"
          onClick={() => updateEffect(clipId, effect.id, { folded: !folded })}
          title={folded ? 'Развернуть настройки' : 'Свернуть настройки'}
          className="rounded p-0.5 text-ink-faint hover:text-ink-dim"
        >
          <ChevronDown size={13} className={`transition-transform ${folded ? '-rotate-90' : ''}`} />
        </button>
        <input
          type="checkbox"
          checked={effect.on}
          title={effect.on ? 'Выключить эффект — настройки останутся' : 'Включить эффект'}
          onChange={(event) => {
            mark()
            updateEffect(clipId, effect.id, { on: event.target.checked })
          }}
          className="h-3.5 w-3.5 cursor-pointer accent-[var(--color-accent)]"
        />
        <button
          type="button"
          onClick={() => updateEffect(clipId, effect.id, { folded: !folded })}
          className={`min-w-0 flex-1 truncate text-left text-[12.5px] font-medium ${
            effect.on ? 'text-ink' : 'text-ink-faint line-through'
          }`}
        >
          {ordinal ? `${kind.name} #${ordinal}` : kind.name}
        </button>
        {delogoGroup && owner && <AnimClock clip={owner} group={delogoGroup} />}
        <button
          type="button"
          onClick={() => removeEffect(clipId, effect.id)}
          title="Убрать эффект"
          className="rounded p-1 text-ink-faint hover:bg-surface-3 hover:text-danger"
        >
          <X size={13} />
        </button>
      </div>
      {!folded && (
        // Выключенный эффект настраивать можно, но видно, что он не действует.
        <div className={`space-y-2.5 border-t border-line-soft px-3 py-2.5 ${effect.on ? '' : 'opacity-50'}`}>
          {kind.params.map((param) => {
            const value = effect.params[param.key] ?? param.default
            if (param.showIf) {
              const other = kind.params.find((item) => item.key === param.showIf!.key)
              const shown = effect.params[param.showIf.key] ?? other?.default
              if (String(shown) !== param.showIf.value) return null
            }
            if (param.kind === 'file') {
              const path = String(value || '')
              return (
                <div key={param.key} className="flex items-center gap-2" title={param.hint}>
                  <span className="shrink-0 text-[11.5px] text-ink-dim">{param.label}</span>
                  <span
                    className={`min-w-0 flex-1 truncate text-right font-mono text-[11px] ${path ? 'text-ink' : 'text-ink-faint'}`}
                    title={path || undefined}
                  >
                    {path ? path.split(/[\\/]/).pop() : 'не выбран'}
                  </span>
                  <Button
                    className="shrink-0 px-2 py-1 text-[11px]"
                    onClick={async () => {
                      const folder = path ? path.replace(/[\\/][^\\/]*$/, '') : null
                      const picked = await api.pickFile(folder, param.fileTypes)
                      if (picked.path) {
                        mark()
                        updateEffect(clipId, effect.id, { params: { [param.key]: picked.path } })
                      }
                    }}
                  >
                    Выбрать…
                  </Button>
                </div>
              )
            }
            if (param.kind === 'choice') {
              if (effect.type === 'lut' && param.key === 'look') {
                const options = param.options ?? []
                const isCustom = String(value) === 'file'
                const currentOption = options.find((o) => o.value === String(value))
                return (
                  <div key={param.key} className="space-y-1">
                    <span className="block text-[11.5px] text-ink-dim">{param.label}</span>
                    <div className="flex items-center gap-1.5">
                      <Dropdown
                        value={String(value)}
                        title="Выбрать готовый LUT"
                        options={options}
                        onChange={(next) => {
                          mark()
                          setParam({ [param.key]: next })
                        }}
                        className="field flex min-w-0 flex-1 items-center justify-between gap-2 text-left text-[12px]"
                      >
                        <span className="truncate">{currentOption ? currentOption.label : 'Свой'}</span>
                        <ChevronDown size={13} className="shrink-0 text-ink-faint" />
                      </Dropdown>
                      <button
                        type="button"
                        title="Свой файл .cube"
                        onClick={async () => {
                          mark()
                          updateEffect(clipId, effect.id, { params: { look: 'file' } })
                          if (!effect.params.file) {
                            const picked = await api.pickFile(null, ['LUT (*.cube)'])
                            if (picked.path) {
                              updateEffect(clipId, effect.id, { params: { look: 'file', file: picked.path } })
                            }
                          }
                        }}
                        className={`shrink-0 rounded-lg border px-2.5 py-1.5 text-[11.5px] transition-colors ${
                          isCustom
                            ? 'border-accent/60 bg-accent/15 text-accent-soft'
                            : 'border-line-soft bg-surface-2 text-ink-dim hover:border-line hover:text-ink'
                        }`}
                      >
                        Свой
                      </button>
                    </div>
                  </div>
                )
              }
              const cols = Math.min(3, Math.max(1, (param.options ?? []).length))
              return (
                <div key={param.key} className="space-y-1">
                  <span className="block text-[11.5px] text-ink-dim">{param.label}</span>
                  <div
                    className="grid gap-1 rounded-lg bg-surface-3/40 p-0.5"
                    style={{ gridTemplateColumns: `repeat(${cols}, minmax(0, 1fr))` }}
                  >
                    {(param.options ?? []).map((option) => (
                      <button
                        key={option.value}
                        type="button"
                        title={option.hint}
                        onClick={() => {
                          mark()
                          if (effect.type === 'delogo' && param.key === 'shape' && option.value === 'polygon') {
                            const liveEffect =
                              (owner ? shownAt(owner, playhead).effects?.find((item) => item.id === effect.id) : null) ??
                              effect
                            const hasPts = String(liveEffect.params.points ?? '').trim() !== ''
                            let stale = false
                            if (hasPts) {
                              const pts = parseDelogoPoints(liveEffect)
                              const minX = Math.min(...pts.map((p) => p[0])) * 100
                              const maxX = Math.max(...pts.map((p) => p[0])) * 100
                              const minY = Math.min(...pts.map((p) => p[1])) * 100
                              const maxY = Math.max(...pts.map((p) => p[1])) * 100
                              const pl = Number(liveEffect.params.left ?? 75)
                              const pt = Number(liveEffect.params.top ?? 5)
                              const pw = Number(liveEffect.params.width ?? 20)
                              const ph = Number(liveEffect.params.height ?? 12)
                              if (
                                Math.abs(minX - pl) > 0.5 ||
                                Math.abs(minY - pt) > 0.5 ||
                                Math.abs(maxX - minX - pw) > 0.5 ||
                                Math.abs(maxY - minY - ph) > 0.5
                              ) {
                                stale = true
                              }
                            }
                            const rectFields = [
                              `fx.${effect.id}.left`,
                              `fx.${effect.id}.top`,
                              `fx.${effect.id}.width`,
                              `fx.${effect.id}.height`,
                            ]
                            const ptsField = `fx.${effect.id}.points`
                            const rectTimes = owner
                              ? keyTimes(owner, { id: `fx.${effect.id}.area`, label: '', fields: rectFields })
                              : []
                            const hasPointsAnim = (owner?.anim?.[ptsField]?.length ?? 0) > 0
                            if (owner && rectTimes.length > 0 && !hasPointsAnim) {
                              const polyKeys: AnimKey[] = rectTimes.map((t) => {
                                const l = Math.min(1, Math.max(0, valueAt(owner, `fx.${effect.id}.left`, t) / 100))
                                const top = Math.min(1, Math.max(0, valueAt(owner, `fx.${effect.id}.top`, t) / 100))
                                const w = Math.max(0.01, Math.min(1 - l, valueAt(owner, `fx.${effect.id}.width`, t) / 100))
                                const h = Math.max(0.01, Math.min(1 - top, valueAt(owner, `fx.${effect.id}.height`, t) / 100))
                                const leftKey = (owner.anim?.[`fx.${effect.id}.left`] ?? []).find((k) => Math.abs(k.t - t) < 0.004)
                                return {
                                  t,
                                  v: 0,
                                  p: [
                                    [l, top],
                                    [l + w, top],
                                    [l + w, top + h],
                                    [l, top + h],
                                  ],
                                  ...(leftKey?.e ? { e: leftKey.e } : {}),
                                }
                              })
                              const initPts = serializeDelogoPoints(
                                parseDelogoPoints({ params: { ...liveEffect.params, points: '' } }),
                              )
                              useCompose.getState().updateClip(clipId, {
                                effects: (owner.effects ?? []).map((item) =>
                                  item.id === effect.id
                                    ? { ...item, params: { ...item.params, shape: 'polygon', points: initPts } }
                                    : item,
                                ),
                                anim: { ...(owner.anim ?? {}), [ptsField]: polyKeys },
                              })
                              return
                            }
                            if (!hasPts || stale) {
                              const initPts = serializeDelogoPoints(
                                parseDelogoPoints({ params: { ...liveEffect.params, points: '' } }),
                              )
                              updateEffect(clipId, effect.id, { params: { shape: 'polygon', points: initPts } })
                              return
                            }
                          }
                          setParam({ [param.key]: option.value })
                        }}
                        className={`rounded-md py-1 text-[11px] transition-colors ${
                          String(value) === option.value
                            ? 'bg-surface-3 text-ink shadow-sm'
                            : 'text-ink-faint hover:text-ink-dim'
                        }`}
                      >
                        {option.label}
                      </button>
                    ))}
                  </div>
                </div>
              )
            }
            if (param.kind === 'check') {
              return (
                <label
                  key={param.key}
                  className="flex cursor-pointer items-center gap-2 text-[11.5px] text-ink-dim"
                >
                  <input
                    type="checkbox"
                    checked={Number(value) >= 0.5}
                    onChange={(event) =>
                      setParam({ [param.key]: event.target.checked ? 1 : 0 })
                    }
                    className="h-3.5 w-3.5 accent-[var(--color-accent)]"
                  />
                  {param.label}
                </label>
              )
            }
            if (param.kind === 'color') {
              return (
                <div key={param.key} className="flex items-center gap-2">
                  <span className="flex-1 text-[11.5px] text-ink-dim">{param.label}</span>
                  <span className="font-mono text-[11px] uppercase text-ink-faint">{String(value)}</span>
                  <ColorSquare
                    value={String(value)}
                    title={param.label}
                    onChange={(next) => setParam({ [param.key]: next })}
                  />
                </div>
              )
            }
            if (param.animatable && owner) {
              // Настройка, которая меняется по ключам: значение — то, что
              // под иглой, правка ложится в ключ, рядом часики.
              const field = `fx.${effect.id}.${param.key}`
              return (
                <div key={param.key}>
                  <SliderNumber
                    stacked
                    label={param.label}
                    value={valueAt(owner, field, playhead - owner.start)}
                    min={param.min ?? 0}
                    max={param.max ?? 100}
                    step={param.step}
                    unit={param.unit ?? ''}
                    reset={Number(param.default)}
                    marks={param.marks}
                    aside={<AnimClock clip={owner} group={field} />}
                    onChange={(next) => applyValues(clipId, { [field]: next })}
                  />
                </div>
              )
            }
            if (effect.type === 'delogo' && owner) {
              // Положение и размер ретуши тоже меняются по ключам (часики в заголовке карточки).
              const field = `fx.${effect.id}.${param.key}`
              return (
                <div key={param.key}>
                  <SliderNumber
                    stacked
                    label={param.label}
                    value={valueAt(owner, field, playhead - owner.start)}
                    min={param.min ?? 0}
                    max={param.max ?? 100}
                    step={param.step}
                    unit={param.unit ?? ''}
                    reset={Number(param.default)}
                    marks={param.marks}
                    onChange={(next) => applyValues(clipId, { [field]: next })}
                  />
                </div>
              )
            }
            return (
              <div key={param.key}>
              <SliderNumber
                stacked
                label={param.label}
                value={Number(value)}
                min={param.min ?? 0}
                max={param.max ?? 100}
                step={param.step}
                unit={param.unit ?? ''}
                reset={Number(param.default)}
                marks={param.marks}
                onChange={(next) => setParam({ [param.key]: next })}
              />
              </div>
            )
          })}
          {effect.type === 'stabilize' && <StabilizeApply clipId={clipId} effect={effect} />}
        </div>
      )}
    </div>
  )
}

type StabilizeUiStatus = {
  state: 'idle' | 'working' | 'ready' | 'error' | 'missing'
  progress?: number
  error?: string
}

/**
 * Явная кнопка применения стабилизатора: пока пользователь крутит ползунки,
 * тяжёлый двухпроходный просчёт не запускается. После нажатия прогресс
 * показывается прямо на самой кнопке (ничего не отправляется в общую очередь).
 */
function StabilizeApply({ clipId, effect }: { clipId: string; effect: ClipEffect }) {
  const clip = useCompose((state) => state.findClip(clipId)?.clip)
  const updateEffect = useCompose((state) => state.updateEffect)
  const mark = useCompose((state) => state.mark)
  const bumpRefresh = useCompose((state) => state.bumpRefresh)
  const source = clip?.source ?? ''
  const applied = Number(effect.params.applied ?? 0) >= 0.5
  const rawParams = Object.fromEntries(
    Object.entries(effect.params).filter(([key]) => key !== 'applied'),
  )
  const settings = JSON.stringify(rawParams)
  const active =
    Number(effect.params.shakiness ?? 0) > 0 ||
    Number(effect.params.smoothing ?? 0) > 0 ||
    Number(effect.params.tripod ?? 0) >= 0.5

  const [status, setStatus] = useState<StabilizeUiStatus>({ state: 'idle' })

  useEffect(() => {
    if (!source || !active || !applied) {
      setStatus({ state: 'idle' })
      return
    }
    let alive = true
    let timer: ReturnType<typeof setTimeout> | null = null
    let wasWorking = false

    const poll = async () => {
      try {
        const next = await api.stabilizeStatus(source, JSON.parse(settings), false)
        if (!alive) return
        setStatus(next)
        if (next.state === 'working') {
          wasWorking = true
          timer = setTimeout(poll, 800)
        } else if (next.state === 'ready' && wasWorking) {
          bumpRefresh()
        }
      } catch (err) {
        if (!alive) return
        setStatus({ state: 'error', error: err instanceof Error ? err.message : 'Ошибка проверки' })
      }
    }

    void poll()
    return () => {
      alive = false
      if (timer) clearTimeout(timer)
    }
  }, [source, settings, active, applied, bumpRefresh])

  const apply = async () => {
    if (!source || !active || !effect.on || status.state === 'working') return
    setStatus({ state: 'working', progress: 0 })
    try {
      const next = await api.stabilizeStatus(source, JSON.parse(settings), true)
      if (next.state === 'ready' || next.state === 'working') {
        mark()
        updateEffect(clipId, effect.id, { params: { applied: 1 } })
      }
      setStatus(next)
      if (next.state === 'ready') {
        bumpRefresh()
      }
    } catch (err) {
      setStatus({ state: 'error', error: err instanceof Error ? err.message : 'Ошибка стабилизации' })
    }
  }

  if (status.state === 'working') {
    return (
      <Button disabled className="h-8 w-full text-[12px]">
        Применение… {Math.round((status.progress ?? 0) * 100)}%
      </Button>
    )
  }
  if (applied && status.state === 'ready') {
    return (
      <Button disabled className="h-8 w-full text-[12px]">
        Применено
      </Button>
    )
  }
  if (status.state === 'error') {
    return (
      <Button
        tone="primary"
        disabled={!active || !effect.on || !source}
        title={status.error}
        onClick={() => void apply()}
        className="h-8 w-full text-[12px]"
      >
        Применить эффект (повторить)
      </Button>
    )
  }
  return (
    <Button
      tone="primary"
      disabled={!active || !effect.on || !source}
      onClick={() => void apply()}
      className="h-8 w-full text-[12px]"
    >
      Применить эффект
    </Button>
  )
}

/**
 * Окно выбора эффекта — посреди экрана.
 *
 * Эффекты разложены по тому, к чему применяются. Уже добавленные к этому
 * клипу помечены и не добавляются второй раз: два одинаковых эффекта подряд
 * — это просто один посильнее.
 */
const SINGLETON_EFFECTS = new Set(['stabilize', 'blurfill'])

/**
 * Окно выбора эффекта — посреди экрана.
 *
 * Эффекты разложены по тому, к чему применяются. Большинство эффектов
 * можно добавлять несколько раз (например, разные области ретуши или
 * размытия с отдельными ключами).
 */
export function EffectPicker({
  open,
  onClose,
  parts,
  exclude = [],
  placedEffectLayer = false,
  visualClip = null,
  soundClip = null,
}: {
  open: boolean
  onClose: () => void
  /** Кому добавляем: клипу или дорожке — у обоих есть свой список эффектов. */
  parts: { clip: Pick<ComposeClip, 'id' | 'effects'>; target: EffectTarget }[]
  /** Эффекты, которых здесь не предлагать. */
  exclude?: string[]
  /** Корректирующий клип со своим размером: ретушь сразу закрывает всю его область без второй рамки. */
  placedEffectLayer?: boolean
  visualClip?: ComposeClip | null
  soundClip?: ComposeClip | null
}) {
  const addEffect = useCompose((state) => state.addEffect)
  const updateClip = useCompose((state) => state.updateClip)
  const mark = useCompose((state) => state.mark)
  const groups: { title: string; target: EffectTarget }[] = [
    { title: 'Картинка', target: 'video' },
    { title: 'Звук', target: 'audio' },
  ]
  const pictureShown = Boolean(
    visualClip && (visualClip.panels?.includes('picture') || (visualClip.anim?.opacity?.length ?? 0) > 0),
  )
  const placeShown = Boolean(
    visualClip &&
      (visualClip.panels?.includes('place') ||
        ['x', 'y', 'size', 'sizeY'].some((k) => (visualClip.anim?.[k]?.length ?? 0) > 0)),
  )
  const soundShown = Boolean(
    soundClip && (soundClip.panels?.includes('sound') || Math.abs(soundClip.pan ?? 0) > 1e-4),
  )
  const openPanel = (targetClip: ComposeClip, key: 'picture' | 'place' | 'sound') => {
    mark()
    const current = targetClip.panels ?? []
    if (!current.includes(key)) updateClip(targetClip.id, { panels: [...current, key] })
    onClose()
  }
  return (
    <Modal open={open} onClose={onClose} title="Добавить эффект" wide>
      <div className="space-y-4">
        {groups.map((group) => {
          const part = parts.find((item) => item.target === group.target)
          if (!part) return null
          const counts = new Map<string, number>()
          for (const item of part.clip.effects ?? []) {
            counts.set(item.type, (counts.get(item.type) ?? 0) + 1)
          }
          return (
            <div key={group.target} className="space-y-2">
              <h4 className="text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-faint">
                {group.title}
              </h4>
              <div className="grid grid-cols-3 gap-2">
                {EFFECTS.filter((effect) => effect.target === group.target && !exclude.includes(effect.type)).map((effect) => {
                  const count = counts.get(effect.type) ?? 0
                  const blocked = SINGLETON_EFFECTS.has(effect.type) && count > 0
                  return (
                    <button
                      key={effect.type}
                      type="button"
                      disabled={blocked}
                      onClick={() => {
                        let defaults =
                          effect.type === 'delogo' && placedEffectLayer
                            ? { left: 0, top: 0, width: 100, height: 100, show: 0, shape: 'rect' }
                            : effectParams(effect.type)
                        if (effect.type === 'delogo' && !placedEffectLayer && count > 0) {
                          const shift = (count % 5) * 6
                          defaults = {
                            ...defaults,
                            left: Math.max(4, Math.min(76, 75 - shift)),
                            top: Math.max(4, Math.min(82, 5 + shift)),
                          }
                        }
                        addEffect(part.clip.id, effect.type, defaults)
                        onClose()
                      }}
                      className="rounded-xl border border-line-soft bg-surface-2 px-3 py-2.5 text-left transition-colors enabled:hover:border-line enabled:hover:bg-surface-3 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <span className="flex items-center gap-1.5 text-[13px] font-medium text-ink">
                        <span className="truncate">{effect.name}</span>
                      </span>
                      <span className="mt-0.5 block text-[11px] leading-snug text-ink-faint">
                        {blocked ? 'Уже добавлен' : effect.hint}
                      </span>
                    </button>
                  )
                })}
                {group.target === 'video' && visualClip && (
                  <>
                    <button
                      type="button"
                      disabled={pictureShown}
                      onClick={() => openPanel(visualClip, 'picture')}
                      className="rounded-xl border border-line-soft bg-surface-2 px-3 py-2.5 text-left transition-colors enabled:hover:border-line enabled:hover:bg-surface-3 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <span className="block truncate text-[13px] font-medium text-ink">Видимость</span>
                      <span className="mt-0.5 block text-[11px] leading-snug text-ink-faint">
                        {pictureShown ? 'Уже добавлен' : 'Настройка прозрачности по ключам, появление и уход числами'}
                      </span>
                    </button>
                    <button
                      type="button"
                      disabled={placeShown}
                      onClick={() => openPanel(visualClip, 'place')}
                      className="rounded-xl border border-line-soft bg-surface-2 px-3 py-2.5 text-left transition-colors enabled:hover:border-line enabled:hover:bg-surface-3 disabled:cursor-not-allowed disabled:opacity-40"
                    >
                      <span className="block truncate text-[13px] font-medium text-ink">Место в кадре</span>
                      <span className="mt-0.5 block text-[11px] leading-snug text-ink-faint">
                        {placeShown ? 'Уже добавлен' : 'Координаты и размер клипа с анимацией по ключам'}
                      </span>
                    </button>
                  </>
                )}
                {group.target === 'audio' && soundClip && (
                  <button
                    type="button"
                    disabled={soundShown}
                    onClick={() => openPanel(soundClip, 'sound')}
                    className="rounded-xl border border-line-soft bg-surface-2 px-3 py-2.5 text-left transition-colors enabled:hover:border-line enabled:hover:bg-surface-3 disabled:cursor-not-allowed disabled:opacity-40"
                  >
                    <span className="block truncate text-[13px] font-medium text-ink">Звук</span>
                    <span className="mt-0.5 block text-[11px] leading-snug text-ink-faint">
                      {soundShown ? 'Уже добавлен' : 'Точная громкость, панорама, появление и уход числами'}
                    </span>
                  </button>
                )}
              </div>
            </div>
          )
        })}
      </div>
    </Modal>
  )
}
