import { useId, useLayoutEffect, useRef, useState, type RefObject } from 'react'
import { elapsedOf, niceMax, projectCurrent, smoothBand, smoothLine, type Pt } from './chartCurve'

const dayLabel = (d: string, opts: Intl.DateTimeFormatOptions): string => new Date(`${d}T12:00:00`).toLocaleDateString([], opts)
const short = (d: string): string => dayLabel(d, { month: 'short', day: 'numeric' })
const long = (d: string): string => dayLabel(d, { weekday: 'short', month: 'short', day: 'numeric' })

// The element's width, kept up to date as the window resizes.
export function useWidth<T extends HTMLElement>(initial = 800): [RefObject<T>, number] {
  const ref = useRef<T>(null)
  const [width, setWidth] = useState(initial)
  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const ro = new ResizeObserver(() => setWidth(el.clientWidth))
    ro.observe(el)
    setWidth(el.clientWidth)
    return () => ro.disconnect()
  }, [])
  return [ref, width]
}

// A small area chart for a tile: no scale, first and last day underneath, the day's value on hover.
// Days with no value (null) are skipped and the line joins across them.
export function Sparkline({ dates, vals, show, label }: { dates: string[]; vals: (number | null)[]; show: (v: number) => string; label: string }): JSX.Element {
  const [ref, width] = useWidth<HTMLDivElement>(240)
  const gid = useId().replace(/:/g, '')
  const [hover, setHover] = useState<number | null>(null)
  const H = 56
  const pad = 4
  const n = vals.length
  const max = Math.max(1e-9, ...vals.map((v) => v ?? 0)) * 1.1
  const step = n > 1 ? (width - pad * 2) / (n - 1) : 0
  const x = (i: number): number => pad + i * step
  const y = (v: number): number => pad + (H - pad * 2) * (1 - v / max)
  const pts: Pt[] = []
  vals.forEach((v, i) => v !== null && pts.push([x(i), y(v)]))
  const hv = hover !== null ? vals[hover] : null
  return (
    <div
      className="daychart u-spark-chart"
      ref={ref}
      onMouseLeave={() => setHover(null)}
      onMouseMove={(e) => {
        if (n < 2) return
        const i = Math.round((e.clientX - e.currentTarget.getBoundingClientRect().left - pad) / step)
        setHover(Math.min(n - 1, Math.max(0, i)))
      }}
    >
      <svg width={width} height={H} role="img" aria-label={label}>
        <defs>
          <linearGradient id={`${gid}-fill`} x1="0" x2="0" y1="0" y2="1">
            <stop offset="0%" className="stop-s1" stopOpacity={0.22} />
            <stop offset="100%" className="stop-s1" stopOpacity={0.02} />
          </linearGradient>
        </defs>
        {pts.length > 1 && <path d={smoothBand(pts, pts.map(([px]) => [px, H] as Pt))} fill={`url(#${gid}-fill)`} />}
        <path d={smoothLine(pts)} className="flow-line s1" />
        {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={0} y2={H} className="crosshair" />}
        {hover !== null && hv !== null && <circle cx={x(hover)} cy={y(hv)} r={4} className="flow-dot s1" />}
      </svg>
      {hover !== null && (
        <div className="chart-tip small" style={{ left: Math.min(width - 150, Math.max(0, x(hover) - 75)), top: H + 4 }}>
          <div className="tip-head">{long(dates[hover])}</div>
          <div className="tip-row">{hv === null ? <span>No tickets with runs</span> : <b>{show(hv)}</b>}</div>
        </div>
      )}
      {n > 0 && (
        <div className="u-spark-axis">
          <span>{short(dates[0])}</span>
          <span>per day</span>
          <span>{short(dates[n - 1])}</span>
        </div>
      )}
    </div>
  )
}

export interface ComboDay {
  date: string
  tickets: number | null // null while the ticket numbers load
  you: number // tokens from your own sessions
  ns: number // tokens from Night Shift's runs
}

