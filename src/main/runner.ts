import { app } from 'electron'
import { spawn, ChildProcess } from 'child_process'
import type { Writable } from 'stream'
import { appendFileSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync, existsSync } from 'fs'
import { isAbsolute, join, normalize } from 'path'
import { homedir, hostname } from 'os'
import { CLAUDE_RUN_FLAGS, DEFAULT_WORKTREE_PATH, FINISH_RUN_EXIT_CODE, globalRunKey, isActiveRun, resumableStep, setLabel } from '../shared/types'
import type { LinearIssue, Run, RunStep, RunUsage, StepDef, StepSet, WorktreeMode } from '../shared/types'
import { ClaudeStreamFormatter, needsYou, parseClaudeCommand } from './claudeStream'
import { planAfterRun, planOutcome, type FailurePlan, type PrAtEnd } from './failure'
import { noteStreamOutput } from './limits'
import { prepareBaseCheckout } from './git'

const TAIL_CHARS = 20000
const AUTO_RERUN_HOURS = 12
const RECOVER_SESSIONS = 60 // recent runs checked on start for a Claude session to continue
const HISTORY_MAX = 200 // runs kept in runs.json when no history limit is given (tests)
const DAY_MS = 86_400_000
const TAIL_RUNS = 200 // newest runs whose log tail is saved in runs.json

// A script step can hand context to later Claude steps in the same run by writing this file in
// $RUN_DIR; it's added to the end of each later Claude step's prompt, up to RUN_CONTEXT_MAX bytes.
export const RUN_CONTEXT_FILE = 'agent-context.md'
export const RUN_CONTEXT_MAX = 40 * 1024
const BROKEN_END = new RegExp(String.fromCharCode(0xfffd) + '+$') // U+FFFD left where a cut split a character

// The prompt with $RUN_DIR/agent-context.md added under its own heading, when the file exists.
// note: one line for the run's log, or null when there was nothing to add.
export function withRunContext(prompt: string, runDir: string): { prompt: string; note: string | null } {
  const file = join(runDir, RUN_CONTEXT_FILE)
  let buf: Buffer
  try {
    if (!statSync(file).isFile()) return { prompt, note: null }
    buf = readFileSync(file)
  } catch {
    return { prompt, note: null }
  }
  const kb = (n: number): string => `${(n / 1024).toFixed(1)} KB`
  const cut = buf.length > RUN_CONTEXT_MAX
  // Cutting by bytes can split a character; drop the broken end.
  let text = (cut ? buf.subarray(0, RUN_CONTEXT_MAX) : buf).toString('utf8')
  if (cut) text = text.replace(BROKEN_END, '') + `\n\n[Cut at ${kb(RUN_CONTEXT_MAX)}: ${RUN_CONTEXT_FILE} is ${kb(buf.length)}.]`
  return {
    prompt: `${prompt}\n\n## Context from earlier steps\n\n${text}`,
    note: `Added ${RUN_CONTEXT_FILE} to the prompt (${kb(buf.length)}${cut ? `, cut to ${kb(RUN_CONTEXT_MAX)}` : ''}).`
  }
}

export interface RunnerDeps {
  getRepoPath(): string
  getBaseBranch(): string
  getWorktreeMode(): WorktreeMode
  getWorktreePath(): string
  getMaxConcurrent(): number
  keepRunFiles(): boolean // false: delete the files of runs that drop out of the history
  // Runs kept in the history: those started in the last `days`, at most `max`. Missing: the last 200.
  historyLimit?(): { days: number; max: number }
  moveIssue(issueId: string, stateName: string): Promise<void>
  onRuns(runs: Run[]): void
  onOutput(runId: string, chunk: string): void
  onWaiting(run: Run): void // a Claude step needs the person
  applyFailurePlan(issueId: string, plan: FailurePlan): Promise<{ removedLabel: boolean }>
  // A run may have changed tickets in Linear: ticket names the one (id or identifier), null means reload
  // the whole board, undefined means the run's own ticket (or the whole board for a global run).
  onTicketsChanged?(run: Run, ticket?: string | null): void
  getSet(name: string): StepSet | undefined // the action a run came from, by name (for continuing a run)
  cleanupWorktrees(run: Run, log: (text: string) => void): Promise<boolean> // the built-in "Clean up worktrees" step
  prAtEnd?(run: Run): Promise<PrAtEnd> // the run's pull request when it passed, for outcomes
}

// Exit codes that mean the command never ran: Night Shift couldn't start it (-1), or the shell
// couldn't find it (127 in sh, 9009 in cmd).
export function couldNotRun(code: number): boolean {
  return code === -1 || code === 127 || code === 9009
}

interface Active {
  run: Run
  def: StepSet
  child?: ChildProcess
  stdin?: Writable // open while a Claude step runs as a session
  stopRequested?: boolean
  reply?: { rs: RunStep; src: RunStep; msg: string } // a reply to an ended run, waiting for a free slot
  // A run that was waiting for you and is ready to carry on, queued for a free slot (it gave its
  // slot up while it waited). Called when one frees up.
  resume?: () => void
  pending?: { msgs: string[]; finish: boolean } // your replies (and finish) held until then
  notFound?: boolean // the last command's shell said it couldn't find the command
}

// What cmd, PowerShell and sh print when the command doesn't exist (cmd then exits 1, not 9009).
const NOT_FOUND = /is not recognized as (an internal or external command|the name of a cmdlet)|command not found|: not found/i

// One message into a Claude session (stream-json input).
function userMessage(text: string): string {
  return JSON.stringify({ type: 'user', message: { role: 'user', content: text } }) + '\n'
}

export class Runner {
  private runs: Run[] = []
  private active = new Map<string, Active>()
  private queue: Active[] = []
  private dir = join(app.getPath('userData'), 'runs')

