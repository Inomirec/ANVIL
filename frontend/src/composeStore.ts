import { create } from 'zustand'
import { api } from './lib/api'
import { useStore } from './store'
import { magnetOn } from './lib/magnet'
import type { FadeCurve } from './lib/fades'
import { restyled, shiftHighlights, styleOf, wordByWord, type TextHighlight } from './lib/highlights'
import { shiftTextSpans, type TextSpan } from './lib/textSpans'
import { delogoPointsParams, effectKind, parseDelogoPoints } from './composeEffects'
import {
  CROP_FIELDS,
  groupOf,
  groupsOf,
  groupValues,
  hasKeys,
  KEY_NEAR,
  MASK_FIELDS,
  rekey,
  shownAt,
  withKey,
  withoutGroup,
  withoutKey,
  withoutPrefix,
  withValues,
  keyTimes,
  POINTS,
  type Anim,
  type AnimKey,
  type AnimValue,
  type Ease,
} from './composeAnim'

export { KEY_NEAR, shownAt } from './composeAnim'

/**
 * Состояние вкладки «Монтаж».
 *
 * Отдельное хранилище, а не часть общего: монтаж ничего не знает про
 * медиатеку и очередь, кроме того, что оттуда приходят файлы. Если вкладка
 * не приживётся, её можно убрать целиком, не трогая остальную программу.
 *
 * Время везде в секундах, положение клипа — от начала таймлайна.
 */

export type ClipKind = 'video' | 'image' | 'audio' | 'color' | 'text' | 'effect'

/**
 * Маска клипа: где он виден или где действуют его эффекты.
 *
 * Место — в долях картинки клипа: середина ``x``/``y``, размер ``w``/``h``.
 * ``feather`` — мягкость края, доля меньшей стороны маски.
 */
export interface ClipMask {
  /** Овал, прямоугольник или своя форма — точки ``points``. */
  shape: 'rect' | 'ellipse' | 'custom'
  x: number
  y: number
  w: number
  h: number
  /** Поворот маски в градусах по часовой стрелке. */
  angle?: number
  /** Своя форма: точки в долях прямоугольника маски, по порядку обхода. */
  points?: [number, number][]
  feather: number
  /** Что видно: то, что внутри маски, и то, что снаружи. */
  showInside: boolean
  showOutside: boolean
  /** Где действуют эффекты клипа: везде, только внутри или только снаружи. */
  effectsArea: 'all' | 'inside' | 'outside'
  on: boolean
}

/** Эффект клипа: какой, включён ли, свёрнут ли в колонке и его настройки. */
export interface ClipEffect {
  id: string
  type: string
  on: boolean
  /** Свёрнут в правой колонке — видно только название. */
  folded?: boolean
  params: Record<string, number | string>
}

export interface ComposeClip {
  id: string
  /** Путь к файлу на диске. */
  source: string
  /** Имя файла — подпись на клипе. */
  name: string
  kind: ClipKind
  /** Где стоит на таймлайне. */
  start: number
  /** Сколько занимает на таймлайне. */
  duration: number
  /** С какой секунды самого файла берём. */
  sourceIn: number
  /** Длительность файла. У картинок 0 — их можно тянуть сколько угодно. */
  sourceDuration: number
  hasAudio: boolean
  /** Какую звуковую дорожку брать из файла, когда их несколько (0 — первая). */
  audioTrack?: number
  /** Громкость: 1 — как есть, 0 — тишина. */
  volume: number
  /**
   * Куда идёт звук: −1 — в левое ухо, 1 — в правое, 0 или нет — как в файле.
   * Уходящая сторона переливается в другую, а не глушится.
   */
  pan?: number
  /** Плавное появление и уход звука, в секундах. */
  fadeIn: number
  fadeOut: number
  /** Форма появления и ухода (`lib/fades.ts`); пусто — как было. */
  fadeInCurve?: FadeCurve
  fadeOutCurve?: FadeCurve
  /** Выбросить звук клипа. */
  muted: boolean
  /**
   * Группа. Клипы одной группы двигаются, режутся и удаляются вместе.
   *
   * Ролик со звуком попадает в группу сам: картинка на верхней дорожке и его
   * звук под ней — иначе они разъедутся при первой же правке. Свою группу
   * человек собирает клавишей G, разбирает — U.
   */
  groupId?: string
  /** Эффекты по порядку: цветокоррекция, размытие, шумоподавление голоса… */
  effects?: ClipEffect[]
  /** Отражение по горизонтали и вертикали. */
  flipH?: boolean
  flipV?: boolean
  /** Поворот по часовой стрелке: 0, 90, 180, 270. */
  rotate?: number
  /** Произвольный поворот по своей оси (для надписей и заливок), в градусах. */
  angle?: number
  /** Играть задом наперёд. */
  reverse?: boolean
  /** Маска — прямоугольник или овал. */
  mask?: ClipMask | null
  /** Ключи анимации по показателям (см. ``composeAnim.ts``). */
  anim?: Anim
  /** Обрезка — сколько отрезать с каждой стороны, в долях картинки. Отрезанное
   *  прозрачно, оставшееся стоит на своём месте. */
  cropLeft?: number
  cropTop?: number
  cropRight?: number
  cropBottom?: number
  /** Скорость: 2 — вдвое быстрее, 0.5 — вдвое медленнее. Из файла берётся
   *  ``duration * speed`` секунд. */
  speed?: number
  /** Непрозрачность картинки: 1 — как есть, 0 — совсем не видно. */
  opacity: number
  /** Приближение внутри кадра: 1 — вписано целиком. */
  zoom: number
  /**
   * Цвет сплошной заливки — только у клипов вида ``color``. Файла у такого
   * клипа нет: картинку рисует сам ffmpeg. Нужен, чтобы подложить фон под
   * картинки с полями или сделать заставку.
   */
  color?: string
  /**
   * Размер клипа в кадре: 1 — вписан целиком, 0.5 — вчетверо меньше, 2 —
   * вдвое крупнее кадра. Так делают «картинку в картинке» и наезды.
   */
  size: number
  /**
   * Высота клипа в долях кадра, если её задали отдельно от ширины. Ноль —
   * «как ширина»: клип сохраняет свою форму. Нужно, чтобы растянуть заливку
   * полосой или прямоугольником любой формы.
   */
  sizeY?: number
  /**
   * Форма исходника: ширина, делённая на высоту. Ноль — неизвестна. По ней
   * считается высота рамки, когда её не задавали отдельно, — тогда рамка
   * совпадает с самой картинкой.
   */
  ratio?: number
  /**
   * Где стоит середина клипа, в долях кадра: 0.5 — посередине. Значения за
   * пределами 0..1 допустимы: клип можно увести за край частично.
   */
  x: number
  y: number

  /* --- надпись: только у клипов вида text ------------------------------ */
  /** Что написано. Переводы строк сохраняются: субтитры часто в две строки. */
  text?: string
  /** Семейство шрифта, как его зовут в Windows: «Arial», «Segoe UI». */
  font?: string
  bold?: boolean
  italic?: boolean
  /** Высота букв в долях высоты кадра: не зависит от разрешения проекта. */
  fontSize?: number
  textColor?: string
  /** Обводка: включена ли, толщина в долях высоты кадра и цвет. */
  strokeOn?: boolean
  stroke?: number
  strokeColor?: string
  /** Тень: включена ли, сдвиг в долях высоты кадра, цвет и видимость. */
  shadowOn?: boolean
  shadowX?: number
  shadowY?: number
  shadowColor?: string
  shadowAlpha?: number
  /** Размытие тени в долях высоты кадра (как сигма размытия). */
  shadowBlur?: number
  /** Подложка под буквами — когда кадр пёстрый и обводки мало. */
  box?: boolean
  boxColor?: string
  boxAlpha?: number
  boxPad?: number
  /** Скругление углов подложки в долях высоты кадра. */
  boxRadius?: number
  align?: 'left' | 'center' | 'right'
  /** Выделенные слова: свой цвет букв или подложка (`lib/highlights.ts`). */
  highlights?: TextHighlight[]
  /** Произвольное оформление кусков текста: цвет и размер шрифта любого участка. */
  textSpans?: TextSpan[]
  /** Время выделений расставлено по речи («Время по речи»), а не по буквам. */
  speechTimed?: boolean

  /* --- заливка: только у клипов вида color ---------------------------- */
  /** Скругление углов в долях высоты кадра. Рамка и тень — те же поля, что у надписи. */
  radius?: number
  /** Какие скрытые карточки («Видимость», «Место в кадре», «Звук») раскрыты в правой колонке. */
  panels?: ('picture' | 'place' | 'sound')[]
}

/**
 * Значения эффектов по умолчанию — в пикселях кадра проекта, как их видит
 * человек. Внутри клипа они хранятся долями высоты кадра, поэтому переводятся
 * по нынешней высоте проекта: «2 px тени» остаются двумя пикселями и в 720p,
 * и в 1080p. Этими же числами ползунки возвращаются на место двойным нажатием.
 */
export const EFFECT_PIXELS = {
  stroke: 2,
  shadowX: 2,
  shadowY: 2,
  boxPad: 8,
  radius: 0,
}

/**
 * Правка клипа, где обводка надписи растёт и уменьшается вместе с буквами.
 *
 * Толщина хранится в долях кадра, и при неизменной толщине крупные буквы
 * выходили с ниточкой, а мелкие тонули в обводке. Поэтому вместе с
 * размером букв она меняется в той же пропорции — если её саму не задали.
 */
/**
 * Правка текста надписи двигает её выделения вместе с текстом: иначе
 * выделение осталось бы на тех же номерах знаков и съехало бы на соседнее
 * слово.
 */
function withHighlightsMoved(clip: ComposeClip, patch: Partial<ComposeClip>): Partial<ComposeClip> {
  if (patch.text === undefined || patch.highlights !== undefined || !clip.highlights?.length) return patch
  return { ...patch, highlights: shiftHighlights(clip.text ?? '', patch.text, clip.highlights) }
}

function withSpansMoved(clip: ComposeClip, patch: Partial<ComposeClip>): Partial<ComposeClip> {
  if (patch.text === undefined || patch.textSpans !== undefined || !clip.textSpans?.length) return patch
  return { ...patch, textSpans: shiftTextSpans(clip.text ?? '', patch.text, clip.textSpans) }
}

function withStrokeScaled(clip: ComposeClip, patch: Partial<ComposeClip>): ComposeClip {
  const next = { ...clip, ...patch }
  const before = clip.fontSize ?? 0
  const after = next.fontSize ?? 0
  if (clip.kind === 'text' && patch.stroke === undefined && clip.stroke && before > 0 && after > 0 && after !== before) {
    next.stroke = Math.min(0.2, clip.stroke * (after / before))
  }
  return next
}

/** Эффекты по умолчанию в долях высоты кадра — для новой надписи и заливки. */
export function effectDefaults(height: number) {
  return {
    stroke: EFFECT_PIXELS.stroke / height,
    shadowX: EFFECT_PIXELS.shadowX / height,
    shadowY: EFFECT_PIXELS.shadowY / height,
    shadowAlpha: 0.75,
    boxPad: EFFECT_PIXELS.boxPad / height,
  }
}

/**
 * Каким рождается текстовый клип: белые буквы, без обводки, тени и подложки.
 *
 * Сами настройки эффектов у них уже заданы: галочка включает эффект сразу в
 * пригодном виде, и крутить ползунки с нуля, чтобы что-то увидеть, не надо.
 */
export const TEXT_DEFAULTS = {
  text: 'Текст',
  font: 'Arial',
  bold: false,
  italic: false,
  fontSize: 0.07,
  textColor: '#ffffff',
  strokeOn: false,
  stroke: 0.004,
  strokeColor: '#000000',
  shadowOn: false,
  shadowX: 0.004,
  shadowY: 0.004,
  shadowColor: '#000000',
  shadowAlpha: 0.75,
  shadowBlur: 0,
  box: false,
  boxColor: '#000000',
  boxAlpha: 0.5,
  boxPad: 0.02,
  boxRadius: 0,
  align: 'center' as const,
  angle: 0,
}

export interface TimelineMarker {
  id: string
  kind: 'point' | 'range'
  at: number
  end?: number
  label: string
}

export interface ComposeTrack {
  id: string
  kind: 'video' | 'audio'
  clips: ComposeClip[]
  /** Название дорожки. Пустое — значит человек его не задавал. */
  name?: string
  /**
   * Уровень всей дорожки: у звука это громкость, у видео — насколько видно
   * то, что на ней лежит. Умножается на то же самое у каждого клипа.
   */
  level: number
  /** Своя высота дорожки в пикселях; нет — обычная. У каждой своя: звуку
   *  хочется видеть волну подробно, видео — кадры покрупнее. */
  height?: number
  /** M: дорожка выключена — звук не слышно, картинку не видно. */
  muted?: boolean
  /** S: только эта дорожка — остальные дорожки того же вида молчат. */
  solo?: boolean
  /** Эффекты на всю дорожку: действуют на каждый клип, что на ней лежит. */
  effects?: ClipEffect[]
  /** Призрачная: появилась, пока клип тащат выше верхней дорожки. Бросили на
   *  неё — становится обычной, нет — исчезает (`closeGhostTracks`). */
  ghost?: boolean
}

/**
 * Вертикальный масштаб отображения звуковой волны (Shift+↑/↓ или Ctrl+↑/↓):
 * 0 дБ — исходная амплитуда (×1), вверх — крупнее до +24 дБ (×16), вниз — тише до −18 дБ.
 */
export const WAVE_GAIN_DB_DEFAULT = 0
export const WAVE_GAIN_DB_MIN = -18
export const WAVE_GAIN_DB_MAX = 24
export const WAVE_GAIN_DB_STEP = 6

/**
 * Слышна ли (видна ли) дорожка: не выключена кнопкой M и не заглушена чужим
 * S. Соло действует внутри своего вида: соло звука не прячет картинку.
 */
export function trackAudible(tracks: ComposeTrack[], track: ComposeTrack): boolean {
  if (track.muted) return false
  const soloed = tracks.some((item) => item.kind === track.kind && item.solo)
  return !soloed || Boolean(track.solo)
}

/**
 * Цвета дорожек.
 *
 * Видеодорожкам — мягкие тёплые, звуковым — холодные: с одного взгляда видно,
 * где что, и дорожки не сливаются в одну кашу, когда их много.
 */
export const VIDEO_COLORS = ['#c88d58', '#c46e78', '#bda04c', '#be6b54', '#b57d52', '#cc9a72']
export const AUDIO_COLORS = ['#4a9c94', '#5684ba', '#569b6f', '#6f7bbd', '#5299b5', '#8974b8']

/**
 * Цвет дорожки по её месту среди дорожек своего вида.
 *
 * Видеодорожки считаются снизу вверх (нижняя — 1, новые добавляются сверху),
 * звуковые — сверху вниз (верхняя — 1, новые добавляются снизу), поэтому при
 * добавлении новых дорожек цвета и номера существующих не съезжают.
 */
export function trackColor(tracks: ComposeTrack[], id: string): string {
  const track = tracks.find((item) => item.id === id)
  if (!track) return VIDEO_COLORS[0]
  const among = tracks.filter((item) => item.kind === track.kind)
  const place = among.findIndex((item) => item.id === id)
  if (place < 0) return VIDEO_COLORS[0]
  const index = track.kind === 'video' ? among.length - 1 - place : place
  const palette = track.kind === 'audio' ? AUDIO_COLORS : VIDEO_COLORS
  return palette[index % palette.length]
}

/** Номер дорожки среди своего вида: у видео растёт снизу вверх (1 внизу), у звука сверху вниз (1 вверху). */
export function trackNumber(tracks: ComposeTrack[], id: string): number {
  const track = tracks.find((item) => item.id === id)
  if (!track) return 1
  const among = tracks.filter((item) => item.kind === track.kind)
  const place = among.findIndex((item) => item.id === id)
  if (place < 0) return 1
  return track.kind === 'video' ? among.length - place : place + 1
}

/** Предел дорожек на таймлайне: хватает и для многослойного текста с ретушью. */
export const MAX_TRACKS = 16

/**
 * Пределы размера клипа в кадре и его места. Нижний — тысячная доля кадра,
 * точка-другая: прежние 5% не давали сделать заливку тоньше 64 точек.
 */
export const MIN_SIZE = 0.001
export const MAX_SIZE = 4
export const MIN_PLACE = -1
export const MAX_PLACE = 2

/**
 * Где на кадре лежит сама картинка клипа — доли кадра.
 *
 * Клипу отведён прямоугольник ``size`` на ``sizeY`` (а если высоту не задавали,
 * то ``size`` на ``size``), и картинка вписывается внутрь, сохраняя свою форму.
 * Рамка в окне просмотра рисуется по самой картинке, а не по отведённому
 * месту: у вертикального ролика место шире картинки втрое, и тянуть было бы
 * не за что.
 */
export function clipRect(
  clip: ComposeClip,
  frameW: number,
  frameH: number,
): { w: number; h: number } {
  const boxW = clip.size
  const boxH = clip.sizeY && clip.sizeY > 0 ? clip.sizeY : clip.size
  // У заливки и корректирующего клипа формы нет — занимают отведённое место целиком.
  if (!clip.ratio || clip.ratio <= 0 || clip.kind === 'color' || clip.kind === 'effect') return { w: boxW, h: boxH }
  // Вписываем прямоугольник формы ratio в отведённое место.
  const wide = (boxH * frameH * clip.ratio) / frameW
  const w = Math.min(boxW, wide)
  return { w, h: (w * frameW) / clip.ratio / frameH }
}

/**
 * Обратный счёт: какое место отвести, чтобы картинка вышла нужного размера.
 *
 * Картинка касается той стороны отведённого места, которая её и ограничила,
 * поэтому место — это большая из двух сторон.
 */
export function rectToSize(w: number, h: number): number {
  return Math.max(w, h)
}