// A bar with a rounded top, standing on y0.
function barPath(cx: number, w: number, y0: number, y1: number, r = 4): string {
  const h = y0 - y1
  if (h <= 0.5) return ''
  const k = Math.min(r, h, w / 2)
  const l = cx - w / 2
  const rt = cx + w / 2
  return `M${l},${y0} V${y1 + k} Q${l},${y1} ${l + k},${y1} H${rt - k} Q${rt},${y1} ${rt},${y1 + k} V${y0} Z`
}

// Output against spend: tickets done each day as bars, tokens as two lines (your sessions, Night
// Shift's runs). Bars and lines have their own scales, so there are no numbers on the side; hover
// shows the day's figures. Today isn't over: its bar is outlined up to where it's heading and the
// lines run dotted to hollow dots (see projectCurrent).
// ticketsPerDay: the usual day for today's ticket projection (the 30-day average); without it, the last 7 days.
export function ComboChart({ days, tokens, ticketsPerDay }: { days: ComboDay[]; tokens: (n: number) => string; ticketsPerDay?: number }): JSX.Element {
  const [ref, width] = useWidth<HTMLDivElement>()
  const [hover, setHover] = useState<number | null>(null)
  const H = 240
  const pad = { l: 8, r: 8, t: 14, b: 26 }
  const plotW = Math.max(100, width - pad.l - pad.r)
  const plotH = H - pad.t - pad.b
  const n = days.length
  const last = n - 1
  const live = n >= 2 // the last day is today
  const hasTickets = days.some((d) => d.tickets !== null)
  const tk = days.map((d) => d.tickets ?? 0)
  const you = days.map((d) => d.you)
  const ns = days.map((d) => d.ns)
  const elapsed = live ? elapsedOf(days[last].date, 1) : 1
  const project = (vals: number[]): number => (live ? projectCurrent(vals[last], elapsed, vals.slice(Math.max(0, last - 7), last)) : vals[last] ?? 0)
  const pT = live && ticketsPerDay !== undefined ? tk[last] + (1 - elapsed) * ticketsPerDay : project(tk)
  const pYou = project(you)
  const pNs = project(ns)
  const tMax = niceMax(Math.max(1, pT, ...tk))
  const kMax = niceMax(Math.max(1, pYou, pNs, ...you, ...ns))
  const band = plotW / Math.max(1, n)
  const x = (i: number): number => pad.l + band * (i + 0.5)
  const base = pad.t + plotH
  const yT = (v: number): number => base - (v / tMax) * plotH * 0.92
  const yK = (v: number): number => base - (v / kMax) * plotH
  const bw = Math.max(2, Math.min(28, band * 0.62))
  const labelEvery = Math.ceil(n / Math.max(2, Math.floor(plotW / 80)))
  const done = live ? last : n
  const line = (vals: number[]): string => smoothLine(vals.slice(0, done).map((v, i) => [x(i), yK(v)] as Pt))
  const h = hover !== null ? days[hover] : null
  const isToday = live && hover === last

  return (
    <div
      className="daychart"
      ref={ref}
      onMouseLeave={() => setHover(null)}
      onMouseMove={(e) => {
        const i = Math.floor((e.clientX - e.currentTarget.getBoundingClientRect().left - pad.l) / band)
        setHover(Math.min(n - 1, Math.max(0, i)))
      }}
    >
      <svg width={width} height={H} className={hover !== null ? 'hovering' : ''} role="img" aria-label={`Tickets done and tokens used per day, ${n} days`}>
        {[0, 0.25, 0.5, 0.75, 1].map((f) => (
          <line key={f} x1={pad.l} x2={pad.l + plotW} y1={base - f * plotH} y2={base - f * plotH} className="grid" />
        ))}
        {days.map((d, i) =>
          i % labelEvery === 0 || i === last ? (
            i !== last && last - i < labelEvery * 0.6 ? null : (
              <text key={d.date} x={x(i)} y={H - 8} textAnchor={i === last ? 'end' : i === 0 ? 'start' : 'middle'} dx={i === last ? bw / 2 : i === 0 ? -bw / 2 : 0} className="axis">
                {short(d.date)}
              </text>
            )
          ) : null
        )}
        {hasTickets &&
          tk.map((v, i) => {
            if (live && i === last) {
              return (
                <g key={days[i].date}>
                  <path d={barPath(x(i), bw, base, yT(pT))} className="combo-bar-proj" />
                  <path d={barPath(x(i), bw, base, yT(v))} className={`combo-bar${hover === i ? ' on' : ''}`} />
                </g>
              )
            }
            return <path key={days[i].date} d={barPath(x(i), bw, base, yT(v))} className={`combo-bar${hover === i ? ' on' : ''}`} />
          })}
        <path d={line(ns)} className="flow-line s2" />
        <path d={line(you)} className="flow-line s1" />
        {live && (
          <g className="proj">
            <line x1={x(last - 1)} y1={yK(ns[last - 1])} x2={x(last)} y2={yK(pNs)} className="proj-line s2" />
            <line x1={x(last - 1)} y1={yK(you[last - 1])} x2={x(last)} y2={yK(pYou)} className="proj-line s1" />
            <circle cx={x(last)} cy={yK(pNs)} r={isToday ? 5.5 : 4.5} className="proj-dot s2" />
            <circle cx={x(last)} cy={yK(pYou)} r={isToday ? 5.5 : 4.5} className="proj-dot s1" />
          </g>
        )}
        {hover !== null && !isToday && (
          <g>
            <circle cx={x(hover)} cy={yK(ns[hover])} r={4.5} className="flow-dot s2" />
            <circle cx={x(hover)} cy={yK(you[hover])} r={4.5} className="flow-dot s1" />
          </g>
        )}
      </svg>
      {h && hover !== null && (
        <div className="chart-tip" style={{ left: Math.min(width - 210, Math.max(0, x(hover) - 100)) }}>
          <div className="tip-head">
            {long(h.date)}
            {isToday ? ' · today so far' : ''}
          </div>
          {hasTickets && (
            <div className="tip-row">
              <span>Tickets done</span>
              <b>
                {tk[hover]}
                {isToday ? `, heading for ${Math.round(pT)}` : ''}
              </b>
            </div>
          )}
          <div className="tip-row">
            <span>Other Claude Code sessions</span>
            <b>{tokens(h.you)}</b>
          </div>
          <div className="tip-row">
            <span>Night Shift runs</span>
            <b>{tokens(h.ns)}</b>
          </div>
          {isToday && (
            <div className="tip-row">
              <span>Tokens heading for</span>
              <b>{tokens(pYou + pNs)}</b>
            </div>
          )}
        </div>
      )}
    </div>
  )
}

