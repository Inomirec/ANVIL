/**
 * Клип на дорожке монтажа: кадры, волна, затухания, линия уровня.
 */
import { memo, useEffect, useState } from 'react'
import { createPortal } from 'react-dom'
import { Link2, Music2, Type, VolumeX } from 'lucide-react'
import { api } from '../lib/api'
import { plural, timecode } from '../lib/format'
import { loadPrefs, onPrefs } from '../lib/prefs'
import { useFrames } from '../lib/scenes'
import { groupOf, hasKeys, KEY_NEAR, keyPlayhead, keyTimes, valueAt } from '../composeAnim'
import { SceneStrip } from './SceneStrip'
import {
  type ComposeClip,
  isCropped,
  scaledWaveHeight,
  speedOf,
  useCompose,
  volumeLabel,
  volumeShare,
} from '../composeStore'
import { fadeClip } from '../lib/fades'
import { FADE_CORNER, GRIP_PIXELS, TRACK_HEIGHT } from './ComposeTimelineShared'
import { KeyMenu } from './ComposeTimelineMenus'

export interface WaveData {
  peaks: number[]
  left?: number[]
  right?: number[]
}

export const waveCache = new Map<string, WaveData | null>()

/** Сбрасывает кэш звуковой волны для заменённого файла. */
export function invalidateWave(path: string) {
  waveCache.delete(path)
  waveCache.delete(`${path}#st`)
}

function useStereoWavePref(): boolean {
  const [stereo, setStereo] = useState(() => loadPrefs().stereoWaveform === true)
  useEffect(() => onPrefs(() => setStereo(loadPrefs().stereoWaveform === true)), [])
  return stereo
}

/**
 * Точек волны просим по длине файла, а не поровну на все.
 *
 * Одно и то же число точек на тридцатисекундный ролик и на десятиминутную
 * запись даёт совсем разную подробность: у длинного файла волна вырождается в
 * несколько ступенек. Считаем примерно по сорок точек на секунду.
 */
export function wavePoints(seconds: number): number {
  return Math.min(12000, Math.max(900, Math.round((seconds || 30) * 40)))
}

export function useWave(path: string, enabled: boolean, seconds: number, stereo = false): WaveData | null {
  const key = stereo ? `${path}#st` : path
  const [wave, setWave] = useState<WaveData | null>(() => waveCache.get(key) ?? null)
  useEffect(() => {
    if (!enabled) {
      setWave(waveCache.get(key) ?? null)
      return
    }
    if (waveCache.has(key)) {
      setWave(waveCache.get(key) ?? null)
      return
    }
    let alive = true
    // Пики как есть, без подгонки под файл: высоту задаёт общая шкала в
    // децибелах (`waveHeight`). При включённой настройке просим 2 канала.
    api
      .waveform(path, wavePoints(seconds), true, stereo)
      .then((data) => {
        const entry: WaveData | null = data.peaks
          ? { peaks: data.peaks, left: data.left, right: data.right }
          : null
        waveCache.set(key, entry)
        if (alive) setWave(entry)
      })
      .catch(() => waveCache.set(key, null))
    return () => {
      alive = false
    }
  }, [path, key, enabled, seconds, stereo])
  return wave
}

function slicePeaks(clip: ComposeClip, peaks: number[]): number[] {
  const whole = clip.sourceDuration || clip.duration
  const from = Math.floor((clip.sourceIn / whole) * peaks.length)
  const to = Math.ceil(((clip.sourceIn + clip.duration * speedOf(clip)) / whole) * peaks.length)
  return peaks.slice(Math.max(0, from), Math.max(from + 1, to))
}

/**
 * Звуковая волна внутри клипа — в общей шкале децибел (`scaledWaveHeight`), с
 * громкостью клипа и дорожки: при опускании шторки волна плавно сжимается до
 * самого дна (−∞), а посередине всегда остаётся тонкая базовая линия 1 px.
 * При включённой стерео-волне у стереодорожек рисуются два канала (левый/правый).
 */