  constructor(private deps: RunnerDeps) {
    mkdirSync(join(this.dir, 'logs'), { recursive: true })
    this.runs = this.loadHistory()
    if (this.trimHistory()) this.saveHistory()
    this.pruneRunFiles()
  }

  // A run's own folder, $RUN_DIR: for steps to share files within the run.
  runDir(run: Run): string {
    return join(this.dir, run.id)
  }

  // The "Keep run files" setting changed: with it off, clear out what's no longer in the history.
  // Keep run files or the history's length changed.
  runFilesSettingChanged(): void {
    this.trimHistory()
    this.pruneRunFiles()
    this.saveHistory()
    this.deps.onRuns(this.runs)
  }

  // Whether a run stays in the history; a run still going always does.
  private keeper(): (r: Run, i: number) => boolean {
    const { days, max } = this.deps.historyLimit?.() ?? { days: Infinity, max: HISTORY_MAX }
    const since = Date.now() - days * DAY_MS
    return (r, i) => this.active.has(r.id) || isActiveRun(r.status) || (i < max && (r.createdAt ?? 0) >= since)
  }

  // Drops runs past the history limit from the list (their files go only with Keep run files off).
  private trimHistory(): boolean {
    const keep = this.keeper()
    if (this.runs.every(keep)) return false
    this.runs = this.runs.filter(keep)
    return true
  }

  list(): Run[] {
    return this.runs
  }

  // Stores measured usage on finished runs (see factory report) and saves the history.
  setUsage(usage: Map<string, RunUsage>): void {
    if (!usage.size) return
    for (const r of this.runs) {
      const u = usage.get(r.id)
      if (u) r.usage = u
    }
    this.saveHistory()
  }

  get(runId: string): Run | undefined {
    return this.runs.find((r) => r.id === runId)
  }

  isBusy(issueId: string): boolean {
    return this.runs.some((r) => r.issueId === issueId && isActiveRun(r.status))
  }

  // Sends a message to the Claude step that's running. Claude reads it when its current turn ends.
  reply(runId: string, text: string): { ok: true } | { error: string } {
    const a = this.active.get(runId)
    const msg = text.trim()
    if (!msg) return { error: 'Type a message first.' }
    if (!a?.stdin || a.stdin.destroyed) return { error: "This step isn't taking messages. Only Claude steps can, while they run." }
    this.log(a.run, `\n▶ You: ${msg.split('\n').join('\n  ')}\n`)
    if (a.run.status === 'waiting' || a.pending) this.carryOn(a, { msg })
    else a.stdin.write(userMessage(msg))
    return { ok: true }
  }

  // Ends the Claude session so the run moves on to its next step.
  finishStep(runId: string): { ok: true } | { error: string } {
    const a = this.active.get(runId)
    if (!a?.stdin || a.stdin.destroyed) return { error: "This step isn't a running Claude step." }
    this.log(a.run, '\nYou finished this step.\n')
    if (a.run.status === 'waiting' || a.pending) this.carryOn(a, { finish: true })
    else a.stdin.end()
    return { ok: true }
  }

  // A reply to a run that has ended: resume its last Claude session with the message, as a new
  // "Reply" step on the same run, so the log and history carry on in one place.
  continueRun(runId: string, text: string): { ok: true } | { error: string } {
    const run = this.get(runId)
    const msg = text.trim()
    if (!run) return { error: 'That run is no longer in the history.' }
    if (!msg) return { error: 'Type a message first.' }
    if (this.active.has(runId)) return this.reply(runId, msg)
    if (isActiveRun(run.status)) return { error: 'This run is still queued.' }
    if (this.isBusy(run.issueId)) return { error: `${run.identifier} already has a run going. Reply once it ends.` }
    const from = resumableStep(run)
    if (from < 0) return { error: 'This run has no Claude session to pick up again.' }
    const src = run.steps[from]
    // No fallback: if the session or its folder is gone, say so plainly (here and on a remote).
    const gone = !src.sessionId || !claudeSessionExists(src.sessionId)
      ? "This run's Claude session no longer exists"
      : src.cwd && !existsSync(src.cwd)
        ? `This run's folder (${src.cwd}) no longer exists`
        : null
    if (gone) {
      const msg = `${gone} on ${hostname()}, so it can't be continued. Start the action again instead.`
      this.log(run, `
✗ Couldn't continue: ${msg}
`)
      return { error: msg }
    }
    // A chat has no action behind it (an action that happens to be named "Chat" isn't it).
    const def = (run.chat ? undefined : this.deps.getSet(run.stepsName)) ?? { name: run.stepsName, states: [], steps: [] }
    const rs: RunStep = { name: 'Reply', type: 'claude', status: 'pending', sessionId: src.sessionId, cwd: src.cwd }
    run.steps.push(rs)
    run.currentStep = run.steps.length - 1
    run.endedAt = undefined
    run.waiting = null
    const a: Active = { run, def, reply: { rs, src, msg } }
    // A reply starts a Claude session like any run, so it counts toward the limit: with every slot
    // taken it waits in the queue (behind runs already waiting) and starts when one ends.
    const max = this.deps.getMaxConcurrent()
    if (this.busy() >= max || this.queue.length) {
      run.status = 'queued'
      this.queue.push(a)
      this.log(run, `\n▸ Reply queued: ${this.busy()} of ${max} runs are going. It starts when one ends.\n▶ You: ${msg.split('\n').join('\n  ')}\n`)
      this.changed()
      this.pump()
      return { ok: true }
    }
    this.launchReply(a)
    return { ok: true }
  }

