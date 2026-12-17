import { useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { dayPoints, duration, LineChart, measure, one, TicketTable, todayProjection, useTicketStats, weekPoints, weekProjection, WeekTable } from './TicketStatsSection'

// Claude Code use on this machine that Night Shift didn't start (terminal, IDE, Claude Desktop's Code tab).
export const OTHER_SESSIONS = 'Other Claude Code sessions'
export const OTHER_SESSIONS_HINT =
  'Your own Claude Code sessions on this machine that Night Shift didn’t start: the terminal, your IDE, Claude Desktop’s Code tab. Claude chats and other machines aren’t in these logs.'
import { ComboChart, Sparkline, TicketHeatmap, type ComboDay } from './UsageCharts'
import { Icon } from './Icons'
import { elapsedOf, niceMax, projectCurrent, smoothBand, smoothLine, trendOf, type Pt } from './chartCurve'
import TrendChip from './TrendChip'
import FactoryView from './FactoryView'
import type { PlanLimits, TicketStats, TokenCounts, UsageDay, UsageReport } from '../../../shared/types'

type Metric = 'all' | 'work' | 'output' | 'cacheRead' | 'messages'
const METRICS: { id: Metric; label: string; hint: string }[] = [
  { id: 'all', label: 'All tokens', hint: 'Input, output and cache, everything the model processed' },
  { id: 'work', label: 'Input + output', hint: 'New tokens in and out, leaving cache out' },
  { id: 'output', label: 'Output', hint: 'Tokens Claude wrote' },
  { id: 'cacheRead', label: 'Cache reads', hint: 'Context re-read from the prompt cache' },
  { id: 'messages', label: 'Messages', hint: 'Model replies' }
]
const RANGES = [7, 30, 90]

const total = (t: TokenCounts): number => t.input + t.output + t.cacheWrite + t.cacheRead
function value(t: TokenCounts, m: Metric): number {
  if (m === 'all') return total(t)
  if (m === 'work') return t.input + t.output
  if (m === 'output') return t.output
  if (m === 'cacheRead') return t.cacheRead
  return t.messages
}

export function fmt(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(n >= 1e10 ? 0 : 1)}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(n >= 1e7 ? 0 : 1)}M`
  if (n >= 1e3) return `${(n / 1e3).toFixed(n >= 1e4 ? 0 : 1)}k`
  return String(Math.round(n))
}
// The values without the last one: today (or this week) isn't over, so it would always drag a trend down.
export const finished = <T,>(vals: T[]): T[] => vals.slice(0, -1)
const clock = (t: number): string => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
const dayLabel = (d: string, opts: Intl.DateTimeFormatOptions): string => new Date(`${d}T12:00:00`).toLocaleDateString([], opts)

export default function UsageView(): JSX.Element {
  const api = window.nightShift
  const [page, setPage] = useState<'overview' | 'factory'>(() => {
    try {
      return localStorage.getItem('nightshift.usagePage') === 'factory' ? 'factory' : 'overview'
    } catch {
      return 'overview'
    }
  })
  const choosePage = (p: 'overview' | 'factory'): void => {
    setPage(p)
    try {
      localStorage.setItem('nightshift.usagePage', p)
    } catch {
      /* not kept */
    }
  }
  const [days, setDays] = useState(30)
  const [report, setReport] = useState<UsageReport | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [refreshTick, setRefreshTick] = useState(0) // the Refresh button: rebuild the ticket numbers too
  const [progress, setProgress] = useState<{ done: number; total: number } | null>(null)
  const [limits, setLimits] = useState<PlanLimits | null>(null)
  const [checking, setChecking] = useState(false)
  const [checkError, setCheckError] = useState<string | null>(null)

  useEffect(() => {
    void api.getLimits?.().then(setLimits)
    return api.onLimits?.(setLimits)
  }, [])

  async function checkNow(): Promise<void> {
    if (!api.checkLimits) return
    setChecking(true)
    setCheckError(null)
    const r = await api.checkLimits()
    if ('error' in r) setCheckError(r.error)
    else setLimits(r)
    setChecking(false)
  }

  async function load(refresh = false): Promise<void> {
    if (!api.getUsage) {
      setError('Restart Night Shift to turn on the usage page.')
      return
    }
    setLoading(true)
    setError(null)
    const poll = window.setInterval(() => {
      void api.usageProgress?.().then((p) => setProgress(p.scanning ? p : null))
    }, 400)
    try {
      setReport(await api.getUsage(days, refresh))
    } catch (e) {
      setError(String((e as Error)?.message ?? e))
    } finally {
      window.clearInterval(poll)
      setProgress(null)
      setLoading(false)
    }
  }

  useEffect(() => {
    void load()
    const id = window.setInterval(() => void load(), 60_000)
    return () => window.clearInterval(id)
  }, [days])

  const tickets = useTicketStats(days, report?.generatedAt ?? 0, refreshTick)
  const stats = tickets.stats

  return (
    <div className="usage-page">
      <header className="u-head">
        <div className="u-head-title">
          <h1>Usage</h1>
          <div className="u-seg small" role="tablist" aria-label="Usage page">
            <button type="button" role="tab" aria-selected={page === 'overview'} aria-pressed={page === 'overview'} onClick={() => choosePage('overview')}>
              Overview
            </button>
            <button type="button" role="tab" aria-selected={page === 'factory'} aria-pressed={page === 'factory'} onClick={() => choosePage('factory')}>
              Factory cost
            </button>
          </div>
          {page === 'overview' && <span className="note">
            {report ? statusLine(report) : 'Reading Claude Code’s session logs on this machine.'}
            {report ? ` Synced ${clock(report.generatedAt)}` : ''}
            {stats ? ` · tickets ${clock(stats.generatedAt)}` : ''}
          </span>}
        </div>
        {page === 'overview' && (
        <>
        <div className="u-seg" role="group" aria-label="Date range">
          {RANGES.map((r) => (
            <button key={r} type="button" aria-pressed={days === r} onClick={() => setDays(r)}>
              {r} days
            </button>
          ))}
        </div>
        <button
          className={`icon-btn${loading ? ' spinning-icon' : ''}`}
          type="button"
          onClick={() => (setRefreshTick((n) => n + 1), void load(true))}
          disabled={loading}
          title={loading ? 'Reading…' : 'Read the session logs and tickets again'}
          aria-label="Refresh"
        >
          <Icon name="refresh" size={15} />
        </button>
        {api.checkLimits && (
          <button className="btn small" type="button" onClick={() => void checkNow()} disabled={checking} title="Sends Claude one very short Haiku message to get fresh plan limits">
            {checking ? 'Checking…' : 'Check now'}
          </button>
        )}
        </>
        )}
      </header>

      <div className="u-scroll">
        {page === 'factory' ? (
          <div className="u-body">
            <FactoryView />
          </div>
        ) : (
        <div className="u-body">
          {error && <div className="empty">{error}</div>}
          {stats?.error && <div className="banner inline">{stats.error}</div>}
          {!report && !error && (
            <div className="empty">
              {progress ? `Reading session logs… ${progress.done} of ${progress.total} files. The first time takes a while; after that only new lines are read.` : 'Reading session logs…'}
            </div>
          )}

          {report && (
            <>
              <div className="u-top">
                <PlanCard limits={limits} report={report} error={checkError} />
                <section className="u-card u-spark" aria-labelledby="u-tpt">
                  <h2 id="u-tpt" className="u-tile-label">
                    Tokens per ticket
                  </h2>
                  <span className="u-tile-value">{stats?.withAgents ? fmt(stats.avgTokens) : '–'}</span>
                  <span className="u-tile-sub">{!stats ? 'Loading…' : stats.withAgents ? `${fmt(stats.avgOutput)} written by Claude` : 'No done tickets with Night Shift runs yet'}</span>
                  {stats && stats.withAgents > 0 && <Sparkline dates={stats.daily.map((d) => d.date)} vals={stats.daily.map((d) => measure(d, 'tokens'))} show={(v) => `${fmt(v)} tokens a ticket`} label="Tokens per ticket each day" />}
                </section>
                <section className="u-card u-spark" aria-labelledby="u-apt">
                  <h2 id="u-apt" className="u-tile-label">
                    Agent time per ticket
                  </h2>
                  <span className="u-tile-value">{stats?.withAgents ? duration(stats.avgAgentMs) : '–'}</span>
                  <span className="u-tile-sub">{!stats ? 'Loading…' : stats.withAgents ? `average · ${one(stats.avgRuns)} runs a ticket` : 'Time Night Shift’s runs spent on each ticket'}</span>
                  {stats && stats.withAgents > 0 && <Sparkline dates={stats.daily.map((d) => d.date)} vals={agentTimeByDay(stats)} show={(v) => `${duration(v)} a ticket`} label="Agent time per ticket each day" />}
                </section>
              </div>

              <Overview report={report} stats={stats} days={days} />

              <div className="u-bottom">
                <section className="u-card u-heat" aria-labelledby="u-heat">
                  <div className="u-card-head">
                    <h2 id="u-heat">Tickets done by day</h2>
                    {stats && (
                      <span className="note">
                        {stats.thisWeek} this week · {stats.lastWeek} last week
                      </span>
                    )}
                  </div>
                  {!tickets.supported ? <div className="note">Restart Night Shift to see completed tickets.</div> : stats ? <TicketHeatmap daily={stats.daily} /> : <div className="note">Loading completed tickets…</div>}
                </section>
                <Summary report={report} days={days} />
              </div>

              <ProjectCard stats={stats} days={days} />

              <p className="note usage-foot">
                Read from {report.files} session files in {report.sources.join(', ') || 'no Claude folder found'}. Token counts are what Claude reported for each reply on this machine. Plan limits come from Claude itself, so they match /usage and include every device you use. Updated {clock(report.generatedAt)}.
              </p>
            </>
          )}
        </div>
        )}
      </div>
    </div>
  )
}

// "Quiet right now: no tokens today, 5-hour window idle." or what's happening today.
function statusLine(r: UsageReport): string {
  const t = total(r.today)
  const w = r.window
  const win = w && total(w) > 0 ? `5-hour window ends about ${clock(w.end)}` : '5-hour window idle'
  return t ? `${fmt(t)} tokens today so far, ${win}.` : `Quiet right now: no tokens today, ${win}.`
}

// The average agent time of the tickets done each day that had Night Shift runs (null for none).
function agentTimeByDay(stats: TicketStats): (number | null)[] {
  const byDay = new Map<string, { ms: number; n: number }>()
  for (const t of stats.tickets) {
    if (!t.runs) continue
    const d = new Date(t.completedAt)
    const key = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`
    const cur = byDay.get(key) ?? { ms: 0, n: 0 }
    byDay.set(key, { ms: cur.ms + t.agentMs, n: cur.n + 1 })
  }
  return stats.daily.map((d) => {
    const v = byDay.get(d.date)
    return v ? v.ms / v.n : null
  })
}

