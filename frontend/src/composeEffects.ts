/**
 * Эффекты клипа: что есть в списке и какие у каждого ползунки.
 *
 * Числа — в шкале, понятной человеку («теплее на 30», «размытие 12»); в
 * числа ffmpeg их переводит сервер (`core/effects.py`). Умолчания здесь и там
 * одни и те же: двойное нажатие по ползунку возвращает к ним.
 *
 * Отражение, поворот и «задом наперёд» сюда не входят: это не настройка, а
 * действие, и живут они в меню по правой кнопке.
 */

export type EffectTarget = 'video' | 'audio'

export interface EffectParam {
  key: string
  label: string
  /**
   * Ползунок, выбор цвета, галочка (1 — включено, 0 — нет), выбор из
   * нескольких или файл на диске (путь строкой).
   */
  kind?: 'slider' | 'color' | 'check' | 'choice' | 'file'
  /** Видна, только когда у другой настройки такое значение. */
  showIf?: { key: string; value: string }
  /** Какие файлы предлагать в окне выбора: «LUT (*.cube)». */
  fileTypes?: string[]
  /** Варианты для выбора из нескольких. */
  options?: { value: string; label: string; hint?: string }[]
  /** Пояснение при наведении. */
  hint?: string
  min?: number
  max?: number
  step?: number
  unit?: string
  default: number | string
  /**
   * Рекомендованные значения — подписи под шкалой. Буквами, как в ручных
   * настройках (L/M/H, S/M/L, X — нет), слово — в подсказке: словами
   * подписи шли лесенкой в два ряда и занимали вдвое больше места.
   */
  marks?: { value: number; label: string; hint?: string }[]
  /** Может меняться по ключам — рядом с ползунком часики. Тот же список на
   *  сервере (``ANIMATABLE`` в ``core/effects.py``). */
  animatable?: boolean
}

export interface EffectKind {
  type: string
  name: string
  /** К чему применяется: к картинке (видео, фото) или к звуку. */
  target: EffectTarget
  /** Одной строкой — в окне выбора и при наведении. */
  hint: string
  params: EffectParam[]
}