  private launchReply(a: Active): void {
    const { run, reply } = a
    if (!reply) return
    reply.rs.status = 'running'
    reply.rs.startedAt = Date.now()
    run.status = 'running'
    this.active.set(run.id, a)
    this.changed()
    void this.continueSession(a, reply.rs, reply.src, reply.msg).finally(() => {
      this.active.delete(run.id)
      this.changed()
      this.pump()
    })
  }

  private async continueSession(a: Active, rs: RunStep, src: RunStep, msg: string): Promise<void> {
    const { run } = a
    rs.command = `claude -p --resume ${src.sessionId} (your reply)`
    this.log(run, `\n▸ Reply: picking up the Claude session from "${src.name}"\n▶ You: ${msg.split('\n').join('\n  ')}\n  (in ${src.cwd})\n`)
    let ok = false
    try {
      ok = (await this.shell(a, src.command ?? '', src.cwd!, true, { sessionId: src.sessionId!, prompt: msg })) === 0
    } catch (err) {
      this.log(run, `Error: ${(err as Error).message}\n`)
    }
    rs.endedAt = Date.now()
    if (a.stopRequested) {
      rs.status = 'failed'
      run.status = 'stopped'
      this.log(run, '\nStopped by you.\n')
    } else {
      rs.status = ok ? 'done' : 'failed'
      run.status = ok ? 'done' : 'failed'
    }
    run.endedAt = Date.now()
    this.log(run, `\nRun ${run.status}.\n`)
    await this.applyAfterRun(run, a.def)
  }

  private resume(a: Active, _why: string): void {
    a.run.status = 'running'
    a.run.waiting = null
    const rs = a.run.steps[a.run.currentStep]
    if (rs?.status === 'waiting') rs.status = 'running'
    this.changed()
  }

  // Runs actually working. A run waiting for you doesn't count: it gives its slot up until you answer.
  private busy(): number {
    let n = 0
    for (const a of this.active.values()) if (a.run.status === 'running') n++
    return n
  }

  private hasRoom(): boolean {
    return this.busy() < this.deps.getMaxConcurrent() && !this.queue.length
  }

  // You answered (or finished) a run that was waiting: carry on now if there's a free slot, otherwise
  // queue it. Claude only gets the message once it has a slot, so it can't start working early.
  private carryOn(a: Active, what: { msg?: string; finish?: boolean }): void {
    const p = (a.pending ??= { msgs: [], finish: false })
    if (what.msg) p.msgs.push(what.msg)
    if (what.finish) p.finish = true
    if (a.resume) return // already queued; the new message goes along with it
    this.whenRoom(a, () => {
      const held = a.pending
      a.pending = undefined
      if (held && a.stdin && !a.stdin.destroyed) {
        for (const m of held.msgs) a.stdin.write(userMessage(m))
        if (held.finish) a.stdin.end()
      }
      this.resume(a, 'Sent')
    })
  }

  // Calls go now if a slot is free, otherwise marks the run queued and calls it when one frees up.
  private whenRoom(a: Active, go: () => void): void {
    if (this.hasRoom()) return go()
    const max = this.deps.getMaxConcurrent()
    a.resume = go
    a.run.status = 'queued'
    a.run.waiting = null
    this.queue.push(a)
    this.log(a.run, `\n▸ Queued: ${this.busy()} of ${max} runs are going. It carries on when one ends.\n`)
    this.changed()
  }

  // True when auto steps already ran for this ticket recently, so polling doesn't loop on it.
  ranRecently(issueId: string, stepsName: string): boolean {
    const cutoff = Date.now() - AUTO_RERUN_HOURS * 3600_000
    return this.runs.some((r) => r.issueId === issueId && r.stepsName === stepsName && r.createdAt > cutoff)
  }

  // where: the ticket's project's folder and base branch; missing = the Settings defaults.
  start(issue: LinearIssue, def: StepSet, by?: { id: string; name: string }, where?: { repo: string; base: string }): Run {
    const repo = where?.repo || this.deps.getRepoPath()
    const base = where?.base || this.deps.getBaseBranch()
    const id = issue.identifier.toLowerCase()
    const runId = `${id}-${Date.now().toString(36)}`
    const branch = issue.branchName || `chore/${id}`
    const mode = def.worktree?.mode ?? this.deps.getWorktreeMode()
    const template = def.worktree?.path ?? this.deps.getWorktreePath()
    const run: Run = {
      id: runId,
      issueId: issue.id,
      repo,
      base,
      identifier: issue.identifier,
      title: issue.title,
      stepsName: def.name,
      ...(by ? { startedBy: by.name, automationId: by.id } : {}),
      runner: 'local',
      status: 'queued',
      branch,
      worktreeMode: mode,
      worktree: mode === 'agent' ? '' : resolveWorktreePath(template, { repo, id, ticket: issue.identifier, branch }),
      steps: def.steps.map((s) => ({ name: s.name, type: s.type, status: 'pending' as const })),
      currentStep: -1,
      createdAt: Date.now(),
      logFile: join(this.dir, 'logs', `${runId}.log`),
      logTail: ''
    }
    this.runs.unshift(run)
    this.queue.push({ run, def })
    this.changed()
    this.pump()
    return run
  }

