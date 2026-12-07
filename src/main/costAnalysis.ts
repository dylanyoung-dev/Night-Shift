import type { AgentCost, CostFinding, RunCostDetail } from '../shared/types'
import type { TraceCall, TraceUse } from './ticketCostDetail'
import { priceOf } from './pricing'

// The Analyze section of a ticket's Cost tab: scripted checks over its runs' Claude session logs, no
// model call. Each finding carries the run, the numbers behind it, one line on what to look at, and
// the dollars it accounts for, so the list can lead with what matters most.

export const CONTEXT_OVER = 0.2 // starting context more than 20% above the action's recent average
export const RECENT_RUNS = 10 // runs of the same action the average covers
export const MIN_RECENT = 3 // fewer than this and there's no average to compare against
export const CACHE_WRITE_OVER = 0.6 // cache writes more than 60% of a run's cost
export const OPUS_SHELL_MIN = 3 // Opus calls that were only a shell command, per run, before it's flagged

const EDITS = /^(Edit|MultiEdit|Write|NotebookEdit)$/
const pct = (n: number): string => `${Math.round(n * 100)}%`
const money = (n: number): string => (n < 0.01 ? '<$0.01' : `$${n.toFixed(2)}`)
const tok = (n: number): string => (n >= 1e6 ? `${(n / 1e6).toFixed(1)}M` : n >= 1e4 ? `${Math.round(n / 1e3)}K` : n >= 1e3 ? `${(n / 1e3).toFixed(1)}K` : String(Math.round(n)))
const clip = (s: string, n = 70): string => (s.length > n ? `${s.slice(0, n - 1)}…` : s)
const when = (t?: number): string => (t ? new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '')

// Dollars to write tokens to the cache once (1-hour write, as Claude Code mostly does) and to read them back.
const writeCost = (model: string, tokens: number): number => ((priceOf(model)?.input ?? 0) * 2 * tokens) / 1e6
const readCost = (model: string, tokens: number): number => ((priceOf(model)?.cacheRead ?? 0) * tokens) / 1e6

// A call's cost split across the tools it called, so a call that ran two commands isn't counted twice.
const useCost = (call: TraceCall): number => call.cost / Math.max(1, call.uses.length)

export interface AnalyzeInput {
  runs: RunCostDetail[] // the ticket's runs
  trace(agent: AgentCost): TraceCall[] // an agent's calls in order
  // Starting contexts of the action's other recent runs (any ticket), newest first.
  recentStarts(stepsName: string, runId: string): number[]
}

interface Agent {
  agent: AgentCost
  where: string
}