export const EFFECTS: EffectKind[] = [
  {
    type: 'color',
    name: 'Цветокоррекция',
    target: 'video',
    hint: 'Позволяет менять яркость, контраст, насыщенность и теплоту клипа',
    params: [
      { animatable: true, key: 'brightness', label: 'Яркость', min: -100, max: 100, default: 0, marks: [{ value: -40, label: 'L', hint: 'темнее' }, { value: 0, label: 'X', hint: 'как есть' }, { value: 40, label: 'H', hint: 'светлее' }] },
      { animatable: true, key: 'contrast', label: 'Контраст', min: -100, max: 100, default: 0, marks: [{ value: -40, label: 'L', hint: 'мягче' }, { value: 0, label: 'X', hint: 'как есть' }, { value: 30, label: 'H', hint: 'сочнее' }] },
      { animatable: true, key: 'saturation', label: 'Насыщенность', min: -100, max: 100, default: 0, marks: [{ value: -60, label: 'L', hint: 'бледнее' }, { value: 0, label: 'X', hint: 'как есть' }, { value: 40, label: 'H', hint: 'ярче' }] },
      { animatable: true, key: 'temperature', label: 'Теплее / холоднее', min: -100, max: 100, default: 0, marks: [{ value: -40, label: 'L', hint: 'холоднее' }, { value: 0, label: 'X', hint: 'как есть' }, { value: 40, label: 'H', hint: 'теплее' }] },
    ],
  },
  {
    type: 'lut',
    name: 'LUT',
    target: 'video',
    hint: 'Позволяет добавить готовый пресет цветокоррекции',
    params: [
      {
        key: 'look',
        label: 'Образ',
        kind: 'choice',
        default: 'warm',
        options: [
          { value: 'warm', label: 'Тёплый', hint: 'Чуть желтее и уютнее' },
          { value: 'cold', label: 'Холодный', hint: 'Синеватый, строгий' },
          { value: 'cinema', label: 'Кино', hint: 'Тени в бирюзу, света в оранжевый' },
          { value: 'faded', label: 'Плёнка', hint: 'Приподнятые тени, приглушённый цвет' },
          { value: 'vivid', label: 'Сочный', hint: 'Ярче цвет и чуть больше контраста' },
          { value: 'noir', label: 'Нуар', hint: 'Контрастное чёрно-белое' },
        ],
      },
      {
        key: 'file',
        label: 'Файл LUT',
        kind: 'file',
        default: '',
        showIf: { key: 'look', value: 'file' },
        fileTypes: ['LUT (*.cube)'],
        hint: 'Трёхмерный LUT в формате .cube',
      },
      { key: 'strength', label: 'Сила', min: 0, max: 100, unit: '%', default: 100, marks: [{ value: 50, label: 'M', hint: 'наполовину' }, { value: 100, label: 'H', hint: 'полностью' }] },
    ],
  },
  {
    type: 'mono',
    name: 'Чёрно-белое',
    target: 'video',
    hint: 'Делает клип чёрно-белым',
    params: [{ animatable: true, key: 'strength', label: 'Сила', min: 0, max: 100, unit: '%', default: 100, marks: [{ value: 50, label: 'M', hint: 'наполовину' }, { value: 100, label: 'H', hint: 'полностью' }] }],
  },
  {
    type: 'blur',
    name: 'Размытие',
    target: 'video',
    hint: 'Добавляет размытие на клип',
    params: [{ animatable: true, key: 'strength', label: 'Сила', min: 1, max: 80, default: 10, marks: [{ value: 5, label: 'L', hint: 'чуть' }, { value: 22, label: 'M', hint: 'заметно' }, { value: 50, label: 'H', hint: 'сильно' }] }],
  },
  {
    type: 'denoise',
    name: 'Шумоподавление',
    target: 'video',
    hint: 'Удаляет шумы и зерно с клипа',
    params: [{ key: 'strength', label: 'Сила', min: 1, max: 12, step: 0.5, default: 5, marks: [{ value: 2.5, label: 'L', hint: 'слабо' }, { value: 5, label: 'M', hint: 'обычно' }, { value: 9, label: 'H', hint: 'сильно' }] }],
  },
  {
    type: 'pixelate',
    name: 'Пикселизация',
    target: 'video',
    hint: 'Добавляет пикселизацию на клип',
    params: [{ animatable: true, key: 'size', label: 'Размер квадрата', min: 2, max: 80, unit: 'px', default: 30, marks: [{ value: 6, label: 'S', hint: 'мелко' }, { value: 30, label: 'M', hint: 'обычно' }, { value: 70, label: 'L', hint: 'крупно' }] }],
  },
  {
    type: 'chromakey',
    name: 'Хромакей',
    target: 'video',
    hint: 'Позволяет сделать прозрачным элемент одного цвета',
    params: [
      { key: 'color', label: 'Цвет фона', kind: 'color', default: '#00ff00' },
      { key: 'similarity', label: 'Допуск цвета', min: 1, max: 60, default: 20, marks: [{ value: 6, label: 'L', hint: 'строго' }, { value: 20, label: 'M', hint: 'обычно' }, { value: 40, label: 'H', hint: 'широко' }] },
      { key: 'blend', label: 'Мягкость края', min: 0, max: 40, default: 5, marks: [{ value: 0, label: 'X', hint: 'резко' }, { value: 12, label: 'M', hint: 'мягко' }, { value: 30, label: 'H', hint: 'размыто' }] },
    ],
  },
  {
    type: 'blurfill',
    name: 'Размытый фон',
    target: 'video',
    hint: 'При свободной области в кадре на фоне появляется тот же клип, но размытый и затемнённый',
    params: [
      { key: 'strength', label: 'Размытие', min: 5, max: 80, default: 32, marks: [{ value: 12, label: 'L', hint: 'легко' }, { value: 32, label: 'M', hint: 'обычно' }, { value: 60, label: 'H', hint: 'сильно' }] },
      { key: 'dim', label: 'Затемнение', min: 0, max: 80, unit: '%', default: 20, marks: [{ value: 0, label: 'X', hint: 'нет' }, { value: 20, label: 'M', hint: 'обычно' }, { value: 50, label: 'H', hint: 'сильно' }] },
    ],
  },
  {
    type: 'delogo',
    name: 'Ретушь области',
    target: 'video',
    hint: 'Позволяет закрасить область клипа ближайшими цветами',
    params: [
      { key: 'show', label: 'Показать область', kind: 'check', default: 1 },
      {
        key: 'shape',
        label: 'Форма',
        kind: 'choice',
        default: 'rect',
        options: [
          { value: 'rect', label: 'Прямоугольник', hint: 'Обычная прямоугольная область' },
          {
            value: 'polygon',
            label: 'Своя форма',
            hint: 'Произвольный контур по точкам',
          },
        ],
      },
      { key: 'left', label: 'Слева', min: 0, max: 100, step: 0.5, unit: '%', default: 75, showIf: { key: 'shape', value: 'rect' } },
      { key: 'top', label: 'Сверху', min: 0, max: 100, step: 0.5, unit: '%', default: 5, showIf: { key: 'shape', value: 'rect' } },
      { key: 'width', label: 'Ширина', min: 1, max: 100, step: 0.5, unit: '%', default: 20, showIf: { key: 'shape', value: 'rect' } },
      { key: 'height', label: 'Высота', min: 1, max: 100, step: 0.5, unit: '%', default: 12, showIf: { key: 'shape', value: 'rect' } },
    ],
  },
  {
    type: 'stabilize',
    name: 'Стабилизатор',
    target: 'video',
    hint: 'Добавляет стабилизацию на клип',
    params: [
      {
        key: 'shakiness',
        label: 'Сила',
        min: 0,
        max: 10,
        default: 0,
        hint: 'Насколько резко выявлять и гасить тряску (0 — выключено). Меняется долго: ролик просчитывается заново',
        marks: [{ value: 0, label: 'X', hint: 'выключено' }, { value: 4, label: 'M', hint: 'средне' }, { value: 8, label: 'H', hint: 'сильно' }, { value: 10, label: 'H+', hint: 'максимум' }],
      },
      {
        key: 'smoothing',
        label: 'Плавность',
        min: 0,
        max: 60,
        default: 0,
        hint: 'Сколько кадров сглаживать (0 — без сглаживания). Мало — убирает только дрожь; много — движение плывёт плавно',
        marks: [{ value: 0, label: 'X', hint: 'нет' }, { value: 15, label: 'M', hint: 'обычно' }, { value: 35, label: 'H', hint: 'плавно' }, { value: 55, label: 'H+', hint: 'очень' }],
      },
      {
        key: 'tripod',
        label: 'Фиксация камеры',
        kind: 'check',
        default: 0,
        hint: 'Удерживает кадр в одной точке, как съёмка со штатива',
      },
      {
        key: 'zoom',
        label: 'Обрезка краёв',
        kind: 'choice',
        default: 'off',
        options: [
          { value: 'off', label: 'Нет', hint: 'Без приближения — по краям могут быть чёрные полосы' },
          { value: 'static', label: 'Фикс.', hint: 'Постоянное увеличение на весь ролик, чтобы скрыть чёрные края' },
          { value: 'adaptive', label: 'Авто', hint: 'Динамически приближает только там, где край кадра сдвигается' },
        ],
      },
      {
        key: 'extraZoom',
        label: 'Зум',
        min: 0,
        max: 40,
        unit: '%',
        default: 0,
        hint: 'Дополнительное приближение кадра',
        marks: [{ value: 0, label: 'X', hint: 'нет' }, { value: 5, label: 'M', hint: '+5%' }, { value: 15, label: 'H', hint: '+15%' }],
      },
      {
        key: 'maxAngle',
        label: 'Предел наклона',
        min: 0,
        max: 15,
        step: 0.5,
        unit: '°',
        default: 0,
        hint: 'Насколько можно наклонять кадр при выравнивании горизонта (0 — без наклона)',
        marks: [{ value: 0, label: 'X', hint: 'не наклонять' }, { value: 3, label: 'M', hint: 'обычно' }, { value: 15, label: 'H', hint: 'без предела' }],
      },
      {
        key: 'keepEdges',
        label: 'Заполнять края',
        kind: 'check',
        default: 0,
        hint: 'Вместо чёрного по краям подставлять пиксели соседних кадров',
      },
    ],
  },
  {
    type: 'gain',
    name: 'Усиление громкости',
    target: 'audio',
    hint: 'Позволяет поднять громкость клипа',
    params: [{ key: 'db', label: 'Громкость', min: 0, max: 20, step: 0.5, unit: 'дБ', default: 0, marks: [{ value: 0, label: 'X', hint: 'как есть' }, { value: 6, label: 'M', hint: 'заметно' }, { value: 12, label: 'H', hint: 'сильно' }] }],
  },
  {
    type: 'voice_denoise',
    name: 'Шумоподавление',
    target: 'audio',
    hint: 'Убирает ненужные шумы с клипа',
    params: [{ key: 'strength', label: 'Сила', min: 0, max: 40, unit: 'дБ', default: 0, marks: [{ value: 0, label: 'X', hint: 'выключено' }, { value: 15, label: 'M', hint: 'обычно' }, { value: 30, label: 'H', hint: 'сильно' }] }],
  },
  {
    type: 'leveler',
    name: 'Выравнивание громкости',
    target: 'audio',
    hint: 'Усредняет показатели громкости. Тихие места делает громче, а громкие тише.',
    params: [{ key: 'strength', label: 'Сила', min: 0, max: 30, default: 0, marks: [{ value: 0, label: 'X', hint: 'выключено' }, { value: 12, label: 'M', hint: 'обычно' }, { value: 22, label: 'H', hint: 'сильно' }] }],
  },
  {
    type: 'echo',
    name: 'Эхо',
    target: 'audio',
    hint: 'Добавляет эхо на клип',
    params: [
      { key: 'delay', label: 'Задержка', min: 20, max: 1500, step: 10, unit: 'мс', default: 300, marks: [{ value: 150, label: 'S', hint: 'комната' }, { value: 500, label: 'M', hint: 'зал' }, { value: 1100, label: 'L', hint: 'горы' }] },
      { key: 'decay', label: 'Громкость повтора', min: 5, max: 90, unit: '%', default: 40, marks: [{ value: 20, label: 'L', hint: 'тихо' }, { value: 40, label: 'M', hint: 'обычно' }, { value: 70, label: 'H', hint: 'громко' }] },
    ],
  },
  {
    type: 'compressor',
    name: 'Компрессор',
    target: 'audio',
    hint: 'Сглаживает разницу между громкими и тихими местами',
    params: [
      { key: 'threshold', label: 'Начало', hint: 'Порог громкости, выше которого начинается сжатие', min: -40, max: 0, unit: 'дБ', default: 0, marks: [{ value: -30, label: 'L', hint: 'почти всё' }, { value: -18, label: 'M', hint: 'обычно' }, { value: 0, label: 'X', hint: 'без сжатия' }] },
      { key: 'ratio', label: 'Сжатие', hint: 'Во сколько раз сжимаются пики громче порога (Ratio)', min: 0, max: 10, step: 0.5, unit: '', default: 0, marks: [{ value: 0, label: 'X', hint: 'выключено' }, { value: 4, label: 'M', hint: '4:1' }, { value: 8, label: 'H', hint: '8:1' }] },
      { key: 'makeup', label: 'Конец', hint: 'Подъём общей громкости после сжатия (Make-up)', min: 0, max: 20, unit: 'дБ', default: 0, marks: [{ value: 0, label: 'X', hint: 'не поднимать' }, { value: 4, label: 'M', hint: 'обычно' }, { value: 10, label: 'H', hint: 'сильно' }] },
    ],
  },
  {
    type: 'gate',
    name: 'Шумовой гейт',
    target: 'audio',
    hint: 'Удаляет весь звук в заданных значениях',
    params: [
      { key: 'threshold', label: 'Порог', hint: 'Звук тише этого значения приглушается', min: -70, max: -10, unit: 'дБ', default: -45, marks: [{ value: -60, label: 'L', hint: 'только шорох' }, { value: -45, label: 'M', hint: 'обычно' }, { value: -30, label: 'H', hint: 'сильно' }] },
    ],
  },
  {
    type: 'deesser',
    name: 'Де-эссер',
    target: 'audio',
    hint: 'Смягчает резкие «с», «ш» и «ц» в голосе',
    params: [
      { key: 'strength', label: 'Сила', min: 0, max: 100, unit: '%', default: 50, marks: [{ value: 25, label: 'L', hint: 'слегка' }, { value: 50, label: 'M', hint: 'обычно' }, { value: 85, label: 'H', hint: 'сильно' }] },
    ],
  },
  {
    type: 'eq',
    name: 'Эквалайзер',
    target: 'audio',
    hint: 'Позволяет увеличивать или уменьшать определённый диапазон частот.',
    params: [
      { key: 'low', label: 'Низы', hint: 'Бас, гул, «бубнение»', min: -12, max: 12, unit: 'дБ', default: 0, marks: [{ value: -6, label: 'L', hint: 'тише' }, { value: 0, label: 'X', hint: 'без изменений' }, { value: 6, label: 'H', hint: 'громче' }] },
      { key: 'mid', label: 'Середина', hint: 'Голос, разборчивость', min: -12, max: 12, unit: 'дБ', default: 0, marks: [{ value: -6, label: 'L', hint: 'тише' }, { value: 0, label: 'X', hint: 'без изменений' }, { value: 6, label: 'H', hint: 'громче' }] },
      { key: 'high', label: 'Верха', hint: 'Звонкость, шипение, тарелки', min: -12, max: 12, unit: 'дБ', default: 0, marks: [{ value: -6, label: 'L', hint: 'тише' }, { value: 0, label: 'X', hint: 'без изменений' }, { value: 6, label: 'H', hint: 'громче' }] },
    ],
  },
]