  // A global action: no ticket. Night Shift checks out the base branch in the action's own folder
  // (a fresh detached worktree each run), and every step runs there.
  startGlobal(def: StepSet, by?: { id: string; name: string }): Run {
    const repo = this.deps.getRepoPath()
    const base = this.deps.getBaseBranch()
    const slug = `global-${def.name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '') || 'action'}`
    const runId = `${slug}-${Date.now().toString(36)}`
    const run: Run = {
      id: runId,
      issueId: globalRunKey(def.name),
      global: true,
      identifier: setLabel(def),
      title: `Global action, from ${base}`,
      stepsName: def.name,
      ...(by ? { startedBy: by.name, automationId: by.id } : {}),
      runner: 'local',
      status: 'queued',
      branch: base,
      worktreeMode: 'nightshift',
      worktree: resolveWorktreePath(this.deps.getWorktreePath(), { repo, id: slug, ticket: slug, branch: slug }),
      steps: [
        { name: `Check out ${base}`, type: 'script', status: 'pending' },
        ...def.steps.map((s) => ({ name: s.name, type: s.type, status: 'pending' as const }))
      ],
      currentStep: -1,
      createdAt: Date.now(),
      logFile: join(this.dir, 'logs', `${runId}.log`),
      logTail: ''
    }
    this.runs.unshift(run)
    this.queue.push({ run, def })
    this.changed()
    this.pump()
    return run
  }

  // A chat from the Chat page: one Claude session about a project, working in the project's repo folder itself
  // (no checkout, so it sees local config too). It waits for you after each answer, like any Claude
  // step; replying after it ends picks the session back up.
  startChat(o: { projectId: string | null; label: string; repo: string; base: string; prompt: string; command: string }): Run {
    const runId = `chat-${Date.now().toString(36)}`
    const first = o.prompt.split('\n').find((l) => l.trim())?.trim() ?? 'Chat'
    const def: StepSet = { name: 'Chat', states: [], steps: [{ name: 'Claude', type: 'claude', run: o.command, cwd: 'repo', onFail: 'stop' }] }
    const run: Run = {
      id: runId,
      issueId: `chat:${runId}`,
      global: true,
      chat: true,
      projectId: o.projectId,
      prompt: o.prompt,
      repo: o.repo,
      base: o.base,
      identifier: o.label,
      title: first.length > 90 ? `${first.slice(0, 89)}…` : first,
      stepsName: 'Chat',
      runner: 'local',
      status: 'queued',
      branch: o.base,
      worktreeMode: 'nightshift',
      worktree: o.repo,
      steps: [{ name: 'Claude', type: 'claude', status: 'pending' }],
      currentStep: -1,
      createdAt: Date.now(),
      logFile: join(this.dir, 'logs', `${runId}.log`),
      logTail: ''
    }
    this.runs.unshift(run)
    this.queue.push({ run, def })
    this.changed()
    this.pump()
    return run
  }

  stop(runId: string): void {
    const queued = this.queue.findIndex((a) => a.run.id === runId)
    if (queued >= 0 && this.queue[queued].resume) {
      // Its process is still open (it was waiting for you): drop it from the queue, then stop it below.
      const [q] = this.queue.splice(queued, 1)
      q.resume = undefined
      q.pending = undefined
    } else if (queued >= 0) {
      const [a] = this.queue.splice(queued, 1)
      if (a.reply) {
        a.reply.rs.status = 'skipped'
        this.log(a.run, '\nQueued reply cancelled by you.\n')
      }
      a.run.status = 'stopped'
      a.run.endedAt = Date.now()
      this.changed()
      return
    }
    const a = this.active.get(runId)
    if (!a) return
    a.stopRequested = true
    a.stdin?.end()
    if (a.child?.pid) killTree(a.child.pid)
  }

  // The run limit changed: start queued runs if there's room now. Lowering it never stops a run;
  // the ones over the new limit carry on, and nothing new starts until the count drops below it.
  limitChanged(): void {
    this.pump()
  }

  private pump(): void {
    while (this.busy() < this.deps.getMaxConcurrent() && this.queue.length) {
      const a = this.queue.shift()!
      if (a.resume) {
        const go = a.resume
        a.resume = undefined
        go()
        continue
      }
      if (a.reply) {
        this.launchReply(a)
        continue
      }
      this.active.set(a.run.id, a)
      void this.execute(a).finally(() => {
        this.active.delete(a.run.id)
        this.changed()
        this.pump()
      })
    }
  }

