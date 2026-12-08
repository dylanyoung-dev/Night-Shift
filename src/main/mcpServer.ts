import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'http'
import { GUARD_CHECKS, GUARD_FIELDS, describeGuard, guardProblems, parseGuards } from '../shared/runGuards'
import { ACTION_ICON_NAMES } from '../shared/actionIcons'
import { randomBytes, timingSafeEqual } from 'crypto'
import { rmSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import type { FactoryReport, Run, StepSet, StepsFile, TicketCostDetail } from '../shared/types'
import { OUTCOME_PR } from '../shared/types'
import { costJson, factoryJson } from './mcpCost'
import { log } from './log'

// An MCP server for Claude Desktop: the agent runs, their steps and logs, and what they cost (a ticket's
// Cost tab, the Usage page's weekly factory numbers), for audits (read-only), and the actions (step
// sets) to read, create and update.
// Claude Desktop starts local MCP servers as a command over stdio, so it runs the small bridge in
// resources/mcp-bridge.cjs, which passes each message to this endpoint. The endpoint:
//  - listens on 127.0.0.1 only, on a random port, with a token made at each start;
//  - refuses requests with an Origin header (a web page in a browser), or without the token;
//  - writes { port, token, pid } to mcp.json in the app's data folder for the bridge, and removes it on stop.
// It never starts or stops runs. The only change it can make is saving an action, through the same
// save (and conflict check) as the Actions page.

export interface McpOps {
  runs(): Promise<Run[]> // newest first; from the host when connected to one
  log(runId: string): Promise<string | null> // the whole log (capped), or null when unknown
  tokens?(sessionIds: string[]): Promise<{ tokens: number; output: number } | null> // this machine's transcripts only
  actions(): Promise<StepsFile> // with revs; from the host when connected to one
  saveActions(sets: StepSet[], revs: Record<string, string>): Promise<StepsFile | { error: string }>
  stateNames(): string[] // the team's Linear states, for an action's states and moveTo
  ticketCost?(issueId: string): Promise<TicketCostDetail> // the Cost tab; from the host when connected to one
  factory?(range: { from: string; to: string }): Promise<FactoryReport> // Usage › Factory cost; likewise
  version: string
}

const actionKey = (name: string): string => `action:${name.trim().toLowerCase()}`
const GUARDS_SCHEMA = {
  type: 'array',
  description:
    "Don't run when: conditions on Linear fields that stop the action starting on a ticket (from the board, Claude or an automation). Any one that holds stops it. " +
    Object.entries(GUARD_FIELDS)
      .map(([f, d]) => `${f}: ${d.checks.join('|')}`)
      .join('; ') +
    '. is / is-not take a value (label: is means the ticket has that label). Not for global actions.',
  items: {
    type: 'object',
    properties: {
      field: { type: 'string', enum: Object.keys(GUARD_FIELDS) },
      check: { type: 'string', enum: Object.keys(GUARD_CHECKS) },
      value: { type: 'string', description: 'For is / is-not: a name, label, ticket id, number or priority (Urgent, High, Medium, Low).' }
    },
    required: ['field', 'check']
  }
}
const STEP_PROPS = {
  name: { type: 'string' },
  type: { type: 'string', enum: ['script', 'claude', 'linear'] },
  run: { type: 'string', description: 'Shell command (script, claude, decision). $TICKET $ID $BRANCH $WORKTREE $BASE $REPO are filled in. A script exiting 78 ends the run as done.' },
  moveTo: { type: 'string', description: 'Linear state name (linear steps).' },
  cwd: { type: 'string', enum: ['repo', 'worktree'] },
  onFail: { type: 'string', enum: ['stop', 'continue'] },
  only: { type: 'string', enum: ['nightshift', 'agent'], description: 'Run only in that worktree mode.' }
}

const BRANCH_SCHEMA = {
  type: 'object',
  properties: {
    steps: { type: 'array', items: { type: 'object', properties: STEP_PROPS, required: ['name', 'type'] }, description: 'Script, claude or linear steps.' },
    then: { type: 'string', enum: ['continue', 'end'], description: 'After the branch: go on to the next step (default) or end the run.' },
    endAs: { type: 'string', enum: ['done', 'failed'], description: 'With then: end (default failed).' }
  }
}

const ACTION_SCHEMA = {
  type: 'object',
  description: 'An action (a set of steps). Leave out optional fields you do not need.',
  properties: {
    name: { type: 'string', description: 'Unique name.' },
    label: { type: 'string', description: "Button text on a ticket's card; defaults to the name." },
    icon: { type: 'string', enum: ACTION_ICON_NAMES, description: 'Icon in the Run action menus; leave out for the default (play).' },
    global: { type: 'boolean', description: 'Not tied to a ticket: runs from the base branch, started from the Run menu or an automation. A global action has no states, worktree or onFailure.' },
    states: { type: 'array', items: { type: 'string' }, description: 'Linear state names whose tickets offer this action (empty for global).' },
    worktree: {
      type: 'object',
      properties: { mode: { type: 'string', enum: ['nightshift', 'agent'] }, path: { type: 'string', description: 'Template; $REPO $ID $TICKET $BRANCH are filled in.' } }
    },
    steps: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          ...STEP_PROPS,
          type: { type: 'string', enum: ['script', 'claude', 'linear', 'cleanup', 'decision'] },
          ifTrue: { ...BRANCH_SCHEMA, description: 'Decision steps: what runs when the command exits 0.' },
          ifFalse: { ...BRANCH_SCHEMA, description: 'Decision steps: what runs on any other exit code.' },
          onError: { type: 'string', enum: ['false', 'fail'], description: "Decision steps: when the command can't run at all (not found), take the false branch (default) or fail the run." }
        },
        required: ['name', 'type']
      }
    },
    outcomes: {
      type: 'array',
      description: 'After a run passes, the first outcome that matches applies to the ticket. Not for global actions.',
      items: {
        type: 'object',
        properties: {
          name: { type: 'string' },
          pr: { type: 'string', enum: Object.keys(OUTCOME_PR), description: "The ticket branch's open pull request: any (default), ready (open, not a draft), draft, none, none-or-draft." },
          moveTo: { type: 'string', description: 'Linear state to move the ticket to.' },
          addLabel: { type: 'string' },
          comment: { type: 'string', description: 'Comment posted on the ticket.' },
          warn: { type: 'boolean', description: 'Mark the run with a warning.' }
        },
        required: ['name']
      }
    },
    skipWhen: GUARDS_SCHEMA,
    onFailure: {
      type: 'object',
      description: 'When a run fails: label the ticket, comment and send it back.',
      properties: { moveTo: { type: 'string' }, label: { type: 'string' }, comment: { type: 'boolean' }, retries: { type: 'number' } }
    }
  },
  required: ['name', 'steps']
}

