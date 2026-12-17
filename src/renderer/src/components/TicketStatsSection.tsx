import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react'
import type { TicketBucket, TicketStats } from '../../../shared/types'
import { fmt } from './UsageView'
import { elapsedOf, niceMax, projectCurrent, smoothBand, smoothLine, type Pt } from './chartCurve'

const dayLabel = (d: string, opts: Intl.DateTimeFormatOptions): string => new Date(`${d}T12:00:00`).toLocaleDateString([], opts)
export const one = (n: number): string => (n >= 10 ? String(Math.round(n)) : n.toFixed(1).replace(/\.0$/, ''))
export function duration(ms: number): string {
  const m = Math.round(ms / 60_000)
  if (m < 60) return `${m}m`
  const h = Math.floor(m / 60)
  return `${h}h ${String(m % 60).padStart(2, '0')}m`
}

export type Measure = 'count' | 'points' | 'tokens' | 'runs' | 'sessions'
const MEASURES: { id: Measure; label: string; hint: string }[] = [
  { id: 'count', label: 'Tickets done', hint: 'Tickets moved to a Done state' },
  { id: 'points', label: 'Points done', hint: 'Estimate points of the tickets done' },
  { id: 'tokens', label: 'Tokens per ticket', hint: 'Average tokens Night Shift runs used per ticket done' },
  { id: 'runs', label: 'Agents per ticket', hint: 'Average Night Shift runs per ticket done' },
  { id: 'sessions', label: 'Claude sessions per ticket', hint: 'Average Claude sessions per ticket done' }
]
const isAverage = (m: Measure): boolean => m === 'tokens' || m === 'runs' || m === 'sessions'
// Averages are over the tickets that had a Night Shift run; null when there were none.
export function measure(b: TicketBucket, m: Measure): number | null {
  if (m === 'count') return b.count
  if (m === 'points') return b.points
  if (!b.agented) return null
  return (m === 'tokens' ? b.tokens : m === 'runs' ? b.runs : b.sessions) / b.agented
}
const show = (v: number, m: Measure): string => (m === 'tokens' ? fmt(v) : isAverage(m) ? one(v) : String(Math.round(v)))

interface Point extends TicketBucket {
  key: string
  label: string
  long: string
}

// Tickets completed in Linear, and what Night Shift's agents spent on them. Loaded once for the usage
// page, which shows the tiles and the chart in different places.
// `tick` re-asks (the page does every minute); `refreshTick` changing asks for a rebuild and waits for it.
export function useTicketStats(days: number, tick: number, refreshTick = 0): { stats: TicketStats | null; supported: boolean } {
  const api = window.nightShift
  const [stats, setStats] = useState<TicketStats | null>(null)
  const lastRefresh = useRef(refreshTick)
  useEffect(() => {
    if (!api.getTicketStats) return
    let live = true
    const force = refreshTick !== lastRefresh.current
    lastRefresh.current = refreshTick
    void api
      .getTicketStats(days, force)
      .then((s) => live && setStats(s))
      .catch((e: Error) => live && setStats((prev) => (prev ? { ...prev, error: e.message } : null)))
    return () => {
      live = false
    }
  }, [days, tick, refreshTick]) // eslint-disable-line react-hooks/exhaustive-deps
  // Numbers rebuilt in the background arrive as soon as they're ready.
  useEffect(() => api.onTicketStats?.((d, s) => d === days && setStats(s)), [days]) // eslint-disable-line react-hooks/exhaustive-deps
  return { stats, supported: Boolean(api.getTicketStats) }
}

// The chart points for one day each.
export function dayPoints(stats: TicketStats): Point[] {
  return stats.daily.map((d) => ({ ...d, key: d.date, label: dayLabel(d.date, { month: 'short', day: 'numeric' }), long: dayLabel(d.date, { weekday: 'short', month: 'short', day: 'numeric' }) }))
}

// The chart points for one week each (weeks start Monday).
export function weekPoints(stats: TicketStats): Point[] {
  return stats.weekly.map((w) => ({ ...w, key: w.start, label: dayLabel(w.start, { month: 'short', day: 'numeric' }), long: `Week of ${dayLabel(w.start, { month: 'short', day: 'numeric' })}` }))
}

