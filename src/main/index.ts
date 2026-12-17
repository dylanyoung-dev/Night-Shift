import { app, BrowserWindow, dialog, ipcMain, Menu, nativeImage, nativeTheme, Notification, screen, shell, Tray } from 'electron'
import { hostname } from 'os'
import { basename, dirname, join } from 'path'
import { closeSync, existsSync, mkdirSync, openSync, readFileSync, readSync, statSync, writeFileSync } from 'fs'
import type { BoardData, HostMachineSettings, ImportGroupKey, IssueUpdate, LinearIssue, LinearState, NightShiftProject, PrDraftComment, PrStatus, RemoteTarget, Run, SaveConflict, Settings, SettingsUpdate, SharedSettings, StepSet, StepsFile, TicketCost, TicketCostDetail, FactoryReport, RunUsage, UsageMarker } from '../shared/types'
import { ASK_AGENT_ACTION, CLAUDE_RUN_FLAGS, MAX_RUNS_KEPT, globalRunKey, isActiveRun } from '../shared/types'
import { keepClaudeLogs as keepClaudeLogsIn } from './claudeRetention'
import { projectForIssue, projectWhere, selectionKey } from '../shared/projects'
import { guardReason } from '../shared/runGuards'
import { getGithubToken, getLinearKey, getSettings, migrateLooseSecrets, updateSettings } from './settings'
import { addComment, addLabelByName, fetchIssue, fetchIssues, fetchStates, fetchTeamMeta, moveIssue, removeLabelByName, updateIssue, fetchIssueDetail, fetchIssueRelations, fetchLinearImage, fetchIssueStates, editIssueText, currentDocument, sameText, editDocument, uploadToLinear, attachToIssue } from './linear'
import { globalSet, loadSteps, parseSteps, saveSteps, setForState, setsForState, starterSteps, stepsFilePath, stringifySteps } from './steps'
import { Runner, resolveWorktreePath } from './runner'
import { cleanupWorktrees } from './worktreeCleanup'
import { fetchPrStatuses, mergePr, cancelPrChecks, fetchPrFiles, submitPrReview, branchPr } from './github'
import { getUsage, sessionCosts, sessionTotals, usageProgress } from './usage'
import { ticketCostDetail } from './ticketCostDetail'
import { cleanMarkers, factoryReport, needsUsage, usageFromDetail, weeksBetween } from '../shared/factoryReport'
import { McpServer } from './mcpServer'
import { cachedTicketStats, onTicketStatsUpdated, refreshTicketStats, TICKET_STATS_EVERY } from './ticketStats'
import { checkLimits, getLimits, loadLimits, onLimitsChange } from './limits'
import { installUpdateNow, checkForUpdatesNow, startUpdater, updateState } from './updater'
import { log } from './log'
import { HostServer, HOST_API_VERSION, type HostOps } from './hostServer'
import { RemoteClient, hostRequest } from './remoteClient'
import { actionRevs, conflictMessage, mergeActions, mergeSettings, noteEdits, settingsRevs } from './shared'
import { listBranches, githubRepoOf } from './git'
import { combineGroups, exportSettings, readImportGroups } from './configFile'
import { AutomationScheduler } from './automations'
import appIcon from '../../resources/icon.png?asset'

// Pin the data folder so dev runs and an installed copy share settings and run history,
// whatever product name the installer uses. NIGHTSHIFT_USER_DATA points a copy elsewhere (testing).
app.setPath('userData', process.env.NIGHTSHIFT_USER_DATA || join(app.getPath('appData'), 'night-shift'))

// --headless: start with no window (the sign-in task on a host). Opening Night Shift again shows a
// window in this same process: only one copy runs per data folder, so agents never run twice.
const HEADLESS = process.argv.includes('--headless')
// A development copy (npm run dev) takes over from an older development copy instead of quitting
// silently: it asks the old one to quit, then waits for the lock. An installed copy never gives way to
// a development one, and an installed copy started twice just shows the running one's window.
const DEV = !app.isPackaged
let GOT_LOCK = app.requestSingleInstanceLock({ takeover: DEV })
function onSecondInstance(_e: Electron.Event, _argv: string[], _cwd: string, data: unknown): void {
  if (DEV && (data as { takeover?: boolean } | null)?.takeover) {
    log.info('a newer development copy started: quitting so it can take over')
    app.quit()
    return
  }
  if (app.isReady()) showWindow()
}
if (GOT_LOCK) app.on('second-instance', onSecondInstance)
else if (!DEV) app.quit() // the running copy shows its window instead (second-instance)

// Development only: wait up to 15 s for the older copy to quit and release the lock.
async function waitForLock(): Promise<boolean> {
  if (GOT_LOCK) return true
  if (!DEV) return false
  console.log('Night Shift is already running: asking that copy to quit…')
  for (let i = 0; i < 30 && !GOT_LOCK; i++) {
    await new Promise((r) => setTimeout(r, 500))
    GOT_LOCK = app.requestSingleInstanceLock({ takeover: true })
  }
  if (GOT_LOCK) {
    app.on('second-instance', onSecondInstance)
    console.log('Took over from the older copy.')
  } else {
    console.error('Another Night Shift is still running (an installed copy, or an older version that cannot be asked to quit). Quit it from the tray icon, then run this again.')
  }
  return GOT_LOCK
}

let win: BrowserWindow | null = null
// The window buttons sit on the app's own top bar: transparent, so the bar's colour shows through.
function titleBarColors(): Electron.TitleBarOverlay {
  return { color: '#00000000', symbolColor: nativeTheme.shouldUseDarkColors ? '#ecebe6' : '#3d3c38', height: 52 }
}
let board: BoardData = { states: [], issues: [], fetchedAt: null }

// The board is kept for this machine's board refresh interval (Settings › Linear) before Linear is asked
// again; the refresh button skips the wait. It's saved to disk too, so a restart shows the last board
// straight away instead of an empty one.
const boardCacheMs = (): number => Math.max(1, getSettings().boardRefreshMinutes || 5) * 60_000
const boardCacheFile = (): string => join(app.getPath('userData'), 'board-cache.json')
// The projects on the board (Ctrl+click in the left nav shows several); none = the whole team.
function boardProjects(): NightShiftProject[] {
  const s = getSettings()
  return s.projects.filter((p) => s.activeProjectIds.includes(p.id))
}
// The Linear projects the board asks for: every one linked to the shown projects; undefined = all.
function boardLinearIds(shown: NightShiftProject[]): string[] | undefined {
  return shown.length ? [...new Set(shown.flatMap((p) => p.linearProjectIds))] : undefined
}
// What the board was fetched for. A cached board for another team, project or set of hidden states is ignored.
function boardCacheKey(): string {
  const s = getSettings()
  const shown = boardProjects()
  return JSON.stringify([s.linearTeamKey, shown.map((p) => [p.id, p.linearProjectIds]), s.hiddenStateTypes])
}
function saveBoardCache(): void {
  if (!board.fetchedAt) return
  try {
    writeFileSync(boardCacheFile(), JSON.stringify({ key: boardCacheKey(), board }))
  } catch (err) {
    console.warn(`Board cache: ${(err as Error).message}`)
  }
}
// Loads the saved board if it belongs to the current settings. Returns whether it's still fresh.
function loadBoardCache(): boolean {
  try {
    const saved = JSON.parse(readFileSync(boardCacheFile(), 'utf8')) as { key: string; board: BoardData }
    if (saved.key !== boardCacheKey() || !saved.board?.fetchedAt) return false
    board = { ...saved.board, error: undefined }
    allStates = board.allStates ?? board.states
    return Date.now() - saved.board.fetchedAt < boardCacheMs()
  } catch {
    return false
  }
}
let allStates: LinearState[] = [] // every team state, hidden ones too, for moves by name
let pollTimer: NodeJS.Timeout | null = null

// Remote mode: this machine uses another machine's Night Shift for actions, runs and shared settings.
const remoteMode = (): boolean => getSettings().mode === 'remote'

// To this window, and (on a host) to every connected remote.
let runsBroadcast: NodeJS.Timeout | undefined
function send(channel: string, ...args: unknown[]): void {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args)
  if (remoteMode()) return
  if (channel === 'runs') {
    // Runs change often while a step runs; remotes get the list at most a few times a second.
    if (!runsBroadcast) runsBroadcast = setTimeout(() => ((runsBroadcast = undefined), host.broadcast('runs', runsForRemote())), 300)
  } else if (channel === 'run-output') host.broadcast('run-output', args)
  else if (channel === 'automations' || channel === 'limits') host.broadcast(channel, args[0])
  else if (channel === 'settings') host.broadcast('shared-changed', {})
  else if (channel === 'steps-changed') host.broadcast('steps-changed', {})
}

// The run list for remotes: the log tail trimmed (they fetch the whole log when they open one).
function runsForRemote(): Run[] {
  return runner.list().map((r) => ({ ...r, logTail: r.logTail.slice(-2000) }))
}

// Tickets a run changed in Linear, synced together a moment later so a burst of calls is one update.
const ticketsToSync = new Set<string>()
let wholeBoardToSync = false
let ticketSyncTimer: NodeJS.Timeout | undefined
function queueTicketSync(ticket: string | null): void {
  if (ticket === null) wholeBoardToSync = true
  else ticketsToSync.add(ticket)
  if (ticketSyncTimer) return
  ticketSyncTimer = setTimeout(async () => {
    ticketSyncTimer = undefined
    const whole = wholeBoardToSync
    const tickets = [...ticketsToSync]
    wholeBoardToSync = false
    ticketsToSync.clear()
    if (whole) return void refreshBoard()
    const key = getLinearKey()
    if (!key) return
    for (const t of tickets) await syncIssue(key, t).catch((err: Error) => console.warn(`Linear sync of ${t}: ${err.message}`))
  }, 1500)
}