  private async execute(a: Active): Promise<void> {
    const { run, def } = a
    run.status = 'running'
    run.startedAt = Date.now()
    try {
      mkdirSync(this.runDir(run), { recursive: true })
    } catch (err) {
      this.log(run, `Couldn't create the run folder ${this.runDir(run)}: ${(err as Error).message}\n`)
    }
    const agentWorktree = run.worktreeMode === 'agent'
    let worktreeReady = !agentWorktree && existsSync(run.worktree)
    // Global actions start with a fresh checkout of the base branch (run.steps[0]).
    const offset = run.global && !run.chat ? 1 : 0
    if (run.chat) {
      this.log(run, `Night Shift: Chat about ${run.identifier}\nWorktree: ${run.repo} (the repo folder itself)\n`)
      this.log(run, `\n▶ You: ${(run.prompt ?? '').split('\n').join('\n  ')}\n`)
    } else if (run.global) {
      this.log(run, `Night Shift: ${run.stepsName} (global action, from ${run.branch})\n`)
      const rs = run.steps[0]
      run.currentStep = 0
      if (def.steps.length && def.steps.every((s) => s.type === 'cleanup')) {
        // Cleaning up worktrees works on the repo itself: no checkout needed.
        rs.status = 'skipped'
        this.log(run, `\n▸ ${rs.name}: skipped (not needed to clean up worktrees)\n`)
      } else {
      rs.status = 'running'
      rs.startedAt = Date.now()
      rs.command = `git worktree add --detach ${run.worktree} origin/${run.branch}`
      this.changed()
      this.log(run, `\n▸ ${rs.name}\n`)
      try {
        this.log(run, (await prepareBaseCheckout(this.repoOf(run), run.branch, run.worktree)) + '\n')
        rs.status = 'done'
        worktreeReady = true
      } catch (err) {
        this.log(run, `Couldn't check out ${run.branch}: ${(err as Error).message}\n`)
        rs.status = 'failed'
        run.steps.slice(1).forEach((s) => (s.status = 'skipped'))
        run.status = a.stopRequested ? 'stopped' : 'failed'
      }
      rs.endedAt = Date.now()
      }
      this.changed()
    } else {
      this.log(run, `Night Shift: ${run.stepsName} for ${run.identifier} (${run.title})\n`)
      this.log(run, agentWorktree ? 'Worktree: the agent sets it up\n' : `Worktree: ${run.worktree}\n`)
    }

    const wt = { ready: worktreeReady, agent: agentWorktree }
    let ri = offset // the next run step
    for (const step of def.steps) {
      if (run.status !== 'running') break
      const rs = run.steps[ri]
      run.currentStep = ri++
      const res = await this.runOne(a, step, rs, wt)
      if (res === 'skipped') continue
      if (!this.settle(a, step, rs, res)) break
      if (step.type !== 'decision' || rs.verdict === undefined) continue

      // The branch it took: its steps go into the run right after the decision.
      const side = rs.verdict ? 'true' : 'false'
      const branch = rs.verdict ? step.ifTrue : step.ifFalse
      const steps = branch?.steps ?? []
      run.steps.splice(ri, 0, ...steps.map((b) => ({ name: b.name, type: b.type, status: 'pending' as const, branch: side as 'true' | 'false' })))
      this.changed()
      let goOn = true
      for (const b of steps) {
        const brs = run.steps[ri]
        run.currentStep = ri++
        const r = await this.runOne(a, b, brs, wt)
        if (r === 'skipped') continue
        if (!this.settle(a, b, brs, r)) {
          goOn = false
          break
        }
      }
      if (!goOn) break
      if (branch?.then === 'end') {
        const endAs = branch.endAs ?? 'failed'
        const rest = run.steps.slice(ri)
        rest.forEach((x) => (x.status = 'skipped'))
        run.status = endAs === 'done' ? 'done' : 'failed'
        this.log(run, `\n▸ ${step.name}: the ${side} branch ends the run as ${endAs}${rest.length ? `; skipped ${rest.map((x) => x.name).join(', ')}` : ''}.\n`)
        break
      }
    }

    if (run.status === 'running') run.status = 'done'
    run.endedAt = Date.now()
    this.log(run, `\nRun ${run.status}.\n`)
    await this.applyAfterRun(run, def)
  }

  // Runs one step. A decision's verdict is left on its run step.
  private async runOne(a: Active, step: StepDef, rs: RunStep, wt: { ready: boolean; agent: boolean }): Promise<'skipped' | { ok: boolean; finish: boolean }> {
    const { run } = a
    const skip = this.skipReason(step, run)
    if (skip) {
      rs.status = 'skipped'
      this.log(run, `\n▸ ${step.name}: skipped (${skip})\n`)
      this.changed()
      return 'skipped'
    }
    rs.status = 'running'
    rs.startedAt = Date.now()
    this.changed()

    let ok = false
    let finish = false // the script asked to end the run here, as done
    try {
      if (step.type === 'linear' && run.global) {
        this.log(run, `\n▸ ${step.name}: a global action has no ticket to move\n`)
      } else if (step.type === 'cleanup') {
        this.log(run, `\n▸ ${step.name}: remove worktrees of tickets that are done or canceled\n`)
        ok = await this.deps.cleanupWorktrees(run, (text) => this.log(run, text))
      } else if (step.type === 'linear') {
        this.log(run, `\n▸ ${step.name}: move ${run.identifier} to "${step.moveTo}"\n`)
        await this.deps.moveIssue(run.issueId, step.moveTo ?? '')
        ok = true
      } else {
        const cmd = this.expand(step.run ?? '', run)
        rs.command = cmd
        const cwd = this.cwdFor(step, run, wt.ready)
        if (step.type === 'claude') rs.cwd = cwd
        this.log(run, `\n▸ ${step.name}${step.type === 'decision' ? ' (decision)' : ''}\n$ ${cmd}\n  (in ${cwd})\n`)
        const code = await this.shell(a, cmd, cwd, step.type === 'claude')
        ok = code === 0
        if (step.type === 'script' && code === FINISH_RUN_EXIT_CODE) finish = true
        if (step.type === 'decision' && !a.stopRequested) {
          const broken = couldNotRun(code) || (code !== 0 && Boolean(a.notFound))
          if (broken && step.onError === 'fail') {
            this.log(run, `\n▸ ${step.name}: the command couldn't run (exit ${code}).\n`)
            ok = false
          } else {
            rs.verdict = code === 0
            const branch = rs.verdict ? step.ifTrue : step.ifFalse
            const n = branch?.steps.length ?? 0
            const then = branch?.then === 'end' ? `end the run as ${branch.endAs ?? 'failed'}` : 'continue'
            this.log(run, `\n▸ ${step.name}: ${rs.verdict} (exit ${code}${broken ? ", the command couldn't run" : ''}) → ${n ? `${n} step${n === 1 ? '' : 's'}, then ` : ''}${then}\n`)
            ok = true
          }
        }
      }
    } catch (err) {
      this.log(run, `Error: ${(err as Error).message}\n`)
    }
    if (!wt.ready && !wt.agent && existsSync(run.worktree)) wt.ready = true
    rs.endedAt = Date.now()
    return { ok, finish }
  }

