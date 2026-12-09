import { useId, type JSX } from 'react'
import { sparklineGeometry } from './monitor-series'

const WIDTH = 200
const HEIGHT = 32
/** Fixed window: the newest sample stays on the right edge and the trend grows
 * leftwards from nothing, the same way the pulse strip fills. */
const SLOTS = 60

/** Area + line, matching the approved compact mockup. The baseline is dashed
 * before the zero the line opens at and solid under the line, so a window that
 * is not filled yet reads as a placeholder rather than as a flat line. */
export function ResourceSparkline({ label, values, className = '', fixedMax, current }: {
  label: string
  values: readonly (number | null)[]
  className?: string
  fixedMax?: number
  current: string
}): JSX.Element {
  const gradient = useId()
  const { line, area, from } = sparklineGeometry(values, WIDTH, HEIGHT, fixedMax, SLOTS)
  return <span className={`engine-sparkline ${className}`}>
    <svg viewBox={`0 0 ${WIDTH} ${HEIGHT}`} preserveAspectRatio="none" role="img" aria-label={`${label}近 ${values.length} 次采样趋势；当前 ${current}`}>
      <defs><linearGradient id={gradient} x1="0" y1="0" x2="0" y2="1">
        <stop offset="0" stopColor="currentColor" stopOpacity="0.28" />
        <stop offset="1" stopColor="currentColor" stopOpacity="0" />
      </linearGradient></defs>
      <g className="engine-sparkline__baseline" aria-hidden="true">
        <line x1={0} x2={WIDTH} y1={HEIGHT} y2={HEIGHT} vectorEffect="non-scaling-stroke" />
        {from !== null && from < WIDTH ? <line className="engine-sparkline__baseline-sampled" x1={from} x2={WIDTH} y1={HEIGHT} y2={HEIGHT} vectorEffect="non-scaling-stroke" /> : null}
      </g>
      {area ? <path className="engine-sparkline__area" d={area} fill={`url(#${gradient})`} /> : null}
      {line ? <path className="engine-sparkline__line" d={line} vectorEffect="non-scaling-stroke" /> : null}
    </svg>
  </span>
}