const runner: Runner = new Runner({
  getRepoPath: () => getSettings().repoPath,
  getBaseBranch: () => getSettings().baseBranch,
  getWorktreeMode: () => getSettings().worktreeMode,
  getWorktreePath: () => getSettings().worktreePath,
  getMaxConcurrent: () => Math.max(1, getSettings().maxConcurrent),
  keepRunFiles: () => getSettings().keepRunFiles !== false,
  historyLimit: () => ({ days: getSettings().keepRunsDays, max: MAX_RUNS_KEPT }),
  moveIssue: async (issueId, stateName) => {
    const key = getLinearKey()
    if (!key) throw new Error('No Linear API key set')
    const state = allStates.find((s) => s.name.toLowerCase() === stateName.toLowerCase())
    if (!state) throw new Error(`No Linear state named "${stateName}"`)
    await moveIssue(key, issueId, state.id)
    await syncIssue(key, issueId)
  },
  onRuns: (runs) => {
    send('runs', runs)
    if (runs.some(needsUsage)) measureSoon()
  },
  onTicketsChanged: (run, ticket) => queueTicketSync(ticket !== undefined ? ticket : run.global ? null : run.issueId),
  onOutput: (runId, chunk) => send('run-output', runId, chunk),
  // A chat waits after every answer: say it answered, and only when the window isn't in front.
  onWaiting: (run) =>
    run.chat ? !win?.isFocused() && notifyWaiting(run.id, `${run.identifier} chat`, 'Claude answered') : notifyWaiting(run.id, run.identifier, run.waiting?.reason ?? 'Claude needs you'),
  getSet: (name) => loadSteps(getSettings().repoPath).sets.find((x) => x.name.toLowerCase() === name.toLowerCase()),
  prAtEnd: async (run) => {
    const token = getGithubToken()
    if (!token) throw new Error('add a GitHub token in Settings › GitHub so outcomes can check it')
    const repo = await githubRepoOf(run.repo || getSettings().repoPath)
    if (!repo) throw new Error("the repo's origin isn't on GitHub")
    return branchPr(token, repo, run.branch)
  },
  cleanupWorktrees: (run, log): Promise<boolean> => {
    const key = getLinearKey()
    if (!key) throw new Error('No Linear API key set')
    const s = getSettings()
    const repo = run.repo || s.repoPath // the checkout this run belongs to (projects can have their own)
    // Where this machine creates worktrees: the setting, and any action that has its own path.
    const templates = [s.worktreePath, ...loadSteps(s.repoPath).sets.map((x) => x.worktree?.path ?? '')].filter((t) => t.trim())
    const parents = templates.map((t) => dirname(resolveWorktreePath(t, { repo, id: 'x', ticket: 'X', branch: 'x' })))
    return cleanupWorktrees({
      repo,
      worktreeParents: parents,
      teamKeys: [s.linearTeamKey],
      ticketStates: (ids) => fetchIssueStates(key, ids),
      isBusy: (ticket): boolean => runner.list().some((r: Run) => r.id !== run.id && isActiveRun(r.status) && r.identifier.toUpperCase() === ticket),
      log
    })
  },
  applyFailurePlan: async (issueId, plan) => {
    const key = getLinearKey()
    if (!key) throw new Error('No Linear API key set')
    let removedLabel = false
    if (plan.removeLabel) removedLabel = await removeLabelByName(key, issueId, plan.removeLabel)
    if (plan.addLabel) await addLabelByName(key, issueId, plan.addLabel)
    if (plan.comment) await addComment(key, issueId, plan.comment)
    if (plan.moveTo) {
      const state = allStates.find((s) => s.name.toLowerCase() === plan.moveTo!.toLowerCase())
      if (!state) throw new Error(`No Linear state named "${plan.moveTo}"`)
      await moveIssue(key, issueId, state.id)
    }
    if (removedLabel || plan.addLabel || plan.moveTo) await syncIssue(key, issueId)
    return { removedLabel }
  }
})

// A desktop notification and a flashing taskbar icon when a run needs the person.
function notifyWaiting(runId: string, identifier: string, reason: string): void {
  win?.flashFrame(true)
  if (!Notification.isSupported()) return
  const n = new Notification({ title: `${identifier} needs you`, body: reason, silent: false })
  n.on('click', () => {
    if (!win) return
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
    send('open-run', runId)
  })
  n.show()
}

const scheduler = new AutomationScheduler({
  getSettings,
  disable: (id) => {
    updateSettings({ automations: getSettings().automations.map((a) => (a.id === id ? { ...a, enabled: false } : a)) })
    send('settings', effectiveSettings())
  },
  getKey: getLinearKey,
  getAllStates: () => allStates,
  fetchIssues: (stateIds, projectIds) => {
    const key = getLinearKey()
    if (!key) throw new Error('No Linear API key set')
    return fetchIssues(key, getSettings().linearTeamKey, stateIds, projectIds)
  },
  loadSteps: () => loadSteps(getSettings().repoPath),
  setForState,
  globalSet,
  startGlobal: (set, by) => void runner.startGlobal(set, by),
  isBusy: (id) => runner.isBusy(id),
  runs: () => runner.list(),
  start: (issue, set, by) => {
    // The automation's own project picks the folder when the ticket's Linear project is in several.
    const s = getSettings()
    const auto = s.automations.find((a) => a.id === by.id)
    const project = projectForIssue(s.projects, issue.projectId, auto?.projectId ? [auto.projectId] : s.activeProjectIds)
    const where = projectWhere(project, s)
    if (!where.repo) return void log.warn(`automation ${by.name}: skipped ${issue.identifier}: ${noRepo({ project })}`)
    runner.start(issue, set, by, where)
  },
  onStatus: (status) => send('automations', status)
})


// Automations are only ever evaluated on the machine that runs agents, never on a remote.
function tickAutomations(): void {
  if (!remoteMode()) void scheduler.tick()
}

const SHARED_KEYS = ['linearTeamKey', 'baseBranch', 'worktreeMode', 'pollSeconds', 'projects', 'automations'] as const
const HOST_MACHINE_KEYS = ['repoPath', 'worktreePath', 'maxConcurrent', 'keepRunFiles', 'keepRunsDays'] as const

function sharedOf(s: Settings): SharedSettings {
  return { linearTeamKey: s.linearTeamKey, baseBranch: s.baseBranch, worktreeMode: s.worktreeMode, pollSeconds: s.pollSeconds, projects: s.projects, automations: s.automations }
}
function hostMachineOf(s: Settings): HostMachineSettings {
  return { repoPath: s.repoPath, worktreePath: s.worktreePath, maxConcurrent: s.maxConcurrent, keepRunFiles: s.keepRunFiles, keepRunsDays: s.keepRunsDays }
}
// The name shown to others for edits made in this window.
const thisMachine = (): string => host.view().name || getSettings().host.name || hostname()

// Saves shared settings here, refusing items someone else changed since the editor loaded them.
function saveSharedHere(update: Partial<SharedSettings>, revs: Record<string, string>, by: string): { ok: true } | { conflict: SaveConflict } {
  const before = getSettings()
  const { next, conflicts, changed } = mergeSettings(sharedOf(before), update, revs)
  if (conflicts.length) {
    log.warn(`shared: refused a save from ${by}: ${conflicts.map((c) => c.key).join(', ')}`)
    return { conflict: { message: conflictMessage(conflicts), items: conflicts } }
  }
  if (!changed.length) return { ok: true }
  const s = updateSettings(next)
  noteEdits(changed, by)
  // Switching an automation back on, or changing its run limit, starts its count over.
  for (const a of s.automations) {
    const old = before.automations.find((b) => b.id === a.id)
    if (old && ((a.enabled && !old.enabled) || a.maxRuns !== old.maxRuns)) scheduler.resetCount(a.id)
  }
  schedulePolling()
  if (changed.some((k) => k === 'setting:linearTeamKey' || k.startsWith('project:'))) void refreshBoard()
  send('automations', scheduler.view())
  send('settings', effectiveSettings())
  return { ok: true }
}

function stepsHere(): StepsFile {
  const f = loadSteps(getSettings().repoPath)
  return { ...f, revs: actionRevs(f.sets) }
}

// Saves actions here, changing only the ones the editor changed, and refusing any changed meanwhile.
function saveStepsHere(sets: StepSet[], revs: Record<string, string> | undefined, by: string): StepsFile | { error: string; conflict?: SaveConflict } {
  const current = loadSteps(getSettings().repoPath)
  let incoming: StepSet[]
  try {
    incoming = parseSteps(stringifySteps(sets)) // the same shape as a file read, so untouched actions match
  } catch (err) {
    return { error: `Those actions couldn't be read: ${(err as Error).message}` }
  }
  const m = mergeActions(current.sets, incoming, revs ?? actionRevs(current.sets))
  if (m.conflicts.length) {
    log.warn(`shared: refused an actions save from ${by}: ${m.conflicts.map((c) => c.name).join(', ')}`)
    const conflict = { message: conflictMessage(m.conflicts), items: m.conflicts }
    return { error: conflict.message, conflict }
  }
  const res = saveSteps(m.items)
  if ('error' in res) return res
  noteEdits(m.changed, by)
  send('steps-changed')
  return { ...res, revs: actionRevs(res.sets) }
}

