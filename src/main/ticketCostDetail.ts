import { createReadStream, existsSync, readFileSync, statSync } from 'fs'
import { basename } from 'path'
import { createInterface } from 'readline'
import type { AgentCost, CostTokens, Run, RunCostDetail, StepCostDetail, TicketCostDetail } from '../shared/types'
import { costParts } from './pricing'
import { transcriptPaths } from './usage'
import { analyzeRuns } from './costAnalysis'

// The Cost tab's numbers: every run on a ticket, each Claude step's session and the sub-agents it
// started, read straight from the Claude Code transcripts. Only the ticket's own files are read, and
// each file's parse is kept until it changes, so reopening the tab is quick.

const PROMPT_MAX = 8000
const SERIES_MAX = 80

// One API call: [dedupe key, model, input, output, 5-minute write, 1-hour write, cache read, time]
type Call = [string, string, number, number, number, number, number, number]
// What one API call (assistant message) did, for the Analyze checks: its content kinds (text,
// thinking, tool_use) and the tools it called with the part of their input that matters.
export interface TraceUse {
  id: string
  name: string
  arg: string // Bash: the command; Read/Edit/Write: the file; Skill: the skill; others: a short input
  hookError?: string // a hook refused it (the start of the hook's message)
  skillChars?: number // Skill: the length of the skill text it loaded
  skillRefs?: string[] // Skill: the code spans in that text (commands, files, scripts it names)
}
export interface TraceCall {
  key: string
  model: string
  kinds: string[]
  uses: TraceUse[]
  cost: number // filled in when the agent is put together
}
interface Parsed {
  calls: Call[]
  msgs: Map<string, TraceCall>
  tools: Map<string, { calls: number; resultChars: number }>
  prompt: string
  promptChars: number
  start?: number
  end?: number
}

const ARG_MAX = 400
const HOOK_REFUSAL = /PreToolUse:\S+ hook|blocked by (a )?hook|hook (blocked|denied|refused)/i
const SKILL_TEXT = /^Base directory for this skill:/

function argOf(name: string, input: Record<string, unknown> | undefined): string {
  const i = input ?? {}
  const pick = (v: unknown): string => (typeof v === 'string' ? v : '')
  if (name === 'Bash') return pick(i.command).trim().replace(/\s+/g, ' ').slice(0, ARG_MAX)
  if (/^(Read|Edit|MultiEdit|Write|NotebookEdit)$/.test(name)) return pick(i.file_path || i.notebook_path)
  if (name === 'Skill') return pick(i.skill || i.command)
  try {
    return JSON.stringify(i).slice(0, ARG_MAX)
  } catch {
    return ''
  }
}