  // After a step: true to go on with the next one. Marks the rest skipped when the run ends here.
  private settle(a: Active, step: StepDef, rs: RunStep, res: { ok: boolean; finish: boolean }): boolean {
    const { run } = a
    const skipRest = (): RunStep[] => {
      const rest = run.steps.slice(run.steps.indexOf(rs) + 1)
      rest.forEach((x) => (x.status = 'skipped'))
      return rest
    }
    if (a.stopRequested) {
      rs.status = 'failed'
      skipRest()
      run.status = 'stopped'
      this.log(run, '\nStopped by you.\n')
      return false
    }
    if (res.finish) {
      rs.status = 'done'
      const rest = skipRest()
      this.log(run, `\n▸ ${step.name} finished the run (exit ${FINISH_RUN_EXIT_CODE})${rest.length ? `: skipped ${rest.map((x) => x.name).join(', ')}` : ''}.\n`)
      return false
    }
    rs.status = res.ok ? 'done' : 'failed'
    if (!res.ok && (step.type === 'decision' || step.onFail !== 'continue')) {
      skipRest()
      run.status = 'failed'
      this.log(run, `\nStep failed: ${step.name}. Run stopped.\n`)
      return false
    }
    this.changed()
    return true
  }

  // Failed: label the ticket, comment and send it back, as the set's onFailure says. Done: clear the
  // label, then apply the first outcome that matches.
  private async applyAfterRun(run: Run, def: StepSet): Promise<void> {
    if (run.global) return // no ticket to label or move
    const plans: FailurePlan[] = []
    const failure = planAfterRun(run, def, this.runs)
    if (failure) plans.push(failure)
    if (run.status === 'done' && def.outcomes?.length) {
      let pr: PrAtEnd = null
      if (def.outcomes.some((o) => (o.pr ?? 'any') !== 'any')) {
        try {
          pr = (await this.deps.prAtEnd?.(run)) ?? null
        } catch (err) {
          this.log(run, `Couldn't check the pull request: ${(err as Error).message}\n`)
        }
      }
      const out = planOutcome(run, def, pr)
      if (out) plans.push(out)
    }
    for (const plan of plans) {
      if (plan.outcome) run.outcome = plan.outcome
      if (plan.warning) {
        run.warning = plan.warning
        this.log(run, `⚠ ${plan.warning}\n`)
      }
      if (!plan.addLabel && !plan.removeLabel && !plan.moveTo && !plan.comment) {
        if (plan.note) this.log(run, `${plan.note}\n`)
        continue
      }
      try {
        const done = await this.deps.applyFailurePlan(run.issueId, plan)
        if (plan.note) this.log(run, `${plan.note}\n`)
        else if (done.removedLabel) this.log(run, `Removed "${plan.removeLabel}" from ${run.identifier} in Linear.\n`)
      } catch (err) {
        this.log(run, `Could not update ${run.identifier} in Linear after the run: ${(err as Error).message}\n`)
      }
    }
    if (run.warning || run.outcome) this.changed()
  }

  // In agent mode Night Shift has no worktree, so steps that need one are left out.
  private skipReason(step: StepDef, run: Run): string | null {
    const mode = run.worktreeMode ?? 'nightshift'
    if (step.only && step.only !== mode) {
      return step.only === 'agent' ? 'only when the agent sets up the worktree' : 'only when Night Shift creates the worktree'
    }
    if (mode === 'agent' && (step.cwd === 'worktree' || /\$WORKTREE\b/.test(step.run ?? ''))) {
      return 'the agent sets up the worktree'
    }
    return null
  }

  private cwdFor(step: StepDef, run: Run, worktreeReady: boolean): string {
    if (step.cwd === 'repo' || run.worktreeMode === 'agent') return this.repoOf(run)
    if (step.cwd === 'worktree') return run.worktree
    return worktreeReady ? run.worktree : this.repoOf(run)
  }

  // A run keeps the folder and base branch it started with; older runs have neither, so use Settings'.
  private repoOf(run: Run): string {
    return run.repo || this.deps.getRepoPath()
  }

  private vars(run: Run): Record<string, string> {
    return {
      TICKET: run.global ? '' : run.identifier,
      ID: run.global ? run.id.replace(/-[0-9a-z]+$/, '') : run.identifier.toLowerCase(),
      BRANCH: run.branch,
      BASE: run.base || this.deps.getBaseBranch(),
      WORKTREE: run.worktree,
      WORKTREE_MODE: run.worktreeMode ?? 'nightshift',
      REPO: this.repoOf(run),
      RUN_DIR: this.runDir(run)
    }
  }

  // $VARS are filled in here (not by the shell) so the same steps work in cmd, PowerShell and bash.
  private expand(cmd: string, run: Run): string {
    const v = this.vars(run)
    return cmd.replace(/\$(TICKET|ID|BRANCH|BASE|WORKTREE_MODE|WORKTREE|REPO|RUN_DIR)\b/g, (_, k: string) => v[k])
  }

