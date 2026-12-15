/**
 * Общие числа и помощники таймлайна монтажа: их читают и сам таймлайн,
 * и его части (клип, колонка дорожек, меню, линейка).
 */
import { cutTimes, scenesOf } from '../lib/scenes'
import { clipEdges, type ComposeClip, type ComposeTrack, speedOf } from '../composeStore'

/** Радиус прилипания и ширина уголка для растягивания, в пикселях. */
export const SNAP_PIXELS = 10

/** Полоса у края клипа, за которую тянут длину. Шире — мешала двигать сам клип. */
export const GRIP_PIXELS = 9

/**
 * Что копировали последним — ключи или клипы: от этого зависит, что вставит
 * Ctrl+V. Общее на весь таймлайн: копируют и клавишами, и из меню ключа.
 */
export const copied: { kind: 'keys' | 'clips' } = { kind: 'clips' }

/**
 * Уголок затухания. Заметно крупнее края растягивания и живёт только в
 * верхней части клипа: попадать в него мышью с точностью до пикселя не
 * придётся, а тянуть длину можно всей остальной высотой.
 */
export const FADE_CORNER = 18

/** Игла липнет к краям клипов, но слабее, чем клипы друг к другу. */
export const PLAYHEAD_SNAP = 6

/** Сдвиг, после которого нажатие считается протяжкой, а не щелчком. */
export const DRAG_START = 4

/** Ближе этого к краю видимой части таймлайн едет за перетаскиваемым. */
export const FOLLOW_EDGE = 40

/**
 * Кнопки панели таймлайна плавно подстраиваются под ширину: от 28 px на
 * широкой панели (720+) до 20 px на самом минимуме (474 px при узком окне).
 * В панели остаются только основные действия (добавление слоёв убрано в
 * меню «+», время иглы — над заголовками дорожек), поэтому строка всегда
 * остаётся одна с нормальным воздухом между кнопками.
 */
export const TOOL = 'h-7 w-[clamp(20px,calc(4.6px_+_3.25cqw),28px)] shrink-0'

/** Зазор между кнопками: от 1 px на узком минимуме до 3 px на широком экране. */
export const TOOL_GAP = 'gap-[clamp(1px,calc((100cqw_-_474px)/123),3px)]'

export const DIVIDER = 'mx-1 hidden h-4 w-px shrink-0 bg-line-soft @[520px]:block'

/** Быстрее этого (точек за шаг в 16 мс) он не едет. */
export const FOLLOW_MAX = 30

/** Обычная высота дорожек. Одинаковая: при монтаже звук не менее важен картинки. */
export const TRACK_HEIGHT = 74

/** Сжатые дорожки: когда их много, а места мало. Клавиша «Ё». */
export const COMPACT_HEIGHT = 26

/** Пределы своей высоты дорожки: её тянут за верхний или нижний край колонки. */
export const TRACK_MIN = 40

export const TRACK_MAX = 260

/** Высота дорожки: своя, если задана, а в сжатом виде — у всех одна. */
export function heightOf(track: ComposeTrack, compact: boolean): number {
  if (compact) return COMPACT_HEIGHT
  return Math.min(TRACK_MAX, Math.max(TRACK_MIN, track.height ?? TRACK_HEIGHT))
}

/** Номер дорожки по высоте от верха первой дорожки; −1 — выше всех. */
export function rowAtOffset(tracks: ComposeTrack[], compact: boolean, offset: number): number {
  if (offset < 0) return -1
  let top = 0
  for (let index = 0; index < tracks.length; index++) {
    top += heightOf(tracks[index], compact)
    if (offset < top) return index
  }
  return tracks.length
}

/** Ширина колонки с названиями дорожек по умолчанию и её пределы. */
export const HEAD_DEFAULT = 150

export const HEAD_MIN = 24

export const HEAD_MAX = 320

/** С этой ширины в колонке помещается название. */
export const NAME_FROM = 58

/** А с этой — и ползунок уровня. Прятался он раньше, при 118 пикселях: места
 *  под ним оставалось ещё на треть колонки. */
export const LEVEL_FROM = 80