export function analyzeRuns({ runs, trace, recentStarts }: AnalyzeInput): CostFinding[] {
  const out: CostFinding[] = []
  for (const run of runs) {
    const label = `${run.stepsName}${run.startedAt ? ` · ${when(run.startedAt)}` : ''}`
    const add = (f: Omit<CostFinding, 'runId' | 'run'>): void => void out.push({ runId: run.runId, run: label, ...f })
    const agents: Agent[] = []
    for (const s of run.steps) {
      if (!s.agent) continue
      agents.push({ agent: s.agent, where: s.name })
      for (const sub of s.agent.subagents) agents.push({ agent: sub, where: `${s.name} › ${sub.agentType || 'sub-agent'} “${clip(sub.label, 40)}”` })
    }

    // Starting context well above the action's recent runs. The extra is written once and read back
    // on every later call of that first step.
    const first = run.steps.find((s) => s.agent && s.agent.calls > 0)?.agent
    const recent = recentStarts(run.stepsName, run.runId).slice(0, RECENT_RUNS)
    if (first && recent.length >= MIN_RECENT) {
      const avg = recent.reduce((s, v) => s + v, 0) / recent.length
      const start = first.context.start
      if (avg > 0 && start > avg * (1 + CONTEXT_OVER)) {
        const extra = start - avg
        add({
          kind: 'context',
          where: first.label,
          title: 'Started with a much bigger context than usual',
          numbers: `${tok(start)} tokens at the first call; ${run.stepsName}'s last ${recent.length} runs averaged ${tok(avg)} (+${pct(start / avg - 1)}), carried through ${first.calls} calls`,
          look: 'What the first prompt carried this time: the ticket text, attached docs, CLAUDE.md and anything loaded at start.',
          cost: writeCost(first.model, extra) + readCost(first.model, extra) * Math.max(0, first.calls - 1)
        })
      }
    }

    // The same shell command more than once in the run (a command a hook refused doesn't count; that's its own check).
    const commands = new Map<string, { n: number; cost: number; where: Set<string> }>()
    for (const { agent, where } of agents)
      for (const call of trace(agent))
        for (const u of call.uses) {
          if (u.name !== 'Bash' || !u.arg || u.hookError) continue
          const e = commands.get(u.arg) ?? { n: 0, cost: 0, where: new Set<string>() }
          if (e.n > 0) e.cost += useCost(call)
          e.n++
          e.where.add(where)
          commands.set(u.arg, e)
        }
    for (const [cmd, e] of commands)
      if (e.n > 1)
        add({
          kind: 'repeat-command',
          where: [...e.where].join(', '),
          title: `Ran \`${clip(cmd)}\` ${e.n} times`,
          numbers: `${e.n} runs of the same command; the ${e.n - 1} repeat${e.n > 2 ? 's' : ''} cost ${money(e.cost)}`,
          look: 'Whether the first result was enough: a repeat usually means the output was lost, cut short, or checked again out of habit.',
          cost: e.cost
        })

    for (const { agent, where } of agents) {
      const calls = trace(agent)

      // A hook refused a tool call and the agent tried the same call again.
      const refused = new Map<string, { use: TraceUse; retries: number; cost: number }>()
      for (const call of calls)
        for (const u of call.uses) {
          const key = `${u.name}\u0000${u.arg}`
          const r = refused.get(key)
          if (r) {
            r.retries++
            r.cost += useCost(call)
          } else if (u.hookError) refused.set(key, { use: u, retries: 0, cost: 0 })
        }
      for (const r of refused.values())
        if (r.retries > 0)
          add({
            kind: 'hook-retry',
            where,
            title: `Retried ${r.use.name === 'Bash' ? `\`${clip(r.use.arg)}\`` : r.use.name} after a hook refused it`,
            numbers: `Refused (“${clip(r.use.hookError ?? '', 80)}”), then tried ${r.retries} more time${r.retries > 1 ? 's' : ''} for ${money(r.cost)}`,
            look: "The hook's message: it should say what to do instead, so the agent doesn't try the same thing again.",
            cost: r.cost
          })

      // A skill loaded whose commands, files or name never come up in a later tool call. A skill that
      // names nothing counts as used if any tool call followed it.
      calls.forEach((call, i) => {
        for (const u of call.uses) {
          if (u.name !== 'Skill' || !u.skillChars) continue
          const later = calls.slice(i + 1).flatMap((c) => c.uses)
          const refs = [u.arg, ...(u.skillRefs ?? [])].filter((r) => r.length >= 4)
          const used = (u.skillRefs?.length ? false : later.length > 0) || later.some((l) => refs.some((r) => l.arg.includes(r)))
          if (used) continue
          const tokens = u.skillChars / 4
          const after = calls.length - i - 1
          add({
            kind: 'unused-skill',
            where,
            title: `Loaded the ${u.arg || 'unnamed'} skill and didn't use it`,
            numbers: `About ${tok(tokens)} tokens of skill text, carried through ${after} later call${after === 1 ? '' : 's'}; none of the ${u.skillRefs?.length ?? 0} commands or files it names came up again`,
            look: "Why it was loaded: the skill's description may match more work than it's meant for.",
            cost: writeCost(call.model, tokens) + readCost(call.model, tokens) * after
          })
        }
      })

      // A step that read the same file more than once without changing it in between.
      const reads = new Map<string, { n: number; cost: number }>()
      for (const call of calls)
        for (const u of call.uses) {
          if (!u.arg) continue
          if (EDITS.test(u.name)) reads.delete(u.arg) // a read after changing the file is checking the change
          if (u.name !== 'Read') continue
          const e = reads.get(u.arg) ?? { n: 0, cost: 0 }
          if (e.n > 0) e.cost += useCost(call)
          e.n++
          reads.set(u.arg, e)
        }
      const reread = [...reads.entries()].filter(([, e]) => e.n > 1).sort((a, b) => b[1].cost - a[1].cost)
      if (reread.length) {
        const cost = reread.reduce((s, [, e]) => s + e.cost, 0)
        const name = (p: string): string => p.split(/[\\/]/).slice(-2).join('/')
        add({
          kind: 'repeat-read',
          where,
          title: reread.length === 1 ? `Read ${name(reread[0][0])} ${reread[0][1].n} times` : `Read ${reread.length} files more than once`,
          numbers: `${reread
            .slice(0, 3)
            .map(([p, e]) => `${name(p)} ×${e.n}`)
            .join(', ')}${reread.length > 3 ? `, +${reread.length - 3} more` : ''}; the repeat reads cost ${money(cost)}`,
          look: 'Whether the file fell out of context or the agent lost track: a shorter step or a note of what it found avoids reading again.',
          cost
        })
      }
    }

    // A sub-agent that cost more than the step that started it.
    for (const s of run.steps)
      for (const sub of s.agent?.subagents ?? [])
        if (s.agent && sub.cost > s.agent.cost)
          add({
            kind: 'subagent',
            where: `${s.name} › ${sub.agentType || 'sub-agent'}`,
            title: `A sub-agent cost more than its step`,
            numbers: `“${clip(sub.label, 60)}” cost ${money(sub.cost)} over ${sub.calls} calls; the ${s.name} step itself cost ${money(s.agent.cost)}`,
            look: 'What it was asked to do: a narrower prompt, or a cheaper model for the sub-agent, may do the same job.',
            cost: sub.cost
          })

    // Opus calls that only ran a shell command: no text, no thinking, just Bash.
    let shellCalls = 0
    let shellCost = 0
    const shellWhere = new Set<string>()
    for (const { agent, where } of agents)
      for (const call of trace(agent))
        if (/opus/i.test(call.model) && call.uses.length > 0 && call.kinds.every((k) => k === 'tool_use') && call.uses.every((u) => u.name === 'Bash')) {
          shellCalls++
          shellCost += call.cost
          shellWhere.add(where)
        }
    if (shellCalls >= OPUS_SHELL_MIN)
      add({
        kind: 'opus-shell',
        where: [...shellWhere].join(', '),
        title: `${shellCalls} Opus calls only ran a shell command`,
        numbers: `${shellCalls} calls with no text or thinking, just a command, cost ${money(shellCost)}`,
        look: 'Whether these steps need Opus: fixed command sequences can run as a script step or on a cheaper model.',
        cost: shellCost
      })

    // Cache writes as most of the run's cost.
    if (run.cost > 0 && run.costBy.cacheWrite / run.cost > CACHE_WRITE_OVER)
      add({
        kind: 'cache-write',
        title: 'Most of the cost was cache writes',
        numbers: `${money(run.costBy.cacheWrite)} of ${money(run.cost)} (${pct(run.costBy.cacheWrite / run.cost)}) went on writing ${tok(run.write5m + run.write1h)} tokens to the cache`,
        look: "Context being written again instead of read back: waits longer than the cache lasts, or the prompt's start changing between calls.",
        cost: run.costBy.cacheWrite
      })
  }
  return out.sort((a, b) => b.cost - a.cost)
}