  private shell(a: Active, cmd: string, cwd: string, claude = false, resume?: { sessionId: string; prompt: string }): Promise<number> {
    return new Promise((resolve) => {
      const env: NodeJS.ProcessEnv = { ...process.env }
      for (const [k, val] of Object.entries(this.vars(a.run))) env[`NS_${k}`] = val
      env.NS_FINISH_CODE = String(FINISH_RUN_EXIT_CODE) // `exit $NS_FINISH_CODE` ends the run as done
      // `claude -p` stops background agents 10 minutes after the main turn ends. A /build that hands
      // work to a background agent would be cut off mid-way, so wait for them (Stop still works).
      if (claude && env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS === undefined) env.CLAUDE_CODE_PRINT_BG_WAIT_CEILING_MS = '0'
      let bgStopped = false
      const watchCutOff = (text: string): void => {
        if (claude && /Background tasks still running .* stopping them/.test(text)) bgStopped = true
      }
      // A `claude -p "<prompt>"` step runs as a session: the prompt goes in over stdin and stdin
      // stays open, so the person can reply. Everything else gets no stdin (it runs unattended).
      // A reply to a finished run resumes its session with the original step's flags.
      const session = resume
        ? { prompt: resume.prompt, flags: (parseClaudeCommand(cmd) ?? parseClaudeCommand(`claude -p "x" ${CLAUDE_RUN_FLAGS}`))!.flags }
        : claude
          ? parseClaudeCommand(cmd)
          : null
      const resumeFlag = resume ? ` --resume ${resume.sessionId}` : ''
      const command = session
        ? `claude -p${resumeFlag} --input-format stream-json --output-format stream-json --verbose ${session.flags}`.trim()
        : cmd
      const child = spawn(command, { cwd, env, shell: true, windowsHide: true, stdio: [session ? 'pipe' : 'ignore', 'pipe', 'pipe'] })
      a.child = child
      if (session && child.stdin) {
        a.stdin = child.stdin
        child.stdin.on('error', () => {
          /* the process went away; close handles the rest */
        })
        // A step starting (not a reply to an ended run) also gets what earlier steps left in $RUN_DIR.
        let prompt = session.prompt
        if (!resume) {
          const ctx = withRunContext(prompt, this.runDir(a.run))
          prompt = ctx.prompt
          if (ctx.note) this.log(a.run, `  ${ctx.note}\n`)
        }
        child.stdin.write(userMessage(prompt))
        a.run.interactive = true
        this.changed()
      }
      // When Claude ends a turn: wait for the person if it needs them, otherwise end the session.
      const onResult = (ev: Record<string, any>): void => {
        if (!session || !a.stdin || a.stdin.destroyed || a.stopRequested) return
        const reason = needsYou(ev, fmt ? new Set([...fmt.hookBlocked, ...fmt.autoRefused]) : undefined)
        if (!reason) {
          a.stdin.end()
          return
        }
        a.run.status = 'waiting'
        a.run.waiting = { reason, since: Date.now() }
        const rs = a.run.steps[a.run.currentStep]
        if (rs) rs.status = 'waiting'
        this.log(a.run, `\n⏸ Needs you: ${reason}\n  Reply below, or finish the step to carry on.\n`)
        this.changed()
        this.deps.onWaiting(a.run)
        this.pump() // its slot is free while it waits
      }
      // Claude steps: turn stream-json events into readable lines, and keep the raw events too.
      const fmt = claude ? new ClaudeStreamFormatter(cwd, undefined, (t) => this.deps.onTicketsChanged?.(a.run, t)) : null
      const rawFile = a.run.logFile.replace(/\.log$/, '.events.jsonl')
      child.stdout?.on('data', (d: Buffer) => {
        const text = d.toString()
        watchCutOff(text)
        if (claude) noteStreamOutput(text) // plan limit percentages ride along in the stream
        // Keep the Claude session id so the run can be continued after it ends.
        const rs = a.run.steps[a.run.currentStep]
        if (claude && rs && !rs.sessionId) {
          const sid = /"session_id"\s*:\s*"([0-9a-f-]{36})"/.exec(text)?.[1]
          if (sid) rs.sessionId = sid
        }
        if (!fmt) return this.log(a.run, text)
        try {
          appendFileSync(rawFile, text)
        } catch {
          /* best effort */
        }
        const out = fmt.feed(text)
        if (out) this.log(a.run, out)
        // Act on turn ends only after their summary is in the log, so "Needs you" reads last.
        for (const ev of fmt.drainResults()) onResult(ev)
      })
      a.notFound = false
      child.stderr?.on('data', (d: Buffer) => {
        const text = d.toString()
        if (NOT_FOUND.test(text)) a.notFound = true
        watchCutOff(text)
        this.log(a.run, text)
      })
      child.on('error', (err) => {
        this.log(a.run, `Could not start: ${err.message}\n`)
        resolve(-1)
      })
      child.on('close', (code) => {
        const rest = fmt?.flush()
        if (rest) this.log(a.run, rest)
        // Whatever the step was, it may have moved the ticket (a script, or Linear calls not seen above).
        this.deps.onTicketsChanged?.(a.run)
        a.child = undefined
        a.stdin = undefined
        // Ended while waiting for you (or queued after you answered): it holds no slot, so it waits
        // for one before going on to the next step.
        const slotless = a.run.status === 'waiting' || a.run.status === 'queued'
        if (a.resume) {
          const i = this.queue.indexOf(a)
          if (i >= 0) this.queue.splice(i, 1)
          a.resume = undefined
        }
        a.pending = undefined
        if (a.run.interactive) {
          a.run.interactive = false
          this.changed()
        }
        const finish = (): void => {
          if (bgStopped && !a.stopRequested) {
            // Claude exits 0 here, but its background agents were killed mid-task: don't call it done.
            this.log(a.run, '\n✗ Claude stopped its background agents before they finished, so this step is incomplete. Run it again to pick up where it left off.\n')
            return resolve(code || 1)
          }
          resolve(code ?? 1)
        }
        if (slotless && !a.stopRequested)
          return this.whenRoom(a, () => {
            this.resume(a, 'Ended')
            finish()
          })
        if (slotless) this.resume(a, 'Stopped')
        finish()
      })
    })
  }

  private log(run: Run, chunk: string): void {
    try {
      appendFileSync(run.logFile, chunk)
    } catch {
      /* log file is best effort */
    }
    run.logTail = (run.logTail + chunk).slice(-TAIL_CHARS)
    this.deps.onOutput(run.id, chunk)
  }

  private changed(): void {
    if (this.trimHistory()) this.pruneRunFiles()
    this.saveHistory()
    this.deps.onRuns(this.runs)
  }