const PROTOCOL = '2025-06-18'
const MAX_BODY = 1024 * 1024
const DAY = 24 * 60 * 60 * 1000

type Args = Record<string, unknown>
const str = (v: unknown): string => (typeof v === 'string' ? v.trim() : '')
const num = (v: unknown, def: number, min: number, max: number): number => {
  const n = Number(v)
  return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.round(n))) : def
}
const iso = (t?: number): string | null => (t ? new Date(t).toISOString() : null)
const secs = (a?: number, b?: number): number | null => (a && b ? Math.round((b - a) / 1000) : null)

const TOOLS = [
  {
    name: 'list_runs',
    description:
      'List Night Shift agent runs, newest first. Filter by action (the run type, e.g. "Planner", "Build steps", "Review"), status, ticket or start date. Use list_actions to see the action names.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'number', description: 'How many runs (1-500). Default 10.' },
        action: { type: 'string', description: 'Action name, or part of it (case-insensitive).' },
        status: { type: 'string', enum: ['queued', 'running', 'waiting', 'done', 'failed', 'stopped'] },
        ticket: { type: 'string', description: 'Ticket identifier, e.g. IGN-811.' },
        since: { type: 'string', description: 'Only runs started on or after this date (ISO, e.g. 2026-11-20).' }
      }
    }
  },
  {
    name: 'get_run',
    description: "One run in full: every step with its type, status, times, duration and command, the branch and worktree, why it's waiting, the end of its log, and token totals when known.",
    inputSchema: { type: 'object', properties: { runId: { type: 'string' } }, required: ['runId'] }
  },
  {
    name: 'get_run_log',
    description: "A slice of a run's full log. Starts from the end by default; page with offset (characters from the start) using the nextOffset/prevOffset returned.",
    inputSchema: {
      type: 'object',
      properties: {
        runId: { type: 'string' },
        offset: { type: 'number', description: 'Start at this character. Leave out to read the end.' },
        maxChars: { type: 'number', description: 'Up to this many characters (1000-200000). Default 40000.' }
      },
      required: ['runId']
    }
  },
  {
    name: 'search_run_logs',
    description: 'Search the logs of recent runs for text (case-insensitive), with lines of context. Narrow by action or status.',
    inputSchema: {
      type: 'object',
      properties: {
        query: { type: 'string' },
        action: { type: 'string' },
        status: { type: 'string', enum: ['queued', 'running', 'waiting', 'done', 'failed', 'stopped'] },
        limit: { type: 'number', description: 'How many of the newest matching runs to search (1-100). Default 20.' },
        context: { type: 'number', description: 'Lines of context around each match (0-10). Default 2.' }
      },
      required: ['query']
    }
  },
  {
    name: 'get_ticket_cost',
    description:
      "A ticket's full cost breakdown from its runs' Claude session logs (the ticket's Cost tab): totals by token kind (input, output, cache write, cache read), by model, by agent and sub-agent type, and per run each step's starting, peak and ending context size, API calls and what filled the context (the first prompt and each tool's results). Includes the Analyze findings. Dollars are at Claude API list prices, an estimate of size rather than a bill.",
    inputSchema: {
      type: 'object',
      properties: {
        ticket: { type: 'string', description: 'Ticket identifier, e.g. IGN-1178.' },
        runs: { type: 'number', description: 'Newest runs to include in full (1-50). Default 20; totals always cover every run.' }
      },
      required: ['ticket']
    }
  },
  {
    name: 'get_factory_usage',
    description:
      "The Usage page's factory cost numbers, week by week (weeks start Monday): per action the runs, total and average cost per run, average API calls, average starting context, share of cost that was cache write and share of calls made by Opus, plus average total cost per ticket and the dated change markers in the range. Flags an action whose average starting context grew more than 10% week over week.",
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'First day, YYYY-MM-DD. Default 12 weeks ago.' },
        to: { type: 'string', description: 'Last day, YYYY-MM-DD. Default today.' },
        action: { type: 'string', description: 'Only this action (e.g. Build), case-insensitive.' }
      }
    }
  },
  {
    name: 'list_actions',
    description: 'The actions (run types) in the run history, with how many runs each has, how they ended, and when each last ran.',
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'get_action_configs',
    description:
      "Every action's full configuration (states, worktree, steps with their commands, onFailure), each with its rev, plus the team's Linear state names and any problems in the actions file.",
    inputSchema: { type: 'object', properties: {} }
  },
  {
    name: 'get_action_config',
    description: "One action's full configuration and its rev (pass the rev to save_action_config when updating it).",
    inputSchema: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] }
  },
  {
    name: 'set_action_conditions',
    description:
      "Replace one action's \"don't run when\" conditions (skipWhen) without resending the whole action. Send an empty list to remove them. Example: Planner held back until a ticket has a milestone, an estimate and an assignee: [{field:'milestone',check:'empty'},{field:'estimate',check:'empty'},{field:'assignee',check:'empty'}].",
    inputSchema: {
      type: 'object',
      properties: {
        name: { type: 'string', description: 'The action.' },
        skipWhen: GUARDS_SCHEMA,
        rev: { type: 'string', description: "The action's rev from get_action_config, so a change made meanwhile isn't overwritten." }
      },
      required: ['name', 'skipWhen']
    }
  },
  {
    name: 'save_action_config',
    description:
      "Create an action, or replace an existing one's whole configuration (matched by name, or by renameFrom to rename it). Send the full action, not just the changed fields. Pass the rev from get_action_config so a change made meanwhile (on the Actions page or another machine) isn't overwritten. Doesn't start anything.",
    inputSchema: {
      type: 'object',
      properties: {
        action: ACTION_SCHEMA,
        rev: { type: 'string', description: "The action's rev from get_action_config (updates only)." },
        renameFrom: { type: 'string', description: 'The current name, when renaming.' }
      },
      required: ['action']
    }
  }
]