const localDay = (t: number): string => {
  const d = new Date(t)
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

// Where this week's tickets are heading: done so far, plus the average day of the last 30 finished
// days for the time left until Monday (the rest of today counts as part of a day). Stats from an
// older main process have no 30-day average, so they fall back to the range's finished days.
// Null when the last week in the stats isn't this one.
export function weekProjection(stats: TicketStats, now = Date.now()): { soFar: number; perDay: number; daysLeft: number; projected: number } | null {
  const cur = stats.weekly[stats.weekly.length - 1]
  if (!cur) return null
  const end = new Date(`${cur.start}T00:00:00`)
  end.setDate(end.getDate() + 7)
  if (end.getTime() <= now || new Date(`${cur.start}T00:00:00`).getTime() > now) return null
  const today = localDay(now)
  const done = stats.daily.filter((d) => d.date < today)
  const perDay = stats.perDay ?? (done.length ? done.reduce((s, d) => s + d.count, 0) / done.length : 0)
  const daysLeft = (end.getTime() - now) / 86_400_000
  return { soFar: cur.count, perDay, daysLeft, projected: cur.count + perDay * daysLeft }
}

// Where today's tickets are heading: done so far, plus the 30-day average for the rest of the day.
// Undefined for stats from an older main process, which leaves the chart to its own guess.
export function todayProjection(stats: TicketStats, now = Date.now()): number | undefined {
  const today = stats.daily[stats.daily.length - 1]
  if (stats.perDay === undefined || !today || today.date !== localDay(now)) return undefined
  return today.count + (1 - elapsedOf(today.date, 1, now)) * stats.perDay
}

// One 2px line with a dot per day or week. An average leaves a gap where no tickets had agent runs.
// `projected` replaces the chart's own guess for the unfinished last point.
export function LineChart({ points, m, unit, projected: given }: { points: Point[]; m: Measure; unit: 'day' | 'week'; projected?: number | null }): JSX.Element {
  const wrapRef = useRef<HTMLDivElement>(null)
  const gid = useId().replace(/:/g, '')
  const [width, setWidth] = useState(800)
  const [hover, setHover] = useState<number | null>(null)
  useLayoutEffect(() => {
    const el = wrapRef.current
    if (!el) return
    const ro = new ResizeObserver(() => setWidth(el.clientWidth))
    ro.observe(el)
    setWidth(el.clientWidth)
    return () => ro.disconnect()
  }, [])

  const H = 220
  const pad = { l: 48, r: 16, t: 14, b: 26 }
  const plotW = Math.max(100, width - pad.l - pad.r)
  const plotH = H - pad.t - pad.b
  const vals = points.map((p) => measure(p, m))
  // The last day or week isn't over. Counts are drawn where they're heading (done so far plus a usual
  // amount for the time left); averages as they stand. Either way as a hollow dot past a dashed line,
  // so a Monday morning doesn't look like a collapse.
  const last = points.length - 1
  const current = last >= 1 ? points[last] : null
  const recent = vals.slice(Math.max(0, last - (unit === 'week' ? 4 : 7)), last).filter((v): v is number => v !== null)
  const projected = !current ? null : isAverage(m) ? vals[last] : given != null ? given : projectCurrent(vals[last] ?? 0, elapsedOf(current.key, unit === 'week' ? 7 : 1), recent)
  const top = Math.max(0, projected ?? 0, ...vals.map((v) => v ?? 0))
  const max = isAverage(m) ? niceMax(Math.max(top, m === 'tokens' ? 1000 : 1)) : Math.max(4, niceMax(Math.max(top, 1)))
  const step = points.length > 1 ? plotW / (points.length - 1) : 0
  const x = (i: number): number => (points.length > 1 ? pad.l + i * step : pad.l + plotW / 2)
  const y = (v: number): number => pad.t + plotH - (v / max) * plotH
  const ticks = [0, max / 2, max]
  const labelEvery = Math.ceil(points.length / Math.max(2, Math.floor(plotW / 70)))

  // Consecutive values make one smooth segment; a missing average breaks the line.
  const runs: Pt[][] = []
  let run: Pt[] = []
  vals.forEach((v, i) => {
    if (current && i === last) return
    if (v === null) {
      if (run.length) runs.push(run)
      run = []
      return
    }
    run.push([x(i), y(v)])
  })
  if (run.length) runs.push(run)
  const segments = runs.map(smoothLine)
  const area = !isAverage(m) && runs[0] ? smoothBand(runs[0], runs[0].map(([px]) => [px, y(0)] as Pt)) : null

  const before = current ? vals[last - 1] : null
  const now = unit === 'week' ? 'this week so far' : 'today so far'

  const h = hover !== null ? points[hover] : null
  const hv = hover !== null ? vals[hover] : null
  const label = MEASURES.find((o) => o.id === m)?.label ?? ''

  return (
    <div
      className="daychart"
      ref={wrapRef}
      onMouseLeave={() => setHover(null)}
      onMouseMove={(e) => {
        const r = e.currentTarget.getBoundingClientRect()
        const i = points.length > 1 ? Math.round((e.clientX - r.left - pad.l) / step) : 0
        setHover(Math.min(points.length - 1, Math.max(0, i)))
      }}
    >
      <svg width={width} height={H} role="img" aria-label={`${label} per ${unit}, ${points.length} points`}>
        <defs>
          <linearGradient id={`${gid}-fill`} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" className="stop-s1" stopOpacity={0.2} />
            <stop offset="100%" className="stop-s1" stopOpacity={0.02} />
          </linearGradient>
        </defs>
        {ticks.map((t) => (
          <g key={t}>
            <line x1={pad.l} x2={pad.l + plotW} y1={y(t)} y2={y(t)} className="grid" />
            <text x={pad.l - 8} y={y(t)} dy="0.32em" textAnchor="end" className="axis">
              {show(t, m)}
            </text>
          </g>
        ))}
        {points.map((p, i) =>
          i % labelEvery === 0 ? (
            <text key={p.key} x={x(i)} y={H - 8} textAnchor="middle" className="axis">
              {p.label}
            </text>
          ) : null
        )}
        {area && <path d={area} fill={`url(#${gid}-fill)`} />}
        {segments.map((d) => (
          <path key={d} d={d} className="line" />
        ))}
        {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={pad.t} y2={pad.t + plotH} className="crosshair" />}
        {current && projected !== null && (
          <g className="proj">
            {before !== null && <line x1={x(last - 1)} y1={y(before)} x2={x(last)} y2={y(projected)} className="proj-line s1" />}
            <circle cx={x(last)} cy={y(projected)} r={hover === last ? 5.5 : 4.5} className="proj-dot s1" />
          </g>
        )}
        {vals.map((v, i) =>
          v === null || (current && i === last) || (points.length > 14 && hover !== i) ? null : (
            <circle key={points[i].key} cx={x(i)} cy={y(v)} r={hover === i ? 5 : 3.5} className="dot" />
          )
        )}
      </svg>
      {h && hover !== null && (
        <div className="chart-tip" style={{ left: Math.min(width - 210, Math.max(0, x(hover) - 100)) }}>
          <div className="tip-head">
            {h.long}
            {current && hover === last ? ` · ${now}` : ''}
          </div>
          {current && hover === last && !isAverage(m) && projected !== null && (
            <div className="tip-row">
              <span>Heading for</span>
              <b>{show(projected, m)}</b>
            </div>
          )}
          <div className="tip-row">
            <span>{label}</span>
            <b>{hv === null ? '–' : show(hv, m)}</b>
          </div>
          {m !== 'count' && (
            <div className="tip-row">
              <span>Tickets done</span>
              <b>{h.count}</b>
            </div>
          )}
          {m !== 'points' && (
            <div className="tip-row">
              <span>Points</span>
              <b>{h.points}</b>
            </div>
          )}
          <div className="tip-row">
            <span>With Night Shift runs</span>
            <b>{h.agented}</b>
          </div>
          {h.agented > 0 && (
            <div className="tip-row">
              <span>Agent tokens</span>
              <b>{fmt(h.tokens)}</b>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// Tickets done each week, newest first. This week shows what's done so far and where it's heading.
export function WeekTable({ stats }: { stats: TicketStats }): JSX.Element {
  const proj = weekProjection(stats)
  const rows = [...stats.weekly].reverse()
  return (
    <div className="usage-table-wrap">
      <table className="usage-table">
        <thead>
          <tr>
            <th>Week of</th>
            <th>Tickets done</th>
            <th>Projected</th>
            <th>Points</th>
            <th>With agents</th>
            <th>Tokens per ticket</th>
          </tr>
        </thead>
        <tbody>
          {rows.map((w, i) => {
            const current = i === 0 && proj !== null
            return (
              <tr key={w.start} className={current ? 'current' : undefined}>
                <td>
                  {dayLabel(w.start, { month: 'short', day: 'numeric' })}
                  {current && <span className="note"> · this week</span>}
                </td>
                <td>{current ? `${w.count} so far` : w.count}</td>
                <td title={current ? `${w.count} so far + ${one(proj.perDay)} a day × ${one(proj.daysLeft)} days left` : undefined}>{current ? `~${Math.round(proj.projected)}` : '–'}</td>
                <td>{w.points || '–'}</td>
                <td>{w.agented || '–'}</td>
                <td>{w.agented ? fmt(w.tokens / w.agented) : '–'}</td>
              </tr>
            )
          })}
        </tbody>
      </table>
    </div>
  )
}

export function TicketTable({ stats }: { stats: TicketStats }): JSX.Element {
  if (!stats.tickets.length) return <div className="note">No tickets completed in this range.</div>
  return (
    <div className="usage-table-wrap">
      <table className="usage-table">
        <thead>
          <tr>
            <th>Ticket</th>
            <th>Done</th>
            <th>Points</th>
            <th>Runs</th>
            <th>Claude sessions</th>
            <th>Agent time</th>
            <th>All tokens</th>
            <th>Output</th>
          </tr>
        </thead>
        <tbody>
          {stats.tickets.map((t) => (
            <tr key={t.identifier}>
              <td className="name" title={t.title}>
                {t.identifier} · {t.title}
              </td>
              <td>{new Date(t.completedAt).toLocaleDateString([], { month: 'short', day: 'numeric' })}</td>
              <td>{t.estimate ?? '–'}</td>
              <td>{t.runs || '–'}</td>
              <td>{t.sessions || '–'}</td>
              <td>{t.runs ? duration(t.agentMs) : '–'}</td>
              <td>{t.tokens ? fmt(t.tokens) : '–'}</td>
              <td>{t.output ? fmt(t.output) : '–'}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}