/** Не даёт увести клип совсем за пределы разумного. */
export function clampPlace(patch: Partial<ComposeClip>): Partial<ComposeClip> {
  const fixed = { ...patch }
  for (const side of ['size', 'sizeY'] as const) {
    if (fixed[side] !== undefined && (fixed[side] as number) > 0) {
      fixed[side] = Math.min(MAX_SIZE, Math.max(MIN_SIZE, fixed[side] as number))
    }
  }
  for (const side of ['x', 'y'] as const) {
    if (fixed[side] !== undefined) {
      fixed[side] = Math.min(MAX_PLACE, Math.max(MIN_PLACE, fixed[side] as number))
    }
  }
  return fixed
}

/**
 * Громкость считается в децибелах, а не в процентах.
 *
 * Проценты годятся для прозрачности, а звук все меряют децибелами: «-6 дБ»
 * говорит человеку куда больше, чем «50%». Внутри громкость по-прежнему
 * множитель (1 — как есть), потому что именно его понимает ffmpeg.
 *
 * Усиливать звук тоже надо — тихую запись иначе не вытянуть, — поэтому потолок
 * поднят до +12 дБ. У самого низа шкалы громкость ровно ноль: это не «очень
 * тихо», а «дорожки в файле не будет вовсе».
 */
export const MAX_DB = 12
export const MIN_DB = -60
export const MAX_GAIN = 4

export function gainToDb(gain: number): number {
  return gain <= 0 ? MIN_DB : Math.max(MIN_DB, 20 * Math.log10(gain))
}

export function dbToGain(db: number): number {
  return db <= MIN_DB ? 0 : Math.pow(10, db / 20)
}

/**
 * Положение на шторке клипа, 0..1: снизу тишина, сверху обычная громкость.
 *
 * Шкала квадратичная по децибелам (как на настоящих аудиофейдерах): в верхней
 * половине — плавный диапазон 0…−15 дБ (волна видна и на середине клипа), в
 * нижней — мягкий уход от −15 дБ до тишины у самого дна.
 */
export function volumeShare(gain: number): number {
  const db = gainToDb(Math.min(gain, 1))
  if (db <= MIN_DB) return 0
  return Math.min(1, Math.max(0, 1 - Math.sqrt(Math.max(0, -db / -MIN_DB))))
}

export function shareToVolume(share: number): number {
  const s = Math.min(1, Math.max(0, share))
  if (s <= 0) return 0
  const db = MIN_DB * (1 - s) * (1 - s)
  return dbToGain(db)
}

/** Подпись громкости так, как её пишут в монтажных программах. */
export function volumeLabel(gain: number): string {
  if (gain <= 0) return '−∞'
  const db = gainToDb(gain)
  return `${db > 0 ? '+' : ''}${db.toFixed(1).replace('.', ',')} дБ`
}

/** Сколько висит картинка, если не трогать её длину. */
export const DEFAULT_IMAGE_SECONDS = 3
//: Сколько по умолчанию висит надпись — обычная длина субтитра.
export const DEFAULT_TEXT_SECONDS = 7.5
/** Заливка — шире картинки: узкую неудобно растягивать за края. */
export const DEFAULT_FILL_SECONDS = 7.5
/** Короче этого клип не тянется и не режется — один кадр проекта. */
export const MIN_CLIP_SECONDS = 0.02

export function minClipSeconds(fps: number): number {
  return 1 / Math.max(1, fps || 30)
}

/**
 * Качество и форма кадра — две разные настройки.
 *
 * Качество (480/720/1080) задаёт **короткую** сторону: «1080p» у вертикального
 * видео означает 1080 в ширину, а не в высоту. Форма задаёт пропорции, а
 * галочка «повернуть» меняет их местами — из 16:9 получается 9:16.
 */
//: Больше трёх вариантов в строку не помещается, а 1440p и 2160p для
//: монтажа почти не нужны: кому надо — задаст размер вручную.
export const FRAME_QUALITY = [480, 720, 1080]

/**
 * Частоты кадров в списке. «Телевизионные» 23.976, 29.97 и 59.94 — на деле
 * 24000/1001 и т. п.; храним их точным числом, сервер пишет дробью.
 */
export const FRAME_RATES: { value: number; label: string }[] = [
  24000 / 1001, 24, 25, 30000 / 1001, 30, 50, 60000 / 1001, 60,
].map((value) => ({ value, label: fpsLabel(value) }))

/** Частота кадров числом: 23.976, 29.97, 60. */
export function fpsLabel(fps: number): string {
  return String(Math.round(fps * 1000) / 1000)
}

export const FRAME_SHAPES = [
  { value: '16:9', label: '16:9', hint: 'Обычное широкое видео' },
  { value: '4:3', label: '4:3', hint: 'Старое телевидение' },
  // Все формы — широкие, вертикальную даёт кнопка «вертикально». Квадрат —
  // крайним: поворачивать у него нечего.
  { value: '3:2', label: '3:2', hint: 'Как фотография' },
  { value: '1:1', label: '1:1', hint: 'Квадрат' },
]

/** Считает размер кадра из качества, формы и поворота. */
export function frameSize(
  quality: number,
  shape: string,
  turned: boolean,
): { width: number; height: number } {
  const parts = shape.split(':').map(Number)
  let [across, along] = parts.length === 2 && parts.every(Boolean) ? parts : [16, 9]
  if (turned) [across, along] = [along, across]
  // Короткая сторона — это и есть выбранное качество.
  const even = (value: number) => Math.max(2, Math.round(value / 2) * 2)
  return across >= along
    ? { width: even((quality * across) / along), height: even(quality) }
    : { width: even(quality), height: even((quality * along) / across) }
}

/** Длинная сторона кадра «как у файла» — не больше 4K. */
export const SOURCE_SIZE_LIMIT = 3840

/**
 * Размер кадра под файл: его же ширина и высота, чётные.
 *
 * Фотография с телефона бывает 8000 точек в ширину — собирать такое видео
 * никто не станет, поэтому крупнее 4K уменьшаем, сохраняя форму.
 */
export function sourceFrame(width: number, height: number): { width: number; height: number } {
  const shrink = Math.min(1, SOURCE_SIZE_LIMIT / Math.max(width, height))
  const even = (value: number) => Math.max(16, Math.round((value * shrink) / 2) * 2)
  return { width: even(width), height: even(height) }
}

/**
 * Отрезок сборки по меткам I и O.
 *
 * Метки нужны только готовому файлу: ими выбирают, что в него попадёт. На
 * просмотр они не влияют — играет то, что под иглой. Без меток собирается всё
 * от нуля до конца последнего клипа.
 */
export function renderSpan(state: {
  renderIn: number | null
  renderOut: number | null
  duration: () => number
}): { from: number; to: number } {
  return { from: state.renderIn ?? 0, to: state.renderOut ?? state.duration() }
}

/** Есть ли в отрезке хоть один клип: пустой отрезок дал бы чёрный экран. */
export function hasClipsIn(tracks: ComposeTrack[], from: number, to: number): boolean {
  return tracks.some((track) =>
    track.clips.some((clip) => clip.start < to && clip.start + clip.duration > from),
  )
}

/**
 * Последний размер «Свой».
 *
 * Переключились на 720p и обратно — «Свой» должен вернуть то, что вводили, а
 * не размер только что выбранного набора. Живёт отдельно от проекта: это
 * привычка человека, а не часть монтажа.
 */
const CUSTOM_KEY = 'sgh.composeCustomSize'

function rememberCustom(size: { width: number; height: number }) {
  try {
    localStorage.setItem(CUSTOM_KEY, JSON.stringify(size))
  } catch {
    /* не запомнилось — вернётся размер набора, не беда */
  }
}

function recallCustom(): { width: number; height: number } | null {
  try {
    const saved = JSON.parse(localStorage.getItem(CUSTOM_KEY) ?? 'null')
    if (saved && saved.width >= 16 && saved.height >= 16) {
      return { width: Number(saved.width), height: Number(saved.height) }
    }
  } catch {
    /* испорченная запись — как будто её нет */
  }
  return null
}

/** Скорость клипа: у картинок, надписей и заливок её нет. */
export function speedOf(clip: ComposeClip): number {
  return clip.kind === 'video' || clip.kind === 'audio' ? clip.speed ?? 1 : 1
}

/** Пределы скорости — как у сервера. */
/**
 * Самое сильное приближение таймлайна, пикселей на секунду: позволяет
 * приближать вплоть до отдельных звуковых колебаний и долей кадра.
 */
export const MAX_SCALE = 40000

/** Маска по умолчанию — посередине, в половину картинки. */
export function newMask(clip: ComposeClip): ClipMask {
  const effects = (clip.effects ?? []).some((effect) => effect.on)
  return {
    shape: 'ellipse',
    x: 0.5,
    y: 0.5,
    w: 0.4,
    h: 0.4,
    angle: 0,
    points: [],
    feather: 0,
    // Есть эффекты — маску, скорее всего, кладут, чтобы размыть или
    // запикселить кусок: видно всё, эффекты — внутри. Нет — чтобы показать
    // только часть картинки.
    showInside: true,
    showOutside: effects,
    effectsArea: effects ? 'inside' : 'all',
    on: true,
  }
}

/** Маска прежних версий: режим и «перевернуть» — в нынешние переключатели. */
function migrateMask(mask: ClipMask | null | undefined): ClipMask | null | undefined {
  if (!mask) return mask
  const old = mask as ClipMask & { mode?: 'show' | 'effects'; invert?: boolean }
  if (old.showInside !== undefined) return { ...mask, points: mask.points ?? [] }
  const effects = old.mode === 'effects'
  return {
    shape: mask.shape,
    x: mask.x,
    y: mask.y,
    w: mask.w,
    h: mask.h,
    points: [],
    feather: mask.feather,
    showInside: effects ? true : !old.invert,
    showOutside: effects ? true : Boolean(old.invert),
    effectsArea: effects ? (old.invert ? 'outside' : 'inside') : 'all',
    on: mask.on,
  }
}

/** Ключи прежних версий — один список на место и размер сразу. */
function migrateKeys(clip: ComposeClip): Anim | undefined {
  const old = (clip as ComposeClip & { keys?: { t: number; x: number; y: number; size: number; sizeY: number }[] }).keys
  if (!old?.length) return clip.anim
  const anim: Anim = { ...(clip.anim ?? {}) }
  for (const field of ['x', 'y', 'size', 'sizeY'] as const) {
    anim[field] = old.map((key) => ({ t: key.t, v: key[field] }))
  }
  return anim
}

/** Обрезан ли клип хоть с одной стороны — хоть в одном ключе. */
export function isCropped(clip: ComposeClip): boolean {
  const cut = (field: string) =>
    ((clip as unknown as Record<string, number>)[field] ?? 0) > 1e-3 ||
    (clip.anim?.[field] ?? []).some((key) => key.v > 1e-3)
  return CROP_FIELDS.some(cut)
}

/** Есть ли у обрезки ключи — тогда крестик убирает и их. */
export function cropFields(): string[] {
  return CROP_FIELDS
}

export const MIN_SPEED = 0.25
export const MAX_SPEED = 4

const STORAGE_KEY = 'sgh.compose'

interface Saved {
  width: number
  height: number
  fps: number
  /** Короткая сторона кадра: 480, 720, 1080… */
  quality: number
  /** Пропорции вида «16:9». */
  shape: string
  /** Повернуть кадр: из 16:9 получится 9:16. */
  turned: boolean
  /** Размер задан вручную — качество и форма тогда не применяются. */
  custom: boolean
  tracks: ComposeTrack[]
  /** Метки отрезка сборки. ``null`` = собрать всё. */
  renderIn: number | null
  renderOut: number | null
  /** Пользовательские метки на линейке таймлайна (точечные M и отрезки R). */
  markers: TimelineMarker[]
  /** Громкость всего монтажа — фейдер мастер-шины. Уходит в готовый файл. */
  masterVolume: number
  /** Выровнять громкость готового файла, как при обычной обработке. */
  loudnorm: boolean
  /** Куда сохранять записи голоса этого проекта. Пусто — ещё не спрашивали. */
  recordFolder: string
  /** Язык речи этого монтажа для распознавания: код Whisper или ``auto``. */
  speechLanguage: string
  /** Дорожка, которую слушает Whisper; пусто — первая звуковая со звуком. */
  speechTrack: string
}

interface State extends Saved {
  markers: TimelineMarker[]
  playhead: number
  /**
   * Белая игла — откуда начали смотреть. Есть только во время просмотра:
   * красная игла тогда едет сама, и нажатия по таймлайну двигают белую, а не
   * её — раньше красная прыгала под курсор и тут же возвращалась. Когда
   * просмотр остановили, красная встаёт на белую.
   */
  cue: number | null
  /** Идёт просмотр — красной иглой управляет проигрыватель. */
  playbackActive: boolean
  /** Проигрыватель начал или закончил просмотр (`returnToCue` — вернуть иглу в точку старта). */
  setPlayback: (on: boolean, returnToCue?: boolean) => void
  /** Игла от проигрывателя — мимо белой иглы. */
  moveHead: (at: number) => void
  /** Выбранные клипы. Несколько — когда обвели рамкой. */
  selected: string[]
  /** Что человек выбрал сам, до того как выделение разошлось по группам. */
  picked: string[]
  /** Растёт, когда кадр надо собрать заново без правки монтажа: например,
   *  досчиталась ровная копия после стабилизатора. */
  refresh: number
  bumpRefresh: () => void
  /** Выделенный участок текста внутри редактируемой надписи (для цвета/размера). */
  textSelection: { clipId: string; start: number; end: number } | null
  setTextSelection: (selection: { clipId: string; start: number; end: number } | null) => void
  /** Клип, у которого сейчас двигают маску в окне просмотра, или ``null``. */
  masking: string | null
  setMasking: (id: string | null) => void
  /** Клип, который сейчас обрезают в окне просмотра, или ``null``. */
  cropping: string | null
  setCropping: (id: string | null) => void
  /** Файлы монтажа, которых нет на месте: такие клипы помечены на дорожке. */
  missing: string[]
  setMissing: (paths: string[]) => void
  /** Кадр или просмотр сообщили о пропавших файлах. Новые — повод открыть
   *  окно пропавших снова (`missingAlert` растёт). */
  reportMissing: (paths: string[]) => void
  missingAlert: number
  /** Подставляет новый путь вместо пропавшего во всех клипах с этим файлом. */
  relink: (from: string, to: string) => void
  /** Растёт при каждом открытии проекта: окно просмотра по нему сбрасывает
   *  кадр прежнего проекта и заново проверяет файлы. */
  opened: number
  /** Под каким именем открыт проект — чтобы сохранять поверх него. */
  projectName: string
  setProjectName: (name: string) => void
  /** Пикселей в секунде: масштаб таймлайна. */
  scale: number
  /** Сжатые дорожки: когда их много, а места мало. */
  compact: boolean
  /** Ширина колонки с названиями дорожек. */
  headWidth: number
  /** Вертикальный масштаб отображения звуковой волны, дБ (0 = ×1). Shift+↑/↓ или Ctrl+↑/↓. */
  waveGainDb: number
  setWaveGainDb: (value: number) => void

  setQuality: (quality: number) => void
  setShape: (shape: string) => void
  setTurned: (turned: boolean) => void
  setCustomSize: (width: number, height: number) => void
  useCustom: (custom: boolean) => void
  /** Кадр как у файла: готовым набором, если такой есть, иначе своим. */
  fitToSource: (width: number, height: number) => void
  setFps: (fps: number) => void
  setPlayhead: (at: number, exact?: boolean) => void
  setScale: (scale: number) => void
  setCompact: (compact: boolean) => void
  /** Запомнить нынешнее состояние перед действием — для отмены. */
  mark: () => void
  /** Вернуть монтаж к тому, что было до последнего действия. */
  undo: () => void
  /** Вернуть отменённое действие. */
  redo: () => void
  /** Есть ли что отменять. */
  canUndo: () => boolean
  /** Есть ли что возвращать. */
  canRedo: () => boolean
  /** Число доступных шагов отмены и возврата (для подсветки кнопок). */
  undoDepth: number
  redoDepth: number
  /** Выделить все клипы монтажа. */
  selectAll: () => void
  setHeadWidth: (width: number) => void
  select: (ids: string[]) => void

  setMasterVolume: (value: number) => void
  setLoudnorm: (value: boolean) => void
  setRecordFolder: (folder: string) => void
  setSpeechLanguage: (language: string) => void
  setSpeechTrack: (id: string) => void
  markIn: () => void
  markOut: () => void
  clearMarks: () => void
  addPointMarker: (at?: number, label?: string) => string
  addRangeMarker: (at?: number, label?: string) => string
  updateMarker: (id: string, patch: Partial<Pick<TimelineMarker, 'at' | 'end' | 'label'>>) => void
  removeMarker: (id: string) => void