type Tab = 'mix' | 'tickets' | 'tokens' | 'perTicket'
const TABS: { id: Tab; label: string }[] = [
  { id: 'mix', label: 'Output vs spend' },
  { id: 'tickets', label: 'Tickets done' },
  { id: 'tokens', label: 'Tokens used' },
  { id: 'perTicket', label: 'Tokens per ticket' }
]

interface Kpi {
  label: string
  value: string
  sub?: ReactNode
}

function Kpis({ items }: { items: Kpi[] }): JSX.Element {
  return (
    <div className="u-kpis">
      {items.map((k) => (
        <div key={k.label} className="u-kpi">
          <span className="u-kpi-label">{k.label}</span>
          <span className="u-kpi-value">{k.value}</span>
          {k.sub && <span className="u-kpi-sub">{k.sub}</span>}
        </div>
      ))}
    </div>
  )
}

// The busiest day of a series, for "peak 20 on Dec 5".
function peakOf<T extends { date: string }>(rows: T[], v: (r: T) => number): T | null {
  return rows.reduce<T | null>((best, r) => (v(r) > 0 && (!best || v(r) > v(best)) ? r : best), null)
}

// One card for the range: what got done against what it cost, with tabs for each on its own.
function Overview({ report, stats, days }: { report: UsageReport; stats: TicketStats | null; days: number }): JSX.Element {
  const [tab, setTab] = useState<Tab>('mix')
  const [asTable, setAsTable] = useState(false)
  const [perWeek, setPerWeek] = useState(false) // Tickets done: by week instead of by day
  const weekly = tab === 'tickets' && perWeek
  const proj = stats ? weekProjection(stats) : null
  const byDate = new Map(stats?.daily.map((d) => [d.date, d]) ?? [])
  const combo: ComboDay[] = report.daily.map((d) => ({ date: d.date, tickets: stats ? byDate.get(d.date)?.count ?? 0 : null, you: Math.max(0, total(d) - d.nightShift), ns: d.nightShift }))

  const tokenVals = report.daily.map((d) => total(d))
  const tokenPeak = peakOf(report.daily, total)
  const tokenKpis: Kpi[] = [
    { label: 'Tokens used', value: fmt(total(report.period)), sub: <TrendChip trend={trendOf(finished(tokenVals))} unit="day" /> },
    { label: 'Peak day', value: tokenPeak ? fmt(total(tokenPeak)) : '–', sub: tokenPeak ? dayLabel(tokenPeak.date, { month: 'short', day: 'numeric' }) : 'No usage yet' }
  ]
  const ticketKpis: Kpi[] = []
  if (stats) {
    const counts = stats.daily.map((d) => d.count)
    const peak = peakOf(stats.daily, (d) => d.count)
    const avg = counts.length ? counts.reduce((s, v) => s + v, 0) / counts.length : 0
    ticketKpis.push(
      { label: 'Tickets done', value: stats.tickets.length.toLocaleString(), sub: <TrendChip trend={trendOf(finished(counts))} unit="day" /> },
      { label: 'Avg per day', value: one(avg), sub: peak ? `peak ${peak.count} on ${dayLabel(peak.date, { month: 'short', day: 'numeric' })}` : 'None done yet' }
    )
  }
  const ns = total(report.nightShift)
  const all = total(report.period)
  let kpis: Kpi[]
  if (tab === 'mix') kpis = [...ticketKpis, ...tokenKpis]
  else if (tab === 'tickets')
    kpis = [
      ...ticketKpis,
      ...(stats
        ? [
            {
              label: 'This week',
              value: String(stats.thisWeek),
              sub: proj ? `heading for ~${Math.round(proj.projected)} · last week ${stats.lastWeek}` : `since Monday · last week ${stats.lastWeek}`
            },
            { label: 'Done with agents', value: stats.tickets.length ? `${Math.round((stats.withAgents / stats.tickets.length) * 100)}%` : '–', sub: `${stats.withAgents} of ${stats.tickets.length} had a Night Shift run` }
          ]
        : [])
    ]
  else if (tab === 'tokens')
    kpis = [
      tokenKpis[0],
      { label: 'Avg per day', value: fmt(all / Math.max(1, report.daily.length)), sub: `${report.period.messages.toLocaleString()} messages` },
      { label: 'From Night Shift', value: all ? `${Math.round((ns / all) * 100)}%` : '–', sub: `${fmt(ns)} tokens` },
      tokenKpis[1]
    ]
  else
    kpis = stats
      ? [
          { label: 'Tokens per ticket', value: stats.withAgents ? fmt(stats.avgTokens) : '–', sub: <TrendChip trend={trendOf(finished(stats.daily.map((d) => measure(d, 'tokens'))))} unit="day" /> },
          { label: 'Written by Claude', value: stats.withAgents ? fmt(stats.avgOutput) : '–', sub: stats.tokensPerPoint !== null ? `${fmt(stats.tokensPerPoint)} tokens per point` : 'output tokens a ticket' },
          { label: 'Agents per ticket', value: stats.withAgents ? one(stats.avgRuns) : '–', sub: stats.withAgents ? `${one(stats.avgSessions)} Claude sessions` : undefined },
          { label: 'Agent time per ticket', value: stats.withAgents ? duration(stats.avgAgentMs) : '–', sub: `over ${stats.withAgents} tickets with runs` }
        ]
      : []

  const ticketTab = tab === 'tickets' || tab === 'perTicket'
  return (
    <section className="u-card u-over" aria-label={`Usage over the last ${days} days`}>
      <div className="u-over-head">
        <div className="u-seg" role="group" aria-label="Chart">
          {TABS.map((t) => (
            <button key={t.id} type="button" aria-pressed={tab === t.id} onClick={() => setTab(t.id)}>
              {t.label}
            </button>
          ))}
        </div>
        <div className="u-legend">
          {tab === 'mix' && stats && (
            <span>
              <i className="bar-key" />
              Tickets done
            </span>
          )}
          {(tab === 'mix' || tab === 'tokens') && (
            <>
              <span title={OTHER_SESSIONS_HINT}>
                <i className="line-key s1" />
                {OTHER_SESSIONS}
              </span>
              <span>
                <i className="line-key s2" />
                Night Shift runs
              </span>
            </>
          )}
          {weekly ? (
            <span title={proj ? `${proj.soFar} so far, plus ${one(proj.perDay)} a day (the last 30 days' average) for the ${one(proj.daysLeft)} days left` : undefined}>
              <i className="proj-key" />
              This week, projected
            </span>
          ) : (
            <span title="Today so far, plus a usual day's worth for the hours left: the last 30 days' average for tickets, the last 7 days for tokens">
              <i className="proj-key" />
              Today, projected
            </span>
          )}
        </div>
        {tab === 'tickets' && (
          <div className="u-seg small" role="group" aria-label="Tickets done per">
            <button type="button" aria-pressed={!perWeek} onClick={() => setPerWeek(false)}>
              Days
            </button>
            <button type="button" aria-pressed={perWeek} onClick={() => setPerWeek(true)}>
              Weeks
            </button>
          </div>
        )}
        <button className="u-link" type="button" aria-pressed={asTable} onClick={() => setAsTable((v) => !v)}>
          {asTable ? 'Show chart' : weekly ? 'Show table' : ticketTab ? 'Show tickets' : 'Show table'}
        </button>
      </div>
      {kpis.length > 0 && <Kpis items={kpis} />}
      {ticketTab && !stats ? (
        <div className="note">Loading completed tickets…</div>
      ) : asTable ? (
        weekly ? (
          <WeekTable stats={stats!} />
        ) : ticketTab ? (
          <TicketTable stats={stats!} />
        ) : (
          <DayTable days={report.daily} />
        )
      ) : tab === 'mix' ? (
        <ComboChart days={combo} tokens={fmt} ticketsPerDay={stats?.perDay} />
      ) : tab === 'tokens' ? (
        <DayChart days={report.daily} metric="all" />
      ) : (
        weekly ? (
          <LineChart points={weekPoints(stats!)} m="count" unit="week" projected={proj?.projected} />
        ) : (
          <LineChart points={dayPoints(stats!)} m={tab === 'tickets' ? 'count' : 'tokens'} unit="day" projected={tab === 'tickets' ? todayProjection(stats!) : undefined} />
        )
      )}
    </section>
  )
}

