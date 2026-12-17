import { useEffect, useState } from 'react'
import type { FactoryAction, FactoryReport, FactoryWeek, UsageMarker } from '../../../shared/types'
import { CONTEXT_ALERT } from '../../../shared/factoryReport'
import { niceMax, smoothLine, type Pt } from './chartCurve'
import { money, tokens } from './CostTab'
import { useWidth } from './UsageCharts'
import { Icon } from './Icons'

// Usage › Factory cost: what each action costs week by week, from the runs' Claude session logs (the
// same numbers as a ticket's Cost tab), with dated markers to compare before and after a change.

const WEEK_RANGES = [8, 12, 26]
const DAY = 86_400_000
const pct = (n: number): string => `${Math.round(n * 100)}%`
const one = (n: number): string => (n >= 100 ? String(Math.round(n)) : n.toFixed(1))
const weekLabel = (w: string): string => new Date(`${w}T12:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric' })
const dateLabel = (d: string): string => new Date(`${d}T12:00:00`).toLocaleDateString([], { weekday: 'short', month: 'short', day: 'numeric' })
const today = (): string => {
  const d = new Date()
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
}

interface Metric {
  id: keyof Pick<FactoryWeek, 'runs' | 'avgCost' | 'avgCalls' | 'avgStartContext' | 'cacheWriteShare' | 'opusCallShare'>
  label: string
  show(v: number): string
  share?: boolean // 0..1: the scale tops out at 100%
}
const METRICS: Metric[] = [
  { id: 'runs', label: 'Runs', show: (v) => String(Math.round(v)) },
  { id: 'avgCost', label: 'Average cost per run', show: money },
  { id: 'avgCalls', label: 'Average API calls', show: one },
  { id: 'avgStartContext', label: 'Average starting context', show: (v) => `${tokens(Math.round(v))} tokens` },
  { id: 'cacheWriteShare', label: 'Cost that was cache write', show: pct, share: true },
  { id: 'opusCallShare', label: 'Calls made by Opus', show: pct, share: true }
]

// The report from the first week with any runs or tickets, so weeks before Night Shift measured
// anything don't squeeze the charts into a corner or fill the tables with zeros. At least two weeks
// stay, so each chart still has a line.
export function fromFirstUsed(r: FactoryReport): FactoryReport & { skipped: number } {
  const used = (i: number): boolean => r.actions.some((a) => (a.weeks[i]?.runs ?? 0) > 0) || (r.perTicket[i]?.tickets ?? 0) > 0
  let first = 0
  while (first < r.weeks.length && !used(first)) first++
  const from = Math.max(0, Math.min(first, r.weeks.length - 2))
  if (!from) return { ...r, skipped: 0 }
  return {
    ...r,
    skipped: from,
    weeks: r.weeks.slice(from),
    actions: r.actions.map((a) => ({ ...a, weeks: a.weeks.slice(from) })),
    perTicket: r.perTicket.slice(from)
  }
}

// Where this week's count is heading: so far, plus the last four finished weeks' average day for the
// days left until Monday. Null when the last week isn't this one or there's nothing to go on.
export function weekHeading(weeks: string[], vals: (number | null)[], now = Date.now()): number | null {
  const last = weeks.length - 1
  if (last < 1) return null
  const start = new Date(`${weeks[last]}T00:00:00`)
  const end = new Date(start)
  end.setDate(end.getDate() + 7)
  if (now < start.getTime() || now >= end.getTime()) return null
  const recent = vals.slice(Math.max(0, last - 4), last).map((v) => v ?? 0)
  const perDay = recent.length ? recent.reduce((a, b) => a + b, 0) / recent.length / 7 : 0
  return (vals[last] ?? 0) + perDay * ((end.getTime() - now) / DAY)
}

// Where a marker's date falls on a chart whose points sit in the middle of each week.
function markerIndex(date: string, weeks: string[]): number | null {
  if (!weeks.length) return null
  const t = new Date(`${date}T12:00:00`).getTime()
  const i = (t - new Date(`${weeks[0]}T00:00:00`).getTime()) / (7 * DAY) - 0.5
  return i < -0.5 || i > weeks.length - 0.5 ? null : i
}

// One measure across the weeks: a line through the weeks with runs (empty weeks are skipped and the
// line joins across them), this week's point hollow and its last stretch dashed since the week isn't
// over, and each marker as a dashed vertical line. Hover shows the week's number and its markers.
// heading: for a count, where this week is heading; its hollow dot is drawn there instead of at "so far".
function WeekChart({ weeks, vals, show, label, markers, share, heading = null }: { weeks: string[]; vals: (number | null)[]; show(v: number): string; label: string; markers: UsageMarker[]; share?: boolean; heading?: number | null }): JSX.Element {
  const [ref, width] = useWidth<HTMLDivElement>(320)
  const [hover, setHover] = useState<number | null>(null)
  const H = 132
  const pad = { l: 8, r: 8, t: 18, b: 22 }
  const n = weeks.length
  const plotW = Math.max(60, width - pad.l - pad.r)
  const plotH = H - pad.t - pad.b
  const band = plotW / Math.max(1, n)
  const x = (i: number): number => pad.l + band * (i + 0.5)
  const nums = [...vals, heading].filter((v): v is number => v !== null)
  const top = share ? 1 : niceMax(Math.max(1e-9, ...nums) * 1.05)
  const y = (v: number): number => pad.t + plotH * (1 - v / top)
  const lastIdx = n - 1
  const pts = vals.map((v, i) => (i === lastIdx && heading !== null ? ([x(i), y(heading)] as Pt) : v === null ? null : ([x(i), y(v)] as Pt)))
  const done = pts.slice(0, lastIdx).filter((p): p is Pt => p !== null)
  const prev = done[done.length - 1]
  const cur = pts[lastIdx]
  const lineMarks = markers.map((m) => ({ m, i: markerIndex(m.date, weeks) })).filter((e): e is { m: UsageMarker; i: number } => e.i !== null)
  const hv = hover !== null ? vals[hover] : null
  const inWeek = hover !== null ? lineMarks.filter((e) => Math.round(e.i) === hover) : []

  return (
    <div
      className="daychart fc-chart"
      ref={ref}
      onMouseLeave={() => setHover(null)}
      onMouseMove={(e) => {
        const i = Math.floor((e.clientX - e.currentTarget.getBoundingClientRect().left - pad.l) / band)
        setHover(Math.min(n - 1, Math.max(0, i)))
      }}
    >
      <svg width={width} height={H} role="img" aria-label={`${label}, weekly, ${n} weeks`}>
        <line x1={pad.l} x2={pad.l + plotW} y1={pad.t} y2={pad.t} className="grid" />
        <line x1={pad.l} x2={pad.l + plotW} y1={pad.t + plotH / 2} y2={pad.t + plotH / 2} className="grid" />
        <line x1={pad.l} x2={pad.l + plotW} y1={pad.t + plotH} y2={pad.t + plotH} className="grid" />
        <text x={pad.l} y={pad.t - 6} className="axis">
          {nums.length ? show(top) : ''}
        </text>
        {lineMarks.map(({ m, i }) => (
          <g key={m.id} className="fc-marker">
            <line x1={x(i)} x2={x(i)} y1={pad.t - 4} y2={pad.t + plotH} />
            <circle cx={x(i)} cy={pad.t - 4} r={3} />
          </g>
        ))}
        {hover !== null && <line x1={x(hover)} x2={x(hover)} y1={pad.t} y2={pad.t + plotH} className="crosshair" />}
        <path d={smoothLine(done)} className="flow-line s1" />
        {cur && prev && <line x1={prev[0]} y1={prev[1]} x2={cur[0]} y2={cur[1]} className="proj-line s1" />}
        {pts.map((p, i) => p && i !== lastIdx && <circle key={i} cx={p[0]} cy={p[1]} r={hover === i ? 4.5 : 2.5} className="flow-dot s1" />)}
        {cur && <circle cx={cur[0]} cy={cur[1]} r={hover === lastIdx ? 5 : 4} className="proj-dot s1" />}
        {weeks.map((w, i) =>
          n <= 6 || i === 0 || i === lastIdx || i === Math.floor(lastIdx / 2) ? (
            <text key={w} x={x(i)} y={H - 6} textAnchor={n <= 6 ? 'middle' : i === 0 ? 'start' : i === lastIdx ? 'end' : 'middle'} dx={n <= 6 ? 0 : i === 0 ? -band / 2 + 2 : i === lastIdx ? band / 2 - 2 : 0} className="axis">
              {weekLabel(w)}
            </text>
          ) : null
        )}
      </svg>
      {hover !== null && (
        <div className="chart-tip small" style={{ left: Math.min(width - 190, Math.max(0, x(hover) - 95)), top: H - 10 }}>
          <div className="tip-head">
            Week of {weekLabel(weeks[hover])}
            {hover === lastIdx ? ' · so far' : ''}
          </div>
          <div className="tip-row">{hv === null ? <span>No runs</span> : <b>{show(hv)}</b>}</div>
          {hover === lastIdx && heading !== null && (
            <div className="tip-row">
              <span>Heading for</span>
              <b>{show(heading)}</b>
            </div>
          )}
          {inWeek.map(({ m }) => (
            <div key={m.id} className="tip-row fc-tip-mark">
              <span>
                {weekLabel(m.date)}: {m.note}
              </span>
            </div>
          ))}
        </div>
      )}
    </div>
  )
}

// The change on the week before, when the starting context grew more than the alert threshold.
function contextJump(weeks: FactoryWeek[], i: number): number | null {
  const a = weeks[i - 1]?.avgStartContext
  const b = weeks[i]?.avgStartContext
  if (!a || b === null || b === undefined) return null
  const c = Math.round((b / a - 1) * 1000) / 1000
  return c > CONTEXT_ALERT ? c : null
}

function ActionPanel({ action, weeks, markers }: { action: FactoryAction; weeks: string[]; markers: UsageMarker[] }): JSX.Element {
  return (
    <>
      <div className="fc-grid">
        {METRICS.map((m) => (
          <div key={m.id} className="fc-cell">
            <h3 className="u-tile-label">{m.label}</h3>
            <WeekChart
              weeks={weeks}
              vals={action.weeks.map((w) => w[m.id])}
              show={m.show}
              label={`${action.name}: ${m.label}`}
              markers={markers}
              share={m.share}
              heading={m.id === 'runs' ? weekHeading(weeks, action.weeks.map((w) => w.runs)) : null}
            />
          </div>
        ))}
      </div>
      <div className="usage-table-wrap fc-table">
        <table className="usage-table">
          <thead>
            <tr>
              <th>Week of</th>
              {METRICS.map((m) => (
                <th key={m.id}>{m.label.replace('Average ', 'Avg ')}</th>
              ))}
            </tr>
          </thead>
          <tbody>
            {[...action.weeks.entries()].reverse().map(([i, w]) => {
              const jump = contextJump(action.weeks, i)
              const marks = markers.filter((mk) => {
                const at = markerIndex(mk.date, weeks)
                return at !== null && Math.round(at) === i
              })
              return (
                <tr key={w.week}>
                  <td>
                    {weekLabel(w.week)}
                    {i === weeks.length - 1 ? <span className="note"> so far</span> : ''}
                    {marks.map((mk) => (
                      <span key={mk.id} className="fc-mark-chip" title={`${dateLabel(mk.date)}: ${mk.note}`}>
                        {mk.note}
                      </span>
                    ))}
                  </td>
                  {METRICS.map((m) => {
                    const v = w[m.id]
                    return (
                      <td key={m.id} className={m.id === 'avgStartContext' && jump !== null ? 'fc-jump' : undefined}>
                        {v === null || (m.id !== 'runs' && !w.runs) ? '–' : m.show(v)}
                        {m.id === 'avgStartContext' && jump !== null && <span className="fc-jump-tag"> ▲ {pct(jump)}</span>}
                      </td>
                    )
                  })}
                </tr>
              )
            })}
          </tbody>
        </table>
      </div>
    </>
  )
}

function Markers({ markers, onSave }: { markers: UsageMarker[]; onSave(next: UsageMarker[]): Promise<string | null> }): JSX.Element {
  const [date, setDate] = useState(today)
  const [note, setNote] = useState('')
  const [editing, setEditing] = useState<UsageMarker | null>(null)
  const [confirm, setConfirm] = useState<string | null>(null)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  async function save(next: UsageMarker[]): Promise<boolean> {
    setBusy(true)
    const err = await onSave(next)
    setBusy(false)
    setError(err)
    return !err
  }
  async function add(e: React.FormEvent): Promise<void> {
    e.preventDefault()
    if (!note.trim() || !date) return
    if (await save([...markers, { id: crypto.randomUUID(), date, note: note.trim() }])) setNote('')
  }
  async function saveEdit(): Promise<void> {
    if (!editing || !editing.note.trim() || !editing.date) return
    if (await save(markers.map((m) => (m.id === editing.id ? { ...editing, note: editing.note.trim() } : m)))) setEditing(null)
  }

  return (
    <section className="u-card" aria-labelledby="fc-markers">
      <div className="u-card-head">
        <h2 id="fc-markers">Markers</h2>
        <span className="note">A dated line on every chart, to compare before and after a change.</span>
      </div>
      <form className="fc-mark-form" onSubmit={(e) => void add(e)}>
        <input className="input" type="date" aria-label="Marker date" value={date} max={today()} onChange={(e) => setDate(e.target.value)} required />
        <input className="input" aria-label="Marker note" placeholder="What changed, e.g. IGN-1178 merged" maxLength={120} value={note} onChange={(e) => setNote(e.target.value)} />
        <button className="btn" type="submit" disabled={busy || !note.trim() || !date}>
          Add marker
        </button>
      </form>
      {error && <div className="note warn">{error}</div>}
      {markers.length > 0 && (
        <ul className="fc-mark-list">
          {[...markers].reverse().map((m) =>
            editing?.id === m.id ? (
              <li key={m.id} className="fc-mark-row editing">
                <input className="input" type="date" aria-label="Marker date" value={editing.date} max={today()} onChange={(e) => setEditing({ ...editing, date: e.target.value })} />
                <input
                  className="input"
                  aria-label="Marker note"
                  maxLength={120}
                  value={editing.note}
                  autoFocus
                  onChange={(e) => setEditing({ ...editing, note: e.target.value })}
                  onKeyDown={(e) => (e.key === 'Enter' ? void saveEdit() : e.key === 'Escape' ? setEditing(null) : undefined)}
                />
                <button className="btn small primary" type="button" disabled={busy || !editing.note.trim() || !editing.date} onClick={() => void saveEdit()}>
                  Save
                </button>
                <button className="btn small" type="button" onClick={() => setEditing(null)}>
                  Cancel
                </button>
              </li>
            ) : (
              <li key={m.id} className="fc-mark-row">
                <span className="fc-mark-flag" aria-hidden="true" />
                <span className="fc-mark-date">{dateLabel(m.date)}</span>
                <span className="fc-mark-note">{m.note}</span>
                <button className="btn small" type="button" onClick={() => (setEditing(m), setConfirm(null))}>
                  Edit
                </button>
                <button
                  className={`btn small danger${confirm === m.id ? ' confirm' : ''}`}
                  type="button"
                  disabled={busy}
                  onBlur={() => setConfirm(null)}
                  onClick={() => (confirm === m.id ? void save(markers.filter((x) => x.id !== m.id)) : setConfirm(m.id))}
                >
                  {confirm === m.id ? 'Click again to delete' : 'Delete'}
                </button>
              </li>
            )
          )}
        </ul>
      )}
    </section>
  )
}

export default function FactoryView(): JSX.Element {
  const api = window.nightShift
  const [weeks, setWeeks] = useState(12)
  const [report, setReport] = useState<FactoryReport | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [picked, setPicked] = useState<string | null>(null)

  async function load(): Promise<void> {
    if (!api.getFactoryReport) return setError('Restart Night Shift to turn on factory cost.')
    setLoading(true)
    const r = await api.getFactoryReport(weeks)
    setLoading(false)
    if ('error' in r) return setError(r.error)
    setError(null)
    setReport(r)
  }
  useEffect(() => {
    void load()
    const id = window.setInterval(() => void load(), 5 * 60_000)
    return () => window.clearInterval(id)
  }, [weeks])

  async function saveMarkers(next: UsageMarker[]): Promise<string | null> {
    if (!api.saveUsageMarkers) return 'Restart Night Shift to save markers.'
    const r = await api.saveUsageMarkers(next)
    if ('error' in r) return r.error
    setReport((rep) => (rep ? { ...rep, markers: r } : rep))
    return null
  }

  const shown = report ? fromFirstUsed(report) : null
  const action = shown?.actions.find((a) => a.name === picked) ?? shown?.actions[0]
  const alerts = report?.actions.filter((a) => a.contextAlert) ?? []
  const markers = report?.markers ?? []

  return (
    <>
      <div className="fc-toolbar">
        <span className="note">
          {report
            ? `${report.runs} runs measured${report.unmeasured ? `, ${report.unmeasured} more have no session logs here and aren't counted` : ''}. Dollars at Claude API list prices, as on a ticket's Cost tab.`
            : loading
              ? 'Measuring finished runs from their session logs. The first time takes a while.'
              : ''}
        </span>
        <div className="u-seg" role="group" aria-label="Weeks shown">
          {WEEK_RANGES.map((w) => (
            <button key={w} type="button" aria-pressed={weeks === w} onClick={() => setWeeks(w)}>
              {w} weeks
            </button>
          ))}
        </div>
        <button className={`icon-btn${loading ? ' spinning-icon' : ''}`} type="button" onClick={() => void load()} disabled={loading} aria-label="Refresh" title="Measure newly finished runs">
          <Icon name="refresh" size={15} />
        </button>
      </div>

      {error && <div className="empty">{error}</div>}
      {!report && !error && <div className="empty">Measuring runs…</div>}

      {report && (
        <>
          {alerts.length > 0 && (
            <div className="banner inline fc-alerts" role="status">
              {alerts.map((a) => (
                <div key={a.name}>
                  <b>{a.name}</b>: average starting context up {pct(a.contextAlert!.change)} in the week of {weekLabel(a.contextAlert!.week)} ({tokens(Math.round(a.contextAlert!.from))} → {tokens(Math.round(a.contextAlert!.to))} tokens).
                </div>
              ))}
            </div>
          )}

          <section className="u-card" aria-labelledby="fc-actions">
            <div className="u-card-head">
              <h2 id="fc-actions">By action</h2>
              <span className="note">
                Weekly, by when each run started. This week is so far; its run count is drawn where it&apos;s heading.
                {shown && shown.skipped > 0 ? ` Starts at the first week with runs (${weekLabel(shown.weeks[0])}).` : ''}
              </span>
            </div>
            {!report.actions.length ? (
              <div className="note">No finished runs with session logs in these weeks.</div>
            ) : (
              <>
                <div className="fc-tabs" role="tablist" aria-label="Action">
                  {report.actions.map((a) => (
                    <button key={a.name} type="button" role="tab" aria-selected={a.name === action?.name} onClick={() => setPicked(a.name)}>
                      {a.name}
                      <span className="fc-tab-sub">
                        {a.runs} · {money(a.cost)}
                      </span>
                      {a.contextAlert && (
                        <span className="fc-alert-dot" title={`Starting context up ${pct(a.contextAlert.change)} on the week before`}>
                          ▲<span className="sr-only">Starting context up {pct(a.contextAlert.change)}</span>
                        </span>
                      )}
                    </button>
                  ))}
                </div>
                {action && shown && <ActionPanel action={action} weeks={shown.weeks} markers={markers} />}
              </>
            )}
          </section>

          <section className="u-card" aria-labelledby="fc-ticket">
            <div className="u-card-head">
              <h2 id="fc-ticket">Average cost per ticket</h2>
              <span className="note">All of a ticket&apos;s runs added up, counted in the week of its last run.</span>
            </div>
            <div className="fc-ticket">
              <WeekChart weeks={shown!.weeks} vals={shown!.perTicket.map((p) => p.avgCost)} show={money} label="Average cost per ticket" markers={markers} />
              <div className="usage-table-wrap fc-table">
                <table className="usage-table">
                  <thead>
                    <tr>
                      <th>Week of</th>
                      <th>Tickets</th>
                      <th>Avg cost per ticket</th>
                    </tr>
                  </thead>
                  <tbody>
                    {[...shown!.perTicket].reverse().map((p, i) => (
                      <tr key={p.week}>
                        <td>
                          {weekLabel(p.week)}
                          {i === 0 ? <span className="note"> so far</span> : ''}
                        </td>
                        <td>{p.tickets}</td>
                        <td>{p.avgCost === null ? '–' : money(p.avgCost)}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </section>

          <Markers markers={markers} onSave={saveMarkers} />
        </>
      )}
    </>
  )
}