  /**
   * Поставить клип в кадре. Если у места или размера есть ключи, правка
   * ложится в ключ под иглой — новый или тот, что уже там, — а не в сам клип.
   */
  placeClip: (id: string, patch: Partial<ComposeClip>) => void
  /**
   * Записать значения показателей (``x``, ``cropLeft``, ``mask.w``,
   * ``fx.<id>.<настройка>``). У группы с ключами — в ключ под иглой, у
   * обрезки и маски ключ появляется сам при первой правке.
   */
  applyValues: (id: string, values: Record<string, AnimValue>) => void
  /** Группа, чьи ключи сейчас видны на таймлайне и ставятся кнопками. */
  animFocus: string | null
  setAnimFocus: (group: string | null) => void
  /** Часики группы: включить ключи (первый — под иглой) или выключить. */
  toggleAnim: (id: string, group: string) => void
  /** Поставить ключ группы под иглой с тем, что сейчас в кадре. */
  keyHere: (id: string, group: string) => void
  /** Выбранные ключи на таймлайне: у какого клипа, какой группы, какие времена. */
  selectedKeys: { clipId: string; group: string; times: number[] } | null
  selectKeys: (selection: { clipId: string; group: string; times: number[] } | null) => void
  /**
   * Сдвинуть ключи группы, стоящие в ``times``, на ``delta`` секунд. Вернёт,
   * на сколько сдвинулось на самом деле: за края клипа ключи не уходят.
   */
  moveKeys: (id: string, group: string, times: number[], delta: number) => number
  /** Удалить выбранные ключи. */
  deleteKeys: () => void
  /** Вид перехода от выбранных ключей к следующим. */
  setKeysEase: (ease: Ease) => void
  /** Скопировать выбранные ключи; вернёт, сколько скопировано. */
  copyKeys: () => number
  hasKeyCopy: () => boolean
  /** Вставить скопированные ключи от иглы в выбранную настройку. */
  pasteKeys: () => boolean
  /** Убрать ключ группы под иглой. */
  unkeyHere: (id: string, group: string) => void
  /** Вернуть клип в исходную позицию: во весь кадр, посередине, без ключей. */
  resetPlace: (id: string) => void
  /** Убрать маску вместе с её ключами. */
  removeMask: (id: string) => void
  /** Убрать обрезку вместе с её ключами. */
  removeCrop: (id: string) => void
  /** Поставить ключ группы под иглой, если ключей у неё ещё нет. */
  ensureKey: (id: string, group: string) => void
  /** Родная половина ролика: картинка для звука и звук для картинки. */
  partnerOf: (clipId: string) => ComposeClip | null
  addEffect: (clipId: string, type: string, params: Record<string, number | string>) => void
  /** Скопировать эффекты клипа (и его половины у ролика); вернёт, сколько. */
  copyEffects: (clipId: string) => number
  hasEffectCopy: () => boolean
  /** Вставить скопированные эффекты в клипы: картинке — картинкины, звуку — звуковые. */
  pasteEffects: (ids: string[]) => void
  /** Скопирован ли вид надписи (Ctrl+C по надписи). */
  hasTextStyleCopy: () => boolean
  /** Шрифт, обводка, тень, подложка и вид выделения скопированной надписи — на эти. */
  pasteTextStyle: (ids: string[]) => void
  /** Место скопированной надписи в кадре (с ключами положения) — на эти. */
  pasteTextPlace: (ids: string[]) => void
  /** У скопированной надписи время слов расставлено по речи. */
  textStyleSpeech: () => boolean
  updateEffect: (clipId: string, effectId: string, patch: Partial<ClipEffect>) => void
  removeEffect: (clipId: string, effectId: string) => void
  /** Отразить по горизонтали или вертикали. */
  flipClips: (ids: string[], axis: 'h' | 'v') => void
  /** Повернуть на 90° по часовой стрелке. */
  rotateClips: (ids: string[]) => void
  /** Вернуть обычную скорость: отрезок файла тот же, клип снова своей длины. */
  resetSpeed: (id: string) => void
  /** Задом наперёд — и картинку, и родной звук ролика. */
  reverseClips: (ids: string[]) => void
  addClip: (clip: Omit<ComposeClip, 'id'>, trackId?: string) => string
  /** Кладёт заливку под иглу — файла для этого не нужно. */
  addColor: (color: string, trackId?: string, at?: number) => string
  /** Кладёт надпись под иглу: свой инструмент, файла ей не нужно. */
  addText: (trackId?: string, at?: number) => string
  /** Кладёт корректирующий клип под иглу: накладывает эффекты на дорожки ниже. */
  addEffectLayer: (trackId?: string, at?: number) => string
  /** Надписи субтитров по речи — новой дорожкой сверху (`lib/speech.ts`). */
  addCaptions: (items: Partial<ComposeClip>[]) => string[]
  /** Дорожки текста и плашек/слоёв эффектов из OCR одним действием истории. */
  addOcrBatch: (
    lanes: { name: string; role?: 'text' | 'overlay'; clips: Partial<ComposeClip>[] }[],
    aboveTrackId?: string | null,
  ) => string[]
  addPair: (
    video: Omit<ComposeClip, 'id'>,
    trackId?: string,
    audioTracks?: { index: number; label?: string; duration?: number }[],
  ) => string
  addAudioTracks: (
    base: Omit<ComposeClip, 'id'>,
    audioTracks: { index: number; label?: string; duration?: number }[],
    trackId?: string,
  ) => string
  updateClip: (id: string, patch: Partial<ComposeClip>) => void
  moveClips: (ids: string[], shift: number) => void
  resizeClip: (id: string, start: number, duration: number, sourceIn: number, speed?: number) => void
  splitAtPlayhead: () => void
  removeClips: (ids: string[]) => void
  addTrack: (kind: 'video' | 'audio') => void
  /** Призрачная дорожка сверху (видео) или снизу (звук), пока клип тащат за
   *  пределы дорожек. Снимок для отмены уже сделан при нажатии на клип. */
  openGhostTrack: (kind?: 'video' | 'audio') => string | null
  /** Клип отпустили: пустая призрачная дорожка исчезает, занятая остаётся. */
  closeGhostTracks: () => void
  removeTrack: (id: string) => void
  removeTracks: (ids: string[]) => void
  /** Переставляет дорожку выше или ниже соседней того же вида. */
  moveTrack: (id: string, to: number) => void
  renameTrack: (id: string, name: string) => void
  /** Своя высота дорожки; ``undefined`` — вернуть обычную. */
  setTrackHeight: (id: string, height: number | undefined) => void
  setTrackLevel: (id: string, level: number) => void
  /** M и S дорожки. */
  updateTrack: (id: string, patch: Pick<ComposeTrack, 'muted' | 'solo'>) => void
  /** Дорожка, чьи эффекты открыты в правой колонке (кнопка Fx), или ``null``. */
  trackFx: string | null
  setTrackFx: (id: string | null) => void
  /** Переносит клипы на соседние дорожки: ``delta`` — на сколько вниз. */
  shiftTracks: (ids: string[], delta: number) => void
  /** Разводит клипы, если после переноса где-то сошлись больше двух. */
  settleOverlaps: (ids: string[]) => void
  /** Укорачивает растянутый клип, если он накрыл чужой переход. */
  trimOverlaps: (id: string) => void
  groupClips: (ids: string[]) => void
  /** ``keep`` — какой клип оставить выделенным (по нему открыли меню). */
  ungroupClips: (ids: string[], keep?: string) => void
  /** Запомнить выбранные клипы, чтобы вставить их копию. */
  copyClips: (ids: string[]) => number
  /** Положить запомненные клипы, начиная от иглы. */
  /** Вставить скопированное: от ``at`` или, если не задано, от иглы. */
  pasteClips: (at?: number) => void
  /** Есть ли что вставлять. */
  hasCopy: () => boolean
  clearAll: () => void

  /** Монтаж целиком — для сохранения в файл. */
  snapshot: () => Saved
  /** Открыть сохранённый монтаж вместо нынешнего. */
  loadProject: (data: unknown) => void
  /** Монтаж из автосохранения при запуске: без отметки для отмены и без записи. */
  restoreProject: (data: unknown) => void

  duration: () => number
  findClip: (id: string | null) => { clip: ComposeClip; track: ComposeTrack } | null
}

/** Пустой монтаж — с него начинается и новый проект, и первый запуск. */
function emptyProject(): Saved {
  return {
    width: 1280,
    height: 720,
    fps: 60,
    quality: 720,
    shape: '16:9',
    turned: false,
    custom: false,
    tracks: [
      { id: 'v1', kind: 'video', clips: [], level: 1 },
      { id: 'a1', kind: 'audio', clips: [], level: 1 },
    ],
    renderIn: null,
    renderOut: null,
    markers: [],
    masterVolume: 1,
    loudnorm: false,
    recordFolder: '',
    speechLanguage: 'auto',
    speechTrack: '',
  }
}

/**
 * Приводит прочитанный монтаж в порядок.
 *
 * Читаем мы и то, что программа сохранила сама, и файл проекта, который мог
 * быть записан прежней версией, — в обоих случаях каких-то полей может не
 * быть. Недостающее подставляем, а совсем непонятное отдаём пустым монтажом:
 * лучше пустой таймлайн, чем окно, которое не открывается.
 */
/**
 * Прежде ретушь на корректирующем слое создавалась сжатым слоем (``size < 1``)
 * с ``delogo`` на 0..100% этого слоя — из-за этого в редакторе её нельзя было
 * ни подвинуть, ни расширить (даже в «Своей форме»). Переводим такие слои во
 * весь кадр, перенося координаты в сам эффект ``delogo`` без изменения картинки.
 */
function migrateEffectDelogo(clip: ComposeClip): ComposeClip {
  if (clip.kind !== 'effect') return clip
  const effects = clip.effects ?? []
  if (!effects.length || !effects.every((e) => e.type === 'delogo')) return clip
  if (clip.mask?.on) return clip
  if (['x', 'y', 'size', 'sizeY'].some((k) => (clip.anim?.[k]?.length ?? 0) > 0)) return clip
  const cw = clip.size
  const ch = (clip.sizeY ?? 0) > 0 ? (clip.sizeY as number) : clip.size
  if (
    Math.abs(cw - 1) <= 1e-4 &&
    Math.abs(ch - 1) <= 1e-4 &&
    Math.abs(clip.x - 0.5) <= 1e-4 &&
    Math.abs(clip.y - 0.5) <= 1e-4
  ) {
    return clip
  }
  const cx0 = clip.x - cw / 2
  const cy0 = clip.y - ch / 2
  const clamp = (v: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, v))
  const round2 = (v: number) => Math.round(v * 100) / 100
  const mapX = (pct: number) => round2(clamp((cx0 + (cw * pct) / 100) * 100, 0, 99))
  const mapY = (pct: number) => round2(clamp((cy0 + (ch * pct) / 100) * 100, 0, 99))

  const nextEffects = effects.map((effect) => {
    const params: Record<string, number | string> = { ...(effect.params ?? {}) }
    if (String(params.shape ?? 'rect') === 'polygon') {
      const mapped = parseDelogoPoints(effect).map(
        ([px, py]) => [clamp(cx0 + cw * px, 0, 1), clamp(cy0 + ch * py, 0, 1)] as [number, number],
      )
      Object.assign(params, delogoPointsParams(mapped))
      params.shape = 'polygon'
    } else {
      const l = Number(params.left ?? 0)
      const t = Number(params.top ?? 0)
      const w = Number(params.width ?? 100)
      const h = Number(params.height ?? 100)
      const nl = mapX(Number.isFinite(l) ? l : 0)
      const nt = mapY(Number.isFinite(t) ? t : 0)
      const nw = round2(clamp(cw * (Number.isFinite(w) ? w : 100), 1, 100 - nl))
      const nh = round2(clamp(ch * (Number.isFinite(h) ? h : 100), 1, 100 - nt))
      params.shape = 'rect'
      params.left = nl
      params.top = nt
      params.width = nw
      params.height = nh
    }
    params.show = 1
    return { ...effect, params }
  })

  const anim: Anim = { ...(clip.anim ?? {}) }
  for (const effect of effects) {
    const pfx = `fx.${effect.id}.`
    if (anim[`${pfx}left`]) {
      anim[`${pfx}left`] = anim[`${pfx}left`].map((k) => ({ ...k, v: mapX(k.v) }))
    }
    if (anim[`${pfx}top`]) {
      anim[`${pfx}top`] = anim[`${pfx}top`].map((k) => ({ ...k, v: mapY(k.v) }))
    }
    if (anim[`${pfx}width`]) {
      anim[`${pfx}width`] = anim[`${pfx}width`].map((k) => ({ ...k, v: round2(clamp(cw * k.v, 1, 100)) }))
    }
    if (anim[`${pfx}height`]) {
      anim[`${pfx}height`] = anim[`${pfx}height`].map((k) => ({ ...k, v: round2(clamp(ch * k.v, 1, 100)) }))
    }
    if (anim[`${pfx}points`]) {
      anim[`${pfx}points`] = anim[`${pfx}points`].map((k) => ({
        ...k,
        p: k.p?.map(([px, py]) => [clamp(cx0 + cw * px, 0, 1), clamp(cy0 + ch * py, 0, 1)] as [number, number]),
      }))
    }
  }

  return { ...clip, x: 0.5, y: 0.5, size: 1, sizeY: 0, effects: nextEffects, anim }
}

function normalize(input: unknown): Saved {
  const empty = emptyProject()
  try {
    const data = input as Saved
    if (!data || !Array.isArray(data.tracks)) return empty
    const tracks = data.tracks.map((track) => ({
      ...track,
      // Дорожки прежних версий не знали про свой уровень.
      level: track.level ?? 1,
      // Клипы из прежних версий не знали про громкость и затухания.
      clips: (track.clips ?? []).map((rawClip) => {
        const clip = { ...rawClip } as ComposeClip & { keys?: unknown }
        delete clip.keys
        return migrateEffectDelogo({
          ...clip,
          volume: clip.volume ?? 1,
          fadeIn: clip.fadeIn ?? 0,
          fadeOut: clip.fadeOut ?? 0,
          muted: clip.muted ?? false,
          opacity: clip.opacity ?? 1,
          zoom: clip.zoom ?? 1,
          // Монтажи прежних версий не знали про размер и место в кадре.
          size: clip.size ?? 1,
          x: clip.x ?? 0.5,
          y: clip.y ?? 0.5,
          angle: clip.angle ?? 0,
          color: clip.color ?? '#000000',
          sizeY: clip.sizeY ?? 0,
          ratio: clip.ratio ?? 0,
          radius: clip.radius ?? 0,
          effects: clip.effects ?? [],
          // Ключи прежних версий — место и размер одним списком.
          anim: migrateKeys(rawClip) ?? {},
          mask: migrateMask(clip.mask),
          // Заливкам прежних версий добираем цвета рамки и тени: без них колонка
          // показывала бы одно, а программа рисовала бы другое.
          ...(clip.kind === 'color'
            ? {
                strokeColor: clip.strokeColor ?? '#ffffff',
                shadowColor: clip.shadowColor ?? '#000000',
              }
            : {}),
          // Надписям добираем настройки: проект мог быть записан версией, где
          // текста ещё не было, а без них сборка не знала бы ни шрифта, ни
          // цвета. Клипам других видов эти поля не мешают.
          ...(clip.kind === 'text'
            ? {
                ...TEXT_DEFAULTS,
                ...clip,
                // Включателей у первых надписей не было: эффект считался
                // включённым, если у него была толщина или сдвиг.
                strokeOn: clip.strokeOn ?? (clip.stroke ?? 0) > 0,
                shadowOn:
                  clip.shadowOn ?? (Math.abs(clip.shadowX ?? 0) + Math.abs(clip.shadowY ?? 0) > 0),
              }
            : {}),
        })
      }),
    }))
    if (!tracks.some((track) => track.kind === 'audio')) {
      tracks.push({ id: 'a1', kind: 'audio', clips: [], level: 1 })
    }
    // Форма «2:3» стала «3:2» с поворотом: все формы теперь широкие.
    const legacy = data.shape === '2:3'
    const markers: TimelineMarker[] = Array.isArray(data.markers)
      ? data.markers
          .filter(
            (m): m is TimelineMarker =>
              Boolean(m) &&
              typeof m.id === 'string' &&
              (m.kind === 'point' || m.kind === 'range') &&
              typeof m.at === 'number' &&
              Number.isFinite(m.at),
          )
          .map((m) => ({
            id: m.id,
            kind: m.kind,
            at: Math.max(0, m.at),
            ...(m.kind === 'range'
              ? { end: Math.max(Math.max(0, m.at), typeof m.end === 'number' && Number.isFinite(m.end) ? m.end : Math.max(0, m.at)) }
              : {}),
            label: typeof m.label === 'string' ? m.label : '',
          }))
      : []
    return {
      ...empty,
      ...data,
      ...(legacy ? { shape: '3:2', turned: !data.turned } : {}),
      tracks,
      markers,
    }
  } catch {
    return empty
  }
}

function loadSaved(): Saved {
  try {
    const raw = localStorage.getItem(STORAGE_KEY)
    return normalize(raw ? JSON.parse(raw) : null)
  } catch {
    return emptyProject()
  }
}

/** Всё, что составляет монтаж: и для автосохранения, и для файла проекта. */
function toSaved(state: State): Saved {
  const {
    width, height, fps, quality, shape, turned, custom, tracks,
    renderIn, renderOut, markers, masterVolume, loudnorm, recordFolder, speechLanguage, speechTrack,
  } = state
  return {
    width, height, fps, quality, shape, turned, custom, tracks,
    renderIn, renderOut, markers, masterVolume, loudnorm, recordFolder, speechLanguage, speechTrack,
  }
}

/**
 * Монтаж запоминается сам: закрытое окно не должно стоить часа работы.
 *
 * Пишется файлом на сервере (`data\compose-autosave.json`), а не в хранилище
 * окна: у того предел около 5 миллионов знаков, и монтаж с субтитрами «слово
 * за словом» переставал сохраняться молча, а запись на каждое движение мыши
 * (≈8 мс на большом проекте) тормозила перетаскивание. Поэтому правки
 * копятся и уходят одной записью не чаще раза в `AUTOSAVE_DELAY`: первая
 * правка запускает отсчёт, следующие его не сбрасывают — иначе при
 * непрерывной работе запись откладывалась бы бесконечно. При уходе со
 * страницы — сразу (`flushAutosave`). Это автосохранение, а не отмена:
 * десяти секунд хватает.
 */
const AUTOSAVE_DELAY = 10_000
let autosaveTimer: ReturnType<typeof setTimeout> | null = null
/** Правили ли монтаж с запуска: тогда прочитанное с сервера уже не годится. */
let editedSinceStart = false
/** Об ошибке записи говорим один раз, пока запись снова не пройдёт. */
let autosaveWarned = false

function save(_state: State): void {
  editedSinceStart = true
  if (autosaveTimer) return
  autosaveTimer = setTimeout(() => void writeAutosave(), AUTOSAVE_DELAY)
}

async function writeAutosave(): Promise<void> {
  autosaveTimer = null
  const savedAt = Date.now()
  try {
    await api.composeAutosaveWrite(toSaved(useCompose.getState()), savedAt)
    autosaveWarned = false
  } catch (error) {
    if (autosaveWarned) return
    autosaveWarned = true
    useStore
      .getState()
      .toast(
        `Монтаж не сохранился автоматически: ${(error as Error).message}. Сохраните его в «Мои проекты».`,
        'error',
        'compose-autosave',
      )
  }
}

/**
 * Записать то, что ещё ждёт паузы, — сейчас. На уход со страницы запрос
 * может не успеть, поэтому заодно кладём копию в хранилище окна: при
 * следующем запуске берётся более свежая из двух.
 */