// The built-in Ask agent action: one Claude step with your prompt, in any state. It works in the
// ticket's worktree when there is one (otherwise the repo), and you can reply to it like any run.
function askAgent(issue: LinearIssue, prompt: string | undefined, where: { repo: string; base: string }): Run | { error: string } {
  const text = (prompt ?? '').trim()
  if (!text) return { error: 'Type what the agent should do first.' }
  const full = `You're working on Linear ticket ${issue.identifier}: ${issue.title}\n\n${text}`
  const run = `claude -p "${full.replace(/["\\]/g, '\\$&')}" ${CLAUDE_RUN_FLAGS}`
  return runner.start(issue, { name: ASK_AGENT_ACTION, states: [], steps: [{ name: ASK_AGENT_ACTION, type: 'claude', run, onFail: 'stop' }] }, undefined, where)
}

// A chat from the Chat page: Claude works in the project's repo folder (Settings' repo for none) with the
// usual run permissions, so it can read the code and local config without asking.
function startChatHere(projectId: string | null, prompt: string): Run | { error: string } {
  const text = (prompt ?? '').trim()
  if (!text) return { error: 'Type a question first.' }
  const s = getSettings()
  const project = projectId ? s.projects.find((p) => p.id === projectId) ?? null : null
  if (projectId && !project) return { error: 'That project is no longer set up. Pick another.' }
  const where = projectWhere(project, s)
  if (!where.repo) return { error: noRepo({ project }) }
  if (!existsSync(where.repo)) return { error: `The repo folder ${where.repo} doesn't exist.` }
  const name = project?.name ?? 'this repo'
  const full =
    `You're helping with ${name}. You're in its repo (${where.repo}${where.base ? `, base branch ${where.base}` : ''}). ` +
    `Answer questions about the code and help with what's asked. This is the person's own checkout: don't commit, push, or switch branches, and only change files when asked.\n\n${text}`
  const command = `claude -p "${full.replace(/["\\]/g, '\\$&')}" ${CLAUDE_RUN_FLAGS}`
  return runner.startChat({ projectId: project?.id ?? null, label: project?.name ?? 'Default repo', repo: where.repo, base: where.base, prompt: text, command })
}

// Where a ticket's agents work: its Night Shift project's folder and base branch, or Settings'.
function whereForIssue(issue: Pick<LinearIssue, 'projectId'>): { repo: string; base: string; project: NightShiftProject | null } {
  const s = getSettings()
  const project = projectForIssue(s.projects, issue.projectId, s.activeProjectIds)
  return { ...projectWhere(project, s), project }
}
function noRepo(where: { project: NightShiftProject | null }): string {
  return where.project ? `Set a repo folder for ${where.project.name} in Projects, or a default repo path in Settings.` : 'Set the repo path in Settings first.'
}

// Claude Code's session logs, kept at least as long as the run history (raised, never lowered).
function keepClaudeLogs(days: number): void {
  const r = keepClaudeLogsIn(days)
  if ('error' in r) log.warn(`claude logs: ${r.error}`)
  else if (r.changed) log.info(`claude logs: Claude Code now keeps session logs for ${days} days (cleanupPeriodDays)`)
}

async function startRunHere(issueId: string, setName?: string, prompt?: string): Promise<Run | { error: string }> {
  const s = getSettings()
  let issue: LinearIssue | undefined = board.issues.find((i) => i.id === issueId)
  if (!issue) {
    // Started from a remote whose board shows a different project: ask Linear.
    const key = getLinearKey()
    if (key) issue = await fetchIssue(key, issueId).catch(() => undefined)
  }
  if (!issue) return { error: 'That ticket was not found in Linear.' }
  const where = whereForIssue(issue)
  if (!where.repo) return { error: noRepo(where) }
  if (runner.isBusy(issue.id)) return { error: `${issue.identifier} already has a run going.` }
  if (setName === ASK_AGENT_ACTION) return askAgent(issue, prompt, where)
  const steps = loadSteps(s.repoPath)
  let sets = setsForState(steps, issue.stateName)
  // The board's copy may be behind: the ticket was just moved (here, or on a remote, while this
  // machine's board hasn't reloaded yet). Ask Linear for its state before saying no.
  if (!sets.length || (setName && !sets.some((x) => x.name === setName))) {
    const key = getLinearKey()
    const fresh = key ? await fetchIssue(key, issue.id).catch(() => undefined) : undefined
    if (fresh && fresh.stateName !== issue.stateName) {
      issue = fresh
      sets = setsForState(steps, issue.stateName)
      if (key) void syncIssue(key, issue.id).catch(() => undefined) // bring the board up to date too
    }
  }
  if (!sets.length) return { error: `No action is set up for "${issue.stateName}".` }
  const set = setName ? sets.find((x) => x.name === setName) : sets.length === 1 ? sets[0] : undefined
  if (!set) return { error: setName ? `"${setName}" doesn't cover "${issue.stateName}" any more.` : `Pick which action to run: ${sets.map((x) => x.label || x.name).join(' or ')}.` }
  const guarded = guardReason(set, issue)
  if (guarded) return { error: guarded }
  return runner.start(issue, set, undefined, where)
}

function startGlobalHere(name: string): Run | { error: string } {
  const s = getSettings()
  if (!s.repoPath) return { error: 'Set the repo path in Settings first.' }
  if (!s.baseBranch) return { error: 'Pick a base branch first.' }
  const set = globalSet(loadSteps(s.repoPath), String(name ?? ''))
  if (!set) return { error: `"${name}" isn't a global action any more. Check the Actions page.` }
  if (runner.isBusy(globalRunKey(set.name))) return { error: `${set.name} is already running.` }
  return runner.startGlobal(set)
}

// Claude Desktop's view of the runs (read-only) and the actions (read, create, update), see mcpServer.ts.
// Everything comes from wherever this window gets it: this machine, or the host when connected to one.
let mcp: McpServer | null = null
function mcpScript(): string {
  return app.isPackaged ? join(process.resourcesPath, 'app.asar.unpacked', 'resources', 'mcp-bridge.cjs') : join(app.getAppPath(), 'resources', 'mcp-bridge.cjs')
}
function applyMcp(): void {
  if (!mcp)
    mcp = new McpServer(
      {
        version: app.getVersion(),
        runs: async () => {
          if (!remoteMode()) return runner.list()
          const r = await remote.call<Run[]>('GET', '/runs')
          if (Array.isArray(r)) return r
          throw new Error(`Couldn't get the runs from the host: ${'error' in r ? r.error : 'no answer'}`)
        },
        log: async (id) => {
          if (!remoteMode()) return readLogHere(id, 8 * 1024 * 1024)
          const r = await remote.text(`/runs/${encodeURIComponent(id)}/log`)
          return typeof r === 'string' ? r : null
        },
        tokens: async (ids) => {
          if (remoteMode()) return null // the transcripts are on the host
          const totals = await sessionTotals(new Set(ids))
          if (!totals.size) return null
          let tokens = 0
          let output = 0
          for (const t of totals.values()) {
            tokens += t.tokens
            output += t.output
          }
          return { tokens, output }
        },
        actions: async () => {
          if (!remoteMode()) return stepsHere()
          const r = await viaHost<StepsFile>('GET', '/actions')
          if ('error' in r && !('sets' in r)) throw new Error(`Couldn't get the actions from the host: ${r.error}`)
          return r as StepsFile
        },
        saveActions: async (sets, revs) =>
          remoteMode() ? viaHost<StepsFile>('POST', '/actions', { sets, revs }) : saveStepsHere(sets, revs, `Claude Desktop on ${thisMachine()}`),
        stateNames: () => allStates.map((s) => s.name),
        ticketCost: (issueId) =>
          remoteMode() ? viaHostOrThrow<TicketCostDetail>('GET', `/ticket-cost-detail?issueId=${encodeURIComponent(issueId)}`) : ticketCostDetail(runner.list(), issueId),
        factory: ({ from, to }) =>
          remoteMode() ? viaHostOrThrow<FactoryReport>('GET', `/factory?from=${encodeURIComponent(from)}&to=${encodeURIComponent(to)}`) : factoryHere(0, { from, to })
      },
      join(app.getPath('userData'), 'mcp.json')
    )
  if (getSettings().mcp?.enabled === false) mcp.stop()
  else if (!mcp.running) mcp.start().catch((err: Error) => log.warn(`mcp: could not start: ${err.message}`))
}

function usageHere(days: number, refresh: boolean): ReturnType<typeof getUsage> {
  const sessions = new Set<string>()
  for (const r of runner.list()) for (const st of r.steps) if (st.sessionId) sessions.add(st.sessionId)
  return getUsage(Math.min(365, Math.max(1, Math.round(Number(days) || 30))), sessions, refresh)
}