/** В сжатых дорожках ползунок стоит в ряд с названием — ему нужно больше. */
export const LEVEL_NARROW_FROM = 150

/** Полоса пользовательских меток M / R над линейкой времени. */
export const MARKER_LANE_HEIGHT = 22

/** Линейка времени над дорожками. */
export const RULER_HEIGHT = 24

/** Панель кнопок над таймлайном. */
export const TOOLBAR_HEIGHT = 36

/** Пустой запас справа, чтобы было куда тащить клипы. */
export const TAIL_SECONDS = 8


/**
 * К каким клипам относится правка из меню.
 *
 * Если выбрано несколько, правим все — человек обвёл их рамкой именно
 * затем. Если выбран другой клип, правим тот, по которому щёлкнули.
 */
export function pick(state: { selected: string[] }, clipId: string): string[] {
  return state.selected.includes(clipId) ? state.selected : [clipId]
}

/**
 * Зоны, где соседние клипы наложились друг на друга.
 *
 * Каждая такая зона — переход: верхний клип в ней проявляется, нижний уходит.
 * Считается ровно так же, как на сервере при сборке, поэтому нарисованное
 * совпадает с тем, что окажется в файле.
 */
/** Переход под секундой ``at``: какой клип уходит и какой появляется. */
export function crossfadeAt(track: ComposeTrack, at: number): { lower: string; upper: string } | null {
  const clips = [...track.clips].sort((a, b) => a.start - b.start)
  for (let index = 0; index < clips.length - 1; index++) {
    const lower = clips[index]
    const upper = clips[index + 1]
    const end = Math.min(lower.start + lower.duration, upper.start + upper.duration)
    if (end > upper.start && at >= upper.start && at <= end) return { lower: lower.id, upper: upper.id }
  }
  return null
}

export function crossfades(
  track: ComposeTrack,
): { from: number; to: number; lower: ComposeClip; upper: ComposeClip }[] {
  const clips = [...track.clips].sort((a, b) => a.start - b.start)
  const zones: { from: number; to: number; lower: ComposeClip; upper: ComposeClip }[] = []
  for (let index = 0; index < clips.length - 1; index++) {
    const lower = clips[index]
    const upper = clips[index + 1]
    const end = lower.start + lower.duration
    if (end > upper.start) {
      zones.push({ from: upper.start, to: Math.min(end, upper.start + upper.duration), lower, upper })
    }
  }
  return zones
}

/** Какие клипы попали в рамку выделения. */
export function clipsInside(
  tracks: ComposeTrack[],
  from: number,
  to: number,
  top: number,
  bottom: number,
  compact: boolean,
): string[] {
  const caught: string[] = []
  // Дорожки идут от верха полотна — каждая своей высоты.
  let offset = 0
  for (const track of tracks) {
    const height = heightOf(track, compact)
    const crossed = offset < bottom && offset + height > top
    if (crossed) {
      for (const clip of track.clips) {
        if (clip.start < to && clip.start + clip.duration > from) caught.push(clip.id)
      }
    }
    offset += height
  }
  return caught
}

/**
 * Куда шагает Shift со стрелкой: края клипов и склейки внутри роликов, по
 * возрастанию. Склейка файла переводится во время монтажа с учётом обрезки,
 * скорости и «задом наперёд»; известны они, когда лента кадров уже пришла.
 */
export function editPoints(tracks: ComposeTrack[], fps: number): number[] {
  const points = new Set<number>(clipEdges(tracks))
  for (const track of tracks) {
    for (const clip of track.clips) {
      if (clip.kind !== 'video') continue
      const info = scenesOf(clip.source)
      if (!info) continue
      const speed = speedOf(clip)
      const from = clip.sourceIn
      const to = clip.sourceIn + clip.duration * speed
      for (const cut of cutTimes(info)) {
        if (cut <= from || cut >= to) continue
        // Кадр монтажа, с которого в готовом файле уже новая сцена: сборка
        // ставит кадр ролика на ближайший кадр монтажа.
        const at = clip.start + (clip.reverse ? to - cut : cut - from) / speed
        points.add(Math.round(at * fps) / fps)
      }
    }
  }
  return [...points].sort((a, b) => a - b)
}