// The main plan limit as a bar: used so far (split by who used it, from this machine's last 7 days),
// then hatched on to where the current pace ends up at reset. Other limits sit underneath.
function PlanCard({ limits, report, error }: { limits: PlanLimits | null; report: UsageReport; error: string | null }): JSX.Element {
  const now = report.generatedAt
  const order = ['seven_day', 'five_hour', 'seven_day_opus', 'seven_day_sonnet']
  const keys = limits ? Object.keys(limits.windows).sort((a, b) => (order.indexOf(a) + 1 || 99) - (order.indexOf(b) + 1 || 99)) : []
  const mainKey = keys[0]
  const pctOf = (k: string): number => {
    const lim = limits!.windows[k]
    return lim.resetsAt !== undefined && lim.resetsAt <= now ? 0 : Math.round(lim.utilization * 100)
  }
  const week = report.daily.slice(-7)
  const weekTotal = week.reduce((s, d) => s + total(d), 0)
  const nsShare = weekTotal ? week.reduce((s, d) => s + d.nightShift, 0) / weekTotal : 0

  if (!limits || !mainKey) {
    return (
      <section className="u-card u-plan" aria-labelledby="u-limits">
        <div className="u-plan-head">
          <h2 id="u-limits">Plan limits</h2>
        </div>
        {error && <div className="note warn">{error}</div>}
        <p className="note">No numbers yet. They arrive with the next Night Shift run, or press Check now.</p>
      </section>
    )
  }

  const lim = limits.windows[mainKey]
  const pct = pctOf(mainKey)
  const span = WINDOW_MS[mainKey] ?? 7 * 86_400_000
  const resetsAt = lim.resetsAt && lim.resetsAt > now ? lim.resetsAt : undefined
  const elapsed = resetsAt ? 1 - (resetsAt - now) / span : null
  // Straight-line pace: used so far over the share of the window gone. Too jumpy to show early on.
  const pace = elapsed !== null && elapsed >= 0.1 ? Math.round(pct / elapsed) : null
  const tone = pct >= 90 ? 'bad' : pct >= 75 ? 'warn' : ''
  const used = Math.min(100, pct)
  const ahead = pace !== null ? Math.max(0, Math.min(100, pace) - used) : 0
  return (
    <section className="u-card u-plan" aria-labelledby="u-limits">
      <div className="u-plan-head">
        <h2 id="u-limits">{WINDOW_TITLES[mainKey] ?? windowName(mainKey)}</h2>
        <span className="note">{resetsAt ? `Resets ${resetLabel(resetsAt, now)} · in ${untilLabel(resetsAt - now)}` : lim.resetsAt ? `Reset at ${resetLabel(lim.resetsAt, now)} since the last report` : ''}</span>
      </div>
      {error && <div className="note warn">{error}</div>}
      <div className="u-plan-big">
        <span className={`u-plan-pct ${tone}`}>{pct}%</span>
        <span className="u-tile-sub">
          used
          {pace !== null && pace > pct ? (
            <>
              {' '}
              · on pace for <b>{pace >= 100 ? 'the limit' : `~${pace}%`}</b> {pace >= 100 ? 'before reset' : 'at reset'}
            </>
          ) : null}
        </span>
      </div>
      <div className="u-plan-bar" role="img" aria-label={`${pct}% used${pace !== null ? `, on pace for ${pace}% at reset` : ''}`}>
        {used > 0 && nsShare < 1 && <span className={`you ${tone}`} style={{ width: `${used * (1 - nsShare)}%` }} />}
        {used > 0 && nsShare > 0 && <span className="ns" style={{ width: `${used * nsShare}%` }} />}
        {ahead > 0 && <span className="pace" style={{ width: `${ahead}%` }} />}
      </div>
      <div className="u-plan-foot">
        <span className="u-legend">
          {weekTotal ? (
            <>
              <span>
                <i style={{ background: 'var(--cat-2)' }} />
                Night Shift {Math.round(nsShare * 100)}%
              </span>
              <span title={OTHER_SESSIONS_HINT}>
                <i style={{ background: 'var(--cat-1)' }} />
                {OTHER_SESSIONS} {100 - Math.round(nsShare * 100)}%
              </span>
            </>
          ) : (
            'No tokens on this machine in the last 7 days'
          )}
        </span>
        <span>
          As of {clock(limits.seenAt)}
          {new Date(limits.seenAt).toDateString() !== new Date(now).toDateString() ? ` on ${new Date(limits.seenAt).toLocaleDateString([], { month: 'short', day: 'numeric' })}` : ''}, {limits.source === 'check' ? 'from Check now' : 'from a Night Shift run'}
        </span>
      </div>
      {keys.length > 1 && (
        <div className="u-plan-others">
          {keys.slice(1).map((k) => {
            const l = limits.windows[k]
            return (
              <span key={k}>
                {windowName(k)} <b>{pctOf(k)}%</b>
                {l.resetsAt && l.resetsAt > now ? ` · resets ${resetLabel(l.resetsAt, now)}` : ''}
              </span>
            )
          })}
        </div>
      )}
    </section>
  )
}