// Tokens and API-price cost of every run on one ticket, from the runs' Claude session logs.
// Usage › Factory cost. Finished runs are measured once from their session logs (the same numbers as
// the ticket Cost tab) and the result kept on the run, so later reports only read runs.json.
const markersFile = (): string => join(app.getPath('userData'), 'usage-markers.json')
function loadMarkers(): UsageMarker[] {
  try {
    return cleanMarkers(JSON.parse(readFileSync(markersFile(), 'utf8')))
  } catch {
    return []
  }
}
function saveMarkersHere(raw: unknown): UsageMarker[] {
  const markers = cleanMarkers(raw)
  writeFileSync(markersFile(), JSON.stringify(markers, null, 2))
  return markers
}
let measuring: Promise<void> | null = null
function measureRuns(): Promise<void> {
  measuring ??= (async () => {
    const all = runner.list()
    const issues = [...new Set(all.filter(needsUsage).map((r) => r.issueId))]
    const found = new Map<string, RunUsage>()
    for (const issueId of issues) {
      try {
        const detail = await ticketCostDetail(all, issueId)
        for (const d of detail.runs) {
          const run = all.find((r) => r.id === d.runId)
          if (run && needsUsage(run)) found.set(d.runId, usageFromDetail(d))
        }
      } catch (err) {
        log.warn(`factory: couldn't measure the runs on ${issueId}: ${(err as Error).message}`)
      }
    }
    if (found.size) log.info(`factory: measured ${found.size} runs on ${issues.length} tickets`)
    runner.setUsage(found)
  })().finally(() => (measuring = null))
  return measuring
}
// Measures newly finished runs in the background, so the report (and remotes asking the host) don't
// wait on a pile of session logs. Also runs once after start-up for runs from before this existed.
let measureTimer: NodeJS.Timeout | null = null
function measureSoon(ms = 30_000): void {
  if (measureTimer) return
  measureTimer = setTimeout(() => {
    measureTimer = null
    void measureRuns()
  }, ms)
}
// The last `weeks` weeks, or the weeks from one date to another (YYYY-MM-DD) when given.
async function factoryHere(weeks: number, range?: { from: string; to: string }): Promise<FactoryReport> {
  await measureRuns()
  const span = range ? weeksBetween(range.from, range.to) : Math.min(52, Math.max(4, Math.round(weeks) || 12))
  if (Array.isArray(span) && !span.length) throw new Error('Give dates as YYYY-MM-DD.')
  return factoryReport(runner.list(), loadMarkers(), span)
}

async function ticketCostHere(issueId: string): Promise<TicketCost> {
  const runs = runner
    .list()
    .filter((r) => !r.global && r.issueId === issueId)
    .sort((a, b) => (b.startedAt ?? b.createdAt) - (a.startedAt ?? a.createdAt))
  const groups = runs.map((r) => ({ key: r.id, sessions: [...new Set(r.steps.map((st) => st.sessionId).filter((x): x is string => !!x))] }))
  const { byKey, found } = await sessionCosts(groups)
  const total: TicketCost['total'] = { input: 0, output: 0, cacheWrite: 0, cacheRead: 0, messages: 0, cost: 0, unpriced: 0, models: {} }
  for (const c of byKey.values()) {
    total.input += c.input
    total.output += c.output
    total.cacheWrite += c.cacheWrite
    total.cacheRead += c.cacheRead
    total.messages += c.messages
    total.cost += c.cost
    total.unpriced += c.unpriced
    for (const [m, v] of Object.entries(c.models)) total.models[m] = (total.models[m] ?? 0) + v
  }
  const all = new Set(groups.flatMap((g) => g.sessions))
  return {
    total,
    runs: runs.map((r) => {
      const c = byKey.get(r.id)
      return { runId: r.id, stepsName: r.stepsName, startedAt: r.startedAt, cost: c?.cost ?? 0, tokens: c ? c.input + c.output + c.cacheWrite + c.cacheRead : 0 }
    }),
    sessions: [...all].filter((s) => found.has(s)).length,
    missing: [...all].filter((s) => !found.has(s)).length
  }
}

// selection: the board's projects as a selectionKey ("" = the whole team).
function ticketCtx(selection: string | null): Parameters<typeof cachedTicketStats>[2] {
  const s = getSettings()
  const ids = (selection ?? '').split(',').filter(Boolean)
  const projects = s.projects.filter((p) => ids.includes(p.id))
  return { apiKey: getLinearKey() ?? '', teamKey: s.linearTeamKey, projectIds: ids.length ? boardLinearIds(projects) ?? [] : undefined, runs: runner.list() }
}

function ticketStatsHere(days: number, projectId: string | null, refresh = false): ReturnType<typeof cachedTicketStats> {
  return cachedTicketStats(Math.min(365, Math.max(1, Math.round(Number(days) || 30))), projectId, ticketCtx(projectId), refresh)
}

// The whole log file; the window shows the last 4 MB of a bigger one.
function readLogHere(runId: string, max?: number): string | null {
  const run = runner.get(runId)
  if (!run) return null
  try {
    const size = statSync(run.logFile).size
    if (!max || size <= max) return readFileSync(run.logFile, 'utf8')
    const fd = openSync(run.logFile, 'r')
    try {
      const buf = Buffer.alloc(max)
      readSync(fd, buf, 0, max, size - max)
      return `[Showing the last ${Math.round(max / 1024 / 1024)} MB of ${(size / 1024 / 1024).toFixed(1)} MB. Open the file for the rest.]\n` + buf.toString('utf8')
    } finally {
      closeSync(fd)
    }
  } catch {
    return run.logTail // file missing: fall back to what's kept in memory
  }
}

// What a remote can ask this machine (as host) to do: the same code this window uses.
const ops: HostOps = {
  shared: () => {
    const s = getSettings()
    const shared = sharedOf(s)
    return { shared, hostMachine: hostMachineOf(s), revs: settingsRevs(shared) }
  },
  saveShared: saveSharedHere,
  steps: stepsHere,
  saveSteps: (sets, revs, by) => saveStepsHere(sets, revs, by),
  automationStatus: () => scheduler.view(),
  runAutomationNow: (id) => scheduler.runNow(id),
  runs: runsForRemote,
  readLog: (id) => readLogHere(id),
  readEvents: (id) => {
    const run = runner.get(id)
    if (!run) return null
    try {
      return readFileSync(run.logFile.replace(/\.log$/, '.events.jsonl'), 'utf8')
    } catch {
      return ''
    }
  },
  startRun: (issueId, setName, _by, prompt) => startRunHere(issueId, setName, prompt),
  startGlobal: (name) => startGlobalHere(name),
  startChat: (projectId, prompt) => startChatHere(projectId, prompt),
  stop: (id) => runner.stop(id),
  reply: (id, text) => runner.reply(id, text),
  finishStep: (id) => runner.finishStep(id),
  continueRun: (id, text) => runner.continueRun(id, text),
  usage: (days, refresh) => usageHere(days, refresh),
  usageProgress: () => usageProgress(),
  ticketStats: (days, projectId, refresh) => ticketStatsHere(days, projectId, refresh),
  ticketCost: (issueId) => ticketCostHere(issueId),
  ticketCostDetail: (issueId) => ticketCostDetail(runner.list(), issueId),
  factory: (weeks, range) => factoryHere(weeks, range),
  saveMarkers: (markers) => saveMarkersHere(markers),
  githubPrs: (urls, refresh, live) => githubPrsHere(urls, refresh, live),
  limits: () => getLimits(),
  checkLimits: () => checkLimits(getSettings().repoPath)
}

// Serves remote Night Shifts over Tailscale when Settings › Remote access is set to Host (never in remote mode).
const host = new HostServer(
  () => ({ ...getSettings().host, enabled: getSettings().host.enabled && !remoteMode() }),
  (st) => {
    send('host', st)
    updateTray()
  },
  ops
)

// ---- Remote mode ----
type HostShared = ReturnType<HostOps['shared']>
let remoteShared: HostShared | null = null // in memory only
const waitingSeen = new Set<string>()

const remote = new RemoteClient(
  (st) => send('remote', st),
  (event, data) => onHostEvent(event, data),
  () => void loadFromHost()
)

// Settings as the window sees them: in remote mode, the host's shared and machine settings over ours.
function effectiveSettings(): Settings {
  const s = getSettings()
  if (!remoteMode()) return { ...s, sharedRevs: settingsRevs(sharedOf(s)) }
  if (!remoteShared) return { ...s, automations: [], sharedRevs: undefined }
  return { ...s, ...remoteShared.shared, ...remoteShared.hostMachine, sharedRevs: remoteShared.revs }
}

async function refreshShared(): Promise<void> {
  const r = await remote.call<HostShared>('GET', '/shared')
  if ('error' in r) return
  remoteShared = r
  // Keep the team and projects here too, so the board still loads while the host is off.
  const s = getSettings()
  if (s.linearTeamKey !== r.shared.linearTeamKey || JSON.stringify(s.projects) !== JSON.stringify(r.shared.projects)) {
    updateSettings({ linearTeamKey: r.shared.linearTeamKey, projects: r.shared.projects })
    void refreshBoard()
  }
  send('settings', effectiveSettings())
}

async function loadFromHost(): Promise<void> {
  await refreshShared()
  const runs = await remote.call<Run[]>('GET', '/runs')
  if (Array.isArray(runs)) {
    noteWaiting(runs, true)
    send('runs', runs)
  }
  const st = await remote.call<Record<string, unknown>>('GET', '/automations/status')
  if (!('error' in st)) send('automations', st)
  const lim = await remote.call<unknown>('GET', '/limits')
  if (lim && !(typeof lim === 'object' && 'error' in (lim as object))) send('limits', lim)
  send('steps-changed')
}

