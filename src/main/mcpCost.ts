import type { AgentCost, CostTokens, FactoryReport, TicketCostDetail } from '../shared/types'

// What the MCP cost tools return: the Cost tab and Usage › Factory cost numbers as plain JSON for
// Claude to read. Dollars rounded to the cent (a tenth of a cent under $1), shares to 0.1%.

const usd = (n: number): number => (Math.abs(n) < 1 ? Math.round(n * 1000) / 1000 : Math.round(n * 100) / 100)
const share = (n: number | null): number | null => (n === null ? null : Math.round(n * 1000) / 1000)
const round = (n: number | null): number | null => (n === null ? null : Math.round(n))
const iso = (t?: number): string | null => (t ? new Date(t).toISOString() : null)

// Tokens and dollars per kind of token.
function byKind(t: CostTokens): Record<string, unknown> {
  return {
    input: { tokens: t.input, usd: usd(t.costBy.input) },
    output: { tokens: t.output, usd: usd(t.costBy.output) },
    cacheWrite: { tokens: t.write5m + t.write1h, write5m: t.write5m, write1h: t.write1h, usd: usd(t.costBy.cacheWrite) },
    cacheRead: { tokens: t.cacheRead, usd: usd(t.costBy.cacheRead) }
  }
}
const totalTokens = (t: CostTokens): number => t.input + t.output + t.write5m + t.write1h + t.cacheRead

// What filled an agent's context: its first prompt, then each tool's results, largest first.
// Characters, as written to the log (about 4 to a token).
function filledBy(a: AgentCost): { source: string; calls?: number; chars: number }[] {
  return [{ source: 'first prompt', chars: a.promptChars }, ...a.tools.filter((t) => t.resultChars > 0).map((t) => ({ source: `tool: ${t.name}`, calls: t.calls, chars: t.resultChars }))].sort(
    (x, y) => y.chars - x.chars
  )
}

function agentJson(a: AgentCost): Record<string, unknown> {
  return {
    ...(a.kind === 'subagent' ? { subagent: a.agentType || 'general-purpose', description: a.label } : {}),
    model: a.model || null,
    usd: usd(a.cost),
    calls: a.calls,
    tokens: totalTokens(a),
    context: { start: a.context.start, peak: a.context.peak, end: a.context.end },
    contextFilledBy: filledBy(a),
    started: iso(a.startedAt),
    ended: iso(a.endedAt),
    ...(a.subagents.length ? { subagents: a.subagents.map(agentJson) } : {})
  }
}

export function costJson(ticket: string, d: TicketCostDetail, maxRuns = 20): Record<string, unknown> {
  const t = d.total
  return {
    ticket,
    note: 'US dollars at Claude API list prices (an estimate of size, not a bill on a Claude plan). Context sizes are tokens the model was shown on a call; contextFilledBy is characters.',
    usd: usd(t.cost),
    tokens: totalTokens(t),
    calls: t.calls,
    runs: d.runs.length,
    ...(d.missing ? { sessionsWithoutLogs: d.missing } : {}),
    ...(t.unpriced ? { unpricedTokens: t.unpriced } : {}),
    byKind: byKind(t),
    byModel: d.byModel.map((m) => ({ model: m.model, calls: m.calls, tokens: totalTokens(m), usd: usd(m.cost), byKind: byKind(m) })),
    byAgent: d.byAgent.map((a) => ({ name: a.name, kind: a.kind, times: a.count, tokens: a.tokens, usd: usd(a.cost), avgUsd: usd(a.cost / Math.max(1, a.count)), usdByModel: Object.fromEntries(Object.entries(a.models).map(([m, v]) => [m, usd(v)])) })),
    findings: (d.findings ?? []).map((f) => ({ kind: f.kind, run: f.run, runId: f.runId, where: f.where ?? null, title: f.title, numbers: f.numbers, look: f.look, usd: usd(f.cost) })),
    runsDetail: d.runs.slice(0, maxRuns).map((r) => {
      const agents = r.steps.map((s) => s.agent).filter((a): a is AgentCost => !!a && a.calls > 0)
      return {
        runId: r.runId,
        action: r.stepsName,
        status: r.status,
        started: iso(r.startedAt),
        ended: iso(r.endedAt),
        usd: usd(r.cost),
        calls: r.calls,
        tokens: totalTokens(r),
        byKind: byKind(r),
        // The run's context: the first step's first call, the fullest call in any step, the last step's last call.
        context: agents.length ? { start: agents[0].context.start, peak: Math.max(...agents.map((a) => a.context.peak)), end: agents[agents.length - 1].context.end } : null,
        steps: r.steps.map((s) => ({
          name: s.name,
          type: s.type,
          status: s.status,
          ...(s.agent ? agentJson(s.agent) : { agent: null, ...(s.missing ? { note: 'session log not on this machine' } : {}) })
        }))
      }
    }),
    ...(d.runs.length > maxRuns ? { runsLeftOut: d.runs.length - maxRuns } : {})
  }
}

export function factoryJson(r: FactoryReport, action = ''): Record<string, unknown> {
  const want = action.trim().toLowerCase()
  const actions = want ? r.actions.filter((a) => a.name.toLowerCase() === want) : r.actions
  const thisWeek = r.weeks[r.weeks.length - 1]
  return {
    note: 'Weeks start Monday (local time); a run counts in the week it started. US dollars at Claude API list prices. Starting context is tokens on the first call of the first Claude step. A ticket counts in the week of its last run.',
    weeks: r.weeks,
    ...(thisWeek && new Date(`${thisWeek}T12:00:00`).getTime() + 7 * 86_400_000 > r.generatedAt ? { inProgressWeek: thisWeek } : {}),
    runsCounted: r.runs,
    ...(r.unmeasured ? { runsWithoutLogs: r.unmeasured } : {}),
    markers: r.markers.map((m) => ({ date: m.date, note: m.note })),
    actions: actions.map((a) => ({
      action: a.name,
      runs: a.runs,
      usd: usd(a.cost),
      ...(a.contextAlert ? { startingContextAlert: { week: a.contextAlert.week, from: round(a.contextAlert.from), to: round(a.contextAlert.to), change: share(a.contextAlert.change) } } : {}),
      weekly: a.weeks.map((w) => ({
        week: w.week,
        runs: w.runs,
        usd: usd(w.cost),
        avgUsdPerRun: w.avgCost === null ? null : usd(w.avgCost),
        avgCalls: w.avgCalls === null ? null : Math.round(w.avgCalls * 10) / 10,
        avgStartContext: round(w.avgStartContext),
        cacheWriteShareOfCost: share(w.cacheWriteShare),
        opusShareOfCalls: share(w.opusCallShare)
      }))
    })),
    ...(want && !actions.length ? { noSuchAction: action, actionsWithRuns: r.actions.map((a) => a.name) } : {}),
    costPerTicket: r.perTicket.map((p) => ({ week: p.week, tickets: p.tickets, avgUsd: p.avgCost === null ? null : usd(p.avgCost) }))
  }
}
