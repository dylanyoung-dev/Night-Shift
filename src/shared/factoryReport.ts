import type { FactoryAction, FactoryReport, FactoryWeek, Run, RunUsage, TicketCostDetail, UsageMarker } from './types'

// Factory cost week by week, from each finished run's stored usage. Kept free of Electron and the
// file system so it can be tested; main/index.ts measures the runs and stores the markers.

// The actions shown first, in pipeline order. Any other action with runs follows, most cost first.
export const FACTORY_ACTIONS = ['Planner', 'Build', 'Review', 'Review fix', 'PR Check Fix', 'Merge Conflict Fix']

export const CONTEXT_ALERT = 0.1 // average starting context up more than 10% on the week before

const DAY = 86_400_000
const pad = (n: number): string => String(n).padStart(2, '0')
const ymd = (d: Date): string => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`

// The Monday (local time) of the week a time falls in.
export function mondayOf(t: number): string {
  const d = new Date(t)
  d.setHours(12, 0, 0, 0)
  d.setDate(d.getDate() - ((d.getDay() + 6) % 7))
  return ymd(d)
}

// The last `count` Mondays up to this week's, oldest first.
export function weeksUpTo(now: number, count: number): string[] {
  const last = new Date(`${mondayOf(now)}T12:00:00`)
  const out: string[] = []
  for (let i = count - 1; i >= 0; i--) out.push(ymd(new Date(last.getTime() - i * 7 * DAY)))
  return out
}

// The Mondays of the weeks from one day to another (YYYY-MM-DD, either order), oldest first; at most `max`, keeping the latest.
export function weeksBetween(from: string, to: string, max = 104): string[] {
  const a = new Date(`${from}T12:00:00`).getTime()
  const b = new Date(`${to}T12:00:00`).getTime()
  if (!Number.isFinite(a) || !Number.isFinite(b)) return []
  const [lo, hi] = a <= b ? [a, b] : [b, a]
  const out: string[] = []
  for (let t = new Date(`${mondayOf(lo)}T12:00:00`).getTime(); mondayOf(t) <= mondayOf(hi); t += 7 * DAY) out.push(mondayOf(t))
  return out.slice(-max)
}

// A finished run's usage from its ticket's Cost tab numbers.
export function usageFromDetail(d: TicketCostDetail['runs'][number]): RunUsage {
  let opusCalls = 0
  let sessions = 0
  let missing = 0
  let startContext: number | null = null
  for (const s of d.steps) {
    if (s.missing) missing++
    const a = s.agent
    if (!a) continue
    sessions++
    if (startContext === null && a.calls > 0) startContext = a.context.start
    for (const agent of [a, ...a.subagents]) for (const [model, n] of Object.entries(agent.modelCalls ?? {})) if (/opus/i.test(model)) opusCalls += n
  }
  return { cost: d.cost, cacheWriteCost: d.costBy.cacheWrite, calls: d.calls, opusCalls, startContext, sessions, missing }
}

// The runs that still need measuring: finished ticket runs with no usage stored yet.
export const needsUsage = (r: Run): boolean => !r.global && !r.usage && (r.status === 'done' || r.status === 'failed' || r.status === 'stopped')

const when = (r: Run): number => r.startedAt ?? r.createdAt
const measured = (r: Run): r is Run & { usage: RunUsage } => !!r.usage && r.usage.sessions > 0

function weekOf(name: string, runs: (Run & { usage: RunUsage })[]): FactoryWeek {
  const n = runs.length
  const sum = (f: (u: RunUsage) => number): number => runs.reduce((s, r) => s + f(r.usage), 0)
  const cost = sum((u) => u.cost)
  const calls = sum((u) => u.calls)
  const ctx = runs.map((r) => r.usage.startContext).filter((v): v is number => v !== null)
  return {
    week: name,
    runs: n,
    cost,
    avgCost: n ? cost / n : null,
    avgCalls: n ? calls / n : null,
    avgStartContext: ctx.length ? ctx.reduce((s, v) => s + v, 0) / ctx.length : null,
    cacheWriteShare: cost > 0 ? sum((u) => u.cacheWriteCost) / cost : null,
    opusCallShare: calls > 0 ? sum((u) => u.opusCalls) / calls : null
  }
}

// The latest week with runs against the calendar week just before it.
export function contextAlertOf(weeks: FactoryWeek[]): FactoryAction['contextAlert'] {
  for (let i = weeks.length - 1; i > 0; i--) {
    if (!weeks[i].runs) continue
    const to = weeks[i].avgStartContext
    const from = weeks[i - 1].avgStartContext
    if (to === null || from === null || from <= 0) return null
    const change = Math.round((to / from - 1) * 1000) / 1000 // to a tenth of a percent, so exactly 10% isn't flagged
    return change > CONTEXT_ALERT ? { week: weeks[i].week, from, to, change } : null
  }
  return null
}

// weeks: how many up to this week, or the Mondays to cover (see weeksBetween).
export function factoryReport(allRuns: Run[], markers: UsageMarker[], weeks: number | string[], now = Date.now()): FactoryReport {
  if (typeof weeks === 'number') weeks = weeksUpTo(now, weeks)
  if (!weeks.length) weeks = [mondayOf(now)]
  const first = weeks[0]
  const end = weeks[weeks.length - 1]
  const inWeeks = (t: number): boolean => mondayOf(t) >= first && mondayOf(t) <= end
  const ticketRuns = allRuns.filter((r) => !r.global)
  const inRange = ticketRuns.filter((r) => inWeeks(when(r)))
  const counted = inRange.filter(measured)

  const byAction = new Map<string, (Run & { usage: RunUsage })[]>()
  for (const r of counted) {
    const key = FACTORY_ACTIONS.find((a) => a.toLowerCase() === r.stepsName.trim().toLowerCase()) ?? r.stepsName.trim()
    byAction.set(key, [...(byAction.get(key) ?? []), r])
  }
  const actions: FactoryAction[] = [...byAction.entries()].map(([name, runs]) => {
    const w = weeks.map((wk) => weekOf(wk, runs.filter((r) => mondayOf(when(r)) === wk)))
    return { name, runs: runs.length, cost: runs.reduce((s, r) => s + r.usage.cost, 0), weeks: w, contextAlert: contextAlertOf(w) }
  })
  const rank = (n: string): number => (FACTORY_ACTIONS.includes(n) ? FACTORY_ACTIONS.indexOf(n) : FACTORY_ACTIONS.length)
  actions.sort((a, b) => rank(a.name) - rank(b.name) || b.cost - a.cost)

  // Each ticket's runs added up, placed in the week of its last run. Every run of the ticket counts,
  // including ones before the range, so a ticket's total isn't cut short.
  const tickets = new Map<string, { last: number; cost: number }>()
  for (const r of ticketRuns.filter(measured)) {
    const t = tickets.get(r.issueId) ?? { last: 0, cost: 0 }
    t.last = Math.max(t.last, when(r))
    t.cost += r.usage.cost
    tickets.set(r.issueId, t)
  }
  const perTicket = weeks.map((wk) => {
    const ts = [...tickets.values()].filter((t) => mondayOf(t.last) === wk)
    return { week: wk, tickets: ts.length, avgCost: ts.length ? ts.reduce((s, t) => s + t.cost, 0) / ts.length : null }
  })

  return {
    generatedAt: now,
    weeks,
    actions,
    perTicket,
    markers: markers.filter((m) => inWeeks(new Date(`${m.date}T12:00:00`).getTime())).sort((a, b) => a.date.localeCompare(b.date)),
    runs: counted.length,
    unmeasured: inRange.filter((r) => r.usage && r.usage.sessions === 0 && r.usage.missing > 0).length
  }
}

// Keeps only well-formed markers: a real date and a note, at most 120 characters.
export function cleanMarkers(raw: unknown): UsageMarker[] {
  if (!Array.isArray(raw)) return []
  const seen = new Set<string>()
  const out: UsageMarker[] = []
  for (const m of raw as Partial<UsageMarker>[]) {
    const date = String(m?.date ?? '')
    const note = String(m?.note ?? '').trim().slice(0, 120)
    if (!/^\d{4}-\d{2}-\d{2}$/.test(date) || Number.isNaN(Date.parse(`${date}T12:00:00`)) || !note) continue
    const id = typeof m?.id === 'string' && m.id && !seen.has(m.id) ? m.id : `m${Date.now().toString(36)}${out.length}`
    seen.add(id)
    out.push({ id, date, note })
  }
  return out.sort((a, b) => a.date.localeCompare(b.date))
}