function onHostEvent(event: string, data: unknown): void {
  if (event === 'runs' && Array.isArray(data)) {
    noteWaiting(data as Run[])
    send('runs', data)
  } else if (event === 'run-output' && Array.isArray(data)) send('run-output', ...data)
  else if (event === 'automations' || event === 'limits') send(event, data)
  else if (event === 'shared-changed') void refreshShared()
  else if (event === 'steps-changed') send('steps-changed')
  else if (event === 'tickets-changed') queueTicketSync((data as { ticket?: string | null })?.ticket ?? null)
}

// "Needs you" notifications on a remote too.
function noteWaiting(runs: Run[], initial = false): void {
  for (const r of runs) {
    if (r.status !== 'waiting') waitingSeen.delete(r.id)
    else if (!waitingSeen.has(r.id)) {
      waitingSeen.add(r.id)
      if (initial) continue
      if (r.chat) {
        if (!win?.isFocused()) notifyWaiting(r.id, `${r.identifier} chat`, 'Claude answered')
      } else notifyWaiting(r.id, r.identifier, r.waiting?.reason ?? 'Claude needs you')
    }
  }
}

// A host call from the window; errors become { error } like local calls, or a thrown Error for the
// screens that expect one (usage, limits).
// Pull requests: only ones linked to a ticket on the board.
const boardPrs = (): Set<string> => new Set(board.issues.flatMap((i) => i.pullRequests.map((p) => p.url)))
async function githubPrsHere(urls: string[], refresh: boolean, live: boolean): Promise<{ statuses: Record<string, PrStatus>; error?: string }> {
  const known = boardPrs()
  try {
    return await fetchPrStatuses(getGithubToken(), urls.filter((u) => known.has(u)), refresh, live)
  } catch (err) {
    return { statuses: {}, error: (err as Error).message }
  }
}
async function viaHost<T>(method: string, path: string, body?: unknown): Promise<T | { error: string }> {
  return remote.call<T>(method, path, body)
}
async function viaHostOrThrow<T>(method: string, path: string, body?: unknown): Promise<T> {
  const r = await remote.call<T>(method, path, body)
  if (r && typeof r === 'object' && 'error' in (r as object)) throw new Error((r as { error: string }).error)
  return r as T
}

// Starts or stops remote mode and the host server to match the settings.
function applyMode(): void {
  const s = getSettings()
  if (s.mode === 'remote' && s.remote.host) remote.start(s.remote)
  else {
    remote.stop()
    remoteShared = null
  }
  void host.apply()
}

async function refreshBoard(): Promise<BoardData> {
  const s = getSettings()
  const key = getLinearKey()
  if (!key || !s.linearTeamKey) {
    board = { states: [], issues: [], fetchedAt: null, error: 'Add your Linear API key and team key in Settings.' }
    send('board', board)
    return board
  }
  try {
    const [states, team] = await Promise.all([
      fetchStates(key, s.linearTeamKey),
      // Menus only, so a failure here never blocks the board.
      fetchTeamMeta(key, s.linearTeamKey).catch((err: Error) => {
        console.warn(`Linear team details: ${err.message}`)
        return board.team ?? null
      })
    ])
    allStates = states
    // Linear files duplicates under their own state type; they go with canceled.
    const hidden = (type: string): boolean => s.hiddenStateTypes.includes(type === 'duplicate' ? 'canceled' : type)
    const visible = states.filter((st) => !hidden(st.type))
    const shown = boardProjects()
    const issues = await fetchIssues(key, s.linearTeamKey, visible.map((st) => st.id), boardLinearIds(shown))
    const unlinked = shown.filter((p) => !p.linearProjectIds.length)
    board = {
      states: visible,
      allStates: states,
      issues,
      team,
      projects: shown,
      fetchedAt: Date.now(),
      ...(unlinked.length
        ? { error: `${unlinked.map((p) => `"${p.name}"`).join(' and ')} ${unlinked.length === 1 ? "isn't" : "aren't"} linked to a Linear project yet. Link one in Projects.` }
        : {})
    }
    saveBoardCache()
    tickAutomations()
  } catch (err) {
    board = { ...board, error: `Linear: ${(err as Error).message}` }
  }
  send('board', board)
  return board
}

// Replaces one issue with Linear's copy, dropping it if it moved to a hidden state.
async function syncIssue(key: string, issueId: string): Promise<void> {
  const fresh = await fetchIssue(key, issueId)
  const ids = boardLinearIds(board.projects ?? [])
  const inProject = !ids || (fresh.projectId !== null && ids.includes(fresh.projectId))
  const visible = inProject && board.states.some((st) => st.id === fresh.stateId)
  const others = board.issues.filter((i) => i.id !== fresh.id)
  board = { ...board, issues: visible ? [...others, fresh] : others }
  saveBoardCache()
  send('board', board)
  send('issue-synced', fresh.id) // the panel's cached details (documents, comments) are out of date now
  host.broadcast('tickets-changed', { ticket: fresh.id })
}

const PRIORITIES = new Set([0, 1, 2, 3, 4])

// Only the fields the board edits, checked before anything is sent to Linear.
function cleanUpdate(u: IssueUpdate): IssueUpdate | string {
  const out: IssueUpdate = {}
  if (u.stateId !== undefined) {
    if (!allStates.some((s) => s.id === u.stateId)) return 'Unknown status'
    out.stateId = u.stateId
  }
  if (u.priority !== undefined) {
    if (!PRIORITIES.has(u.priority)) return 'Unknown priority'
    out.priority = u.priority
  }
  if (u.assigneeId !== undefined) {
    if (u.assigneeId !== null && !board.team?.members.some((m) => m.id === u.assigneeId)) return 'Unknown assignee'
    out.assigneeId = u.assigneeId
  }
  if (u.labelIds !== undefined) {
    const known = new Set(board.team?.labels.map((l) => l.id))
    if (!Array.isArray(u.labelIds) || u.labelIds.some((id) => !known.has(id))) return 'Unknown label'
    out.labelIds = u.labelIds
  }
  if (u.estimate !== undefined) {
    if (u.estimate !== null && !board.team?.estimates.some((e) => e.value === u.estimate)) return "Estimate isn't on this team's scale"
    out.estimate = u.estimate
  }
  if (u.projectMilestoneId !== undefined) {
    const known = new Set(board.team?.projects.flatMap((p) => p.milestones.map((m) => m.id)))
    if (u.projectMilestoneId !== null && !known.has(u.projectMilestoneId)) return 'Unknown milestone'
    out.projectMilestoneId = u.projectMilestoneId
  }
  return Object.keys(out).length ? out : 'Nothing to change'
}

// The board reloads from Linear once its cache is older than the board refresh interval, and only while Night Shift is the
// focused window. Automations check Linear on their own, every pollSeconds.
function schedulePolling(): void {
  if (pollTimer) clearInterval(pollTimer)
  pollTimer = setInterval(() => {
    if (win && !win.isDestroyed() && win.isFocused()) syncIfStale()
  }, 30_000)
}

// System, dark or light. Electron passes it on to the page (prefers-color-scheme) and the title bar.
function applyTheme(): void {
  nativeTheme.themeSource = getSettings().theme
  win?.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#161513' : '#F5F4F1')
}

// Reloads the board if its cache has run out (also on coming back into focus).
function syncIfStale(): void {
  if (!board.fetchedAt || Date.now() - board.fetchedAt >= boardCacheMs()) void refreshBoard()
}

