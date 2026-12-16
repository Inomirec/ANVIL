import { useLayoutEffect, useState, type CSSProperties, type RefObject } from 'react'

/** Минимальный размер стороны в пикселях экрана, чтобы показывать средние ромбики. */
const MID_MIN = 28

/**
 * Метрики рамок в окне просмотра — чтобы обводка, ручки (квадратики и
 * ромбики) и подпись оставались одного экранного размера при любом
 * приближении кадра.
 */
export function useHandles(ref: RefObject<HTMLElement | null>) {
  const [fit, setFit] = useState({ scale: 1, w: 1000, h: 1000 })
  // Меряем после каждой отрисовки: рамка меняется и от правки клипа, и от
  // приближения кадра, а о втором ей никто не сообщает.
  useLayoutEffect(() => {
    const element = ref.current
    if (!element || !element.offsetWidth) return
    const host = element.parentElement
    const hostRect = host?.getBoundingClientRect()
    const rect = element.getBoundingClientRect()
    const scale =
      host && host.offsetWidth && hostRect ? hostRect.width / host.offsetWidth : rect.width / element.offsetWidth
    const next = { scale, w: element.offsetWidth * scale, h: element.offsetHeight * scale }
    if (
      Math.abs(next.scale - fit.scale) > 1e-3 ||
      Math.abs(next.w - fit.w) > 0.5 ||
      Math.abs(next.h - fit.h) > 0.5
    ) {
      setFit(next)
    }
  })
  const unit = 1 / (fit.scale || 1)
  return {
    /** Ширина рамки на экране, в точках. */
    w: fit.w,
    /** Высота рамки на экране, в точках. */
    h: fit.h,
    /** Во сколько раз точка экрана меньше точки рамки. */
    unit,
    /** Есть ли место средним ромбикам верхней и нижней стороны. */
    midX: fit.w >= MID_MIN,
    /** Есть ли место средним ромбикам левой и правой стороны. */
    midY: fit.h >= MID_MIN,
    /** Подпись над рамкой — обычного размера, как бы ни был приближен кадр. */
    label: {
      bottom: '100%',
      marginBottom: 5 * unit,
      transform: `scale(${unit})`,
      transformOrigin: 'bottom left',
    } as CSSProperties,
  }
}
