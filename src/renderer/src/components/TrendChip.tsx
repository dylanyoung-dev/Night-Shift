import type { Trend } from './chartCurve'

// "↑ 38% vs the previous 14 days", quietly, in a chart's subtitle: the later half of the range against
// the earlier half. No good/bad color on purpose: more tokens or more tickets isn't either by itself.
export default function TrendChip({ trend, unit }: { trend: Trend | null; unit: 'day' | 'week' }): JSX.Element | null {
  if (!trend) return null
  const span = `${trend.half} ${unit}${trend.half === 1 ? '' : 's'}`
  if (trend.dir === 'flat') return <span className="trend">Steady against the previous {span}</span>
  const pct = trend.change === null ? null : Math.round(Math.abs(trend.change) * 100)
  return (
    <span className="trend">
      <b>
        {trend.dir === 'up' ? '↑' : '↓'} {pct === null ? 'up from none' : `${pct.toLocaleString()}%`}
      </b>{' '}
      vs the previous {span}
    </span>
  )
}