function registerIpc(): void {
  ipcMain.handle('settings:get', () => effectiveSettings())
  // Shared items go to the host (or are saved here with a conflict check); the rest stays on this machine.
  ipcMain.handle('settings:save', async (_e, update: SettingsUpdate) => {
    const { sharedRevs, saveError: _ignored, ...u } = update as SettingsUpdate & Pick<Settings, 'sharedRevs' | 'saveError'>
    const before = getSettings()
    const current = effectiveSettings()
    const sharedPart: Partial<SharedSettings> = {}
    for (const k of SHARED_KEYS) {
      if (!(k in u)) continue
      const v = (u as Record<string, unknown>)[k]
      delete (u as Record<string, unknown>)[k]
      if (JSON.stringify(v) !== JSON.stringify((current as unknown as Record<string, unknown>)[k])) (sharedPart as Record<string, unknown>)[k] = v
    }
    if (before.mode === 'remote') for (const k of HOST_MACHINE_KEYS) delete (u as Record<string, unknown>)[k] // set on the host only
    let saveError: Settings['saveError']
    if (Object.keys(sharedPart).length) {
      const revs = sharedRevs ?? current.sharedRevs ?? {}
      const r =
        before.mode === 'remote'
          ? await viaHost<{ ok: true } | { conflict: SaveConflict }>('POST', '/shared', { update: sharedPart, revs })
          : saveSharedHere(sharedPart, revs, thisMachine())
      if ('conflict' in r) saveError = { message: r.conflict.message, conflict: r.conflict }
      else if ('error' in r) saveError = { message: r.error }
      else if (before.mode === 'remote') await refreshShared()
    }
    const s = updateSettings(u)
    applyTheme()
    applyMcp()
    if (s.maxConcurrent !== before.maxConcurrent) runner.limitChanged()
    if (s.keepRunFiles !== before.keepRunFiles || s.keepRunsDays !== before.keepRunsDays) runner.runFilesSettingChanged()
    if (s.keepRunsDays !== before.keepRunsDays && s.mode !== 'remote') keepClaudeLogs(s.keepRunsDays)
    const modeChanged = s.mode !== before.mode || s.remote.host !== before.remote.host || s.remote.port !== before.remote.port
    if (modeChanged) {
      log.info(s.mode === 'remote' ? `remote mode: using ${s.remote.host}:${s.remote.port}` : 'remote mode off: this machine runs its own agents')
      applyMode()
      // Everything on screen came from the old source: start the window over.
      setTimeout(() => win?.webContents.reload(), 200)
    } else void host.apply()
    updateTray()
    schedulePolling()
    void refreshBoard()
    return { ...effectiveSettings(), ...(saveError ? { saveError } : {}) }
  })
  ipcMain.handle('remote:status', () => remote.view())
  // What to paste into Claude Desktop's config. Never includes the token (that's in mcp.json, for the bridge).
  ipcMain.handle('mcp:info', () => ({
    enabled: getSettings().mcp?.enabled !== false,
    running: !!mcp?.running,
    config: JSON.stringify(
      { mcpServers: { 'night-shift': { command: process.execPath, args: [mcpScript(), app.getPath('userData')], env: { ELECTRON_RUN_AS_NODE: '1' } } } },
      null,
      2
    )
  }))
  ipcMain.handle('remote:test', async (_e, t: RemoteTarget) => {
    const target = { host: String(t?.host ?? '').trim(), port: Number(t?.port) || 0 }
    if (!target.host || !target.port) return { error: 'Enter the host name and port.' }
    try {
      const r = await hostRequest<{ name: string; appVersion: string; apiVersion: number; error?: string }>(target, 'GET', '/host', undefined, 8000)
      if (r.status === 403) return { error: `${target.host} refused this device. Is it signed in to Tailscale as you?` }
      if (r.status !== 200) return { error: r.body?.error ?? `The host answered ${r.status}.` }
      if (r.body.apiVersion !== HOST_API_VERSION) return { error: `${r.body.name} runs Night Shift ${r.body.appVersion}, which doesn't match this version. Update both.` }
      return { ok: true, name: r.body.name, appVersion: r.body.appVersion, apiVersion: r.body.apiVersion }
    } catch (err) {
      return { error: `${(err as Error).message}. Check that Tailscale is on here, and that Night Shift is running on the host with Settings › Remote access set to Host.` }
    }
  })
  ipcMain.handle('host:status', () => host.view())
  ipcMain.handle('automations:status', () => (remoteMode() ? viaHost('GET', '/automations/status').then((r) => ('error' in (r as object) ? {} : r)) : scheduler.view()))
  ipcMain.handle('automations:runNow', (_e, id: string) => (remoteMode() ? viaHost('POST', `/automations/${encodeURIComponent(id)}/run-now`) : scheduler.runNow(id)))
  ipcMain.handle('settings:export', async () => {
    const opts: Electron.SaveDialogOptions = {
      title: 'Export Night Shift settings',
      defaultPath: join(app.getPath('documents'), 'night-shift-settings.yml'),
      filters: [{ name: 'Night Shift settings', extensions: ['yml', 'yaml'] }]
    }
    const res = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
    if (res.canceled || !res.filePath) return null
    try {
      exportSettings(getSettings(), res.filePath)
      return { path: res.filePath }
    } catch (err) {
      return { error: `Couldn't write the file: ${(err as Error).message}` }
    }
  })
  let pendingImport: string | null = null
  ipcMain.handle('settings:importPreview', async () => {
    const opts: Electron.OpenDialogOptions = {
      title: 'Import Night Shift settings',
      properties: ['openFile'],
      filters: [{ name: 'Night Shift settings', extensions: ['yml', 'yaml', 'json'] }]
    }
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    const path = res.filePaths[0]
    if (res.canceled || !path) return null
    try {
      const groups = readImportGroups(path, getSettings())
      if (!groups.length) return { error: 'That file has nothing to import.' }
      pendingImport = path
      return {
        fileName: basename(path),
        groups: groups.map(({ key, label, summary, notes, update }) => ({
          key,
          label,
          summary,
          notes,
          empty: update.projects?.length === 0 || update.automations?.length === 0
        }))
      }
    } catch (err) {
      return { error: (err as Error).message }
    }
  })
  ipcMain.handle('settings:importApply', (_e, keys: ImportGroupKey[]) => {
    if (!pendingImport) return { error: 'Pick the file again.' }
    if (!Array.isArray(keys) || !keys.length) return { error: 'Nothing selected to import.' }
    try {
      const current = getSettings()
      const { update, notes } = combineGroups(readImportGroups(pendingImport, current), keys, current)
      const settings = updateSettings(update)
      runner.limitChanged()
      pendingImport = null
      schedulePolling()
      void refreshBoard()
      send('automations', scheduler.view())
      return { settings: { ...settings, ...effectiveSettings() }, notes }
    } catch (err) {
      return { error: (err as Error).message }
    }
  })
  ipcMain.handle('board:get', () => board)
  ipcMain.handle('issue:update', async (_e, issueId: string, update: IssueUpdate) => {
    const key = getLinearKey()
    if (!key) return { error: 'Add your Linear API key in Settings.' }
    if (!board.issues.some((i) => i.id === issueId)) return { error: 'That ticket is no longer on the board.' }
    const input = cleanUpdate(update)
    if (typeof input === 'string') return { error: input }
    try {
      await updateIssue(key, issueId, input)
    } catch (err) {
      // Put Linear's version back on the board so the card doesn't show a change that didn't happen.
      await syncIssue(key, issueId).catch(() => send('board', board))
      return { error: `Linear: ${(err as Error).message}` }
    }
    try {
      await syncIssue(key, issueId)
    } catch {
      void refreshBoard()
    }
    return { ok: true }
  })
  ipcMain.handle('board:refresh', () => refreshBoard())
  // Editing from the panel. The text checks are loose on purpose: Linear has its own limits.
  const textEdit = (v: unknown): { title: string; body: string; base: { title: string; body: string }; overwrite: boolean } | string => {
    const r = (v ?? {}) as Record<string, unknown>
    const b = (r.base ?? {}) as Record<string, unknown>
    if (typeof r.title !== 'string' || typeof r.body !== 'string' || typeof b.title !== 'string' || typeof b.body !== 'string') return 'Nothing to save.'
    if (!r.title.trim()) return 'The title can’t be empty.'
    if (r.body.length > 500_000) return 'That text is too long for Linear.'
    return { title: r.title.trim().slice(0, 1000), body: r.body, base: { title: b.title, body: b.body }, overwrite: r.overwrite === true }
  }
  const CONFLICT = 'This was changed in Linear since you started editing. Reload to see the new version, or save anyway to replace it.'
  ipcMain.handle('issue:editText', async (_e, issueId: string, edit: unknown) => {
    const key = getLinearKey()
    if (!key) return { error: 'Add your Linear API key in Settings.' }
    if (!board.issues.some((i) => i.id === issueId)) return { error: 'That ticket is no longer on the board.' }
    const e = textEdit(edit)
    if (typeof e === 'string') return { error: e }
    try {
      const r = await editIssueText(key, issueId, { title: e.title, description: e.body }, e.base, e.overwrite)
      if ('conflict' in r) return { conflict: true, error: CONFLICT }
      log.info(`edited the description of ${board.issues.find((i) => i.id === issueId)?.identifier ?? issueId}`)
    } catch (err) {
      return { error: `Linear: ${(err as Error).message}` }
    }
    await syncIssue(key, issueId).catch(() => void refreshBoard())
    return { ok: true }
  })
  ipcMain.handle('issue:editDoc', async (_e, issueId: string, documentId: unknown, edit: unknown) => {
    const key = getLinearKey()
    if (!key) return { error: 'Add your Linear API key in Settings.' }
    if (!board.issues.some((i) => i.id === issueId)) return { error: 'That ticket is no longer on the board.' }
    if (typeof documentId !== 'string' || !documentId) return { error: 'No document to save.' }
    const e = textEdit(edit)
    if (typeof e === 'string') return { error: e }
    try {
      const cur = await currentDocument(key, documentId)
      if (cur.issueId !== issueId) return { error: 'That document isn’t attached to this ticket.' }
      if (!e.overwrite && (!sameText(cur.title, e.base.title) || !sameText(cur.content, e.base.body))) return { conflict: true, error: CONFLICT }
      await editDocument(key, documentId, { title: e.title, content: e.body })
      log.info(`edited document "${e.title}" on ${board.issues.find((i) => i.id === issueId)?.identifier ?? issueId}`)
      return { ok: true }
    } catch (err) {
      return { error: `Linear: ${(err as Error).message}` }
    }
  })
  ipcMain.handle('issue:upload', async (_e, issueId: string, file: unknown, attach: unknown) => {
    const key = getLinearKey()
    if (!key) return { error: 'Add your Linear API key in Settings.' }
    if (!board.issues.some((i) => i.id === issueId)) return { error: 'That ticket is no longer on the board.' }
    const f = (file ?? {}) as { name?: unknown; type?: unknown; bytes?: unknown }
    if (typeof f.name !== 'string' || !(f.bytes instanceof Uint8Array)) return { error: 'Nothing to upload.' }
    if (f.bytes.length > 50_000_000) return { error: `${f.name} is over 50 MB.` }
    const name = f.name.replace(/[\\/:*?"<>|]+/g, '_').slice(0, 200) || 'file'
    try {
      const url = await uploadToLinear(key, { name, type: typeof f.type === 'string' ? f.type : '', data: Buffer.from(f.bytes) })
      log.info(`uploaded ${name} (${Math.round(f.bytes.length / 1024)} KB) to Linear`)
      if (attach === true) {
        try {
          await attachToIssue(key, issueId, url, name)
        } catch (err) {
          return { url, attachError: (err as Error).message }
        }
      }
      return { url }
    } catch (err) {
      return { error: `Linear: ${(err as Error).message}` }
    }
  })
  ipcMain.handle('issue:detail', async (_e, issueId: string) => {
    const key = getLinearKey()
    if (!key) return { error: 'Add your Linear API key in Settings.' }
    if (!board.issues.some((i) => i.id === issueId)) return { error: 'That ticket is no longer on the board.' }
    try {
      return await fetchIssueDetail(key, issueId)
    } catch (err) {
      return { error: `Linear: ${(err as Error).message}` }
    }
  })
  // The panel's refresh: this one ticket from Linear, straight onto the board.
  ipcMain.handle('issue:sync', async (_e, issueId: string) => {
    const key = getLinearKey()
    if (!key) return { error: 'Add your Linear API key in Settings.' }
    if (!board.issues.some((i) => i.id === issueId)) return { error: 'That ticket is no longer on the board.' }
    try {
      await syncIssue(key, issueId)
      return { ok: true }
    } catch (err) {
      return { error: `Linear: ${(err as Error).message}` }
    }
  })
  ipcMain.handle('issue:relations', async (_e, issueId: string) => {
    const key = getLinearKey()
    if (!key) return { error: 'Add your Linear API key in Settings.' }
    if (!board.issues.some((i) => i.id === issueId)) return { error: 'That ticket is no longer on the board.' }
    try {
      return await fetchIssueRelations(key, issueId)
    } catch (err) {
      return { error: `Linear: ${(err as Error).message}` }
    }
  })
  ipcMain.handle('github:prs', async (_e, urls: unknown, refresh?: boolean, live?: boolean) => {
    const list = (Array.isArray(urls) ? urls : []).filter((u): u is string => typeof u === 'string' && boardPrs().has(u))
    if (!remoteMode()) return githubPrsHere(list, Boolean(refresh), Boolean(live))
    // A remote asks the host, so the machines share one set of GitHub calls. Only when the host can't
    // answer (no token there, or an older Night Shift) does this machine ask GitHub with its own token.
    const r = await viaHost<{ statuses: Record<string, unknown>; error?: string }>('POST', '/github/prs', { urls: list, refresh: Boolean(refresh), live: Boolean(live) })
    const hostFailed = 'error' in r && !('statuses' in r && Object.keys(r.statuses).length)
    if (hostFailed && getGithubToken() && !/rate limit/i.test(r.error ?? '')) return githubPrsHere(list, Boolean(refresh), Boolean(live))
    return 'statuses' in r ? r : { statuses: {}, error: r.error }
  })
  ipcMain.handle('github:cancelChecks', async (_e, url: unknown) => {
    if (typeof url !== 'string' || !boardPrs().has(url)) return { error: 'That pull request is not linked to a ticket on the board.' }
    try {
      const r = await cancelPrChecks(getGithubToken(), url)
      log.info(`cancelled ${r.cancelled} workflow runs on ${url}`)
      return { ok: true, ...r }
    } catch (err) {
      return { error: (err as Error).message }
    }
  })
  ipcMain.handle('github:files', async (_e, url: unknown) => {
    if (typeof url !== 'string' || !boardPrs().has(url)) return { error: 'That pull request is not linked to a ticket on the board.' }
    try {
      return await fetchPrFiles(getGithubToken(), url)
    } catch (err) {
      return { error: (err as Error).message }
    }
  })
  ipcMain.handle('github:review', async (_e, url: unknown, event: unknown, body: unknown, comments: unknown, commitId: unknown) => {
    if (typeof url !== 'string' || !boardPrs().has(url)) return { error: 'That pull request is not linked to a ticket on the board.' }
    if (event !== 'APPROVE' && event !== 'REQUEST_CHANGES' && event !== 'COMMENT') return { error: 'Unknown review type.' }
    const text = typeof body === 'string' ? body.slice(0, 60_000) : ''
    const side = (v: unknown): 'LEFT' | 'RIGHT' | null => (v === 'LEFT' || v === 'RIGHT' ? v : null)
    const lines: PrDraftComment[] = (Array.isArray(comments) ? comments : []).slice(0, 200).flatMap((c): PrDraftComment[] => {
      const r = (c ?? {}) as Record<string, unknown>
      if (typeof r.path !== 'string' || typeof r.body !== 'string' || !r.body.trim()) return []
      if (r.onFile === true) return [{ path: r.path, side: 'RIGHT' as const, line: 0, body: r.body.slice(0, 60_000), onFile: true }]
      const s = side(r.side)
      const line = Number(r.line)
      if (!s || !Number.isInteger(line) || line < 1) return []
      const start = Number(r.startLine)
      return [{ path: r.path, side: s, line, body: r.body.slice(0, 60_000), ...(Number.isInteger(start) && start >= 1 && start < line ? { startLine: start, startSide: side(r.startSide) ?? s } : {}) }]
    })
    // Never drop a comment quietly: the screen clears its drafts once this says yes.
    const given = Array.isArray(comments) ? comments.length : 0
    if (lines.length !== given) return { error: `${given - lines.length} of ${given} comments aren't in a form GitHub takes, so nothing was posted.` }
    if (event !== 'APPROVE' && !text.trim() && !lines.length) return { error: 'Write a comment first.' }
    if (event === 'REQUEST_CHANGES' && !text.trim() && !lines.length) return { error: 'Say what to change.' }
    try {
      await submitPrReview(getGithubToken(), url, event, text, lines, typeof commitId === 'string' && /^[0-9a-f]{7,40}$/.test(commitId) ? commitId : undefined)
      log.info(`reviewed ${url}: ${event}${lines.length ? ` with ${lines.length} comments` : ''}`)
      return { ok: true, posted: lines.length }
    } catch (err) {
      return { error: (err as Error).message }
    }
  })
  ipcMain.handle('github:merge', async (_e, url: unknown) => {
    if (typeof url !== 'string' || !boardPrs().has(url)) return { error: 'That pull request is not linked to a ticket on the board.' }
    try {
      await mergePr(getGithubToken(), url)
      log.info(`merged ${url}`)
      return { ok: true }
    } catch (err) {
      return { error: (err as Error).message }
    }
  })
  ipcMain.handle('linear:image', async (_e, url: string) => {
    const key = getLinearKey()
    if (!key || typeof url !== 'string') return null
    return fetchLinearImage(key, url).catch(() => null)
  })
  ipcMain.handle('steps:get', async () => {
    if (!remoteMode()) return stepsHere()
    const r = await viaHost<StepsFile>('GET', '/actions')
    return 'error' in r ? { path: null, sets: [], error: r.error } : r
  })
  ipcMain.handle('steps:save', (_e, sets: StepSet[], revs?: Record<string, string>) => {
    if (!Array.isArray(sets)) return { error: 'Nothing to save.' }
    return remoteMode() ? viaHost('POST', '/actions', { sets, revs }) : saveStepsHere(sets, revs, thisMachine())
  })
  ipcMain.handle('steps:open', async () => {
    if (remoteMode()) return // the file is on the host
    const path = stepsFilePath()
    if (!existsSync(path)) {
      mkdirSync(dirname(path), { recursive: true })
      writeFileSync(path, starterSteps())
    }
    await shell.openPath(path)
  })
  ipcMain.handle('usage:get', (_e, days: number, refresh?: boolean) =>
    remoteMode() ? viaHostOrThrow('GET', `/usage?days=${Number(days) || 30}${refresh ? '&refresh=1' : ''}`) : usageHere(days, Boolean(refresh))
  )
  ipcMain.handle('usage:tickets', (_e, days: number, refresh?: boolean) => {
    const projectId = selectionKey(getSettings().activeProjectIds) || null
    return remoteMode()
      ? viaHostOrThrow('GET', `/ticket-stats?days=${Number(days) || 30}${projectId ? `&projectId=${encodeURIComponent(projectId)}` : ''}${refresh ? '&refresh=1' : ''}`)
      : ticketStatsHere(days, projectId, Boolean(refresh))
  })
  ipcMain.handle('usage:ticket-cost', async (_e, issueId: unknown) => {
    if (typeof issueId !== 'string' || !issueId) return { error: 'No ticket.' }
    try {
      return remoteMode() ? await viaHostOrThrow('GET', `/ticket-cost?issueId=${encodeURIComponent(issueId)}`) : await ticketCostHere(issueId)
    } catch (err) {
      return { error: (err as Error).message }
    }
  })
  ipcMain.handle('usage:ticket-cost-detail', async (_e, issueId: unknown) => {
    if (typeof issueId !== 'string' || !issueId) return { error: 'No ticket.' }
    try {
      return remoteMode() ? await viaHostOrThrow('GET', `/ticket-cost-detail?issueId=${encodeURIComponent(issueId)}`) : await ticketCostDetail(runner.list(), issueId)
    } catch (err) {
      return { error: (err as Error).message }
    }
  })
  ipcMain.handle('usage:factory', async (_e, weeks: unknown) => {
    try {
      return remoteMode() ? await viaHostOrThrow('GET', `/factory?weeks=${Number(weeks) || 12}`) : await factoryHere(Number(weeks))
    } catch (err) {
      return { error: (err as Error).message }
    }
  })
  ipcMain.handle('usage:markers', async (_e, markers: unknown) => {
    try {
      return remoteMode() ? await viaHostOrThrow('POST', '/markers', { markers }) : saveMarkersHere(markers)
    } catch (err) {
      return { error: (err as Error).message }
    }
  })
  // A background rebuild finished: show it on the usage page now, not on its next ask.
  onTicketStatsUpdated((days, projectId, stats) => {
    if (!remoteMode() && (projectId ?? '') === selectionKey(getSettings().activeProjectIds)) send('ticket-stats', days, stats)
  })
  ipcMain.handle('usage:progress', () => (remoteMode() ? viaHost('GET', '/usage/progress').then((r) => (r && 'error' in (r as object) ? null : r)) : usageProgress()))
  ipcMain.handle('limits:get', () => (remoteMode() ? viaHost('GET', '/limits').then((r) => (r && 'error' in (r as object) ? null : r)) : getLimits()))
  ipcMain.handle('update:state', () => updateState())
  ipcMain.handle('update:install', () => installUpdateNow())
  ipcMain.handle('update:check', () => checkForUpdatesNow())
  ipcMain.handle('limits:check', () => (remoteMode() ? viaHost('POST', '/limits/check') : checkLimits(getSettings().repoPath)))
  ipcMain.handle('runs:get', async () => {
    if (!remoteMode()) return runner.list()
    const r = await viaHost<Run[]>('GET', '/runs')
    return Array.isArray(r) ? r : []
  })
  ipcMain.handle('runs:start', (_e, issueId: string, setName?: string, prompt?: string) =>
    remoteMode() ? viaHost('POST', '/runs', { issueId, setName, prompt }) : startRunHere(issueId, setName, prompt)
  )
  // A global action from the Run menu: no ticket, runs from the base branch.
  ipcMain.handle('runs:startGlobal', (_e, name: string) => (remoteMode() ? viaHost('POST', '/runs/global', { name }) : startGlobalHere(name)))
  ipcMain.handle('runs:startChat', (_e, projectId: string | null, prompt: string) =>
    remoteMode() ? viaHost('POST', '/runs/chat', { projectId, prompt }) : startChatHere(projectId ?? null, String(prompt ?? ''))
  )
  const runPath = (id: string, what: string): string => `/runs/${encodeURIComponent(String(id))}/${what}`
  ipcMain.handle('runs:stop', (_e, runId: string) => (remoteMode() ? viaHost('POST', runPath(runId, 'stop')) : runner.stop(runId)))
  ipcMain.handle('runs:reply', (_e, runId: string, text: string) =>
    remoteMode() ? viaHost('POST', runPath(runId, 'reply'), { text: String(text ?? '') }) : runner.reply(runId, String(text ?? ''))
  )
  ipcMain.handle('runs:finishStep', (_e, runId: string) => (remoteMode() ? viaHost('POST', runPath(runId, 'finish-step')) : runner.finishStep(runId)))
  ipcMain.handle('runs:continue', (_e, runId: string, text: string) =>
    remoteMode() ? viaHost('POST', runPath(runId, 'continue'), { text: String(text ?? '') }) : runner.continueRun(runId, String(text ?? ''))
  )
  ipcMain.handle('runs:openLog', async (_e, runId: string) => {
    if (remoteMode()) return // the file is on the host; the log view shows all of it
    const run = runner.get(runId)
    if (run) await shell.openPath(run.logFile)
  })
  // Read synchronously: the runner appends to the file before it sends each chunk, so
  // chunks the renderer gets after this reply are exactly the ones not in the file yet.
  ipcMain.handle('runs:readLog', async (_e, runId: string) => {
    if (!remoteMode()) return readLogHere(runId, 4 * 1024 * 1024) ?? ''
    const r = await remote.text(runPath(runId, 'log'))
    return typeof r === 'string' ? r : `[${r.error}]`
  })
  ipcMain.handle('dialog:pickFolder', async (_e, startAt?: string) => {
    const opts: Electron.OpenDialogOptions = {
      title: 'Choose the repo agents work in',
      properties: ['openDirectory'],
      defaultPath: startAt && existsSync(startAt) ? startAt : undefined
    }
    const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    return res.canceled ? null : res.filePaths[0] ?? null
  })
  ipcMain.handle('git:branches', (_e, repoPath: string, fetch?: boolean) => listBranches(repoPath, Boolean(fetch)))
  // Runs going, on the taskbar icon: Windows shows the window's drawn badge as an overlay; macOS
  // and Linux have a badge count of their own.
  ipcMain.on('taskbar:count', (_e, dataUrl: string | null, count: number) => {
    if (process.platform === 'win32') {
      win?.setOverlayIcon(dataUrl && count > 0 ? nativeImage.createFromDataURL(dataUrl) : null, count > 0 ? `${count} ${count === 1 ? 'run' : 'runs'} going` : '')
    } else app.setBadgeCount(Math.max(0, count))
  })
  ipcMain.handle('open:url', async (_e, url: string) => {
    if (/^https:\/\//.test(url)) await shell.openExternal(url)
  })
}

function createWindow(): void {
  // Open large: most of the screen, so the board and usage page have room.
  const area = screen.getPrimaryDisplay().workAreaSize
  win = new BrowserWindow({
    width: Math.max(960, Math.round(area.width * 0.94)),
    height: Math.max(600, Math.round(area.height * 0.92)),
    center: true,
    minWidth: 960,
    minHeight: 600,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#161513' : '#F5F4F1',
    title: 'Night Shift',
    icon: appIcon,
    autoHideMenuBar: true,
    // No Windows title bar: the app's own top bars are the drag area, and the minimize, maximize and
    // close buttons are drawn over their right end (see --wco in styles.css).
    titleBarStyle: 'hidden',
    titleBarOverlay: titleBarColors(),
    webPreferences: {
      preload: join(__dirname, '../preload/index.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false
    }
  })
  // The keyboard's Back key and the mouse's back button arrive on Windows as app commands, not key presses.
  win.on('app-command', (_e, cmd) => {
    if (cmd === 'browser-backward') win?.webContents.send('nav-back')
  })
  win.on('focus', () => {
    win?.flashFrame(false)
    syncIfStale()
  })
  if (process.env['ELECTRON_RENDERER_URL']) {
    void win.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    void win.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

app.whenReady().then(async () => {
  if (!(await waitForLock())) return app.quit()
  getSettings()
  migrateLooseSecrets() // encrypt any key an older build left in the settings file as plain text
  // Windows only shows notifications for apps with an ID (matches the installer's appId).
  if (process.platform === 'win32') app.setAppUserModelId('dev.dylanyoung.nightshift')
  loadLimits(join(app.getPath('userData'), 'runs', 'logs'))
  measureSoon(60_000)
  if (getSettings().mode !== 'remote') keepClaudeLogs(getSettings().keepRunsDays)
  onLimitsChange((l) => send('limits', l))
  registerIpc()
  applyMcp()
  nativeTheme.themeSource = getSettings().theme
  if (!HEADLESS) createWindow()
  updateTray()
  log.info(`Night Shift ${app.getVersion()} started${app.isPackaged ? '' : ' (development)'}`)
  startUpdater((st) => send('update', st))
  nativeTheme.on('updated', () => {
    win?.setBackgroundColor(nativeTheme.shouldUseDarkColors ? '#161513' : '#F5F4F1')
    win?.setTitleBarOverlay(titleBarColors())
  })
  // A fresh board from the last session is used as is; an older one shows while the new one loads.
  if (!loadBoardCache()) void refreshBoard()
  applyMode()
  schedulePolling()
  // Schedules are checked every 30s; watch automations also check after each Linear sync.
  setInterval(tickAutomations, 30_000)
  // The usage page's ticket numbers are kept current in the background.
  setInterval(() => refreshTicketStats(ticketCtx), TICKET_STATS_EVERY)
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

app.on('will-quit', () => mcp?.stop())

// A host keeps running with no window (started headless at sign-in, or the window was closed);
// the tray icon opens it again or quits.
app.on('window-all-closed', () => {
  // A development copy always quits with its window, so it can't linger in the tray running old code.
  if (!DEV && (HEADLESS || (getSettings().host.enabled && !remoteMode()))) return updateTray()
  if (process.platform !== 'darwin') app.quit()
})

let tray: Tray | null = null
function updateTray(): void {
  const wanted = HEADLESS || (getSettings().host.enabled && !remoteMode())
  if (!wanted) {
    tray?.destroy()
    tray = null
    return
  }
  if (!tray) {
    tray = new Tray(nativeImage.createFromPath(appIcon).resize({ width: 16, height: 16 }))
    tray.on('click', showWindow)
  }
  tray.setToolTip(`Night Shift${host.view().state === 'listening' ? ` · host for remotes on port ${host.view().port}` : ''}`)
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: 'Open Night Shift', click: showWindow },
      { type: 'separator' },
      { label: 'Quit Night Shift', click: () => app.exit(0) }
    ])
  )
}

function showWindow(): void {
  if (!win || win.isDestroyed()) createWindow()
  else {
    if (win.isMinimized()) win.restore()
    win.show()
    win.focus()
  }
}