// The inline code spans in a skill's text: the commands, files and scripts it tells the agent to use.
function codeRefs(text: string): string[] {
  const out = new Set<string>()
  for (const m of text.slice(0, 40_000).matchAll(/`([^`\n]{4,80})`/g)) {
    const ref = m[1].trim()
    if (/[/.\-_:]/.test(ref) || /\s/.test(ref)) out.add(ref)
    if (out.size >= 60) break
  }
  return [...out]
}

const parsedCache = new Map<string, { size: number; mtimeMs: number; parsed: Parsed }>()

// Length of the text a tool result put into the context.
function textLength(content: unknown): number {
  if (typeof content === 'string') return content.length
  if (!Array.isArray(content)) return 0
  let n = 0
  for (const part of content as { type?: string; text?: string }[]) if (part?.type === 'text' && typeof part.text === 'string') n += part.text.length
  return n
}

function promptText(content: unknown): string | null {
  if (typeof content === 'string') return content
  if (!Array.isArray(content)) return null
  const parts = (content as { type?: string; text?: string }[]).filter((p) => p?.type === 'text' && typeof p.text === 'string').map((p) => p.text!)
  return parts.length ? parts.join('\n\n') : null
}

async function parseFile(path: string): Promise<Parsed> {
  const st = statSync(path)
  const hit = parsedCache.get(path)
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.parsed
  const parsed: Parsed = { calls: [], msgs: new Map(), tools: new Map(), prompt: '', promptChars: 0 }
  const uses = new Map<string, TraceUse>() // by tool_use id, to attach results
  let skillWaiting: TraceUse | null = null // a Skill call whose text hasn't arrived yet
  const toolName = new Map<string, string>()
  const counted = new Set<string>()
  let havePrompt = false
  let expanding = '' // a slash command whose expansion is the next message
  const rl = createInterface({ input: createReadStream(path, { encoding: 'utf8' }), crlfDelay: Infinity })
  for await (const line of rl) {
    if (!line.includes('"message"')) continue
    let o
    try {
      o = JSON.parse(line)
    } catch {
      continue
    }
    const msg = o?.message
    if (!msg) continue
    const t = Date.parse(o.timestamp)
    if (Number.isFinite(t)) {
      parsed.start = Math.min(parsed.start ?? t, t)
      parsed.end = Math.max(parsed.end ?? t, t)
    }
    if (o.type === 'user') {
      // A slash command arrives as "<command-name>/review</command-name>…" with what it expands to in
      // the next message; both are what the agent was given.
      const said = promptText(msg.content)
      if (said !== null && SKILL_TEXT.test(said)) {
        if (skillWaiting) {
          skillWaiting.skillChars = said.length
          skillWaiting.skillRefs = codeRefs(said)
          skillWaiting = null
        }
        continue
      }
      const text = !expanding && havePrompt ? null : said
      if (text !== null && (expanding || !o.isMeta)) {
        const full = expanding ? `${expanding}\n\n── expands to ──\n\n${text}` : text
        expanding = !expanding && /<command-name>/.test(text) ? text : ''
        havePrompt = true
        parsed.promptChars = full.length
        parsed.prompt = full.length > PROMPT_MAX ? `${full.slice(0, PROMPT_MAX)}\n…` : full
      }
      if (Array.isArray(msg.content)) {
        for (const part of msg.content) {
          if (part?.type !== 'tool_result') continue
          const use = uses.get(part.tool_use_id)
          if (use && part.is_error) {
            const t = promptText(part.content) ?? ''
            if (HOOK_REFUSAL.test(t)) use.hookError = t.slice(0, 200)
          }
          const name = toolName.get(part.tool_use_id) ?? 'unknown'
          const e = parsed.tools.get(name) ?? { calls: 0, resultChars: 0 }
          e.resultChars += textLength(part.content)
          parsed.tools.set(name, e)
        }
      }
      continue
    }
    if (o.type !== 'assistant') continue
    const key = `${msg.id ?? ''}:${o.requestId ?? ''}`
    if (key !== ':' && msg.model && msg.model !== '<synthetic>' && Array.isArray(msg.content)) {
      const call: TraceCall = parsed.msgs.get(key) ?? { key, model: msg.model, kinds: [], uses: [], cost: 0 }
      parsed.msgs.set(key, call)
      for (const part of msg.content) {
        const kind = String(part?.type ?? '')
        if (kind === 'text' && !String(part.text ?? '').trim()) continue
        if (!call.kinds.includes(kind)) call.kinds.push(kind)
        if (kind === 'tool_use' && typeof part.id === 'string' && !uses.has(part.id)) {
          const use: TraceUse = { id: part.id, name: String(part.name ?? 'unknown'), arg: argOf(String(part.name ?? ''), part.input) }
          uses.set(part.id, use)
          call.uses.push(use)
          if (use.name === 'Skill') skillWaiting = use
        }
      }
    }
    if (Array.isArray(msg.content)) {
      for (const part of msg.content) {
        if (part?.type !== 'tool_use' || typeof part.id !== 'string' || counted.has(part.id)) continue
        counted.add(part.id)
        const name = String(part.name ?? 'unknown')
        toolName.set(part.id, name)
        const e = parsed.tools.get(name) ?? { calls: 0, resultChars: 0 }
        e.calls++
        parsed.tools.set(name, e)
      }
    }
    const u = msg.usage
    if (!u || !msg.model || msg.model === '<synthetic>') continue
    const write = u.cache_creation_input_tokens || 0
    const write1h = Math.min(write, Number(u.cache_creation?.ephemeral_1h_input_tokens) || 0)
    const nums = [u.input_tokens || 0, u.output_tokens || 0, write - write1h, write1h, u.cache_read_input_tokens || 0]
    if (nums.every((n) => n === 0)) continue
    parsed.calls.push([`${msg.id ?? ''}:${o.requestId ?? ''}`, msg.model, nums[0], nums[1], nums[2], nums[3], nums[4], Number.isFinite(t) ? t : 0])
  }
  parsedCache.set(path, { size: st.size, mtimeMs: st.mtimeMs, parsed })
  return parsed
}

const zero = (): CostTokens => ({ input: 0, output: 0, write5m: 0, write1h: 0, cacheRead: 0, calls: 0, cost: 0, costBy: { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 }, unpriced: 0 })
const tokensOf = (t: CostTokens): number => t.input + t.output + t.write5m + t.write1h + t.cacheRead

function addInto(into: CostTokens, from: CostTokens): void {
  into.input += from.input
  into.output += from.output
  into.write5m += from.write5m
  into.write1h += from.write1h
  into.cacheRead += from.cacheRead
  into.calls += from.calls
  into.cost += from.cost
  into.unpriced += from.unpriced
  into.costBy.input += from.costBy.input
  into.costBy.output += from.costBy.output
  into.costBy.cacheWrite += from.costBy.cacheWrite
  into.costBy.cacheRead += from.costBy.cacheRead
}

function shorten(series: number[]): number[] {
  if (series.length <= SERIES_MAX) return series
  const out: number[] = []
  const step = series.length / SERIES_MAX
  for (let i = 0; i < SERIES_MAX; i++) {
    const slice = series.slice(Math.floor(i * step), Math.floor((i + 1) * step))
    out.push(Math.max(...slice)) // keep peaks: the point is how full the context got
  }
  return out
}

// One agent (a step's session, or a sub-agent) from its parsed files. `seen` holds the API calls
// already counted for this ticket, so a resumed session's repeated history counts once.
// byModel collects per-model totals for the whole ticket as it goes.
// Each agent's calls in order, for the Analyze checks (kept off AgentCost so the tab's data stays small).
export const traceOf = new WeakMap<AgentCost, TraceCall[]>()

function agentFrom(
  base: { kind: AgentCost['kind']; id: string; label: string; agentType?: string },
  files: Parsed[],
  seen: Set<string>,
  byModel: Map<string, CostTokens>
): AgentCost {
  const a: AgentCost = { ...zero(), ...base, model: '', models: {}, modelCalls: {}, prompt: '', promptChars: 0, context: { start: 0, peak: 0, end: 0, series: [] }, tools: [], subagents: [] }
  const series: number[] = []
  const tools = new Map<string, { calls: number; resultChars: number }>()
  const trace: TraceCall[] = []
  for (const f of files) {
    const mine = new Map<string, number>() // calls counted here, with their cost
    if (!a.prompt && f.prompt) {
      a.prompt = f.prompt
      a.promptChars = f.promptChars
    }
    if (f.start !== undefined) a.startedAt = Math.min(a.startedAt ?? f.start, f.start)
    if (f.end !== undefined) a.endedAt = Math.max(a.endedAt ?? f.end, f.end)
    for (const [name, e] of f.tools) {
      const t = tools.get(name) ?? { calls: 0, resultChars: 0 }
      t.calls += e.calls
      t.resultChars += e.resultChars
      tools.set(name, t)
    }
    for (const [key, model, input, output, w5, w1h, read] of f.calls) {
      if (key !== ':' && seen.has(key)) continue
      seen.add(key)
      const c = zero()
      c.input = input
      c.output = output
      c.write5m = w5
      c.write1h = w1h
      c.cacheRead = read
      c.calls = 1
      const parts = costParts(model, input, output, w5, w1h, read)
      if (parts) {
        c.costBy = parts
        c.cost = parts.input + parts.output + parts.cacheWrite + parts.cacheRead
        a.models[model] = (a.models[model] ?? 0) + c.cost
      } else c.unpriced = input + output + w5 + w1h + read
      a.modelCalls[model] = (a.modelCalls[model] ?? 0) + 1
      addInto(a, c)
      const m = byModel.get(model) ?? zero()
      addInto(m, c)
      byModel.set(model, m)
      series.push(input + w5 + w1h + read) // everything the model was shown on this call
      mine.set(key, c.cost)
    }
    for (const call of f.msgs.values()) if (mine.has(call.key)) trace.push({ ...call, cost: mine.get(call.key)! })
  }
  traceOf.set(a, trace)
  a.model = Object.entries(a.models).sort((x, y) => y[1] - x[1])[0]?.[0] ?? ''
  a.context = { start: series[0] ?? 0, peak: series.length ? Math.max(...series) : 0, end: series[series.length - 1] ?? 0, series: shorten(series) }
  a.tools = [...tools.entries()].map(([name, e]) => ({ name, ...e })).sort((x, y) => y.resultChars - x.resultChars || y.calls - x.calls)
  return a
}

function readMeta(path: string): { agentType?: string; description?: string } {
  const p = path.replace(/\.jsonl$/, '.meta.json')
  if (!existsSync(p)) return {}
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as { agentType?: string; description?: string }
  } catch {
    return {}
  }
}

const firstLine = (s: string): string => s.split('\n').find((l) => l.trim())?.trim().slice(0, 80) ?? ''

export async function ticketCostDetail(allRuns: Run[], issueId: string): Promise<TicketCostDetail> {
  const runs = allRuns.filter((r) => !r.global && r.issueId === issueId).sort((a, b) => (b.startedAt ?? b.createdAt) - (a.startedAt ?? a.createdAt))
  const ids = new Set(runs.flatMap((r) => r.steps.map((s) => s.sessionId).filter((x): x is string => !!x)))
  const paths = await transcriptPaths(ids)

  // Oldest run first, so a message a later run repeats (by resuming) counts toward the run that made it.
  const seen = new Set<string>()
  const byModel = new Map<string, CostTokens>()
  const done = new Set<string>()
  const details = new Map<string, RunCostDetail>()
  let missing = 0
  for (const r of [...runs].reverse()) {
    const detail: RunCostDetail = { ...zero(), runId: r.id, stepsName: r.stepsName, status: r.status, startedAt: r.startedAt, endedAt: r.endedAt, steps: [] }
    for (const [index, st] of r.steps.entries()) {
      const step: StepCostDetail = { index, name: st.name, type: st.type, status: st.status, sessionId: st.sessionId, agent: null, missing: false }
      const files = st.sessionId ? paths.get(st.sessionId) : undefined
      if (st.sessionId && !files) {
        step.missing = true
        if (!done.has(st.sessionId)) missing++
      }
      if (st.sessionId && files && !done.has(st.sessionId)) {
        done.add(st.sessionId)
        const main = agentFrom({ kind: 'step', id: st.sessionId, label: st.name }, await Promise.all(files.main.map(parseFile)), seen, byModel)
        for (const p of files.subagents) {
          const meta = readMeta(p)
          const parsed = await parseFile(p)
          const id = basename(p, '.jsonl').replace(/^agent-/, '')
          const sub = agentFrom({ kind: 'subagent', id, label: meta.description || firstLine(parsed.prompt) || id, agentType: meta.agentType }, [parsed], seen, byModel)
          if (sub.calls) main.subagents.push(sub)
        }
        main.subagents.sort((x, y) => (x.startedAt ?? 0) - (y.startedAt ?? 0))
        // The step's own numbers stay its own; the run and ticket totals add the sub-agents in.
        step.agent = main
        addInto(detail, main)
        for (const s of main.subagents) addInto(detail, s)
      }
      detail.steps.push(step)
    }
    details.set(r.id, detail)
  }

  const total = zero()
  for (const d of details.values()) addInto(total, d)

  const agents = new Map<string, TicketCostDetail['byAgent'][number]>()
  const put = (name: string, kind: 'step' | 'subagent', a: AgentCost): void => {
    const key = `${kind}|${name}`
    const e = agents.get(key) ?? { name, kind, count: 0, cost: 0, tokens: 0, models: {} }
    e.count++
    e.cost += a.cost
    e.tokens += tokensOf(a)
    for (const [m, v] of Object.entries(a.models)) e.models[m] = (e.models[m] ?? 0) + v
    agents.set(key, e)
  }
  for (const d of details.values())
    for (const s of d.steps) {
      if (!s.agent) continue
      put(s.name, 'step', s.agent)
      for (const sub of s.agent.subagents) put(sub.agentType || 'general-purpose', 'subagent', sub)
    }

  return {
    generatedAt: Date.now(),
    total,
    byModel: [...byModel.entries()].map(([model, t]) => ({ model, ...t })).sort((a, b) => b.cost - a.cost || tokensOf(b) - tokensOf(a)),
    byAgent: [...agents.values()].sort((a, b) => b.cost - a.cost),
    runs: runs.map((r) => details.get(r.id)!),
    missing,
    findings: analyzeRuns({
      runs: runs.map((r) => details.get(r.id)!),
      trace: (a) => traceOf.get(a) ?? [],
      // The action's other measured runs on any ticket (see factory report), newest first.
      recentStarts: (stepsName, runId) =>
        allRuns
          .filter((r) => r.id !== runId && !r.global && r.stepsName.trim().toLowerCase() === stepsName.trim().toLowerCase() && typeof r.usage?.startContext === 'number')
          .sort((a, b) => (b.startedAt ?? b.createdAt) - (a.startedAt ?? a.createdAt))
          .map((r) => r.usage!.startContext!)
    })
  }
}