function summary(r: Run): Record<string, unknown> {
  const failed = r.steps.find((s) => s.status === 'failed')
  return {
    id: r.id,
    ticket: r.global ? null : r.identifier,
    title: r.title,
    action: r.stepsName,
    status: r.status,
    started: iso(r.startedAt ?? r.createdAt),
    ended: iso(r.endedAt),
    durationSec: secs(r.startedAt ?? r.createdAt, r.endedAt),
    steps: `${r.steps.filter((s) => s.status === 'done').length}/${r.steps.length} done`,
    ...(failed ? { failedStep: failed.name } : {}),
    ...(r.startedBy ? { startedBy: r.startedBy } : {}),
    ...(r.waiting ? { waiting: r.waiting.reason } : {})
  }
}

function filterRuns(runs: Run[], a: Args): Run[] {
  const action = str(a.action).toLowerCase()
  const status = str(a.status).toLowerCase()
  const ticket = str(a.ticket).toUpperCase()
  const since = str(a.since) ? Date.parse(str(a.since)) : NaN
  return runs.filter(
    (r) =>
      (!action || r.stepsName.toLowerCase().includes(action)) &&
      (!status || r.status === status) &&
      (!ticket || r.identifier.toUpperCase() === ticket) &&
      (Number.isNaN(since) || (r.startedAt ?? r.createdAt) >= since)
  )
}