// This week, Night Shift's part of the range, and the models, as label and value rows.
function Summary({ report, days }: { report: UsageReport; days: number }): JSX.Element {
  const week = total(report.week)
  const prior = report.daily.length >= 14 ? report.daily.slice(-14, -7).reduce((s, d) => s + total(d), 0) : 0
  const change = prior ? week / prior - 1 : null
  const ns = total(report.nightShift)
  const all = total(report.period)
  const models = report.byModel
  const modelsAll = models.reduce((s, r) => s + total(r), 0)
  return (
    <section className="u-card u-sum" aria-label="Summary">
      <h3>This week</h3>
      <div className="u-sum-row">
        <span>Tokens, last 7 days</span>
        <b>{fmt(week)}</b>
      </div>
      <div className="u-sum-row">
        <span>vs prior 7 days</span>
        <b title={prior ? `The 7 days before: ${fmt(prior)}` : 'Needs 14 days of history; pick a longer range'}>
          {change === null ? '–' : Math.abs(change) < 0.05 ? 'steady' : `${change > 0 ? '↑' : '↓'} ${Math.round(Math.abs(change) * 100)}%`}
        </b>
      </div>
      <div className="u-sum-row">
        <span>Messages</span>
        <b>{report.week.messages.toLocaleString()}</b>
      </div>
      <h3>Night Shift · {days} days</h3>
      <div className="u-sum-row">
        <span>Tokens</span>
        <b>{fmt(ns)}</b>
      </div>
      <div className="u-sum-row">
        <span>Share of all tokens</span>
        <b>{share(ns, all)}</b>
      </div>
      <div className="u-sum-row">
        <span>Messages</span>
        <b>{report.nightShift.messages.toLocaleString()}</b>
      </div>
      <h3>By model · {days} days</h3>
      {!models.length ? (
        <div className="note">Nothing in this range.</div>
      ) : (
        <>
          <div className="u-stack" role="img" aria-label={models.map((r) => `${r.name} ${share(total(r), modelsAll)}`).join(', ')}>
            {models.map((r, i) => (
              <span key={r.name} style={{ width: `${(total(r) / modelsAll) * 100}%`, background: catColor(i) }} title={`${r.name}: ${fmt(total(r))}`} />
            ))}
          </div>
          <div className="u-sum-models">
            {models.map((r, i) => (
              <span key={r.name} title={`${r.name}: ${fmt(r.input)} in · ${fmt(r.output)} out · ${fmt(r.cacheWrite)} cache write · ${fmt(r.cacheRead)} cache read`}>
                <i style={{ background: catColor(i) }} aria-hidden="true" />
                {modelName(r.name)} {fmt(total(r))} · {share(total(r), modelsAll)}
              </span>
            ))}
          </div>
        </>
      )}
    </section>
  )
}