const DOW = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']

// Tickets done each day on a calendar, weeks as rows starting Monday. Darker is more, in four steps of
// the day's count against the busiest day. Today is outlined: it isn't over.
export function TicketHeatmap({ daily }: { daily: { date: string; count: number }[] }): JSX.Element {
  if (!daily.length) return <div className="note">No days in this range.</div>
  const lead = (new Date(`${daily[0].date}T12:00:00`).getDay() + 6) % 7
  const cells: ({ date: string; count: number } | null)[] = [...Array<null>(lead).fill(null), ...daily]
  while (cells.length % 7) cells.push(null)
  const max = Math.max(1, ...daily.map((d) => d.count))
  const level = (c: number): number => (c <= 0 ? 0 : Math.min(4, Math.ceil((c / max) * 4)))
  const today = daily[daily.length - 1].date
  const compact = cells.length / 7 > 6
  return (
    <>
      <div className={`u-heat-grid${compact ? ' compact' : ''}`}>
        {DOW.map((d) => (
          <span key={d} className="u-heat-dow">
            {d}
          </span>
        ))}
        {cells.map((c, i) =>
          c ? (
            <span
              key={c.date}
              className={`u-heat-cell l${level(c.count)}${c.date === today ? ' today' : ''}`}
              title={`${long(c.date)}: ${c.count} done${c.date === today ? ' so far' : ''}`}
              aria-label={`${long(c.date)}: ${c.count} done${c.date === today ? ' so far' : ''}`}
            >
              {c.count}
            </span>
          ) : (
            <span key={`blank-${i}`} className="u-heat-cell blank" aria-hidden="true" />
          )
        )}
      </div>
      <div className="u-heat-key" aria-hidden="true">
        Less
        {[0, 1, 2, 3, 4].map((l) => (
          <i key={l} className={`u-heat-cell l${l}`} />
        ))}
        More
      </div>
    </>
  )
}