export function flushAutosave(): void {
  if (!autosaveTimer) return
  clearTimeout(autosaveTimer)
  void writeAutosave()
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify({ ...toSaved(useCompose.getState()), savedAt: Date.now() }))
  } catch {
    // Не влезло — остаётся то, что уйдёт запросом.
  }
}

/**
 * При запуске — монтаж из файла автосохранения. Пока он читается, окно
 * показывает копию из хранилища окна (прежние версии хранили монтаж только
 * там). Берём более свежий; файла нет — переносим копию окна в файл.
 */
export async function restoreAutosave(): Promise<void> {
  let local: { savedAt?: number } | null = null
  try {
    local = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? 'null')
  } catch {
    local = null
  }
  try {
    const remote = await api.composeAutosave()
    const localAt = local?.savedAt ?? 0
    if (remote.project && remote.savedAt >= localAt) {
      if (!editedSinceStart) useCompose.getState().restoreProject(remote.project)
    } else if (local && !editedSinceStart) {
      // Копия окна свежее (окно закрыли сразу после правки) или файла ещё
      // нет — она и остаётся, а файл догоняет её.
      await api.composeAutosaveWrite(toSaved(useCompose.getState()), Date.now())
    }
    // Дальше монтаж живёт в файле; копия окна нужна только на уход со страницы.
    localStorage.removeItem(STORAGE_KEY)
  } catch {
    // Сервер не ответил — работаем с тем, что в окне; запись попробует снова.
  }
}

/**
 * История правок для отмены.
 *
 * Снимок кладётся **до** действия, а не после каждой перерисовки: во время
 * перетаскивания монтаж меняется десятки раз в секунду, и отменять пришлось бы
 * по пикселю. Поэтому программа сама отмечает начало действия — нажатие мыши,
 * разрез, удаление, — и одно нажатие Ctrl+Z возвращает всё действие целиком.
 */
/**
 * Скопированные клипы: сам клип и дорожка, с которой его сняли.
 *
 * Живёт рядом с историей отмены, а не в состоянии окна: перерисовывать
 * таймлайн из-за копирования незачем, да и переживать перезагрузку страницы
 * буферу обмена не положено.
 */
/** Скопированные ключи: вид настройки и ключи по показателям, время — от первого. */
let keyClipboard: { kind: string; fields: Record<string, AnimKey[]> } | null = null

/** Скопированные эффекты вместе с ключами их настроек. */
let effectClipboard: { effects: ClipEffect[]; keys: Record<string, AnimKey[]> } | null = null
/**
 * Вид и место скопированной надписи: `TEXT_STYLE_FIELDS`, вид выделения,
 * было ли оно «слово за словом» (`timed`) и положение с его ключами.
 */
let textStyleClipboard: {
  fields: Partial<ComposeClip>
  highlight: Omit<TextHighlight, 'start' | 'end'> | null
  timed: boolean
  /** Время слов — по речи: у целей его расставит «Время по речи». */
  speech: boolean
  place: Pick<ComposeClip, 'x' | 'y'> & { anim: Partial<Record<'x' | 'y', AnimKey[]>> }
} | null = null

/**
 * Что переносит «Вставить вид надписи»: всё, что про вид букв. Текст, место,
 * время и выделенные слова у каждой надписи свои — их не трогаем.
 */
const TEXT_STYLE_FIELDS = [
  'font', 'bold', 'italic', 'fontSize', 'textColor', 'align',
  'strokeOn', 'stroke', 'strokeColor',
  'shadowOn', 'shadowX', 'shadowY', 'shadowColor', 'shadowAlpha', 'shadowBlur',
  'box', 'boxColor', 'boxAlpha', 'boxPad', 'boxRadius',
] as const

/** Вид настройки эффекта по имени группы: «fx.<id>.strength» → «<тип>.strength». */
function effectOf(group: string): string {
  const [, id, param] = group.split('.')
  for (const track of useCompose.getState().tracks) {
    for (const clip of track.clips) {
      const effect = (clip.effects ?? []).find((item) => item.id === id)
      if (effect) return `fx:${effect.type}.${param}`
    }
  }
  return group
}

let clipboard: { clip: ComposeClip; trackId: string }[] = []

const HISTORY_LIMIT = 60
const history: Saved[] = []
const future: Saved[] = []

let counter = 0
const nextId = () => `c${Date.now().toString(36)}${(counter++).toString(36)}`

/** Клипы дорожки по порядку. */
const ordered = (clips: ComposeClip[]) => [...clips].sort((a, b) => a.start - b.start)

/**
 * Клипы на дорожке могут перекрываться.
 *
 * Первый заход расталкивал соседей, чтобы наложений не было вовсе, — и
 * перетаскивание стало мучением: кусок, который на полсекунды больше щели,
 * расталкивал всё вокруг вместо того, чтобы просто лечь внахлёст. Теперь
 * клип ложится ровно туда, куда его принесли.
 *
 * Кто кого перекрывает, решает время: клип, начинающийся позже, лежит выше.
 * Это же даёт перетекание — у верхнего достаточно потянуть уголок появления,
 * и он проступит сквозь нижний. Звук в месте наложения складывается, как в
 * монтажных программах.
 */

/**
 * Подтягивает звук ролика под его картинку.
 *
 * Ведущий в связке — видеоклип: звук ходит за картинкой, а не наоборот. Без
 * этого они разъезжались, стоило вставить что-нибудь между роликами — на
 * видеодорожке соседи расступались, а их звук оставался на прежнем месте.
 */
function syncLinked(tracks: ComposeTrack[]): ComposeTrack[] {
  const leaders = new Map<string, ComposeClip>()
  for (const track of tracks) {
    if (track.kind !== 'video') continue
    for (const clip of track.clips) {
      if (clip.groupId) leaders.set(clip.groupId, clip)
    }
  }
  if (!leaders.size) return tracks

  return tracks.map((track) => {
    if (track.kind === 'video') return track
    let changed = false
    const clips = track.clips.map((clip) => {
      const lead = clip.groupId ? leaders.get(clip.groupId) : undefined
      // Подтягиваем только родную дорожку ролика — тот же самый файл. В
      // группе, собранной руками, у каждого клипа своё место: музыка не
      // должна прыгать под картинку только потому, что они в одной группе.
      if (!lead || lead.source !== clip.source) return clip
      const speed = lead.speed ?? 1
      const maxDur =
        clip.sourceDuration > 0
          ? Math.max(0.05, (clip.sourceDuration - lead.sourceIn) / speed)
          : lead.duration
      const leadAtEnd =
        lead.sourceDuration > 0 &&
        lead.sourceIn + lead.duration * speed >= lead.sourceDuration - 1e-3
      // Если аудиодорожка в исходнике короче видео (или длиннее при нетронутом
      // конце видео), не прячем реальный хвост — оставляем честную длину.
      const targetDuration =
        leadAtEnd && clip.duration > lead.duration
          ? Math.min(clip.duration, maxDur)
          : Math.min(lead.duration, maxDur)
      if (
        lead.start === clip.start &&
        Math.abs(targetDuration - clip.duration) < 1e-6 &&
        lead.sourceIn === clip.sourceIn &&
        (lead.speed ?? 1) === (clip.speed ?? 1)
      ) {
        return clip
      }
      changed = true
      return {
        ...clip,
        start: lead.start,
        duration: targetDuration,
        sourceIn: lead.sourceIn,
        speed: lead.speed,
      }
    })
    return changed ? { ...track, clips } : track
  })
}

/** Раскладка после любой правки: расталкивание плюс связки. */
function settle(tracks: ComposeTrack[]): ComposeTrack[] {
  return syncLinked(tracks)
}

/**
 * Куда сдвинуть клип, чтобы он не лёг поверх чужого перехода.
 *
 * Занятыми считаются только те куски времени, где **уже** лежат два клипа:
 * один сосед — это переход, и наезжать на него можно. Ищем ближайшее место
 * слева или справа, чтобы клип уехал как можно меньше.
 */
function escapeCrowd(clip: ComposeClip, others: ComposeClip[]): number {
  const busy: { from: number; to: number }[] = []
  for (let i = 0; i < others.length; i++) {
    for (let j = i + 1; j < others.length; j++) {
      const from = Math.max(others[i].start, others[j].start)
      const to = Math.min(
        others[i].start + others[i].duration,
        others[j].start + others[j].duration,
      )
      if (to - from > 1e-6) busy.push({ from, to })
    }
  }
  const fits = (start: number) =>
    !busy.some((zone) => start < zone.to - 1e-6 && start + clip.duration > zone.from + 1e-6)

  if (fits(clip.start)) return 0

  let best: number | null = null
  for (const zone of busy) {
    for (const start of [zone.to, zone.from - clip.duration]) {
      if (start < 0 || !fits(start)) continue
      const delta = start - clip.start
      if (best === null || Math.abs(delta) < Math.abs(best)) best = delta
    }
  }
  return best ?? 0
}

/** Первый кусок времени под клипом, где уже лежат двое. */
function crowdedUnder(
  clip: ComposeClip,
  others: ComposeClip[],
): { from: number; to: number } | null {
  const end = clip.start + clip.duration
  for (let i = 0; i < others.length; i++) {
    for (let j = i + 1; j < others.length; j++) {
      const from = Math.max(others[i].start, others[j].start, clip.start)
      const to = Math.min(
        others[i].start + others[i].duration,
        others[j].start + others[j].duration,
        end,
      )
      if (to - from > 1e-6) return { from, to }
    }
  }
  return null
}

/** Дополняет выбор соседями по группе. */
export function withGroups(tracks: ComposeTrack[], ids: string[]): string[] {
  const all = tracks.flatMap((track) => track.clips)
  const links = new Set(
    all.filter((clip) => ids.includes(clip.id)).map((clip) => clip.groupId).filter(Boolean),
  )
  if (!links.size) return ids
  const family = new Set(ids)
  for (const clip of all) {
    if (clip.groupId && links.has(clip.groupId)) family.add(clip.id)
  }
  return [...family]
}

/** Мелкая настройка окна: запоминаем, но в файл проекта не кладём. */
function remember(key: string, value: string): void {
  try {
    localStorage.setItem(key, value)
  } catch {
    // Приватный режим браузера — тогда просто не запомним.
  }
}

function recall(key: string, fallback: number): number {
  try {
    const saved = Number(localStorage.getItem(key))
    return Number.isFinite(saved) && saved > 0 ? saved : fallback
  } catch {
    return fallback
  }
}