// "claude-opus-4-5-20251101" → "opus-4-5".
const modelName = (id: string): string => id.replace(/^claude-/, '').replace(/-\d{8}$/, '')

const WINDOW_NAMES: Record<string, string> = {
  five_hour: 'Current session',
  seven_day: 'Weekly, all models',
  seven_day_opus: 'Weekly, Opus',
  seven_day_sonnet: 'Weekly, Sonnet'
}
const WINDOW_TITLES: Record<string, ReactNode> = {
  five_hour: (
    <>
      Session limit <span>· 5 hours</span>
    </>
  ),
  seven_day: (
    <>
      Weekly plan limit <span>· all models</span>
    </>
  ),
  seven_day_opus: (
    <>
      Weekly plan limit <span>· Opus</span>
    </>
  ),
  seven_day_sonnet: (
    <>
      Weekly plan limit <span>· Sonnet</span>
    </>
  )
}
const WINDOW_MS: Record<string, number> = { five_hour: 5 * 3_600_000, seven_day: 7 * 86_400_000, seven_day_opus: 7 * 86_400_000, seven_day_sonnet: 7 * 86_400_000 }
const windowName = (k: string): string => WINDOW_NAMES[k] ?? k.replace(/_/g, ' ')
function resetLabel(t: number, now: number): string {
  const sameDay = new Date(t).toDateString() === new Date(now).toDateString()
  return sameDay ? clock(t) : new Date(t).toLocaleString([], { weekday: 'short', hour: 'numeric', minute: '2-digit' })
}
// "1 day 16 h", "3 h 20 m", "12 m".
function untilLabel(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000))
  const d = Math.floor(m / 1440)
  const h = Math.floor((m % 1440) / 60)
  if (d) return `${d} day${d === 1 ? '' : 's'}${h ? ` ${h} h` : ''}`
  if (h) return `${h} h${m % 60 ? ` ${m % 60} m` : ''}`
  return `${m} m`
}