export class McpServer {
  private server: Server | null = null
  private token = ''
  constructor(
    private ops: McpOps,
    private infoFile: string
  ) {}

  get running(): boolean {
    return !!this.server
  }

  async start(): Promise<void> {
    if (this.server) return
    this.token = randomBytes(24).toString('hex')
    const server = createServer((req, res) => void this.handle(req, res))
    await new Promise<void>((resolve, reject) => {
      server.once('error', reject)
      server.listen(0, '127.0.0.1', () => resolve())
    })
    const addr = server.address()
    const port = typeof addr === 'object' && addr ? addr.port : 0
    this.server = server
    writeFileSync(this.infoFile, JSON.stringify({ port, token: this.token, pid: process.pid }), { mode: 0o600 })
    // The tool list, kept after quitting, so the bridge can list the tools while the app is closed.
    writeFileSync(join(dirname(this.infoFile), 'mcp-tools.json'), JSON.stringify({ tools: TOOLS }))
    log.info(`mcp: listening on 127.0.0.1:${port} (local only, for Claude Desktop)`)
  }

  stop(): void {
    this.server?.close()
    this.server = null
    try {
      rmSync(this.infoFile, { force: true })
    } catch {
      /* gone already */
    }
  }

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const send = (status: number, body?: unknown): void => {
      res.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store' })
      res.end(body === undefined ? '' : JSON.stringify(body))
    }
    if (req.headers.origin) return send(403, { error: 'Not for browsers.' })
    const auth = String(req.headers.authorization ?? '')
    const given = Buffer.from(auth.startsWith('Bearer ') ? auth.slice(7) : '')
    const want = Buffer.from(this.token)
    if (given.length !== want.length || !timingSafeEqual(given, want)) return send(401, { error: 'Bad token.' })
    if (req.method !== 'POST' || req.url !== '/mcp') return send(404, { error: 'Not found.' })

