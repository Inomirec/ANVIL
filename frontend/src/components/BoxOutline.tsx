import type React from 'react'

/**
 * Линия рамки в окне просмотра (дизайн B в духе SAI 2) — сверхтонкая 1px
 * обводка с лёгкой тёмной подложкой для читаемости на любом фоне.
 *
 * Растяжку самой картинки снимает `non-scaling-stroke`, а приближение кадра (CSS) —
 * ``unit``: во сколько раз точка экрана меньше точки рамки (`useHandles`).
 */
export function BoxOutline({
  color,
  width = 1,
  dashed = false,
  ellipse = false,
  unit = 1,
  halo = true,
  centerMark = false,
}: {
  color: string
  width?: number
  dashed?: boolean
  ellipse?: boolean
  unit?: number
  halo?: boolean
  centerMark?: boolean
}) {
  const baseLine = {
    fill: 'none' as const,
    strokeWidth: width * unit,
    vectorEffect: 'non-scaling-stroke' as const,
  }
  const fgLine = {
    ...baseLine,
    stroke: color,
    strokeDasharray: dashed ? `${4 * unit} ${3 * unit}` : undefined,
  }
  const shape = (props: React.SVGAttributes<SVGEllipseElement & SVGRectElement>) =>
    ellipse ? <ellipse cx="50" cy="50" rx="50" ry="50" {...props} /> : <rect x="0" y="0" width="100" height="100" {...props} />

  return (
    <>
      <svg
        className="pointer-events-none absolute inset-0 h-full w-full overflow-visible"
        viewBox="0 0 100 100"
        preserveAspectRatio="none"
      >
        {halo && shape({ ...baseLine, stroke: 'rgba(0,0,0,0.55)' })}
        {shape(fgLine)}
      </svg>
      {centerMark && (
        <svg
          width={11}
          height={11}
          viewBox="0 0 11 11"
          className="pointer-events-none absolute left-1/2 top-1/2 overflow-visible"
          style={{ transform: `translate(-50%, -50%) scale(${unit})` }}
        >
          <path d="M0.5 5.5H10.5M5.5 0.5V10.5" stroke="rgba(255,255,255,0.35)" strokeWidth={1} />
        </svg>
      )}
    </>
  )
}

/**
 * Полая 1px ручка на границе рамки: квадратик по углу или ромбик на середине стороны.
 * Стоит строго по центру точки (наполовину внутри, наполовину снаружи) и сохраняет
 * одинаковый размер в пикселях экрана при любом зуме, не скача при сжатии объекта.
 */
export function BoxHandle({
  x,
  y,
  kind,
  color = 'var(--color-accent-soft)',
  cursor,
  unit,
  title,
  onMouseDown,
  onDoubleClick,
}: {
  x: number
  y: number
  kind: 'corner' | 'edge'
  color?: string
  cursor: string
  unit: number
  title?: string
  onMouseDown?: React.MouseEventHandler<HTMLDivElement>
  onDoubleClick?: React.MouseEventHandler<HTMLDivElement>
}) {
  return (
    <div
      className="absolute z-10"
      title={title}
      style={{
        left: `${x * 100}%`,
        top: `${y * 100}%`,
        width: 14,
        height: 14,
        transform: `translate(-50%, -50%) scale(${unit})`,
        cursor,
      }}
      onMouseDown={onMouseDown}
      onDoubleClick={onDoubleClick}
    >
      <svg className="pointer-events-none block" width={14} height={14} viewBox="0 0 14 14">
        {kind === 'corner' ? (
          <>
            <rect x="3.5" y="3.5" width="7" height="7" fill="none" stroke="rgba(0,0,0,0.75)" strokeWidth="2" />
            <rect x="3.5" y="3.5" width="7" height="7" fill="none" stroke={color} strokeWidth="1" />
          </>
        ) : (
          <>
            <polygon points="7,3 11,7 7,11 3,7" fill="none" stroke="rgba(0,0,0,0.75)" strokeWidth="2" />
            <polygon points="7,3 11,7 7,11 3,7" fill="none" stroke={color} strokeWidth="1" />
          </>
        )}
      </svg>
    </div>
  )
}

/**
 * Круглая вершина многоугольника маски/ретуши фиксированного экранного размера:
 * рисуется через SVG с единым масштабом `scale(unit)`, чтобы на любом зуме оставаться ровным кругом.
 */
export function VertexDot({
  x,
  y,
  unit,
  color = 'var(--color-warn)',
  fill = '#ffffff',
  radius = 3.25,
  interactive = false,
  cursor,
  title,
  onMouseDown,
  onContextMenu,
}: {
  x: number
  y: number
  unit: number
  color?: string
  fill?: string
  radius?: number
  interactive?: boolean
  cursor?: string
  title?: string
  onMouseDown?: React.MouseEventHandler<HTMLDivElement>
  onContextMenu?: React.MouseEventHandler<HTMLDivElement>
}) {
  return (
    <div
      title={title}
      className={`${interactive ? 'pointer-events-auto' : 'pointer-events-none'} absolute z-10`}
      style={{
        left: `${x * 100}%`,
        top: `${y * 100}%`,
        width: 14,
        height: 14,
        transform: `translate(-50%, -50%) scale(${unit})`,
        cursor,
      }}
      onMouseDown={onMouseDown}
      onContextMenu={onContextMenu}
    >
      <svg className="pointer-events-none block" width={14} height={14} viewBox="0 0 14 14">
        <circle cx="7" cy="7" r={radius} fill="none" stroke="rgba(0,0,0,0.75)" strokeWidth="2" />
        <circle cx="7" cy="7" r={radius} fill={fill} stroke={color} strokeWidth="1.25" />
      </svg>
    </div>
  )
}

/**
 * Круглая ручка поворота на «ножке» сверху рамки (как в редакторах): потянуть
 * по кругу — повернуть объект, двойной клик — вернуть в 0°.
 */
export function RotateHandle({
  color = 'var(--color-accent-soft)',
  unit,
  title,
  onMouseDown,
  onDoubleClick,
}: {
  color?: string
  unit: number
  title?: string
  onMouseDown?: React.MouseEventHandler<HTMLDivElement>
  onDoubleClick?: React.MouseEventHandler<HTMLDivElement>
}) {
  return (
    <div
      className="pointer-events-auto absolute z-10 cursor-grab active:cursor-grabbing"
      title={title}
      style={{
        left: '50%',
        top: 0,
        width: 16,
        height: 26,
        transform: `translate(-50%, -100%) scale(${unit})`,
        transformOrigin: 'bottom center',
      }}
      onDoubleClick={onDoubleClick}
      onMouseDown={onMouseDown}
    >
      <svg className="pointer-events-none block" width={16} height={26} viewBox="0 0 16 26">
        <line x1="8" y1="11" x2="8" y2="26" stroke="rgba(0,0,0,0.65)" strokeWidth="2" />
        <line x1="8" y1="11" x2="8" y2="26" stroke={color} strokeWidth="1" />
        <circle cx="8" cy="7" r="4" fill="none" stroke="rgba(0,0,0,0.75)" strokeWidth="2" />
        <circle cx="8" cy="7" r="4" fill="none" stroke={color} strokeWidth="1.25" />
      </svg>
    </div>
  )
}