export const useCompose = create<State>((set, get) => ({
  ...loadSaved(),
  playhead: 0,
  cue: null,
  playbackActive: false,
  selected: [],
  picked: [],
  projectName: '',
  scale: 60,
  compact: (() => {
    try {
      return localStorage.getItem('sgh.composeCompact') === '1'
    } catch {
      return false
    }
  })(),
  headWidth: recall('sgh.composeHead', 150),
  refresh: 0,
  textSelection: null,
  setTextSelection: (selection) => set({ textSelection: selection }),
  masking: null,
  setMasking: (id) => {
    if (id) {
      const clip = get().findClip(id)?.clip
      const { playhead } = get()
      if (clip && (playhead < clip.start || playhead >= clip.start + clip.duration)) {
        set({ playhead: clip.start + clip.duration / 2 })
      }
      get().ensureKey(id, 'mask')
      get().setAnimFocus('mask')
      return
    }
    if (get().animFocus === 'mask') get().setAnimFocus(null)
    else set({ masking: null })
  },
  cropping: null,
  setCropping: (id) => {
    if (id) {
      // Рамку обрезки видно, только когда клип под иглой: иначе режешь
      // вслепую. Игла вне клипа — переводим её в его середину.
      const clip = get().findClip(id)?.clip
      const { playhead } = get()
      if (clip && (playhead < clip.start || playhead >= clip.start + clip.duration)) {
        set({ playhead: clip.start + clip.duration / 2 })
      }
      // Нажали «Обрезать» — на таймлайне сразу ключ под иглой. Один ключ —
      // одна обрезка на весь клип; поставят второй в другом месте — обрезка
      // будет меняться между ними.
      get().ensureKey(id, 'crop')
      get().setAnimFocus('crop')
      return
    }
    if (get().animFocus === 'crop') get().setAnimFocus(null)
    else set({ cropping: null })
  },
  bumpRefresh: () => set({ refresh: get().refresh + 1 }),
  missing: [],
  missingAlert: 0,
  opened: 0,
  undoDepth: 0,
  redoDepth: 0,

  setQuality(quality) {
    const { shape, turned } = get()
    set({ quality, custom: false, ...frameSize(quality, shape, turned) })
    save(get())
  },

  setShape(shape) {
    const { quality, turned } = get()
    set({ shape, custom: false, ...frameSize(quality, shape, turned) })
    save(get())
  },

  setTurned(turned) {
    const { quality, shape } = get()
    set({ turned, custom: false, ...frameSize(quality, shape, turned) })
    save(get())
  },

  setCustomSize(width, height) {
    // Нечётные размеры кодировщики не принимают.
    const even = (value: number) => Math.max(16, Math.round(value / 2) * 2)
    const size = { width: even(width), height: even(height) }
    set({ ...size, custom: true })
    rememberCustom(size)
    save(get())
  },

  useCustom(custom) {
    if (custom) {
      set({ custom: true, ...(recallCustom() ?? {}) })
    } else {
      const { quality, shape, turned } = get()
      set({ custom: false, ...frameSize(quality, shape, turned) })
    }
    save(get())
  },

  fitToSource(width, height) {
    const wanted = sourceFrame(width, height)
    // Совпал с готовым набором — ставим его: так в настройках кадра
    // подсвечено понятное «1080p, 16:9», а не безликое «Свой».
    for (const quality of FRAME_QUALITY) {
      for (const { value: shape } of FRAME_SHAPES) {
        for (const turned of [false, true]) {
          const size = frameSize(quality, shape, turned)
          if (size.width === wanted.width && size.height === wanted.height) {
            set({ quality, shape, turned, custom: false, ...size })
            save(get())
            return
          }
        }
      }
    }
    set({ ...wanted, custom: true })
    rememberCustom(wanted)
    save(get())
  },

  setFps(fps) {
    // Игла стоит на кадре — после смены частоты встаёт на кадр новой сетки.
    const { playhead } = get()
    set({ fps, playhead: Math.max(0, Math.round(playhead * fps) / fps) })
    save(get())
  },

  setPlayhead(at, exact = false) {
    // Обычно игла стоит на кадре, а не между ними: иначе ключ или разрез
    // ложатся в середину кадра, и попасть в последний кадр сцены нельзя.
    // Когда игла прилипла к краю клипа, метке, ключу или встала по End —
    // оставляем точное время, чтобы можно было попасть ровно в конец видео.
    const fps = get().fps || 30
    const snapped = exact
      ? Math.max(0, Math.round(at * 10000) / 10000)
      : Math.max(0, Math.round(at * fps) / fps)
    // Во время просмотра красной иглой правит проигрыватель — человек
    // двигает белую: с неё и начнётся следующий просмотр.
    if (get().playbackActive) set({ cue: snapped })
    else set({ playhead: snapped })
  },

  moveHead(at) {
    set({ playhead: Math.max(0, at) })
  },

  setPlayback(on, returnToCue = false) {
    if (on) {
      set({ playbackActive: true, cue: get().playhead })
      return
    }
    const { cue } = get()
    if (returnToCue) {
      set({ playbackActive: false, cue: null, ...(cue !== null ? { playhead: cue } : {}) })
      return
    }
    // Пауза — останавливаемся ровно там, куда дошла игла (привязав к сетке кадров).
    const fps = get().fps || 30
    const snapped = Math.max(0, Math.round(get().playhead * fps) / fps)
    set({ playbackActive: false, cue: null, playhead: snapped })
  },

  setScale(scale) {
    // Нижний предел здесь только страховочный: настоящий считает таймлайн —
    // он знает и длину монтажа, и ширину окна, а хранилище нет.
    set({ scale: Math.min(MAX_SCALE, Math.max(0.05, scale)) })
  },

  // Как человеку удобно смотреть — не часть монтажа, поэтому в файл проекта
  // это не идёт, но между запусками помнить надо.
  setCompact(compact) {
    set({ compact })
    remember('sgh.composeCompact', compact ? '1' : '0')
  },

  setHeadWidth(headWidth) {
    set({ headWidth })
    remember('sgh.composeHead', String(headWidth))
  },

  mark() {
    history.push(toSaved(get()))
    if (history.length > HISTORY_LIMIT) history.shift()
    future.length = 0
    set({ undoDepth: history.length, redoDepth: 0 })
  },

  undo() {
    // Пропускаем снимки, в которых ничего не менялось: отметка ставится по
    // нажатию мыши, а нажать можно и не сдвинув ничего. Иначе первое Ctrl+Z
    // выглядело бы так, будто оно не сработало.
    const current = toSaved(get())
    const now = JSON.stringify(current)
    let was = history.pop()
    while (was && JSON.stringify(was) === now) was = history.pop()
    if (!was) {
      set({ undoDepth: history.length })
      return
    }
    future.push(current)
    if (future.length > HISTORY_LIMIT) future.shift()
    // Игла и выделение не восстанавливаются: клипа, который был выбран, после
    // отмены может и не быть, а игла к правке отношения не имеет.
    set({ ...normalize(was), selected: [], undoDepth: history.length, redoDepth: future.length })
    save(get())
  },

  redo() {
    const current = toSaved(get())
    const now = JSON.stringify(current)
    let next = future.pop()
    while (next && JSON.stringify(next) === now) next = future.pop()
    if (!next) {
      set({ redoDepth: future.length })
      return
    }
    history.push(current)
    if (history.length > HISTORY_LIMIT) history.shift()
    set({ ...normalize(next), selected: [], undoDepth: history.length, redoDepth: future.length })
    save(get())
  },

  canUndo() {
    return history.length > 0
  },

  canRedo() {
    return future.length > 0
  },

  setProjectName(name) {
    set({ projectName: name })
  },


  selectAll() {
    set((state) => ({
      selected: state.tracks.flatMap((track) => track.clips).map((clip) => clip.id),
    }))
  },

  select(ids) {
    // Группа — одно целое: взяв один клип, берём и его соседей. Иначе
    // выделенным выглядит только ролик, а его звуковая дорожка — нет, хотя
    // двигаются, режутся и удаляются они вместе.
    //
    // Заодно помним, что человек выбрал сам: без этого после разрыва группы
    // не понять, какой клип брали в руки, а какой приехал за компанию.
    const nextSelected = withGroups(get().tracks, ids)
    const curSel = get().textSelection
    const keepTextSel = curSel && nextSelected.includes(curSel.clipId) ? curSel : null
    set({ picked: ids, selected: nextSelected, textSelection: keepTextSel })
    // Выбрали клип — колонка показывает его, а не эффекты дорожки.
    if (ids.length && get().trackFx) set({ trackFx: null })
  },

  // --- метки отрезка сборки ---------------------------------------------
  setLoudnorm(value) {
    set({ loudnorm: value })
    save(get())
  },

  setRecordFolder(folder) {
    set({ recordFolder: folder })
    save(get())
  },

  setSpeechLanguage(language) {
    set({ speechLanguage: language })
    save(get())
  },

  setSpeechTrack(id) {
    set({ speechTrack: id })
    save(get())
  },

  setMasterVolume(value) {
    set({ masterVolume: Math.min(MAX_GAIN, Math.max(0, value)) })
    save(get())
  },

  markIn() {
    const { playhead, renderOut } = get()
    set({
      renderIn: playhead,
      // Метка начала позже конца — конец сбрасываем, иначе отрезок пустой.
      renderOut: renderOut !== null && renderOut <= playhead ? null : renderOut,
    })
    save(get())
  },

  markOut() {
    const { playhead, renderIn } = get()
    set({
      renderOut: playhead,
      renderIn: renderIn !== null && renderIn >= playhead ? null : renderIn,
    })
    save(get())
  },

  clearMarks() {
    set({ renderIn: null, renderOut: null })
    save(get())
  },

  addPointMarker(at, label = '') {
    const pos = Math.max(0, Math.round((at ?? get().playhead) * 1000) / 1000)
    const existing = (get().markers ?? []).find(
      (item) => item.kind === 'point' && Math.abs(item.at - pos) < 0.02,
    )
    if (existing) return existing.id
    get().mark()
    const id = nextId()
    const marker: TimelineMarker = { id, kind: 'point', at: pos, label }
    set((state) => ({ markers: [...(state.markers ?? []), marker] }))
    save(get())
    return id
  },

  addRangeMarker(at, label = '') {
    const { playhead, renderIn, renderOut, duration } = get()
    let from: number
    let to: number
    if (renderIn !== null || renderOut !== null) {
      from = Math.max(0, Math.round((renderIn ?? 0) * 1000) / 1000)
      to = Math.max(from, Math.round((renderOut ?? duration()) * 1000) / 1000)
      const existing = (get().markers ?? []).find(
        (item) =>
          item.kind === 'range' &&
          Math.abs(item.at - from) < 0.02 &&
          Math.abs((item.end ?? item.at) - to) < 0.02,
      )
      if (existing) return existing.id
    } else {
      const pos = Math.max(0, Math.round((at ?? playhead) * 1000) / 1000)
      const existing = (get().markers ?? []).find(
        (item) =>
          item.kind === 'range' &&
          (Math.abs(item.at - pos) < 0.02 || Math.abs((item.end ?? item.at) - pos) < 0.02),
      )
      if (existing) return existing.id
      from = pos
      to = pos
    }
    get().mark()
    const id = nextId()
    const marker: TimelineMarker = {
      id,
      kind: 'range',
      at: from,
      end: to,
      label,
    }
    set((state) => ({ markers: [...(state.markers ?? []), marker] }))
    save(get())
    return id
  },

  updateMarker(id, patch) {
    set((state) => ({
      markers: (state.markers ?? []).map((item) => (item.id === id ? { ...item, ...patch } : item)),
    }))
    save(get())
  },

  removeMarker(id) {
    get().mark()
    set((state) => ({
      markers: (state.markers ?? []).filter((item) => item.id !== id),
    }))
    save(get())
  },

  // --- клипы -------------------------------------------------------------
  addClip(clip, trackId) {
    get().mark()
    const id = nextId()
    set((state) => {
      // Звук ложится на звуковую дорожку, картинки и видео — на видеодорожку,
      // даже если бросили мимо или на пустое место: на чужой дорожке клип всё
      // равно не прозвучит и не покажется. Если подходящей дорожки нет — заводим её сами.
      const wanted = clip.kind === 'audio' ? 'audio' : 'video'
      const asked = trackId ? state.tracks.find((track) => track.id === trackId) : undefined
      const end = clip.start + clip.duration
      const isFree = (track: ComposeTrack) =>
        !track.clips.some((item) => item.start < end - 1e-6 && item.start + item.duration > clip.start + 1e-6)
      const matching = state.tracks.filter((track) => track.kind === wanted)
      const freePick =
        wanted === 'video'
          ? [...matching].reverse().find(isFree)
          : matching.find(isFree)
      let nextTracks = state.tracks
      let target =
        asked && asked.kind === wanted
          ? asked
          : freePick ?? matching[0]
      if (!target && nextTracks.length < MAX_TRACKS) {
        target = { id: nextId(), kind: wanted, clips: [], level: 1 }
        nextTracks = wanted === 'video' ? [target, ...nextTracks] : [...nextTracks, target]
      }
      if (!target) return state
      return {
        tracks: settle(
          nextTracks.map((track) =>
            track.id === target!.id
              ? { ...track, clips: [...track.clips, { ...clip, id }] }
              : track,
          ),
        ),
        selected: [id],
      }
    })
    save(get())
    return id
  },

  /**
   * Кладёт заливку — от неё не нужно ни файла, ни медиатеки.
   *
   * Без дорожки встаёт на нижнюю видеодорожку: заливку чаще всего кладут под
   * остальное. Длина — как у картинки по умолчанию, дальше её тянут.
   */
  addText(trackId, at) {
    const start = Math.round((at ?? get().playhead) * 100) / 100
    const { target, created } = freeVideoTrack(trackId, start, DEFAULT_TEXT_SECONDS)
    const state = get()
    // Надпись ложится там же, где стоит игла, и живёт три секунды — обычная
    // длина субтитра. Дальше её тянут за край, как всё остальное.
    const id = get().addClip(
      {
        source: '',
        name: TEXT_DEFAULTS.text,
        kind: 'text',
        start,
        duration: DEFAULT_TEXT_SECONDS,
        sourceIn: 0,
        sourceDuration: 0,
        hasAudio: false,
        volume: 1,
        fadeIn: 0,
        fadeOut: 0,
        muted: true,
        opacity: 1,
        zoom: 1,
        size: 1,
        sizeY: 0,
        ratio: 0,
        // Надпись рождается посередине кадра: субтитры — лишь один из
        // случаев, а заголовки и подписи ставят куда угодно. Отсюда её
        // видно сразу, куда бы её потом ни понесли.
        x: 0.5,
        y: 0.5,
        ...TEXT_DEFAULTS,
        ...effectDefaults(state.height),
      },
      target?.id,
    )
    // Новая дорожка и надпись на ней — одно действие: снимок, который addClip
    // сделал уже с пустой дорожкой, убираем, чтобы Ctrl+Z снимал всё разом.
    if (created) history.pop()
    return id
  },

  addCaptions(items) {
    if (!items.length) return []
    get().mark()
    const state = get()
    // Своя дорожка сверху: на чужой надписи легли бы поверх клипов, а
    // соседние на одной дорожке стали бы переходами.
    let track: ComposeTrack | undefined
    if (state.tracks.length < MAX_TRACKS) {
      track = { id: nextId(), kind: 'video', clips: [], level: 1, name: 'Субтитры' }
    }
    const clips: ComposeClip[] = items.map((item) => ({
      id: nextId(),
      source: '',
      name: TEXT_DEFAULTS.text,
      kind: 'text',
      start: 0,
      duration: DEFAULT_TEXT_SECONDS,
      sourceIn: 0,
      sourceDuration: 0,
      hasAudio: false,
      volume: 1,
      fadeIn: 0,
      fadeOut: 0,
      muted: true,
      opacity: 1,
      zoom: 1,
      size: 1,
      sizeY: 0,
      ratio: 0,
      x: 0.5,
      y: 0.5,
      ...TEXT_DEFAULTS,
      ...effectDefaults(state.height),
      ...item,
    }))
    set((now) => {
      if (track) return { tracks: settle([{ ...track, clips }, ...now.tracks]), selected: clips.map((clip) => clip.id) }
      const top = now.tracks.find((one) => one.kind === 'video')
      return {
        tracks: settle(now.tracks.map((one) => (one.id === top?.id ? { ...one, clips: [...one.clips, ...clips] } : one))),
        selected: clips.map((clip) => clip.id),
      }
    })
    save(get())
    return clips.map((clip) => clip.id)
  },

  addColor(color, trackId, at) {
    // Как и надпись — на свободное место, а не внутрь клипа.
    const start = Math.round((at ?? get().playhead) * 100) / 100
    const { target, created } = freeVideoTrack(trackId, start, DEFAULT_FILL_SECONDS)
    const state = get()
    const id = get().addClip(
      {
        source: '',
        name: 'Заливка',
        kind: 'color',
        color,
        start,
        duration: DEFAULT_FILL_SECONDS,
        sourceIn: 0,
        sourceDuration: 0,
        hasAudio: false,
        volume: 1,
        fadeIn: 0,
        fadeOut: 0,
        muted: true,
        opacity: 1,
        zoom: 1,
        size: 1,
        sizeY: 0,
        ratio: 0,
        x: 0.5,
        y: 0.5,
        radius: 0,
        strokeOn: false,
        strokeColor: '#ffffff',
        shadowOn: false,
        shadowColor: '#000000',
        ...effectDefaults(state.height),
      },
      target?.id,
    )
    if (created) history.pop()
    return id
  },

  addEffectLayer(trackId, at) {
    const start = Math.round((at ?? get().playhead) * 100) / 100
    const { target, created } = freeVideoTrack(trackId, start, DEFAULT_FILL_SECONDS)
    const state = get()
    const id = get().addClip(
      {
        source: '',
        name: 'Корректирующий клип',
        kind: 'effect',
        start,
        duration: DEFAULT_FILL_SECONDS,
        sourceIn: 0,
        sourceDuration: 0,
        hasAudio: false,
        volume: 1,
        fadeIn: 0,
        fadeOut: 0,
        muted: true,
        opacity: 1,
        zoom: 1,
        size: 1,
        sizeY: 0,
        ratio: 0,
        x: 0.5,
        y: 0.5,
        ...effectDefaults(state.height),
      },
      target?.id,
    )
    if (created) history.pop()
    return id
  },

  addOcrBatch(lanes, aboveTrackId = null) {
    if (!lanes.length) return []
    get().mark()
    const state = get()
    const addedIds: string[] = []

    const makeClip = (item: Partial<ComposeClip>): ComposeClip => {
      const id = nextId()
      addedIds.push(id)
      const isText = item.kind === 'text'
      const isColor = item.kind === 'color'
      return {
        id,
        source: '',
        name: isText ? TEXT_DEFAULTS.text : isColor ? 'Заливка' : 'Корректирующий клип',
        kind: 'text',
        start: 0,
        duration: DEFAULT_TEXT_SECONDS,
        sourceIn: 0,
        sourceDuration: 0,
        hasAudio: false,
        volume: 1,
        fadeIn: 0,
        fadeOut: 0,
        muted: true,
        opacity: 1,
        zoom: 1,
        size: 1,
        sizeY: 0,
        ratio: 0,
        x: 0.5,
        y: 0.5,
        ...(isText ? TEXT_DEFAULTS : {}),
        ...(isColor ? { color: '#000000', radius: 0, strokeOn: false, strokeColor: '#ffffff', shadowOn: false, shadowColor: '#000000' } : {}),
        ...effectDefaults(state.height),
        ...item,
      }
    }

    const baseOf = (name: string) => name.replace(/\s+\d+$/, '').trim()
    const matchesBase = (trackName: string | undefined, base: string) => {
      const n = (trackName ?? '').trim()
      return n === base || n.startsWith(`${base} `)
    }
    const laneFits = (existing: ComposeClip[], incoming: ComposeClip[]) =>
      !incoming.some((a) =>
        existing.some((b) => a.start < b.start + b.duration - 0.005 && b.start < a.start + a.duration - 0.005),
      )

    const prepared = lanes
      .map((lane) => {
        const clips = lane.clips.map(makeClip)
        const role: 'text' | 'overlay' =
          lane.role ?? (clips[0]?.kind === 'text' ? 'text' : 'overlay')
        return { name: lane.name, base: baseOf(lane.name), role, clips }
      })
      .filter((lane) => lane.clips.length > 0)
    if (!prepared.length) return []

    // Сначала раскладываем перекрытия (Заливка/Ретушь/Размытие), потом текст:
    // так можно переиспользовать свободные существующие OCR-дорожки сверху, не
    // плодя дубликаты и не вклинивая новые дорожки между чужими видео.
    set((now) => {
      let nextTracks = now.tracks.map((track) => ({ ...track, clips: [...track.clips] }))
      const anchorIdx = () =>
        aboveTrackId ? nextTracks.findIndex((one) => one.id === aboveTrackId) : -1
      const uniqueName = (base: string) => {
        const used = new Set(nextTracks.map((t) => (t.name ?? '').trim()))
        if (!used.has(base)) return base
        let n = 2
        while (used.has(`${base} ${n}`)) n += 1
        return `${base} ${n}`
      }
      const isTextTrack = (track: ComposeTrack) =>
        track.kind === 'video' && matchesBase(track.name, 'Текст')

      const usedOverlayIds = new Set<string>()
      const usedTextIds = new Set<string>()
      const overlayLanes = prepared.filter((lane) => lane.role === 'overlay')
      const textLanes = prepared.filter((lane) => lane.role === 'text')

      // 1. Перекрытия: ищем свободную одноимённую дорожку выше видео и ниже всех «Текст».
      const newOverlays: ComposeTrack[] = []
      for (const lane of overlayLanes) {
        const aIdx = anchorIdx()
        const maxIdx = aIdx >= 0 ? aIdx : nextTracks.filter((t) => t.kind === 'video').length
        const lowestTextIdx = nextTracks.reduce(
          (best, track, idx) => (isTextTrack(track) ? idx : best),
          -1,
        )
        const reusable = nextTracks.find(
          (track, idx) =>
            track.kind === 'video' &&
            idx < maxIdx &&
            idx > lowestTextIdx &&
            !usedOverlayIds.has(track.id) &&
            matchesBase(track.name, lane.base) &&
            laneFits(track.clips, lane.clips),
        )
        if (reusable) {
          reusable.clips.push(...lane.clips)
          usedOverlayIds.add(reusable.id)
        } else {
          const created: ComposeTrack = {
            id: nextId(),
            kind: 'video',
            clips: lane.clips,
            level: 1,
            name: uniqueName(lane.base),
          }
          newOverlays.push(created)
          usedOverlayIds.add(created.id)
        }
      }
      if (newOverlays.length) {
        // Вставляем новые перекрытия сразу под существующими дорожками «Текст» (или в самый верх).
        const lowestTextIdx = nextTracks.reduce(
          (best, track, idx) => (isTextTrack(track) ? idx : best),
          -1,
        )
        const insertOverlayAt = lowestTextIdx >= 0 ? lowestTextIdx + 1 : 0
        nextTracks = [
          ...nextTracks.slice(0, insertOverlayAt),
          ...newOverlays,
          ...nextTracks.slice(insertOverlayAt),
        ]
      }

      // 2. Текст: ищем свободную дорожку «Текст» выше видео и выше всех выбранных перекрытий.
      const newTexts: ComposeTrack[] = []
      for (const lane of textLanes) {
        const aIdx = anchorIdx()
        const videoCount = nextTracks.filter((t) => t.kind === 'video').length
        let limitIdx = aIdx >= 0 ? aIdx : videoCount
        nextTracks.forEach((track, idx) => {
          if (usedOverlayIds.has(track.id)) limitIdx = Math.min(limitIdx, idx)
        })
        const reusable = nextTracks.find(
          (track, idx) =>
            track.kind === 'video' &&
            idx < limitIdx &&
            !usedTextIds.has(track.id) &&
            matchesBase(track.name, lane.base) &&
            laneFits(track.clips, lane.clips),
        )
        if (reusable) {
          reusable.clips.push(...lane.clips)
          usedTextIds.add(reusable.id)
        } else {
          const created: ComposeTrack = {
            id: nextId(),
            kind: 'video',
            clips: lane.clips,
            level: 1,
            name: uniqueName(lane.base),
          }
          newTexts.push(created)
          usedTextIds.add(created.id)
        }
      }
      if (newTexts.length) {
        // Новые текстовые дорожки всегда встают в самый верх, не раздвигая видео в середине.
        nextTracks = [...newTexts, ...nextTracks]
      }

      return { tracks: settle(nextTracks), selected: addedIds }
    })
    save(get())
    return addedIds
  },

  /**
   * Кладёт ролик вместе со всеми его встроенными звуковыми дорожками:
   * картинку на видеодорожку, каждую озвучку — отдельным клипом на свою
   * звуковую дорожку (при необходимости создаются новые дорожки). Все части
   * связаны одной группой, поэтому двигаются и режутся синхронно.
   */
  addPair(video, trackId, audioTracks) {
    get().mark()
    const groupId = nextId()
    const videoId = nextId()
    const streams =
      audioTracks && audioTracks.length > 0
        ? audioTracks
        : [{ index: 0, label: undefined, duration: undefined }]
    set((state) => {
      const end = video.start + video.duration
      const isFree = (track: ComposeTrack) =>
        !track.clips.some((item) => item.start < end - 1e-6 && item.start + item.duration > video.start + 1e-6)
      let nextTracks = [...state.tracks]
      const videoMatches = nextTracks.filter((track) => track.kind === 'video')
      let videoTrack =
        (trackId ? nextTracks.find((track) => track.id === trackId && track.kind === 'video') : undefined) ??
        [...videoMatches].reverse().find(isFree) ??
        videoMatches[0]
      if (!videoTrack && nextTracks.length < MAX_TRACKS) {
        videoTrack = { id: nextId(), kind: 'video', clips: [], level: 1 }
        nextTracks = [videoTrack, ...nextTracks]
      }

      const usedAudioTrackIds = new Set<string>()
      const placements: { trackId: string; clip: ComposeClip }[] = []
      const multi = streams.length > 1
      for (const stream of streams) {
        const audioMatches = nextTracks.filter(
          (track) => track.kind === 'audio' && !usedAudioTrackIds.has(track.id),
        )
        let audioTrack = audioMatches.find(isFree)
        if (!audioTrack && nextTracks.length < MAX_TRACKS) {
          audioTrack = { id: nextId(), kind: 'audio', clips: [], level: 1 }
          nextTracks = [...nextTracks, audioTrack]
        }
        if (!audioTrack) {
          audioTrack = audioMatches[0] ?? nextTracks.find((track) => track.kind === 'audio')
        }
        if (!audioTrack) break
        usedAudioTrackIds.add(audioTrack.id)
        const suffix = stream.label || `Дорожка ${stream.index + 1}`
        const soundLength =
          stream.duration && stream.duration > 0
            ? stream.duration
            : video.sourceDuration || video.duration
        const sound: ComposeClip = {
          ...video,
          id: nextId(),
          kind: 'audio',
          name: multi ? `${video.name} · ${suffix}` : video.name,
          audioTrack: stream.index,
          duration: Math.max(0.05, soundLength),
          sourceDuration: soundLength,
          groupId,
          muted: false,
        }
        placements.push({ trackId: audioTrack.id, clip: sound })
      }

      return {
        tracks: settle(
          nextTracks.map((track) => {
            if (track.id === videoTrack?.id) {
              const clip: ComposeClip = {
                ...video,
                id: videoId,
                groupId,
                muted: placements.length > 0,
              }
              return { ...track, clips: [...track.clips, clip] }
            }
            const added = placements.filter((p) => p.trackId === track.id).map((p) => p.clip)
            if (added.length > 0) {
              return { ...track, clips: [...track.clips, ...added] }
            }
            return track
          }),
        ),
        selected: [videoId],
      }
    })
    save(get())
    return videoId
  },

  /** Кладёт отдельный многодорожечный аудиофайл (.mka и т.п.) сразу всеми дорожками. */
  addAudioTracks(base, audioTracks, trackId) {
    get().mark()
    const groupId = nextId()
    let firstId = ''
    const streams =
      audioTracks.length > 0
        ? audioTracks
        : [{ index: 0, label: undefined, duration: undefined }]
    set((state) => {
      const end = base.start + base.duration
      const isFree = (track: ComposeTrack) =>
        !track.clips.some((item) => item.start < end - 1e-6 && item.start + item.duration > base.start + 1e-6)
      let nextTracks = [...state.tracks]
      const usedAudioTrackIds = new Set<string>()
      const placements: { trackId: string; clip: ComposeClip }[] = []
      const multi = streams.length > 1
      streams.forEach((stream, idx) => {
        const audioMatches = nextTracks.filter(
          (track) => track.kind === 'audio' && !usedAudioTrackIds.has(track.id),
        )
        let audioTrack =
          (idx === 0 && trackId
            ? nextTracks.find((track) => track.id === trackId && track.kind === 'audio')
            : undefined) ?? audioMatches.find(isFree)
        if (!audioTrack && nextTracks.length < MAX_TRACKS) {
          audioTrack = { id: nextId(), kind: 'audio', clips: [], level: 1 }
          nextTracks = [...nextTracks, audioTrack]
        }
        if (!audioTrack) {
          audioTrack = audioMatches[0] ?? nextTracks.find((track) => track.kind === 'audio')
        }
        if (!audioTrack) return
        usedAudioTrackIds.add(audioTrack.id)
        const id = nextId()
        if (!firstId) firstId = id
        const suffix = stream.label || `Дорожка ${stream.index + 1}`
        const soundLength =
          stream.duration && stream.duration > 0
            ? stream.duration
            : base.sourceDuration || base.duration
        placements.push({
          trackId: audioTrack.id,
          clip: {
            ...base,
            id,
            kind: 'audio',
            name: multi ? `${base.name} · ${suffix}` : base.name,
            audioTrack: stream.index,
            duration: Math.max(0.05, soundLength),
            sourceDuration: soundLength,
            groupId: multi ? groupId : undefined,
          },
        })
      })
      return {
        tracks: settle(
          nextTracks.map((track) => {
            const added = placements.filter((p) => p.trackId === track.id).map((p) => p.clip)
            return added.length > 0 ? { ...track, clips: [...track.clips, ...added] } : track
          }),
        ),
        selected: firstId ? [firstId] : [],
      }
    })
    save(get())
    return firstId
  },

  updateClip(id, patch) {
    set((state) => ({
      tracks: state.tracks.map((track) => ({
        ...track,
        clips: track.clips.map((clip) => (clip.id === id ? withStrokeScaled(clip, withSpansMoved(clip, withHighlightsMoved(clip, patch))) : clip)),
      })),
    }))
    save(get())
  },

  /** Двигает выбранные клипы (и связанные с ними) на ``shift`` секунд. */
  moveClips(ids, shift) {
    set((state) => {
      const all = state.tracks.flatMap((track) => track.clips)
      const links = new Set(
        all.filter((clip) => ids.includes(clip.id)).map((clip) => clip.groupId).filter(Boolean),
      )
      const family = all.filter(
        (clip) => ids.includes(clip.id) || (clip.groupId && links.has(clip.groupId)),
      )
      const moving = family.map((clip) => clip.id)

      // У начала таймлайна пачка едет как одно целое: если каждый клип
      // упирается в ноль сам по себе, передние встают, задние продолжают
      // ехать — и разложенное по порядку съезжается в кучу.
      const edge = family.reduce((least, clip) => Math.min(least, clip.start), Infinity)
      const step = Number.isFinite(edge) ? Math.max(shift, -edge) : shift
      if (!step) return state

      return {
        tracks: settle(
          state.tracks.map((track) => {
            const touched = track.clips.some((clip) => moving.includes(clip.id))
            if (!touched) return track
            const shifted = track.clips.map((clip) =>
              moving.includes(clip.id)
                ? { ...clip, start: Math.max(0, clip.start + step) }
                : clip,
            )
            return { ...track, clips: shifted }
          }),
        ),
      }
    })
    save(get())
  },

  resizeClip(id, start, duration, sourceIn, speed) {
    set((state) => {
      const all = state.tracks.flatMap((track) => track.clips)
      const target = all.find((clip) => clip.id === id)
      const link = target?.groupId
      const family = all
        .filter((clip) => clip.id === id || (link && clip.groupId === link))
        .map((clip) => clip.id)
      const minLen = minClipSeconds(state.fps)
      const nextStart = Math.max(0, start)
      const nextSourceIn = Math.max(0, sourceIn)
      const leftMoved = target ? Math.abs(nextStart - target.start) > 1e-6 : false

      return {
        tracks: settle(
          state.tracks.map((track) => {
            if (!track.clips.some((clip) => family.includes(clip.id))) return track
            const next = track.clips.map((clip) => {
              if (!family.includes(clip.id)) return clip
              const oldSpeed = clip.speed ?? 1
              const nextSpeed = speed !== undefined && clip.kind !== 'image' ? speed : oldSpeed
              let nextDur = Math.max(minLen, duration)
              if (clip.id !== id) {
                if (speed !== undefined && clip.kind !== 'image') {
                  nextDur = Math.max(minLen, (clip.duration * oldSpeed) / nextSpeed)
                } else if (leftMoved) {
                  nextDur = Math.max(minLen, clip.duration - (nextStart - clip.start))
                }
                if (clip.sourceDuration > 0 && clip.kind !== 'image') {
                  const maxDur = Math.max(minLen, (clip.sourceDuration - nextSourceIn) / nextSpeed)
                  nextDur = Math.min(nextDur, maxDur)
                }
              }
              return {
                ...clip,
                anim: rekey(clip, {
                  start: nextStart,
                  sourceIn: nextSourceIn,
                  speed: nextSpeed,
                }),
                start: nextStart,
                duration: nextDur,
                sourceIn: nextSourceIn,
                // Скорость у картинки и звука ролика одна: иначе губы и
                // голос разошлись бы с первой же секунды.
                ...(speed !== undefined && clip.kind !== 'image' ? { speed } : {}),
              }
            })
            return { ...track, clips: next }
          }),
        ),
      }
    })
    save(get())
  },

  /**
   * Режет клипы под иглой надвое.
   *
   * Если есть выделенные клипы — режутся только они (вместе со связанными
   * по группе половинками, чтобы видео и звук не разъехались). Если ничего
   * не выделено — режутся все клипы под иглой на всех дорожках.
   */
  splitAtPlayhead() {
    const before = get()
    const at = before.playhead
    const hadSelection = before.selected.length > 0
    const targets = hadSelection ? new Set(withGroups(before.tracks, before.selected)) : null
    // Разрез возможен вплоть до одного кадра от края клипа.
    const minLen = minClipSeconds(before.fps)
    const eps = 1e-4
    const canSplit = before.tracks.some((track) =>
      track.clips.some(
        (clip) =>
          (!targets || targets.has(clip.id)) &&
          at >= clip.start + minLen - eps &&
          at <= clip.start + clip.duration - minLen + eps,
      ),
    )
    if (!canSplit) return
    before.mark()
    const made: string[] = []
    const rightGroups = new Map<string, string>()
    set((state) => ({
      tracks: state.tracks.map((track) => {
        const next: ComposeClip[] = []
        for (const clip of track.clips) {
          const allowed = !targets || targets.has(clip.id)
          const inside =
            allowed &&
            at >= clip.start + minLen - eps &&
            at <= clip.start + clip.duration - minLen + eps
          if (!inside) {
            next.push(clip)
            continue
          }
          const passed = at - clip.start
          const rightId = nextId()
          let rightGroup: string | undefined
          if (clip.groupId) {
            rightGroup = rightGroups.get(clip.groupId)
            if (!rightGroup) {
              rightGroup = nextId()
              rightGroups.set(clip.groupId, rightGroup)
            }
          }
          const right: ComposeClip = {
            ...clip,
            id: rightId,
            start: at,
            duration: clip.duration - passed,
            // У картинки своего времени нет, а ролик продолжаем с той же точки.
            // Задом наперёд — наоборот: правая половина на таймлайне — это
            // начало отрезка файла, левая — его конец.
            sourceIn:
              clip.kind === 'image' || clip.reverse
                ? clip.sourceIn
                : clip.sourceIn + passed * speedOf(clip),
            // Половинки связаны между собой заново: старая связка осталась у
            // левых кусков, правым нужна своя.
            groupId: rightGroup,
          }
          // Ключи правой половины — от её собственного начала, на тех же кадрах.
          right.anim = rekey(clip, { start: right.start, sourceIn: right.sourceIn, speed: speedOf(clip) })
          made.push(rightId)
          next.push(
            {
              ...clip,
              duration: passed,
              ...(clip.reverse
                ? { sourceIn: clip.sourceIn + (clip.duration - passed) * speedOf(clip) }
                : {}),
            },
            right,
          )
        }
        return { ...track, clips: next }
      }),
    }))
    if (hadSelection && made.length) set({ selected: made, picked: made })
    save(get())
  },

  removeClips(ids) {
    get().mark()
    set((state) => {
      const all = state.tracks.flatMap((track) => track.clips)
      const links = new Set(
        all.filter((clip) => ids.includes(clip.id)).map((clip) => clip.groupId).filter(Boolean),
      )
      return {
        tracks: state.tracks.map((track) => ({
          ...track,
          clips: track.clips.filter(
            (clip) => !ids.includes(clip.id) && !(clip.groupId && links.has(clip.groupId)),
          ),
        })),
        selected: [],
      }
    })
    save(get())
  },

  // --- дорожки -----------------------------------------------------------
  /**
   * Добавляет дорожку.
   *
   * Видеодорожка встаёт сверху и становится верхним слоем: так же она и
   * нарисована, и так же собирается в файл. Звуковые живут ниже всех —
   * слоёв у звука нет, он просто складывается.
   */
  openGhostTrack(kind = 'video') {
    const state = get()
    if (state.tracks.length >= MAX_TRACKS) return null
    const track: ComposeTrack = { id: nextId(), kind, clips: [], level: 1, ghost: true }
    set({ tracks: kind === 'video' ? [track, ...state.tracks] : [...state.tracks, track] })
    return track.id
  },

  closeGhostTracks() {
    const state = get()
    if (!state.tracks.some((track) => track.ghost)) return
    set({
      tracks: state.tracks
        .filter((track) => !track.ghost || track.clips.length)
        .map((track) => (track.ghost ? { ...track, ghost: undefined } : track)),
    })
    save(get())
  },

  addTrack(kind) {
    get().mark()
    set((state) => {
      if (state.tracks.length >= MAX_TRACKS) return state
      const track: ComposeTrack = { id: nextId(), kind, clips: [], level: 1 }
      return {
        tracks: kind === 'video' ? [track, ...state.tracks] : [...state.tracks, track],
      }
    })
    save(get())
  },

  /**
   * Убирает дорожку вместе с тем, что на ней лежит.
   *
   * Убрать можно любую дорожку, вплоть до последней: при добавлении файла,
   * надписи или заливки программа сама заведёт нужную дорожку.
   */
  removeTrack(id) {
    get().mark()
    set((state) => {
      const going = state.tracks.find((track) => track.id === id)
      if (!going) return state
      const gone = going.clips.map((clip) => clip.id)
      return {
        tracks: state.tracks.filter((track) => track.id !== id),
        selected: state.selected.filter((clip) => !gone.includes(clip)),
        trackFx: state.trackFx === id ? null : state.trackFx,
      }
    })
    save(get())
  },

  /** Убирает сразу несколько выбранных дорожек одним шагом отмены. */
  removeTracks(ids) {
    if (!ids.length) return
    const drop = new Set(ids)
    get().mark()
    set((state) => {
      const going = state.tracks.filter((track) => drop.has(track.id))
      if (!going.length) return state
      const gone = new Set(going.flatMap((track) => track.clips.map((clip) => clip.id)))
      return {
        tracks: state.tracks.filter((track) => !drop.has(track.id)),
        selected: state.selected.filter((clip) => !gone.has(clip)),
        trackFx: state.trackFx && drop.has(state.trackFx) ? null : state.trackFx,
      }
    })
    save(get())
  },

  /**
   * Переставляет дорожку на новое место.
   *
   * Видеодорожки всегда выше звуковых: слои считаются сверху вниз, и звук,
   * оказавшийся между картинками, ломал бы этот порядок. Поэтому дорожка
   * ходит только внутри своего вида — за границу её не пускаем, а прижимаем
   * к краю соседнего блока.
   */
  moveTrack(id, to) {
    get().mark()
    set((state) => {
      const from = state.tracks.findIndex((track) => track.id === id)
      if (from < 0) return state
      const kind = state.tracks[from].kind
      const same = state.tracks
        .map((track, index) => ({ track, index }))
        .filter((item) => item.track.kind === kind)
        .map((item) => item.index)
      const limited = Math.min(Math.max(to, same[0]), same[same.length - 1])
      if (limited === from) return state
      const tracks = [...state.tracks]
      const [moved] = tracks.splice(from, 1)
      tracks.splice(limited, 0, moved)
      return { tracks }
    })
    save(get())
  },

  setTrackHeight(id, height) {
    set((state) => ({
      tracks: state.tracks.map((track) => (track.id === id ? { ...track, height } : track)),
    }))
    save(get())
  },

  renameTrack(id, name) {
    set((state) => ({
      tracks: state.tracks.map((track) =>
        track.id === id ? { ...track, name: name.slice(0, 60) } : track,
      ),
    }))
    save(get())
  },

  updateTrack(id, patch) {
    get().mark()
    set((state) => ({
      tracks: state.tracks.map((track) => (track.id === id ? { ...track, ...patch } : track)),
    }))
    save(get())
  },

  waveGainDb: (() => {
    try {
      const raw = localStorage.getItem('sgh.composeWaveGainDb')
      if (raw === null) return WAVE_GAIN_DB_DEFAULT
      const saved = Number(raw)
      return Number.isFinite(saved)
        ? Math.min(WAVE_GAIN_DB_MAX, Math.max(WAVE_GAIN_DB_MIN, saved))
        : WAVE_GAIN_DB_DEFAULT
    } catch {
      return WAVE_GAIN_DB_DEFAULT
    }
  })(),
  setWaveGainDb(value) {
    const next = Math.min(WAVE_GAIN_DB_MAX, Math.max(WAVE_GAIN_DB_MIN, value))
    set({ waveGainDb: next })
    try {
      localStorage.setItem('sgh.composeWaveGainDb', String(next))
    } catch {
      /* не запомнилось — не беда */
    }
  },

  trackFx: null,
  setTrackFx(id) {
    set({ trackFx: id })
    if (id) set({ selected: [], picked: [] })
  },

  setTrackLevel(id, level) {
    set((state) => ({
      tracks: state.tracks.map((track) =>
        track.id === id
          ? { ...track, level: Math.min(track.kind === 'audio' ? MAX_GAIN : 1, Math.max(0, level)) }
          : track,
      ),
    }))
    save(get())
  },

  /**
   * Не даёт трём клипам сойтись в одной точке дорожки.
   *
   * Наложение двух — это переход: один сменяет другой. Третий поверх перехода
   * не значит ничего: непонятно, что должно быть видно, и выглядит это
   * случайной кашей.
   *
   * Проверяем только в конце перетаскивания, а не на каждом движении мыши:
   * иначе клип упирался бы в чужой переход и не мог бы через него
   * перебраться. Не поместился — отодвигаем к ближайшему месту, где всё в
   * порядке, а не возвращаем откуда взяли.
   */
  settleOverlaps(ids) {
    if (!ids.length) return
    const state = get()
    let shift = 0
    for (const track of state.tracks) {
      for (const clip of track.clips) {
        if (!ids.includes(clip.id)) continue
        const others = track.clips.filter((item) => item.id !== clip.id)
        const delta = escapeCrowd(clip, others)
        if (Math.abs(delta) > Math.abs(shift)) shift = delta
      }
    }
    if (Math.abs(shift) > 1e-6) get().moveClips(ids, shift)
  },

  /**
   * Укорачивает клип, если, растягивая, его дотянули до чужого перехода.
   *
   * Правило то же: трое в одной точке — это каша. Растягивать можно до чужого
   * перехода, но не поверх него.
   */
  trimOverlaps(id) {
    const state = get()
    for (const track of state.tracks) {
      const clip = track.clips.find((item) => item.id === id)
      if (!clip) continue
      const zone = crowdedUnder(clip, track.clips.filter((item) => item.id !== id))
      if (!zone) return
      const end = clip.start + clip.duration
      if (clip.start <= zone.from) {
        state.resizeClip(id, clip.start, zone.from - clip.start, clip.sourceIn)
      } else {
        const shift = zone.to - clip.start
        state.resizeClip(
          id,
          zone.to,
          end - zone.to,
          clip.kind === 'image' ? 0 : Math.max(0, clip.sourceIn + shift * speedOf(clip)),
        )
      }
      return
    }
  },

  /**
   * Переносит клипы на соседние дорожки.
   *
   * Сдвигаем всех выбранных на одно и то же число дорожек, а не сваливаем их
   * на одну: иначе разложенные по слоям клипы схлопнулись бы в кучу.
   *
   * Считаем отдельно по картинке и по звуку. Если хоть одной картинке
   * переехать некуда — картинки не двигаются вовсе: половина переехала,
   * половина осталась, и то, что было разложено по слоям, перепуталось. А вот
   * звуку это не мешает: у ролика со звуком половинки лежат на разных
   * дорожках, и картинка должна переезжать между слоями, даже когда звуковых
   * дорожек всего одна и его звуку двигаться некуда.
   */
  shiftTracks(ids, delta) {
    if (!delta || !ids.length) return
    set((state) => {
      const wanted: { clip: ComposeClip; kind: 'video' | 'audio'; to: number }[] = []
      const stuck = new Set<'video' | 'audio'>()
      for (const [index, track] of state.tracks.entries()) {
        for (const clip of track.clips) {
          if (!ids.includes(clip.id)) continue
          const target = state.tracks[index + delta]
          if (!target || target.kind !== track.kind) stuck.add(track.kind)
          else wanted.push({ clip, kind: track.kind, to: index + delta })
        }
      }
      const moves = wanted.filter((move) => !stuck.has(move.kind))
      if (!moves.length) return state

      const tracks = state.tracks.map((track, index) => ({
        ...track,
        clips: [
          ...track.clips.filter((clip) => !moves.some((move) => move.clip.id === clip.id)),
          ...moves.filter((move) => move.to === index).map((move) => move.clip),
        ],
      }))
      return { tracks: settle(tracks) }
    })
    save(get())
  },

  /**
   * Собирает выбранные клипы в одну группу.
   *
   * Вместе с ними забирает и тех, кто уже был с ними в группе: у ролика это
   * его звук. Иначе группировка картинки с музыкой отрывала бы от ролика
   * собственную дорожку — и при первом же перетаскивании они разъехались бы.
   */
  groupClips(ids) {
    get().mark()
    if (ids.length < 2) return
    const groupId = nextId()
    set((state) => {
      const all = state.tracks.flatMap((track) => track.clips)
      const known = new Set(
        all.filter((clip) => ids.includes(clip.id)).map((clip) => clip.groupId).filter(Boolean),
      )
      const family = all
        .filter((clip) => ids.includes(clip.id) || (clip.groupId && known.has(clip.groupId)))
        .map((clip) => clip.id)

      return {
        tracks: state.tracks.map((track) => ({
          ...track,
          clips: track.clips.map((clip) =>
            family.includes(clip.id) ? { ...clip, groupId } : clip,
          ),
        })),
        selected: family,
      }
    })
    save(get())
  },

  /**
   * Запоминает выбранные клипы.
   *
   * Буфер свой, а не системный: в нём лежат клипы со всеми настройками —
   * громкостью, затуханиями, местом в кадре, — и превращать их в текст ради
   * обмена с другими программами незачем. Время считаем от самого левого из
   * выбранных, чтобы при вставке они легли от иглы тем же узором.
   */
  copyClips(ids) {
    const all = get().tracks.flatMap((track) => track.clips)
    const family = withGroups(get().tracks, ids)
    const taken = all.filter((clip) => family.includes(clip.id))
    if (!taken.length) {
      clipboard = []
      return 0
    }
    const edge = Math.min(...taken.map((clip) => clip.start))
    clipboard = taken.map((clip) => {
      const track = get().tracks.find((item) => item.clips.some((one) => one.id === clip.id))
      return { clip: { ...clip, start: clip.start - edge }, trackId: track?.id ?? '' }
    })
    // Скопированный клип несёт и свои эффекты: «Вставить эффекты» на другом
    // клипе работает сразу, без отдельного «Копировать эффекты». Берём их у
    // первого клипа, у которого они есть; нет ни у кого — вставлять нечего.
    const donor = taken.find((clip) => clip.effects?.length || get().partnerOf(clip.id)?.effects?.length)
    if (donor) get().copyEffects(donor.id)
    else effectClipboard = null
    // И вид надписи: «Вставить вид надписи» на других надписях — сразу.
    const text = taken.find((clip) => clip.kind === 'text')
    textStyleClipboard = text
      ? {
          fields: Object.fromEntries(
            TEXT_STYLE_FIELDS.filter((field) => text[field] !== undefined).map((field) => [field, text[field]]),
          ) as Partial<ComposeClip>,
          highlight: text.highlights?.length ? styleOf(text.highlights[0]) : null,
          timed: (text.highlights ?? []).some((item) => item.shownFrom != null || item.shownTo != null),
          speech: Boolean(text.speechTimed && text.highlights?.length),
          place: {
            x: text.x,
            y: text.y,
            anim: Object.fromEntries(
              (['x', 'y'] as const).filter((field) => text.anim?.[field]?.length).map((field) => [field, text.anim![field]]),
            ),
          },
        }
      : null
    return clipboard.length
  },

  pasteClips(from) {
    if (!clipboard.length) return
    get().mark()
    const at = from ?? get().playhead
    // Группы восстанавливаем заново: копии должны ходить вместе между собой,
    // а не цепляться к тем клипам, с которых их сняли.
    const groups = new Map<string, string>()
    const made: string[] = []
    set((state) => {
      const put = new Map<string, ComposeClip[]>()
      for (const item of clipboard) {
        const known = state.tracks.find((track) => track.id === item.trackId)
        // Дорожки могло не стать — кладём на первую подходящую по виду.
        const track =
          known ?? state.tracks.find((one) => one.kind === (item.clip.kind === 'audio' ? 'audio' : 'video'))
        if (!track) continue
        let groupId = item.clip.groupId
        if (groupId) {
          if (!groups.has(groupId)) groups.set(groupId, nextId())
          groupId = groups.get(groupId)
        }
        const copy: ComposeClip = {
          ...item.clip,
          id: nextId(),
          start: Math.max(0, at + item.clip.start),
          groupId,
        }
        made.push(copy.id)
        put.set(track.id, [...(put.get(track.id) ?? []), copy])
      }
      return {
        tracks: settle(
          state.tracks.map((track) =>
            put.has(track.id) ? { ...track, clips: [...track.clips, ...put.get(track.id)!] } : track,
          ),
        ),
        selected: made,
      }
    })
    save(get())
  },

  hasCopy() {
    return clipboard.length > 0
  },

  /** Выпускает клипы из группы — дальше они ходят сами по себе. */
  ungroupClips(ids, keep) {
    get().mark()
    set((state) => {
      // Выделение сужаем до одного клипа — того, по которому открыли меню,
      // а с клавиатуры — последнего, которого человек брал в руки. Пока
      // группа была, выбранными числились все её клипы — и Delete сразу
      // после разрыва уносил и остальные, хотя связи между ними уже нет.
      const picked = state.picked.filter((id) => ids.includes(id))
      const alone = keep ? [keep] : picked.length ? [picked[picked.length - 1]] : []
      return {
        tracks: state.tracks.map((track) => ({
          ...track,
          clips: track.clips.map((clip) =>
            ids.includes(clip.id) ? { ...clip, groupId: undefined } : clip,
          ),
        })),
        selected: alone.length ? alone : state.selected,
        picked: alone.length ? alone : state.picked,
      }
    })
    save(get())
  },

  /**
   * Убирает с таймлайна всё: и клипы, и лишние дорожки.
   *
   * Дорожки заводят под конкретный монтаж, и после очистки они висят пустыми —
   * удалять их по одной незачем. Остаётся по одной каждого вида, чтобы было
   * куда положить следующий файл.
   */
  clearAll() {
    get().mark()
    set((state) => {
      const first = (kind: 'video' | 'audio') => state.tracks.find((t) => t.kind === kind)
      const kept = [first('video'), first('audio')].filter(Boolean) as ComposeTrack[]
      return {
        tracks: (kept.length ? kept : state.tracks.slice(0, 1)).map((track) => ({
          ...track,
          clips: [],
          name: '',
          level: 1,
        })),
        selected: [],
        playhead: 0,
        renderIn: null,
        renderOut: null,
        markers: [],
      }
    })
    save(get())
  },

  snapshot() {
    return toSaved(get())
  },

  /**
   * Открывает сохранённый монтаж вместо нынешнего.
   *
   * Игла и выделение при этом сбрасываются: в чужом монтаже они ничего не
   * значат, а клипа, который был выбран, там может и не быть.
   */
  restoreProject(data) {
    set({ ...normalize(data), playhead: 0, selected: [], missing: [], opened: get().opened + 1 })
  },

  loadProject(data) {
    get().mark()
    set({ ...normalize(data), playhead: 0, selected: [], missing: [], opened: get().opened + 1 })
    save(get())
  },

  placeClip(id, patch) {
    const values: Record<string, number> = {}
    for (const field of ['x', 'y', 'size', 'sizeY'] as const) {
      const value = patch[field]
      if (typeof value === 'number') values[field] = value
    }
    get().applyValues(id, values)
  },

  applyValues(id, values) {
    const clip = get().findClip(id)?.clip
    if (!clip) return
    const local = get().playhead - clip.start
    // Показатели раскладываем по группам: у каждой свои ключи.
    let next: ComposeClip = clip
    const plain: Record<string, AnimValue> = {}
    const touched = new Map<string, Record<string, AnimValue>>()
    for (const [field, value] of Object.entries(values)) {
      const groupId =
        field === 'opacity' || field === 'fontSize' || field === 'angle'
          ? field
          : field === 'x' || field === 'y'
          ? 'position'
          : field === 'size' || field === 'sizeY'
            ? 'size'
            : CROP_FIELDS.includes(field)
              ? 'crop'
              : MASK_FIELDS.includes(field) || field === POINTS
                ? 'mask'
                : field.startsWith('fx.')
                  ? (groupsOf(clip).find((item) => item.fields.includes(field))?.id ?? field)
                  : ''
      const group = groupOf(clip, groupId)
      const keyed = group && group.fields.some((name) => (clip.anim?.[name]?.length ?? 0) > 0)
      if (group && (keyed || group.auto)) {
        touched.set(group.id, { ...(touched.get(group.id) ?? {}), [field]: value })
      } else {
        plain[field] = value
      }
    }
    next = withValues(next, plain)
    for (const [groupId, part] of touched) {
      const group = groupOf(next, groupId)!
      // Остальные показатели группы — какими они видны под иглой.
      const current = groupValues(next, group, local)
      next = { ...next, anim: withKey(next, group, local, { ...current, ...part }) }
      if (POINTS in part && Array.isArray(part[POINTS]) && next.mask && (next.mask.points?.length ?? 0) < 3) {
        next = { ...next, mask: { ...next.mask, points: part[POINTS] as [number, number][] } }
      }
    }
    get().updateClip(id, {
      x: next.x,
      y: next.y,
      size: next.size,
      sizeY: next.sizeY,
      cropLeft: next.cropLeft,
      cropTop: next.cropTop,
      cropRight: next.cropRight,
      cropBottom: next.cropBottom,
      opacity: next.opacity,
      ...(next.kind === 'text' ? { fontSize: next.fontSize } : {}),
      ...(next.kind === 'text' || next.kind === 'color' ? { angle: next.angle } : {}),
      mask: next.mask,
      effects: next.effects,
      anim: next.anim,
    })
  },

  animFocus: null,
  setAnimFocus(group) {
    // Горят часики обрезки или маски — в окне просмотра их рамка: править
    // то, чьи ключи в работе. Отдельной кнопки «изменить в кадре» нет —
    // из-за неё маска пропадала с экрана, хотя была включена.
    const state = get()
    const picture = state.selected
      .map((id) => state.findClip(id)?.clip)
      .find(
        (clip) =>
          clip &&
          (clip.kind === 'video' || clip.kind === 'image' || clip.kind === 'color' || clip.kind === 'effect'),
      )
    set({
      animFocus: group,
      cropping: group === 'crop' && picture ? picture.id : null,
      masking: group === 'mask' && picture?.mask ? picture.id : null,
    })
  },

  toggleAnim(id, groupId) {
    const clip = get().findClip(id)?.clip
    const group = clip && groupOf(clip, groupId)
    if (!clip || !group) return
    // Часики — это «чьи ключи сейчас в работе», а не «есть ли ключи».
    // Одни на всё: включили эти — прежние погасли. Выключение ключей не
    // стирает: движение остаётся, просто их не видно на таймлайне.
    if (get().animFocus === groupId) {
      get().setAnimFocus(null)
      set({ selectedKeys: null })
      return
    }
    const keyed = group.fields.some((field) => (clip.anim?.[field]?.length ?? 0) > 0)
    if (!keyed) {
      // Ключей ещё нет — первый встаёт под иглой с тем, что сейчас видно.
      get().mark()
      const at = Math.min(Math.max(get().playhead - clip.start, 0), clip.duration)
      get().updateClip(id, { anim: withKey(clip, group, at, groupValues(clip, group, at)) })
    }
    get().setAnimFocus(groupId)
    set({ selectedKeys: null })
  },

  selectedKeys: null,
  selectKeys(selection) {
    set({ selectedKeys: selection })
  },

  moveKeys(id, groupId, times, delta) {
    const clip = get().findClip(id)?.clip
    const group = clip && groupOf(clip, groupId)
    if (!clip || !group || !delta || !times.length) return 0
    // Ключ за краем клипа не виден и не действует так, как его ставили, —
    // увести его туда значило бы потерять: ни выбрать, ни удалить. Пачка
    // упирается в край целиком, сохраняя расстояния между ключами.
    delta = Math.min(Math.max(delta, -Math.min(...times)), clip.duration - Math.max(...times))
    if (Math.abs(delta) < 1e-6) return 0
    const near = (t: number) => times.some((time) => Math.abs(time - t) < KEY_NEAR / 2)
    const anim: Anim = { ...(clip.anim ?? {}) }
    for (const field of group.fields) {
      const keys = anim[field] ?? []
      const moving = keys.filter((key) => near(key.t))
      // Сдвинутый ключ, попавший на соседний, занимает его место.
      const staying = keys.filter(
        (key) => !near(key.t) && !moving.some((item) => Math.abs(item.t + delta - key.t) < KEY_NEAR / 2),
      )
      anim[field] = [...staying, ...moving.map((key) => ({ ...key, t: key.t + delta }))].sort((a, b) => a.t - b.t)
    }
    get().updateClip(id, { anim })
    return delta
  },

  deleteKeys() {
    const chosen = get().selectedKeys
    if (!chosen) return
    const clip = get().findClip(chosen.clipId)?.clip
    const group = clip && groupOf(clip, chosen.group)
    if (!clip || !group) return
    get().mark()
    const near = (t: number) => chosen.times.some((time) => Math.abs(time - t) < KEY_NEAR / 2)
    const anim: Anim = { ...(clip.anim ?? {}) }
    let left = false
    for (const field of group.fields) {
      anim[field] = (anim[field] ?? []).filter((key) => !near(key.t))
      if (anim[field].length) left = true
      else delete anim[field]
    }
    set({ selectedKeys: null })
    // Маска и обрезка живут на ключах: убрали все их ключи — убрали и саму
    // маску или обрезку. Иначе удалённая маска продолжала работать в том
    // виде, какой была под иглой, хотя ключей на таймлайне уже нет.
    if (!left && group.id === 'mask') {
      if (get().masking === clip.id) set({ masking: null })
      if (get().animFocus === 'mask') set({ animFocus: null })
      get().updateClip(clip.id, { mask: null, anim })
      return
    }
    if (!left && group.id === 'crop') {
      if (get().cropping === clip.id) set({ cropping: null })
      if (get().animFocus === 'crop') set({ animFocus: null })
      get().updateClip(clip.id, { cropLeft: 0, cropTop: 0, cropRight: 0, cropBottom: 0, anim })
      return
    }
    // Убрали все ключи — показатель остаётся таким, каким был под иглой.
    const local = get().playhead - clip.start
    const next = left ? { ...clip, anim } : withValues({ ...clip, anim }, groupValues(clip, group, local))
    get().updateClip(clip.id, { ...next })
  },

  setKeysEase(ease) {
    const chosen = get().selectedKeys
    if (!chosen) return
    const clip = get().findClip(chosen.clipId)?.clip
    const group = clip && groupOf(clip, chosen.group)
    if (!clip || !group) return
    get().mark()
    const near = (t: number) => chosen.times.some((time) => Math.abs(time - t) < KEY_NEAR / 2)
    const anim: Anim = { ...(clip.anim ?? {}) }
    for (const field of group.fields) {
      anim[field] = (anim[field] ?? []).map((key) =>
        near(key.t) ? (ease === 'smooth' ? (({ e: _e, ...rest }) => rest)(key) : { ...key, e: ease }) : key,
      )
    }
    get().updateClip(clip.id, { anim })
  },

  copyKeys() {
    const chosen = get().selectedKeys
    if (!chosen) return 0
    const clip = get().findClip(chosen.clipId)?.clip
    const group = clip && groupOf(clip, chosen.group)
    if (!clip || !group) return 0
    const first = Math.min(...chosen.times)
    const near = (t: number) => chosen.times.some((time) => Math.abs(time - t) < KEY_NEAR / 2)
    // Время — от самого левого из выбранных: вставятся от иглы тем же узором.
    const fields: Record<string, AnimKey[]> = {}
    for (const field of group.fields) {
      fields[field] = (clip.anim?.[field] ?? [])
        .filter((key) => near(key.t))
        .map((key) => ({ ...key, t: key.t - first }))
    }
    keyClipboard = { kind: chosen.group.startsWith('fx.') ? effectOf(chosen.group) : chosen.group, fields }
    return chosen.times.length
  },

  hasKeyCopy() {
    return keyClipboard !== null
  },

  pasteKeys() {
    const copy = keyClipboard
    const focus = get().animFocus
    const ids = get().selected
    if (!copy || !focus) return false
    const clip = ids.map((id) => get().findClip(id)?.clip).find((item) => item && groupOf(item, focus))
    const group = clip && groupOf(clip, focus)
    if (!clip || !group) return false
    // Вставлять можно в ту же настройку — или в такую же у другого эффекта
    // того же вида (размытие одного клипа — в размытие другого).
    const kind = focus.startsWith('fx.') ? effectOf(focus) : focus
    if (kind !== copy.kind) return false
    get().mark()
    const at = get().playhead - clip.start
    const anim: Anim = { ...(clip.anim ?? {}) }
    const sources = Object.values(copy.fields)
    group.fields.forEach((field, index) => {
      // Что не помещается в клип, не вставляем: за его краем ключ не виден.
      const pasted = (copy.fields[field] ?? sources[index] ?? [])
        .map((key) => ({ ...key, t: key.t + at }))
        .filter((key) => key.t >= -1e-3 && key.t <= clip.duration + 1e-3)
      if (!pasted.length) return
      const clash = (t: number) => pasted.some((key) => Math.abs(key.t - t) < KEY_NEAR / 2)
      anim[field] = [...(anim[field] ?? []).filter((key) => !clash(key.t)), ...pasted].sort((a, b) => a.t - b.t)
    })
    get().updateClip(clip.id, { anim })
    const times = keyTimes({ ...clip, anim }, group).filter((t) =>
      Object.values(copy.fields).some((keys) => keys.some((key) => Math.abs(key.t + at - t) < KEY_NEAR / 2)),
    )
    set({ selectedKeys: { clipId: clip.id, group: focus, times } })
    return true
  },

  keyHere(id, groupId) {
    const clip = get().findClip(id)?.clip
    const group = clip && groupOf(clip, groupId)
    if (!clip || !group) return
    get().mark()
    const local = get().playhead - clip.start
    get().updateClip(id, { anim: withKey(clip, group, local, groupValues(clip, group, local)) })
  },

  unkeyHere(id, groupId) {
    const clip = get().findClip(id)?.clip
    const group = clip && groupOf(clip, groupId)
    if (!clip || !group) return
    const local = get().playhead - clip.start
    const anim = withoutKey(clip, group, local)
    if (!anim) return
    get().mark()
    // Убрали последний ключ — показатель остаётся таким, каким был в нём.
    const left = group.fields.some((field) => (anim[field]?.length ?? 0) > 0)
    const fixed = left ? { ...clip, anim } : withValues({ ...clip, anim }, groupValues(clip, group, local))
    get().updateClip(id, { ...fixed })
  },

  resetPlace(id) {
    const clip = get().findClip(id)?.clip
    if (!clip) return
    get().mark()
    get().updateClip(id, {
      x: 0.5,
      y: 0.5,
      size: 1,
      sizeY: 0,
      angle: 0,
      anim: withoutGroup(clip.anim, ['x', 'y', 'size', 'sizeY', 'angle']),
    })
  },

  removeMask(id) {
    const clip = get().findClip(id)?.clip
    if (!clip) return
    get().mark()
    if (get().masking === id) set({ masking: null })
    get().updateClip(id, { mask: null, anim: withoutPrefix(clip.anim, 'mask.') })
  },

  ensureKey(id, groupId) {
    const clip = get().findClip(id)?.clip
    const group = clip && groupOf(clip, groupId)
    if (!clip || !group) return
    if (group.fields.some((field) => (clip.anim?.[field]?.length ?? 0) > 0)) return
    const local = Math.min(Math.max(get().playhead - clip.start, 0), clip.duration)
    get().updateClip(id, { anim: withKey(clip, group, local, groupValues(clip, group, local)) })
  },

  removeCrop(id) {
    const clip = get().findClip(id)?.clip
    if (!clip) return
    get().mark()
    get().updateClip(id, {
      cropLeft: 0,
      cropTop: 0,
      cropRight: 0,
      cropBottom: 0,
      anim: withoutGroup(clip.anim, CROP_FIELDS),
    })
  },

  partnerOf(clipId) {
    const all = get().tracks.flatMap((track) => track.clips)
    const clip = all.find((item) => item.id === clipId)
    if (!clip?.groupId) return null
    // Родная половина — из той же группы, с тем же файлом и другого вида:
    // в группе, собранной руками, могут лежать и чужие клипы.
    return (
      all.find(
        (item) =>
          item.id !== clip.id &&
          item.groupId === clip.groupId &&
          item.source === clip.source &&
          (item.kind === 'audio') !== (clip.kind === 'audio'),
      ) ?? null
    )
  },

  copyEffects(clipId) {
    const clip = get().findClip(clipId)?.clip
    if (!clip) return 0
    // Эффекты ролика — это и картинка, и звук: берём обе половины.
    const parts = [clip, get().partnerOf(clipId)].filter(Boolean) as ComposeClip[]
    const effects: ClipEffect[] = []
    const keys: Record<string, AnimKey[]> = {}
    for (const part of parts) {
      for (const effect of part.effects ?? []) {
        effects.push(effect)
        for (const [field, list] of Object.entries(part.anim ?? {})) {
          if (field.startsWith(`fx.${effect.id}.`)) keys[field] = list
        }
      }
    }
    effectClipboard = effects.length ? { effects, keys } : null
    return effects.length
  },

  hasTextStyleCopy() {
    return textStyleClipboard !== null
  },

  textStyleSpeech() {
    return Boolean(textStyleClipboard?.speech)
  },

  pasteTextStyle(ids) {
    const copy = textStyleClipboard
    if (!copy) return
    get().mark()
    set((state) => ({
      tracks: state.tracks.map((track) => ({
        ...track,
        clips: track.clips.map((clip) =>
          ids.includes(clip.id) && clip.kind === 'text'
            ? {
                ...clip,
                ...copy.fields,
                // Выделенные слова у надписи свои, вид у них — скопированный.
                // У источника «слово за словом», а здесь выделений нет — их
                // раскладываем заново: по своему тексту и своей длине.
                highlights: !copy.highlight
                  ? clip.highlights
                  : clip.highlights?.length
                    ? restyled(clip.highlights, copy.highlight)
                    : copy.timed
                      ? wordByWord(clip.text ?? '', clip.duration, copy.highlight)
                      : clip.highlights,
              }
            : clip,
        ),
      })),
    }))
    save(get())
  },

  pasteTextPlace(ids) {
    const copy = textStyleClipboard
    if (!copy) return
    get().mark()
    set((state) => ({
      tracks: state.tracks.map((track) => ({
        ...track,
        clips: track.clips.map((clip) => {
          if (!ids.includes(clip.id) || clip.kind !== 'text') return clip
          // Ключи положения — как у источника: были — переносятся, не было —
          // свои снимаются, иначе надпись уехала бы с нужного места по ним.
          const anim = { ...(clip.anim ?? {}) }
          delete anim.x
          delete anim.y
          return { ...clip, x: copy.place.x, y: copy.place.y, anim: { ...anim, ...copy.place.anim } }
        }),
      })),
    }))
    save(get())
  },

  hasEffectCopy() {
    return effectClipboard !== null
  },

  pasteEffects(ids) {
    const copy = effectClipboard
    if (!copy) return
    get().mark()
    const targets = new Set<string>()
    for (const id of ids) {
      targets.add(id)
      const partner = get().partnerOf(id)
      if (partner) targets.add(partner.id)
    }
    for (const id of targets) {
      const clip = get().findClip(id)?.clip
      if (!clip) continue
      const wanted =
        clip.kind === 'audio'
          ? 'audio'
          : clip.kind === 'video' || clip.kind === 'image' || clip.kind === 'effect'
            ? 'video'
            : null
      const disallowed =
        clip.kind === 'effect' ? new Set(['stabilize', 'blurfill', 'chromakey']) : new Set<string>()
      const fitting = copy.effects.filter(
        (effect) => effectKind(effect.type)?.target === wanted && !disallowed.has(effect.type),
      )
      if (!fitting.length) continue
      // Такой же эффект уже есть — заменяем его, а не ставим второй.
      const types = new Set(fitting.map((effect) => effect.type))
      const dropped = (clip.effects ?? []).filter((effect) => types.has(effect.type))
      let anim = clip.anim ?? {}
      for (const effect of dropped) anim = withoutPrefix(anim, `fx.${effect.id}.`)
      const made = fitting.map((effect) => {
        const fresh = { ...effect, id: nextId(), params: { ...effect.params } }
        for (const [field, list] of Object.entries(copy.keys)) {
          if (field.startsWith(`fx.${effect.id}.`)) {
            anim = { ...anim, [`fx.${fresh.id}.${field.split('.')[2]}`]: list.map((key) => ({ ...key })) }
          }
        }
        return fresh
      })
      get().updateClip(id, {
        effects: [...(clip.effects ?? []).filter((effect) => !types.has(effect.type)), ...made],
        anim,
      })
    }
  },

  addEffect(clipId, type, params) {
    get().mark()
    const clip = get().findClip(clipId)?.clip
    if (!clip) {
      // Эффекты дорожки (кнопка Fx) — тот же список, только у дорожки.
      changeTrackEffects(clipId, (list) => [...list, { id: nextId(), type, on: true, params }])
      return
    }
    const effect: ClipEffect = { id: nextId(), type, on: true, params }
    get().updateClip(clipId, { effects: [...(clip.effects ?? []), effect] })
  },

  updateEffect(clipId, effectId, patch) {
    const clip = get().findClip(clipId)?.clip
    if (!clip) {
      changeTrackEffects(clipId, (list) =>
        list.map((effect) =>
          effect.id === effectId
            ? { ...effect, ...patch, params: { ...effect.params, ...(patch.params ?? {}) } }
            : effect,
        ),
      )
      return
    }
    get().updateClip(clipId, {
      effects: (clip.effects ?? []).map((effect) =>
        effect.id === effectId
          ? { ...effect, ...patch, params: { ...effect.params, ...(patch.params ?? {}) } }
          : effect,
      ),
    })
  },

  removeEffect(clipId, effectId) {
    get().mark()
    const clip = get().findClip(clipId)?.clip
    if (!clip) {
      changeTrackEffects(clipId, (list) => list.filter((effect) => effect.id !== effectId))
      return
    }
    get().updateClip(clipId, {
      effects: (clip.effects ?? []).filter((effect) => effect.id !== effectId),
      anim: withoutPrefix(clip.anim, `fx.${effectId}.`),
    })
  },

  flipClips(ids, axis) {
    get().mark()
    for (const id of ids) {
      const clip = get().findClip(id)?.clip
      if (!clip || clip.kind === 'audio' || clip.kind === 'text' || clip.kind === 'effect') continue
      get().updateClip(id, axis === 'h' ? { flipH: !clip.flipH } : { flipV: !clip.flipV })
    }
  },

  rotateClips(ids) {
    get().mark()
    for (const id of ids) {
      const clip = get().findClip(id)?.clip
      if (!clip || clip.kind === 'audio' || clip.kind === 'text' || clip.kind === 'effect') continue
      // Повёрнутый на бок клип меняет форму — рамка в окне просмотра должна
      // лечь по новой картинке, а не по прежней.
      get().updateClip(id, {
        rotate: ((clip.rotate ?? 0) + 90) % 360,
        ratio: clip.ratio ? 1 / clip.ratio : clip.ratio,
      })
    }
  },

  resetSpeed(id) {
    const clip = get().findClip(id)?.clip
    if (!clip) return
    get().mark()
    get().resizeClip(id, clip.start, clip.duration * speedOf(clip), clip.sourceIn, 1)
  },

  reverseClips(ids) {
    get().mark()
    const touched = new Set<string>()
    for (const id of ids) {
      const clip = get().findClip(id)?.clip
      if (!clip || (clip.kind !== 'video' && clip.kind !== 'audio')) continue
      const next = !clip.reverse
      // Картинка и все родные звуковые дорожки ролика разворачиваются вместе:
      // иначе губы шли бы в одну сторону, а голос в другую.
      const siblings = clip.groupId
        ? get()
            .tracks.flatMap((t) => t.clips)
            .filter((item) => item.groupId === clip.groupId && item.source === clip.source)
        : [clip, get().partnerOf(id)]
      for (const item of siblings) {
        if (!item || touched.has(item.id)) continue
        touched.add(item.id)
        get().updateClip(item.id, { reverse: next })
      }
    }
  },

  setMissing(paths) {
    set({ missing: paths })
  },

  reportMissing(paths) {
    const known = get().missing
    const fresh = paths.filter((path) => !known.includes(path))
    if (!fresh.length) return
    set({ missing: [...known, ...fresh], missingAlert: get().missingAlert + 1 })
  },

  relink(from, to) {
    get().mark()
    const oldName = from.split(/[\\/]/).pop()
    const newName = to.split(/[\\/]/).pop() ?? to
    set((state) => ({
      tracks: state.tracks.map((track) => ({
        ...track,
        clips: track.clips.map((clip) =>
          clip.source === from
            ? {
                ...clip,
                source: to,
                // Подпись на клипе — имя файла, если человек её не менял.
                name: clip.name === oldName ? newName : clip.name,
              }
            : clip,
        ),
      })),
      missing: state.missing.filter((path) => path !== from),
    }))
    save(get())
  },

  duration() {
    return get().tracks.reduce(
      (longest, track) =>
        track.clips.reduce((value, clip) => Math.max(value, clip.start + clip.duration), longest),
      0,
    )
  },

  findClip(id) {
    if (!id) return null
    for (const track of get().tracks) {
      const clip = track.clips.find((item) => item.id === id)
      if (clip) return { clip, track }
    }
    return null
  },
}))