export function WaveFill({
  clip,
  wave,
  gain = 1,
  stereo = false,
}: {
  clip: ComposeClip
  wave: WaveData
  gain?: number
  stereo?: boolean
}) {
  const floor = useCompose((state) => state.waveFloor)
  const silent = gain <= 0 || clip.muted
  const axisClass = silent ? 'bg-ok/30' : 'bg-ok/45'
  const fillClass = clip.muted ? 'fill-ok/30' : 'fill-ok/70'

  if (stereo && wave.left?.length && wave.right?.length) {
    const leftSlice = slicePeaks(clip, wave.left)
    const rightSlice = slicePeaks(clip, wave.right)
    if (!leftSlice.length && !rightSlice.length) return null
    const leftH = leftSlice.map((value) => scaledWaveHeight(value, gain, floor))
    const rightH = rightSlice.map((value) => scaledWaveHeight(value, gain, floor))
    return (
      <div className="pointer-events-none absolute inset-0">
        <div className="absolute inset-x-0 top-0 h-1/2">
          <div className={`absolute inset-x-0 top-1/2 h-px ${axisClass}`} />
          <WaveShape heights={leftH} className={fillClass} />
        </div>
        <div className="absolute inset-x-0 top-1/2 h-px bg-black/25" />
        <div className="absolute inset-x-0 bottom-0 h-1/2">
          <div className={`absolute inset-x-0 top-1/2 h-px ${axisClass}`} />
          <WaveShape heights={rightH} className={fillClass} />
        </div>
      </div>
    )
  }

  const slice = slicePeaks(clip, wave.peaks)
  if (!slice.length) return null
  const heights = slice.map((value) => scaledWaveHeight(value, gain, floor))
  return (
    <div className="pointer-events-none absolute inset-0">
      <div className={`absolute inset-x-0 top-1/2 h-px ${axisClass}`} />
      <WaveShape heights={heights} className={fillClass} />
    </div>
  )
}

/** Волна по готовым высотам 0..1 — у клипа и у идущей записи. */
export function WaveShape({ heights, className = 'fill-ok/70' }: { heights: number[]; className?: string }) {
  if (!heights.length) return null
  const step = 100 / Math.max(1, heights.length - 1)
  // Два знака после запятой: у длинного файла точек тысячи, и с полными
  // числами рисунок одного клипа весил сотни тысяч знаков.
  const at = (index: number) => (index * step).toFixed(2)
  const top = heights.map((value, index) => `${at(index)},${(50 - value * 46).toFixed(2)}`).join(' ')
  const bottom = heights
    .map((_, index) => {
      const back = heights.length - 1 - index
      return `${at(back)},${(50 + heights[back] * 46).toFixed(2)}`
    })
    .join(' ')

  return (
    <svg
      className="pointer-events-none absolute inset-0 h-full w-full"
      viewBox="0 0 100 100"
      preserveAspectRatio="none"
    >
      <polygon points={`${top} ${bottom}`} className={className} />
    </svg>
  )
}