// Tokens per day as a flowing area. For all tokens it's stacked: Night Shift's runs underneath, your
// own sessions on top, so the outline is the day's total. The area stops at yesterday: today isn't
// over, so a dashed line runs on to a hollow dot where today is heading (see projectCurrent).
// Hover shows the day in full.
function DayChart({ days, metric }: { days: UsageDay[]; metric: Metric }): JSX.Element {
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
  const vals = days.map((d) => value(d, metric))
  // Night Shift's share is only known for all tokens.
  const stacked = metric === 'all'
  const ns = days.map((d, i) => (stacked ? Math.min(d.nightShift, vals[i]) : 0))
  const last = days.length - 1
  const today = last >= 1 ? days[last] : null
  const projected = today ? projectCurrent(vals[last], elapsedOf(today.date, 1), vals.slice(Math.max(0, last - 7), last)) : 0
  const max = niceMax(Math.max(...vals, projected, 1))
  const step = days.length > 1 ? plotW / (days.length - 1) : 0
  const x = (i: number): number => (days.length > 1 ? pad.l + i * step : pad.l + plotW / 2)
  const y = (v: number): number => pad.t + plotH - (v / max) * plotH
  const ticks = [0, max / 2, max]
  const labelEvery = Math.ceil(days.length / Math.max(2, Math.floor(plotW / 70)))
  const h = hover !== null ? days[hover] : null

  // The finished days only; today is drawn as its projection.
  const done = today ? days.slice(0, last) : days
  const base: Pt[] = done.map((_d, i) => [x(i), y(0)])
  const topPts: Pt[] = done.map((_d, i) => [x(i), y(vals[i])])
  const nsPts: Pt[] = done.map((_d, i) => [x(i), y(ns[i])])
  const series = stacked
    ? [
        { key: 'ns', cls: 's2', band: smoothBand(nsPts, base), line: smoothLine(nsPts) },
        { key: 'you', cls: 's1', band: smoothBand(topPts, nsPts), line: smoothLine(topPts) }
      ]
    : [{ key: 'all', cls: 's1', band: smoothBand(topPts, base), line: smoothLine(topPts) }]

  return (
    <>
      <div
        className="daychart flow"
        ref={wrapRef}
        onMouseLeave={() => setHover(null)}
        onMouseMove={(e) => {
          const box = e.currentTarget.getBoundingClientRect()
          const i = days.length > 1 ? Math.round((e.clientX - box.left - pad.l) / step) : 0
          setHover(Math.min(days.length - 1, Math.max(0, i)))
        }}
      >
        <svg width={width} height={H} role="img" aria-label={`Daily ${METRICS.find((m) => m.id === metric)?.label}, ${days.length} days`}>
          <defs>
            {['s1', 's2'].map((c) => (
              <linearGradient key={c} id={`${gid}-${c}`} x1="0" x2="0" y1="0" y2="1">
                <stop offset="0%" className={`stop-${c}`} stopOpacity={0.2} />
                <stop offset="100%" className={`stop-${c}`} stopOpacity={0.02} />
              </linearGradient>
            ))}
          </defs>
          {ticks.map((t) => (
            <g key={t}>
              <line x1={pad.l} x2={pad.l + plotW} y1={y(t)} y2={y(t)} className="grid" />
              <text x={pad.l - 8} y={y(t)} dy="0.32em" textAnchor="end" className="axis">
                {fmt(t)}
              </text>
            </g>
          ))}
          {days.map((d, i) =>
            i % labelEvery === 0 ? (
              <text key={d.date} x={x(i)} y={H - 8} textAnchor="middle" className="axis">
                {dayLabel(d.date, { month: 'short', day: 'numeric' })}
              </text>
            ) : null
          )}
          {series.map((s) => (
            <path key={`${s.key}-band`} d={s.band} fill={`url(#${gid}-${s.cls})`} />
          ))}
          {series.map((s) => (
            <path key={`${s.key}-line`} d={s.line} className={`flow-line ${s.cls}`} />
          ))}
          {today && (
            <g className="proj">
              <line x1={x(last - 1)} y1={y(vals[last - 1])} x2={x(last)} y2={y(projected)} className="proj-line s1" />
              <circle cx={x(last)} cy={y(projected)} r={hover === last ? 5.5 : 4.5} className="proj-dot s1" />
            </g>
          )}
          {hover !== null && (
            <g>
              <line x1={x(hover)} x2={x(hover)} y1={pad.t} y2={pad.t + plotH} className="crosshair" />
              {hover !== last || !today ? (
                <>
                  {stacked && ns[hover] > 0 && <circle cx={x(hover)} cy={y(ns[hover])} r={4.5} className="flow-dot s2" />}
                  <circle cx={x(hover)} cy={y(vals[hover])} r={4.5} className="flow-dot s1" />
                </>
              ) : null}
            </g>
          )}
        </svg>
        {h && hover !== null && (
          <div className="chart-tip" style={{ left: Math.min(width - 210, Math.max(0, x(hover) - 100)) }}>
            <div className="tip-head">
              {dayLabel(h.date, { weekday: 'short', month: 'short', day: 'numeric' })}
              {today && hover === last ? ' · today so far' : ''}
            </div>
            {today && hover === last && (
              <div className="tip-row">
                <span>Heading for</span>
                <b>
                  {metric === 'messages' ? Math.round(projected) : fmt(projected)} {METRICS.find((m) => m.id === metric)?.label.toLowerCase()}
                </b>
              </div>
            )}
            <div className="tip-row">
              <span>All tokens</span>
              <b>{fmt(total(h))}</b>
            </div>
            <div className="tip-row">
              <span>Input</span>
              <b>{fmt(h.input)}</b>
            </div>
            <div className="tip-row">
              <span>Output</span>
              <b>{fmt(h.output)}</b>
            </div>
            <div className="tip-row">
              <span>Cache write / read</span>
              <b>
                {fmt(h.cacheWrite)} / {fmt(h.cacheRead)}
              </b>
            </div>
            <div className="tip-row">
              <span>Messages</span>
              <b>{h.messages}</b>
            </div>
            <div className="tip-row">
              <span>From Night Shift</span>
              <b>{total(h) ? `${Math.round((h.nightShift / total(h)) * 100)}%` : '–'}</b>
            </div>
          </div>
        )}
      </div>
    </>
  )
}