/**
 * Точки, к которым липнут края клипов: ноль, игла и границы **всех** клипов,
 * включая соседние дорожки.
 *
 * Соседние дорожки важнее своих: так видео выравнивается по музыке под ним, а
 * звук — по картинке над ним, и в готовом файле не остаётся ни просадки в
 * звуке, ни чёрного кадра длиной в полсекунды.
 */
export function magnets(
  tracks: ComposeTrack[],
  skipIds: string[],
  playhead: number,
): number[] {
  const points = [0, playhead]
  for (const track of tracks) {
    for (const clip of track.clips) {
      if (skipIds.includes(clip.id)) continue
      points.push(clip.start, clip.start + clip.duration)
    }
  }
  return points
}

/** Края всех клипов — к ним липнет игла, когда её тянут. */
export function clipEdges(tracks: ComposeTrack[]): number[] {
  const points = [0]
  for (const track of tracks) {
    for (const clip of track.clips) points.push(clip.start, clip.start + clip.duration)
  }
  return points
}

/**
 * Липнет к ближайшей точке, а не нашлось рядом ни одной — встаёт на кадр:
 * клип, начинающийся посреди кадра, на готовом видео сдвигается на этот кадр
 * сам, и выровненное на глаз расходится.
 */
export function snapFrame(value: number, points: number[], within: number, fps: number): number {
  const stuck = snap(value, points, within)
  if (stuck !== value) return stuck
  const rate = fps || 30
  return Math.round(value * rate) / rate
}