/** Прямоугольник клипа: кадры или волна, название, уголки. */
export function ClipBox({
  clip,
  trackLevel = 1,
  scale,
  height,
  active,
  onGrab,
  onMute,
  onLevel,
  onMenu,
  onFadeMenu,
}: {
  clip: ComposeClip
  /** Уровень дорожки: волна звука рисуется с ним. */
  trackLevel?: number
  scale: number
  height: number
  active: boolean
  onGrab: (event: React.MouseEvent, where: 'move' | 'left' | 'right' | 'fadeIn' | 'fadeOut') => void
  onMute: () => void
  onLevel: (top: number, height: number) => void
  onMenu: (event: React.MouseEvent) => void
  /** Правая кнопка на уголке затухания — выбор его формы. */
  onFadeMenu: (event: React.MouseEvent, side: 'in' | 'out') => void
}) {
  const sound = clip.kind === 'audio'
  const solid = clip.kind === 'color'
  // Файла на месте нет: клип остаётся, но помечен — чтобы было видно, что
  // именно не соберётся, и можно было удалить его или указать новое место.
  const lost = useCompose((state) => state.missing.includes(clip.source))
  // Сжатая дорожка: подписи и уголки в неё не помещаются.
  const short = height < TRACK_HEIGHT
  // У звука линия показывает громкость, у картинки — насколько она видна.
  // С ключами непрозрачность меняется по клипу: линия идёт кривой, а
  // тянется она там, где стоит игла.
  const fading = !sound && (clip.anim?.opacity?.length ?? 0) > 0
  const playhead = useCompose((state) => (fading ? state.playhead : 0))
  const local = Math.min(Math.max(playhead - clip.start, 0), clip.duration)
  const level = sound ? volumeShare(clip.volume) : fading ? valueAt(clip, 'opacity', local) : clip.opacity
  // На сжатой дорожке клип высотой с полтора десятка пикселей, и всё, за
  // что его можно потянуть, лежит друг на друге: целясь в середину, попадаешь
  // то в затухание, то в громкость. Поэтому у сжатого клипа остаётся только
  // самое нужное — подвинуть и растянуть. Само затухание никуда не девается,
  // его по-прежнему видно треугольником: разверните дорожки, чтобы поправить.
  const box = Math.max(clip.duration * scale, 6)
  // Мелкому клипу лента кадров и волна не нужны — там нечего разглядывать,
  // а запрос стоит времени.
  const detailed = box > 40
  // Кадры по сценам: первая плитка каждой сцены — её первый кадр, ровно
  // там, где на клипе склейка.
  // Растянутой дорожке — кадры покрупнее: мелкие на ней мылятся.
  // Как и сколько — по настройке «Кадры на таймлайне», общей с медиатекой.
  const { frames: scenes } = useFrames(clip.source, detailed && clip.kind === 'video', height > 110)
  const stereoWave = useStereoWavePref()
  const wave = useWave(clip.source, detailed && sound, clip.sourceDuration || clip.duration, stereoWave)
  const thumb = `/api/library/thumbnail?path=${encodeURIComponent(clip.source)}`
  // Чьи ключи показывать — группа, выбранная в колонке справа.
  const focus = useCompose((state) => state.animFocus)
  const focusGroup = groupOf(clip, focus)
  const chosenKeys = useCompose((state) => state.selectedKeys)
  const [keyMenu, setKeyMenu] = useState<{ x: number; y: number } | null>(null)

  /**
   * Ромбик ключа: нажатие выбирает его (Shift — добавляет к выбранным) и
   * ставит иглу на ключ; протяжка сдвигает выбранные ключи по времени —
   * по кадрам проекта.
   */
  const grabKey = (event: React.MouseEvent, t: number) => {
    if (event.button !== 0 || !focusGroup) return
    event.stopPropagation()
    event.preventDefault()
    // Фокус мог остаться в поле колонки (место маски, мягкость) — тогда
    // Delete уходил туда, и ключ не удалялся. Ромбик забирает фокус себе.
    ;(document.activeElement as HTMLElement | null)?.blur?.()
    const state = useCompose.getState()
    const current = state.selectedKeys
    const same = current?.clipId === clip.id && current.group === focusGroup.id
    const has = same && current.times.some((time) => Math.abs(time - t) < KEY_NEAR / 2)
    let times = event.shiftKey
      ? has
        ? current!.times.filter((time) => Math.abs(time - t) >= KEY_NEAR / 2)
        : [...(same ? current!.times : []), t]
      : has
        ? current!.times
        : [t]
    state.selectKeys({ clipId: clip.id, group: focusGroup.id, times })
    state.mark()
    const fromX = event.clientX
    const frame = 1 / (state.fps || 30)
    let applied = 0
    const move = (moved: MouseEvent) => {
      const now = useCompose.getState()
      const wanted = Math.round((moved.clientX - fromX) / now.scale / frame) * frame
      const step = wanted - applied
      if (Math.abs(step) < frame / 2) return
      // У края клипа ключи упираются: сдвиг бывает меньше просимого.
      const shifted = now.moveKeys(clip.id, focusGroup.id, times, step)
      if (!shifted) return
      times = times.map((time) => time + shifted)
      applied += shifted
      now.selectKeys({ clipId: clip.id, group: focusGroup.id, times })
    }
    const up = () => {
      window.removeEventListener('mousemove', move)
      window.removeEventListener('mouseup', up)
      // Не сдвинули — это было нажатие: игла встаёт на ключ.
      if (!applied && !event.shiftKey) useCompose.getState().setPlayhead(keyPlayhead(clip, t), true)
    }
    window.addEventListener('mousemove', move)
    window.addEventListener('mouseup', up)
  }

  const grip = Math.min(GRIP_PIXELS, Math.floor(box / 4))
  const fadeInWidth = (clip.fadeIn / clip.duration) * box
  const fadeOutWidth = (clip.fadeOut / clip.duration) * box
  // В сжатом режиме уголки затухания компактнее, чтобы оставлять место для
  // перетаскивания клипа и его краёв, но всё равно легко ловиться мышью.
  const corner = short ? Math.min(10, Math.floor(box / 3)) : FADE_CORNER
  const fadeInHit = clip.fadeIn > 0 ? corner : Math.min(short ? 8 : 12, corner)
  const fadeOutHit = clip.fadeOut > 0 ? corner : Math.min(short ? 8 : 12, corner)
  // Уголок затухания стоит там, где затухание кончается, и едет за ним, как
  // в монтажных программах. У края клипа — пока затухания нет.
  const inAt = Math.min(Math.max(fadeInWidth - fadeInHit / 2, 0), Math.max(box - fadeInHit, 0))
  const outAt = Math.min(Math.max(fadeOutWidth - fadeOutHit / 2, 0), Math.max(box - fadeOutHit, 0))
  const leftTrimTop = fadeInHit > 0 && inAt < grip ? fadeInHit : 0
  const rightTrimTop = fadeOutHit > 0 && outAt < grip ? fadeOutHit : 0

  return (
    <div
      // Углы у клипа прямые: скруглённые съедают края, и при плотной
      // раскладке — особенно на сжатых дорожках — непонятно, где кончается
      // один клип и начинается соседний.
      // Клип — во всю высоту дорожки, без полей сверху и снизу: поля съедали
      // место, а на сжатых дорожках клипы от них сплющивались вдвое.
      // Выделенный клип поднимаем выше соседей (z-[4] против z-[1]), чтобы
      // при переходе внахлёст правый клип не перекрывал правую границу левого.
      className={`group absolute top-0 overflow-hidden border ${
        active ? 'z-[4] border-accent ring-1 ring-inset ring-accent/50' : 'z-[1] border-line-soft'
      }`}
      style={{ left: clip.start * scale, width: box, height: height - 1 }}
      onContextMenu={onMenu}
      onMouseDown={(event) => {
        if (event.button !== 0) return
        const area = event.currentTarget.getBoundingClientRect()
        const fromLeft = event.clientX - area.left
        const fromRight = area.right - event.clientX
        const fromTop = event.clientY - area.top
        // Сначала полосы краёв по всей рабочей высоте (ниже уголка, если он у самого края).
        if (fromLeft <= grip && fromTop >= leftTrimTop) return onGrab(event, 'left')
        if (fromRight <= grip && fromTop >= rightTrimTop) return onGrab(event, 'right')
        // Верхние углы отданы затуханию.
        if (fadeInHit > 0 && fromTop <= fadeInHit && fromLeft >= inAt && fromLeft <= inAt + fadeInHit) {
          return onGrab(event, 'fadeIn')
        }
        if (fadeOutHit > 0 && fromTop <= fadeOutHit && fromRight >= outAt && fromRight <= outAt + fadeOutHit) {
          return onGrab(event, 'fadeOut')
        }
        onGrab(event, 'move')
      }}
    >
      {solid ? (
        // У заливки нет ни кадров, ни файла — показываем её собственный цвет,
        // без затемнения сверху: по цвету её и находят среди других.
        <div className="absolute inset-0" style={{ background: clip.color }} />
      ) : clip.kind === 'text' ? (
        // Надпись — свой цвет, которого нет ни у дорожек, ни у заливки: иначе
        // тёмная надпись и тёмная заливка сливались, и было не понять, где что.
        <div className="absolute inset-0 bg-[#6b3fd1]/70" />
      ) : clip.kind === 'effect' ? (
        // Корректирующий клип: жёлто-оливковая основа с чёрной диагональной штриховкой
        // и яркой жёлтой окантовкой, чтобы сразу выделялся поверх видео.
        <div
          className="absolute inset-0"
          style={{
            backgroundColor: '#9b8d0e',
            backgroundImage:
              'repeating-linear-gradient(-45deg, rgba(0, 0, 0, 0.55) 0 1px, transparent 1px 7px)',
            boxShadow: 'inset 2px 0 0 #d9f218, inset 0 -2px 0 #d9f218',
          }}
        />
      ) : sound ? (
        <>
          <div className="absolute inset-0 bg-ok/12" />
          {wave && <WaveFill clip={clip} wave={wave} gain={clip.volume * trackLevel} stereo={stereoWave} />}
        </>
      ) : scenes ? (
        <SceneStrip
          info={scenes}
          from={clip.sourceIn}
          to={clip.sourceIn + clip.duration * speedOf(clip)}
          reverse={Boolean(clip.reverse)}
          width={box}
          height={height - 3}
        />
      ) : (
        <div
          className="absolute inset-0 bg-cover bg-center opacity-45"
          style={{ backgroundImage: `url(${thumb})` }}
        />
      )}
      {/* Затемнение только под подписью сверху: сплошное поверх всего клипа
          глушило кадры, и склейки было не разглядеть. */}
      {!solid && clip.kind !== 'text' && (
        <div className="pointer-events-none absolute inset-x-0 top-0 h-[22px] bg-gradient-to-b from-black/70 to-transparent" />
      )}
      {/* Ключи — ромбиками внизу клипа, и только той группы, что выбрана в
          колонке справа (обрезка, положение, маска…): ключи всех групп разом
          сливались бы в кашу. Нажатие ставит иглу на ключ. */}
      {active && focusGroup &&
        keyTimes(clip, focusGroup)
          .filter((t) => t >= -1e-3 && t <= clip.duration + 1e-3)
          .map((t) => {
            const chosen =
              chosenKeys?.clipId === clip.id &&
              chosenKeys.group === focusGroup.id &&
              chosenKeys.times.some((time) => Math.abs(time - t) < KEY_NEAR / 2)
            return (
              <button
                key={t}
                type="button"
                data-key-diamond="1"
                title={`${focusGroup.label}: ключ на ${t.toFixed(2)} с. Нажатие — выбрать и поставить иглу, Shift — добавить к выбранным, протяжка — сдвинуть. Delete — удалить, Ctrl+C / Ctrl+V — скопировать и вставить от иглы`}
                onMouseDown={(event) => grabKey(event, t)}
                onContextMenu={(event) => {
                  event.preventDefault()
                  event.stopPropagation()
                  // Нажали по невыбранному — меню про него одного.
                  if (!chosen) {
                    useCompose.getState().selectKeys({ clipId: clip.id, group: focusGroup.id, times: [t] })
                  }
                  setKeyMenu({ x: event.clientX, y: event.clientY })
                }}
                className="group/key absolute bottom-0 z-[15] flex h-4 w-4 -translate-x-1/2 cursor-pointer items-end justify-center pb-0.5"
                style={{ left: Math.min(Math.max(t * scale, 6), box - 6) }}
              >
                <span
                  className={`pointer-events-none block h-2.5 w-2.5 rotate-45 border group-hover/key:bg-white ${
                    chosen ? 'border-accent bg-white ring-2 ring-accent/60' : 'border-base bg-accent-soft'
                  }`}
                />
              </button>
            )
          })}
      {keyMenu && createPortal(<KeyMenu at={keyMenu} onClose={() => setKeyMenu(null)} />, document.body)}
      {/* Ключи за краем клипа — после обрезки или разреза они остаются на
          своих кадрах ролика. Сами не видны, поэтому у края — бледная
          пометка: иначе непонятно, откуда движение до первого ромбика. */}
      {active &&
        focusGroup &&
        (['left', 'right'] as const).map((side) => {
          const count = keyTimes(clip, focusGroup).filter((t) =>
            side === 'left' ? t < -1e-3 : t > clip.duration + 1e-3,
          ).length
          if (!count) return null
          return (
            <span
              key={side}
              title={`${focusGroup.label}: ${count} ${plural(count, ['ключ', 'ключа', 'ключей'])} за ${
                side === 'left' ? 'началом' : 'концом'
              } клипа — остались на своих кадрах после обрезки. Растяните клип в эту сторону, чтобы их увидеть и поправить`}
              className={`absolute bottom-0 z-10 px-0.5 font-mono text-[10px] leading-[14px] text-accent-soft/70 ${
                side === 'left' ? 'left-0' : 'right-0'
              }`}
            >
              {side === 'left' ? '◂◆' : '◆▸'}
            </span>
          )
        })}
      {lost && (
        <div
          className="absolute inset-0 bg-[repeating-linear-gradient(135deg,rgba(239,68,68,0.35)_0_6px,transparent_6px_12px)]"
          title={`Файл не найден: ${clip.source}`}
        />
      )}

      {/* Затухания: затемнение над кривой, как в монтажках. Кривая — его
          форма (правая кнопка на уголке). */}
      {clip.fadeIn > 0 && (
        <div
          className="pointer-events-none absolute inset-y-0 left-0 bg-black/80"
          style={{ width: fadeInWidth, clipPath: fadeClip(clip.fadeInCurve, 'in', sound) }}
        />
      )}
      {clip.fadeOut > 0 && (
        <div
          className="pointer-events-none absolute inset-y-0 right-0 bg-black/80"
          style={{ width: fadeOutWidth, clipPath: fadeClip(clip.fadeOutCurve, 'out', sound) }}
        />
      )}

      {/* Линия уровня, как на дорожке в медиатеке: у звука это громкость,
          у картинки — прозрачность. Тянется вверх-вниз. */}
      {/* Шторка приглушена, пока её не трогали: пока громкость обычная, она
          ничего не сообщает, а внимание забирает. Стоит увести её вниз — она
          проступает вместе с подписью. */}
      {fading && (
        <svg
          className="pointer-events-none absolute inset-0 z-10 h-full w-full"
          viewBox={`0 0 ${box} 100`}
          preserveAspectRatio="none"
        >
          <polyline
            fill="none"
            stroke="currentColor"
            strokeWidth={2}
            vectorEffect="non-scaling-stroke"
            className="text-accent-soft"
            points={Array.from({ length: Math.max(2, Math.ceil(box / 4)) + 1 }, (_, index) => {
              const x = Math.min(index * 4, box)
              const value = valueAt(clip, 'opacity', (x / box) * clip.duration)
              return `${x.toFixed(1)},${((1 - value) * 100).toFixed(2)}`
            }).join(' ')}
          />
        </svg>
      )}
      <div
        className="group/level absolute z-10 cursor-ns-resize"
        style={{
          left: grip,
          right: grip,
          top: `${(1 - level) * 100}%`,
          height: short ? 6 : 9,
          marginTop: short ? (level >= 1 ? 0 : -3) : -4,
        }}
        title={
          sound
            ? `Громкость ${volumeLabel(clip.volume)} — тяните вверх или вниз`
            : fading
              ? `Непрозрачность под иглой ${Math.round(level * 100)}% — меняется по ключам. Тяните вверх или вниз: правка ляжет в ключ под иглой`
              : `Непрозрачность ${Math.round(level * 100)}% — тяните вверх или вниз`
        }
        onMouseDown={(event) => {
          if (event.button !== 0) return
          event.stopPropagation()
          const area = event.currentTarget.parentElement!.getBoundingClientRect()
          onLevel(area.top, area.height)
        }}
      >
        <div
          className={`${short ? 'mt-[2px] h-[2px]' : 'mt-[3px] h-[3px]'} w-full transition-opacity ${
            sound ? 'bg-ok/90' : 'bg-accent-soft/90'
          } ${
            fading
              ? 'opacity-0 group-hover/level:opacity-60'
              : level >= 1
              ? 'opacity-20 group-hover/level:opacity-90 group-hover:opacity-60'
              : 'opacity-100'
          }`}
        />
        {/* Насколько убавлено — прямо на линии: иначе «на сколько тише» можно
            только гадать по её высоте. У нетронутой шторки писать нечего. */}
        {box > 54 && level < 1 && (
          <span
            className={`pointer-events-none absolute right-1 -top-[1px] rounded bg-black/55 px-1 font-mono tabular-nums text-white/80 ${
              short ? 'text-[8.5px] leading-[10px]' : 'text-[9px] leading-[11px]'
            }`}
          >
            {sound ? volumeLabel(clip.volume) : `${Math.round(level * 100)}%`}
          </span>
        )}
      </div>

      <div
        className={`relative flex h-full flex-col justify-between ${
          short ? 'px-1.5 py-0.5' : 'p-1.5'
        }`}
      >
        {/* Подпись с тенью: заливка бывает любого цвета, в том числе светлого,
            и без тени белые буквы на ней пропадали. */}
        <span className="flex items-center gap-1 truncate text-[10.5px] font-medium text-ink [text-shadow:0_1px_2px_rgba(0,0,0,0.75)]">
          {clip.kind === 'text' && (
            // Знак надписи: по нему её отличают от заливки и картинок.
            <Type size={11} className="shrink-0 text-white" />
          )}
          {sound && (
            <button
              type="button"
              onMouseDown={(event) => event.stopPropagation()}
              onClick={(event) => {
                event.stopPropagation()
                onMute()
              }}
              title={clip.muted ? 'Включить звук клипа' : 'Заглушить клип'}
              className="shrink-0 text-ok hover:text-ink"
            >
              {clip.muted || clip.volume <= 0 ? <VolumeX size={11} /> : <Music2 size={11} />}
            </button>
          )}
          {clip.groupId && (
            // Знак группы: клип ходит не один. Без него группы работали, но
            // глазами их было не отличить от обычных клипов.
            <Link2 size={11} className="shrink-0 text-accent" />
          )}
          {/* Метка «fx»: у клипа есть включённые эффекты, отражение, поворот
              или он играет задом наперёд — иначе по таймлайну этого не видно. */}
          {((clip.effects ?? []).some((effect) => effect.on) ||
            clip.flipH ||
            clip.flipV ||
            Boolean(clip.rotate) ||
            isCropped(clip) ||
            Boolean(clip.mask?.on) ||
            hasKeys(clip) ||
            clip.reverse) && (
            <span className="shrink-0 rounded bg-accent/30 px-1 font-mono text-[9px] leading-[13px] text-white">
              fx
            </span>
          )}
          {Math.abs(speedOf(clip) - 1) > 1e-3 && (
            // Скорость видно прямо на клипе: растянутый Ctrl клип иначе ничем
            // не отличается от обрезанного.
            <span className="shrink-0 rounded bg-warn/40 px-1 font-mono text-[9px] leading-[13px] text-white">
              ×{Math.round(speedOf(clip) * 100) / 100}
            </span>
          )}
          <span className="truncate">{clip.name}</span>
        </span>
        {!short && (
          <span className="font-mono text-[9.5px] tabular-nums text-ink-faint">
            {timecode(clip.duration, true)}
          </span>
        )}
      </div>

      {/* Невидимые зоны затухания и краёв: работают и в обычном, и в сжатом режиме. */}
      {fadeInHit > 0 && (
        <div
          className="absolute top-0 z-[12] cursor-nwse-resize"
          style={{ left: inAt, width: fadeInHit, height: fadeInHit }}
          title="Потяните вправо — плавное появление. Правая кнопка — его форма"
          onMouseDown={(event) => {
            if (event.button !== 0) return
            event.stopPropagation()
            onGrab(event, 'fadeIn')
          }}
          onContextMenu={(event) => onFadeMenu(event, 'in')}
        />
      )}
      {fadeOutHit > 0 && (
        <div
          className="absolute top-0 z-[12] cursor-nesw-resize"
          style={{ right: outAt, width: fadeOutHit, height: fadeOutHit }}
          title="Потяните влево — плавный уход. Правая кнопка — его форма"
          onMouseDown={(event) => {
            if (event.button !== 0) return
            event.stopPropagation()
            onGrab(event, 'fadeOut')
          }}
          onContextMenu={(event) => onFadeMenu(event, 'out')}
        />
      )}
      {grip > 0 && (
        <>
          <div
            className="absolute bottom-0 left-0 z-[12] cursor-ew-resize"
            style={{ top: leftTrimTop, width: grip }}
            onMouseDown={(event) => {
              if (event.button !== 0) return
              event.stopPropagation()
              onGrab(event, 'left')
            }}
          />
          <div
            className="absolute bottom-0 right-0 z-[12] cursor-ew-resize"
            style={{ top: rightTrimTop, width: grip }}
            onMouseDown={(event) => {
              if (event.button !== 0) return
              event.stopPropagation()
              onGrab(event, 'right')
            }}
          />
        </>
      )}
    </div>
  )
}