  // With "Keep run files" off: runs past the history limit leave the list, and every log, events
  // file and run folder not belonging to a run still in the history is deleted.
  private pruneRunFiles(): void {
    if (this.deps.keepRunFiles()) return
    this.trimHistory()
    const kept = new Set(this.runs.map((r) => r.id))
    const ownerOf = (file: string): string => file.replace(/\.events\.jsonl$|\.log$/, '')
    const remove = (path: string): void => {
      try {
        rmSync(path, { recursive: true, force: true })
      } catch {
        /* in use or gone; tried again next time */
      }
    }
    try {
      for (const f of readdirSync(join(this.dir, 'logs'))) {
        if ((f.endsWith('.log') || f.endsWith('.events.jsonl')) && !kept.has(ownerOf(f))) remove(join(this.dir, 'logs', f))
      }
      // Run folders are named after their run; only folders shaped like a run id are touched.
      for (const e of readdirSync(this.dir, { withFileTypes: true })) {
        if (e.isDirectory() && e.name !== 'logs' && /^[a-z0-9][a-z0-9-]*$/.test(e.name) && !kept.has(e.name)) remove(join(this.dir, e.name))
      }
    } catch {
      /* best effort */
    }
  }

  private loadHistory(): Run[] {
    try {
      const runs = JSON.parse(readFileSync(join(this.dir, 'runs.json'), 'utf8')) as Run[]
      // Anything still marked active belonged to a previous session of the app.
      for (const r of runs) {
        if (isActiveRun(r.status)) {
          r.status = 'stopped'
          r.interactive = false
          r.waiting = null
          r.steps.forEach((s) => (s.status === 'running' || s.status === 'waiting') && (s.status = 'failed'))
        }
      }
      for (const r of runs.slice(0, RECOVER_SESSIONS)) recoverSession(r)
      return runs
    } catch {
      return []
    }
  }

  private saveHistory(): void {
    const inHistory = this.keeper()
    // The end of the log only for the newest runs: older ones keep their log file (with Keep run
    // files on), and a long history stays small.
    const keep = this.runs.filter(inHistory).map((r, i) => ({ ...r, logTail: i < TAIL_RUNS ? r.logTail.slice(-4000) : '' }))
    try {
      writeFileSync(join(this.dir, 'runs.json'), JSON.stringify(keep))
    } catch {
      /* best effort */
    }
  }
}

// Fills in $REPO $ID $TICKET $BRANCH; a relative result is placed inside the repo.
export function resolveWorktreePath(
  template: string,
  v: { repo: string; id: string; ticket: string; branch: string }
): string {
  const vars: Record<string, string> = {
    REPO: v.repo,
    ID: v.id,
    TICKET: v.ticket,
    BRANCH: v.branch.replace(/[\\/:*?"<>|]+/g, '-') // one folder, not nested ones
  }
  const filled = (template.trim() || DEFAULT_WORKTREE_PATH).replace(/\$(REPO|ID|TICKET|BRANCH)\b/g, (_, k: string) => vars[k])
  return normalize(isAbsolute(filled) ? filled : join(v.repo, filled))
}

function killTree(pid: number): void {
  if (process.platform === 'win32') {
    spawn('taskkill', ['/pid', String(pid), '/T', '/F'], { windowsHide: true })
  } else {
    try {
      process.kill(-pid, 'SIGTERM')
    } catch {
      try {
        process.kill(pid, 'SIGTERM')
      } catch {
        /* already gone */
      }
    }
  }
}

export type { RunStep }

// Runs saved before session ids were kept: find the last Claude step's session in the raw events
// and its folder in the log, so those runs can be continued too.
function recoverSession(run: Run): void {
  if (resumableStep(run) >= 0) return
  if (!run.steps.some((s) => s.type === 'claude')) return
  try {
    const events = readFileSync(run.logFile.replace(/\.log$/, '.events.jsonl'), 'utf8')
    const ids = [...events.matchAll(/"session_id"\s*:\s*"([0-9a-f-]{36})"/g)]
    const sid = ids[ids.length - 1]?.[1]
    if (!sid) return
    const lines = readFileSync(run.logFile, 'utf8').split(/\r?\n/)
    // The latest Claude step whose header is in the log: "▸ <name>", "$ <command>", "  (in <folder>)".
    for (let idx = run.steps.length - 1; idx >= 0; idx--) {
      const st = run.steps[idx]
      if (st.type !== 'claude' || st.status === 'pending' || st.status === 'skipped') continue
      let cwd: string | undefined
      for (let i = 0; i + 2 < lines.length; i++) {
        if (lines[i] === `▸ ${st.name}` && lines[i + 1].startsWith('$ ') && lines[i + 2].startsWith('  (in ') && lines[i + 2].endsWith(')')) {
          cwd = lines[i + 2].slice('  (in '.length, -1)
        }
      }
      if (cwd) {
        st.sessionId = sid
        st.cwd = cwd
        return
      }
    }
  } catch {
    /* no events or log: leave it */
  }
}

// Whether Claude Code still has this session's transcript (~/.claude/projects/<project>/<session>.jsonl).
// --resume needs it; without it Claude starts over with no memory of the run.
function claudeSessionExists(sessionId: string): boolean {
  const env = process.env.CLAUDE_CONFIG_DIR
  const roots = env ? env.split(',').map((x) => x.trim()).filter(Boolean) : [join(homedir(), '.claude'), join(homedir(), '.config', 'claude')]
  for (const root of roots) {
    const projects = join(root, 'projects')
    let dirs: string[] = []
    try {
      dirs = readdirSync(projects)
    } catch {
      continue
    }
    for (const d of dirs) if (existsSync(join(projects, d, `${sessionId}.jsonl`))) return true
  }
  return false
}