export function effectKind(type: string): EffectKind | undefined {
  return EFFECTS.find((item) => item.type === type)
}

/** К чему применяются эффекты этого клипа: у звука — звуковые, у остальных — картинка. */
export function targetOf(kind: string): EffectTarget | null {
  if (kind === 'audio') return 'audio'
  if (kind === 'video' || kind === 'image' || kind === 'effect') return 'video'
  return null
}

/** Разбирает вершины многоугольника «Ретуши области» (в долях кадра 0..1). */
export function parseDelogoPoints(effect: { params?: Record<string, number | string> }): [number, number][] {
  const raw = String(effect.params?.points ?? '').trim()
  if (raw) {
    const parsed: [number, number][] = []
    for (const part of raw.split(';')) {
      const [xs, ys] = part.split(',')
      const x = Number(xs)
      const y = Number(ys)
      if (Number.isFinite(x) && Number.isFinite(y)) {
        parsed.push([Math.min(1, Math.max(0, x)), Math.min(1, Math.max(0, y))])
      }
    }
    if (parsed.length >= 3) return parsed
  }
  const pct = (key: string, fallback: number) => {
    const val = Number(effect.params?.[key])
    return Number.isFinite(val) ? Math.min(1, Math.max(0, val / 100)) : fallback
  }
  const l = pct('left', 0.75)
  const t = pct('top', 0.05)
  const w = Math.max(0.01, Math.min(1 - l, pct('width', 0.2)))
  const h = Math.max(0.01, Math.min(1 - t, pct('height', 0.12)))
  return [
    [l, t],
    [l + w, t],
    [l + w, t + h],
    [l, t + h],
  ]
}

export function serializeDelogoPoints(points: [number, number][]): string {
  return points.map(([x, y]) => `${x.toFixed(4)},${y.toFixed(4)}`).join(';')
}

/** Возвращает обновлённые параметры ретуши: вершины и охватывающий прямоугольник в процентах. */
export function delogoPointsParams(points: [number, number][]): Record<string, number | string> {
  const xs = points.map((p) => p[0])
  const ys = points.map((p) => p[1])
  const l = Math.min(...xs)
  const t = Math.min(...ys)
  const r = Math.max(...xs)
  const b = Math.max(...ys)
  const pct = (val: number) => Math.round(val * 10000) / 100
  return {
    left: pct(l),
    top: pct(t),
    width: Math.max(1, pct(r - l)),
    height: Math.max(1, pct(b - t)),
    points: serializeDelogoPoints(points),
  }
}

/** Настройки эффекта по умолчанию. */
export function effectParams(type: string): Record<string, number | string> {
  const kind = effectKind(type)
  return Object.fromEntries((kind?.params ?? []).map((param) => [param.key, param.default]))
}