export function snap(value: number, points: number[], within: number): number {
  // Прилипание выключено кнопкой с магнитом — ставим ровно по мыши.
  if (!magnetOn()) return value
  let best = value
  let distance = within
  for (const point of points) {
    const gap = Math.abs(point - value)
    if (gap < distance) {
      distance = gap
      best = point
    }
  }
  return best
}

/** Правит список эффектов дорожки (кнопка Fx) и запоминает монтаж. */
function changeTrackEffects(trackId: string, change: (list: ClipEffect[]) => ClipEffect[]): void {
  const state = useCompose.getState()
  if (!state.tracks.some((track) => track.id === trackId)) return
  useCompose.setState({
    tracks: state.tracks.map((track) =>
      track.id === trackId ? { ...track, effects: change(track.effects ?? []) } : track,
    ),
  })
  save(useCompose.getState())
}

/**
 * Видеодорожка, на которой клип без файла (надпись, заливка) встанет на
 * свободное место: на занятом он стал бы переходом с тем, что там лежит.
 * Ищем на указанной дорожке и выше, к самой верхней; нигде нет — сверху
 * заводится новая дорожка (`created`: снимок для отмены, сделанный
 * `addClip` уже с пустой дорожкой, надо снять, чтобы Ctrl+Z убирал всё
 * разом).
 */
function freeVideoTrack(
  trackId: string | undefined,
  start: number,
  duration: number,
): { target: ComposeTrack | undefined; created: boolean } {
  const state = useCompose.getState()
  const video = state.tracks.filter((track) => track.kind === 'video')
  const asked =
    state.tracks.find((track) => track.id === trackId && track.kind === 'video') ?? video[video.length - 1]
  const end = start + duration
  const free = (track: ComposeTrack) =>
    !track.clips.some((clip) => clip.start < end - 1e-6 && clip.start + clip.duration > start + 1e-6)
  const from = asked ? state.tracks.indexOf(asked) : -1
  const found = state.tracks
    .slice(0, from + 1)
    .reverse()
    .find((track) => track.kind === 'video' && free(track))
  if (found) return { target: found, created: false }
  if (state.tracks.length >= MAX_TRACKS) return { target: asked, created: false }
  state.mark()
  const target: ComposeTrack = { id: nextId(), kind: 'video', clips: [], level: 1 }
  useCompose.setState({ tracks: [target, ...state.tracks] })
  return { target, created: true }
}