    let raw = ''
    let size = 0
    for await (const chunk of req) {
      size += (chunk as Buffer).length
      if (size > MAX_BODY) return send(413, { error: 'Too large.' })
      raw += chunk
    }
    let msg: { jsonrpc?: string; id?: string | number | null; method?: string; params?: Args }
    try {
      msg = JSON.parse(raw)
    } catch {
      return send(200, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })
    }
    if (msg.id === undefined) return send(202) // a notification: nothing to answer
    const reply = (result: unknown): void => send(200, { jsonrpc: '2.0', id: msg.id, result })
    const fail = (code: number, message: string): void => send(200, { jsonrpc: '2.0', id: msg.id, error: { code, message } })

    switch (msg.method) {
      case 'initialize':
        return reply({
          protocolVersion: str(msg.params?.protocolVersion) || PROTOCOL,
          capabilities: { tools: { listChanged: true } }, // the bridge says when a new version brings new tools
          serverInfo: { name: 'night-shift', version: this.ops.version },
          instructions:
            'Night Shift agent runs (steps, logs, outcomes) for audits, read-only: start with list_runs or list_actions, then get_run and get_run_log. Actions (the step sets runs follow) can be read with get_action_configs and created or updated with save_action_config. Nothing here starts or stops runs.'
        })
      case 'ping':
        return reply({})
      case 'tools/list':
        return reply({ tools: TOOLS })
      case 'tools/call': {
        const name = str(msg.params?.name)
        const args = (msg.params?.arguments ?? {}) as Args
        try {
          const text = await this.call(name, args)
          return reply({ content: [{ type: 'text', text }] })
        } catch (err) {
          return reply({ content: [{ type: 'text', text: (err as Error).message }], isError: true })
        }
      }
      default:
        return fail(-32601, `Method not found: ${msg.method}`)
    }
  }

  private async call(name: string, a: Args): Promise<string> {
    if (name === 'get_action_configs' || name === 'get_action_config' || name === 'save_action_config' || name === 'set_action_conditions') return this.actionTool(name, a)
    const runs = await this.ops.runs()
    const find = (): Run => {
      const id = str(a.runId)
      const r = runs.find((x) => x.id === id)
      if (!r) throw new Error(`No run "${id}" in the history (it keeps the days set in Settings). Use list_runs to find ids.`)
      return r
    }
    switch (name) {
      case 'get_ticket_cost': {
        if (!this.ops.ticketCost) throw new Error('Cost data needs a newer Night Shift.')
        const ticket = str(a.ticket).toUpperCase()
        if (!ticket) throw new Error('Give a ticket, e.g. IGN-1178.')
        const run = runs.find((r) => !r.global && r.identifier.toUpperCase() === ticket)
        if (!run) throw new Error(`No runs on ${ticket} in the history (it keeps the days set in Settings), so there's no cost to show.`)
        return JSON.stringify(costJson(ticket, await this.ops.ticketCost(run.issueId), num(a.runs, 20, 1, 50)), null, 1)
      }
      case 'get_factory_usage': {
        if (!this.ops.factory) throw new Error('Factory usage needs a newer Night Shift.')
        const day = (t: number): string => new Date(t).toISOString().slice(0, 10)
        const from = str(a.from) || day(Date.now() - 12 * 7 * DAY)
        const to = str(a.to) || day(Date.now())
        if (![from, to].every((d) => /^\d{4}-\d{2}-\d{2}$/.test(d))) throw new Error('Give from and to as YYYY-MM-DD.')
        return JSON.stringify(factoryJson(await this.ops.factory({ from, to }), str(a.action)), null, 1)
      }
      case 'list_runs': {
        const all = filterRuns(runs, a)
        const shown = all.slice(0, num(a.limit, 10, 1, 500))
        return JSON.stringify({ matching: all.length, shown: shown.length, runs: shown.map(summary) }, null, 1)
      }
      case 'get_run': {
        const r = find()
        const sessions = r.steps.map((s) => s.sessionId).filter((x): x is string => !!x)
        const tokens = sessions.length && this.ops.tokens ? await this.ops.tokens(sessions).catch(() => null) : null
        return JSON.stringify(
          {
            ...summary(r),
            branch: r.branch || null,
            worktree: r.worktree || null,
            worktreeMode: r.worktreeMode ?? null,
            created: iso(r.createdAt),
            steps: r.steps.map((s) => ({
              name: s.name,
              type: s.type,
              status: s.status,
              started: iso(s.startedAt),
              ended: iso(s.endedAt),
              durationSec: secs(s.startedAt, s.endedAt),
              ...(s.command ? { command: s.command } : {}),
              ...(s.sessionId ? { claudeSession: s.sessionId } : {})
            })),
            ...(tokens ? { tokens: tokens.tokens, outputTokens: tokens.output } : {}),
            logTail: r.logTail.slice(-4000)
          },
          null,
          1
        )
      }
      case 'get_run_log': {
        const r = find()
        const text = (await this.ops.log(r.id)) ?? r.logTail
        const max = num(a.maxChars, 40_000, 1000, 200_000)
        const start = a.offset === undefined || a.offset === null ? Math.max(0, text.length - max) : num(a.offset, 0, 0, text.length)
        const end = Math.min(text.length, start + max)
        const head = { runId: r.id, totalChars: text.length, from: start, to: end, ...(start > 0 ? { prevOffset: Math.max(0, start - max) } : {}), ...(end < text.length ? { nextOffset: end } : {}) }
        return `${JSON.stringify(head)}\n---\n${text.slice(start, end)}`
      }
      case 'search_run_logs': {
        const q = str(a.query).toLowerCase()
        if (!q) throw new Error('Give a query.')
        const ctx = num(a.context, 2, 0, 10)
        const picked = filterRuns(runs, a).slice(0, num(a.limit, 20, 1, 100))
        const out: Record<string, unknown>[] = []
        for (const r of picked) {
          const lines = ((await this.ops.log(r.id)) ?? r.logTail).split('\n')
          const hits: string[] = []
          for (let i = 0; i < lines.length && hits.length < 20; i++) {
            if (!lines[i].toLowerCase().includes(q)) continue
            hits.push(lines.slice(Math.max(0, i - ctx), i + ctx + 1).map((l, k) => `${Math.max(0, i - ctx) + k + 1}: ${l.slice(0, 500)}`).join('\n'))
          }
          if (hits.length) out.push({ ...summary(r), matches: hits })
        }
        return JSON.stringify({ searched: picked.length, runsWithMatches: out.length, results: out }, null, 1)
      }
      case 'list_actions': {
        const by = new Map<string, { runs: number; statuses: Record<string, number>; lastRun: number; last7Days: number }>()
        const weekAgo = Date.now() - 7 * DAY
        for (const r of runs) {
          const at = r.startedAt ?? r.createdAt
          const e = by.get(r.stepsName) ?? { runs: 0, statuses: {}, lastRun: 0, last7Days: 0 }
          e.runs++
          e.statuses[r.status] = (e.statuses[r.status] ?? 0) + 1
          e.lastRun = Math.max(e.lastRun, at)
          if (at >= weekAgo) e.last7Days++
          by.set(r.stepsName, e)
        }
        const list = [...by.entries()].sort((x, y) => y[1].lastRun - x[1].lastRun).map(([action, e]) => ({ action, ...e, lastRun: iso(e.lastRun) }))
        return JSON.stringify({ historyRuns: runs.length, actions: list }, null, 1)
      }
      default:
        throw new Error(`Unknown tool: ${name}`)
    }
  }
  private async actionTool(name: string, a: Args): Promise<string> {
    const f = await this.ops.actions()
    const revs = f.revs ?? {}
    const view = (s: StepSet): Record<string, unknown> => ({
      ...s,
      ...(s.skipWhen?.length ? { skipWhenReads: s.skipWhen.map(describeGuard) } : {}),
      rev: revs[actionKey(s.name)] ?? null
    })
    const find = (n: string): StepSet | undefined => f.sets.find((s) => s.name.trim().toLowerCase() === n.trim().toLowerCase())
    if (name === 'get_action_configs')
      return JSON.stringify(
        {
          file: f.path,
          ...(f.error ? { error: f.error } : {}),
          ...(f.problems?.length ? { problems: f.problems } : {}),
          linearStates: this.ops.stateNames(),
          conditionFields: Object.fromEntries(Object.entries(GUARD_FIELDS).map(([k, d]) => [k, d.checks])),
          actions: f.sets.map(view)
        },
        null,
        1
      )
    if (name === 'get_action_config') {
      const s = find(str(a.name))
      if (!s) throw new Error(`No action named "${str(a.name)}". Actions: ${f.sets.map((x) => x.name).join(', ')}.`)
      return JSON.stringify(view(s), null, 1)
    }

    if (f.error) throw new Error(`The actions file couldn't be read (${f.error}), so nothing was saved. Fix it on the Actions page first.`)

    if (name === 'set_action_conditions') {
      const s = find(str(a.name))
      if (!s) throw new Error(`No action named "${str(a.name)}". Actions: ${f.sets.map((x) => x.name).join(', ')}.`)
      if (s.global) throw new Error(`"${s.name}" is a global action: it has no ticket to check.`)
      const bad = guardProblems(a.skipWhen)
      if (bad.length) throw new Error(bad.join(' '))
      const skipWhen = parseGuards(a.skipWhen)
      const nextRevs = { ...revs, ...(str(a.rev) ? { [actionKey(s.name)]: str(a.rev) } : {}) }
      const res = await this.ops.saveActions(
        f.sets.map((x) => (x === s ? { ...x, skipWhen: skipWhen.length ? skipWhen : undefined } : x)),
        nextRevs
      )
      if ('error' in res && res.error && !('sets' in res)) throw new Error(res.error)
      const saved = (res as StepsFile).sets.find((x) => x.name === s.name)
      return JSON.stringify({ saved: `"${s.name}" conditions`, skipWhen: saved?.skipWhen ?? [], reads: (saved?.skipWhen ?? []).map(describeGuard), rev: (res as StepsFile).revs?.[actionKey(s.name)] ?? null }, null, 1)
    }

    // save_action_config
    const action = a.action as StepSet | undefined
    if (!action || typeof action !== 'object' || !str(action.name) || !Array.isArray(action.steps)) throw new Error('Send the whole action, with at least a name and its steps.')
    const badGuards = guardProblems(action.skipWhen)
    if (badGuards.length) throw new Error(badGuards.join(' '))
    const newName = str(action.name)
    const from = str(a.renameFrom)
    const existing = from ? find(from) : find(newName)
    if (from && !existing) throw new Error(`No action named "${from}" to rename.`)
    if (from && from.toLowerCase() !== newName.toLowerCase() && find(newName)) throw new Error(`There's already an action named "${newName}".`)
    const nextRevs = { ...revs }
    if (existing && str(a.rev)) nextRevs[actionKey(existing.name)] = str(a.rev)
    const sets = existing ? f.sets.map((s) => (s === existing ? { ...action, name: newName } : s)) : [...f.sets, { ...action, name: newName }]
    const res = await this.ops.saveActions(sets, nextRevs)
    if ('error' in res && res.error && !('sets' in res)) throw new Error(res.error)
    const saved = (res as StepsFile).sets.find((s) => s.name.trim().toLowerCase() === newName.toLowerCase())
    const savedRevs = (res as StepsFile).revs ?? {}
    return JSON.stringify(
      {
        saved: existing ? (from ? `renamed "${existing.name}" to "${newName}"` : `updated "${newName}"`) : `created "${newName}"`,
        action: saved ? { ...saved, rev: savedRevs[actionKey(saved.name)] ?? null } : null,
        ...((res as StepsFile).problems?.length ? { problems: (res as StepsFile).problems } : {})
      },
      null,
      1
    )
  }
}