export type ClipGrab = 'move' | 'left' | 'right' | 'fadeIn' | 'fadeOut'

/** Что таймлайн делает по нажатиям на клип (см. `clipActions`). */
export interface ClipActions {
  grab: (event: React.MouseEvent, where: ClipGrab, clip: ComposeClip) => void
  mute: (clip: ComposeClip) => void
  level: (clip: ComposeClip, top: number, height: number) => void
  menu: (event: React.MouseEvent, clip: ComposeClip, trackId: string) => void
  fadeMenu: (event: React.MouseEvent, clip: ComposeClip, side: 'in' | 'out') => void
}

/**
 * Клип на дорожке, который перерисовывается только при своих изменениях:
 * сдвинули один клип — остальные сотни не рисуются заново со своими волнами
 * и лентами кадров.
 */
export const ClipSlot = memo(function ClipSlot({
  clip,
  trackId,
  trackLevel,
  scale,
  height,
  active,
  actions,
}: {
  clip: ComposeClip
  trackId: string
  trackLevel?: number
  scale: number
  height: number
  active: boolean
  actions: { readonly current: ClipActions }
}) {
  return (
    <ClipBox
      clip={clip}
      trackLevel={trackLevel}
      scale={scale}
      height={height}
      active={active}
      onGrab={(event, where) => actions.current.grab(event, where, clip)}
      onMute={() => actions.current.mute(clip)}
      onLevel={(top, size) => actions.current.level(clip, top, size)}
      onMenu={(event) => actions.current.menu(event, clip, trackId)}
      onFadeMenu={(event, side) => actions.current.fadeMenu(event, clip, side)}
    />
  )
})