function DayTable({ days }: { days: UsageDay[] }): JSX.Element {
  return (
    <div className="usage-table-wrap">
      <table className="usage-table">
        <thead>
          <tr>
            <th>Day</th>
            <th>Input</th>
            <th>Output</th>
            <th>Cache write</th>
            <th>Cache read</th>
            <th>All tokens</th>
            <th>Messages</th>
          </tr>
        </thead>
        <tbody>
          {[...days].reverse().map((d) => (
            <tr key={d.date}>
              <td>{dayLabel(d.date, { weekday: 'short', month: 'short', day: 'numeric' })}</td>
              <td>{fmt(d.input)}</td>
              <td>{fmt(d.output)}</td>
              <td>{fmt(d.cacheWrite)}</td>
              <td>{fmt(d.cacheRead)}</td>
              <td>{fmt(total(d))}</td>
              <td>{d.messages}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </div>
  )
}

const share = (n: number, all: number): string => {
  if (!all || !n) return '0%'
  const p = (n / all) * 100
  return p < 0.1 ? '<0.1%' : p < 10 ? `${p.toFixed(1).replace(/\.0$/, '')}%` : `${Math.round(p)}%`
}
const catColor = (i: number): string => `var(--cat-${(i % 6) + 1})`

const PROJECTS_SHOWN = 6

// Linear projects: tickets done in each (the bar), what Night Shift's runs on them used, and per ticket.
function ProjectCard({ stats, days }: { stats: TicketStats | null; days: number }): JSX.Element {
  const [all, setAll] = useState(false)
  const rows = new Map<string, { name: string; count: number; agented: number; tokens: number }>()
  for (const t of stats?.tickets ?? []) {
    const name = t.project ?? 'No project'
    const r = rows.get(name) ?? { name, count: 0, agented: 0, tokens: 0 }
    r.count++
    if (t.runs) {
      r.agented++
      r.tokens += t.tokens
    }
    rows.set(name, r)
  }
  const list = [...rows.values()].sort((a, b) => b.count - a.count || b.tokens - a.tokens)
  const max = Math.max(1, ...list.map((r) => r.count))
  const shown = all ? list : list.slice(0, PROJECTS_SHOWN)
  const stale = Boolean(stats?.tickets.length) && stats!.tickets.every((t) => t.project === undefined)
  return (
    <section className="u-card u-slices" aria-labelledby="u-byproj">
      <div className="u-slices-head">
        <h2 id="u-byproj">By project</h2>
        <span className="note">{days} days · tickets done in Linear and what Night Shift&apos;s runs on them used</span>
      </div>
      {!stats ? (
        <div className="note">Loading completed tickets…</div>
      ) : stale ? (
        <div className="note">Project names arrive with the next ticket update (within 15 minutes), or press refresh.</div>
      ) : !list.length ? (
        <div className="note">No tickets done in this range.</div>
      ) : (
        <div className="u-folders">
          <div className="u-folder u-folder-head" aria-hidden="true">
            <span>Project</span>
            <span />
            <span>Done</span>
            <span>Night Shift</span>
            <span>Per ticket</span>
          </div>
          {shown.map((r) => (
            <div key={r.name} className="u-folder">
              <span className={`name${r.name === 'No project' ? ' muted' : ''}`} title={r.name}>
                {r.name}
              </span>
              <span className="u-meter" aria-hidden="true">
                <span style={{ width: `${Math.max(3, (r.count / max) * 100)}%` }} />
              </span>
              <span className="strong">{r.count}</span>
              <span className="muted" title={`${r.agented} of ${r.count} had Night Shift runs`}>
                {r.tokens ? fmt(r.tokens) : '–'}
              </span>
              <span className="muted">{r.agented ? fmt(r.tokens / r.agented) : '–'}</span>
            </div>
          ))}
        </div>
      )}
      {list.length > PROJECTS_SHOWN && (
        <button className="btn small u-more" type="button" aria-expanded={all} onClick={() => setAll((x) => !x)}>
          {all ? 'Show fewer projects' : `Show all ${list.length} projects`}
        </button>
      )}
    </section>
  )
}
