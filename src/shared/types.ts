import type { RunGuard } from './runGuards'
// Types shared by the main process, preload and renderer.

// nightshift: Night Shift creates the worktree at worktreePath before the steps run.
// agent: Night Shift creates nothing; the agent sets up its own worktree (or none).
export type WorktreeMode = 'nightshift' | 'agent'

export const DEFAULT_WORKTREE_PATH = '$REPO/.claude/worktrees/$ID'
// How long runs stay in the history (and Claude Code's session logs at least as long).
export const DEFAULT_KEEP_RUNS_DAYS = 90
export const MIN_KEEP_RUNS_DAYS = 7
export const MAX_KEEP_RUNS_DAYS = 365
export const MAX_RUNS_KEPT = 10_000 // a ceiling on the history's length, whatever the days

// Headless `claude -p` can't show permission prompts, so anything not pre-allowed is refused.
// Auto mode approves safe actions without asking; the Linear connector is allowed outright.
// stream-json + verbose make Claude report each step as it happens, so the live log shows its work.
// The built-in action on every ticket: you type a prompt and Claude runs it (one Claude step).
export const ASK_AGENT_ACTION = 'Ask agent'
export const CLAUDE_RUN_FLAGS = '--permission-mode auto --allowedTools mcp__claude_ai_Linear --output-format stream-json --verbose'
export const DEFAULT_CLAUDE_COMMAND = `claude -p "/build $TICKET" ${CLAUDE_RUN_FLAGS}`

export interface WorktreeConfig {
  mode?: WorktreeMode
  path?: string // template, e.g. "D:/worktrees/$ID"; relative paths are inside the repo
}

// A Night Shift project: a named slice of the team's tickets, linked to Linear projects.
export interface NightShiftProject {
  id: string
  name: string
  linearProjectIds: string[] // tickets in any of these Linear projects are shown
  repoPath?: string // the checkout its tickets' agents work in; empty = Settings' repo path
  baseBranch?: string // the branch its worktrees start from; empty = Settings' base branch
  color?: string // #rrggbb, picked in Projects; none = a color from PROJECT_COLORS by its place in the list
  icon?: string // one of ACTION_ICONS (shared/actionIcons.ts); none shows a colored square
}

// An automation starts runs for tickets in its states, using each state's set of steps.
//   schedule: fires every N minutes (optionally on set days / hours), up to N tickets each time,
//             optionally stopping after a set number of runs.
//   watch:    checks on every Linear sync and picks tickets up as they arrive, at any time or
//             within set hours; once per arrival, or any number of times with a cooldown.
export type AutomationMode = 'schedule' | 'watch'

export interface Automation {
  id: string
  name: string
  enabled: boolean
  mode: AutomationMode
  projectId: string | null // Night Shift project to take tickets from; null = all of the team
  states: string[] // Linear state names
  stepSet: string | null // which set to run when a state has several; null = the state's first set
  kind?: 'tickets' | 'global' // global: runs a global action (no tickets) on a schedule; missing = tickets
  globalAction?: string | null // kind global: the global action's name
  runner: 'local' // 'cloud' later
  days: number[] // 0 = Sunday ... 6 = Saturday; empty = every day
  window: { start: string; end: string } | null // 'HH:MM' local time; start > end crosses midnight
  // schedule
  everyMinutes: number
  ticketsPerRun: number
  onlyIfTickets: boolean // an empty state doesn't use up the schedule; check again soon instead
  maxRuns: number | null // stop (switch off) after this many runs; null = no limit
  // watch
  perTicket: 'perArrival' | 'repeat' // once each time a ticket arrives, or any number of times
  cooldownHours: number // repeat: wait this long after a ticket's last run
  maxActive: number // watch: at most this many of its runs going at once
}

export interface AutomationStatus {
  lastRunAt?: number // schedule: last time it fired; watch: last time it picked a ticket up
  lastCheckedAt?: number
  nextRunAt?: number | null // schedule: null = as soon as it's allowed
  lastResult?: string
  runsDone?: number // schedule: times it has fired, for maxRuns
  seen?: Record<string, string> // watch: issue id -> state it was picked up in (cleared when it leaves)
}

// Board columns in the saved order. States not in the order (new in Linear, or never moved) keep
// their place next to the state that comes before them in Linear.
export function orderStates<T extends { name: string }>(states: T[], order: string[]): T[] {
  if (!order.length) return states
  const key = (n: string): string => n.toLowerCase()
  const byName = new Map(states.map((s) => [key(s.name), s]))
  const out: T[] = []
  for (const n of order) {
    const s = byName.get(key(n))
    if (s && !out.includes(s)) out.push(s)
  }
  states.forEach((s, i) => {
    if (out.includes(s)) return
    const before = states.slice(0, i).reverse().find((p) => out.includes(p))
    out.splice(before ? out.indexOf(before) + 1 : 0, 0, s)
  })
  return out
}

// This machine as a host for remote Night Shifts, over Tailscale. Per machine; never exported.
export interface HostSettings {
  enabled: boolean
  name: string // shown to remotes; empty = the Tailscale machine name
  port: number
  allowedLogins: string[] // extra Tailscale logins allowed; this machine's own Tailscale user always is
}
export const DEFAULT_HOST_PORT = 47615

export interface HostStatus {
  state: 'off' | 'waiting' | 'listening' | 'error' // waiting: for Tailscale to come up
  name?: string
  dnsName?: string // MagicDNS name, e.g. dylandesktop.tail1a8202.ts.net
  login?: string // the Tailscale user this machine is signed in as
  addresses: string[] // the Tailscale addresses it listens on
  port: number
  error?: string
  lastCaller?: { device: string; at: number }
}

// Remote mode: this machine uses another machine's Night Shift (the host) over Tailscale.
export interface RemoteTarget {
  host: string // MagicDNS name or Tailscale IP, e.g. dylandesktop.tail1a8202.ts.net
  port: number
}
export interface RemoteStatus {
  state: 'off' | 'connecting' | 'connected' | 'offline' | 'incompatible'
  host: string
  port: number
  name?: string // the host's name, once it answered
  appVersion?: string
  since?: number // offline: when it was last reachable (or when trying started)
  error?: string
}

// Items edited from more than one machine, kept on the host.
export interface SaveConflict {
  message: string
  items: { kind: 'action' | 'automation' | 'project' | 'setting'; key: string; name: string; by?: string; at?: number }[]
}

export interface Settings {
  linearTeamKey: string // e.g. "IGN"
  repoPath: string // local checkout of the repo agents work in
  baseBranch: string // branch new worktrees start from, e.g. "releases/nov-2026"
  worktreeMode: WorktreeMode
  worktreePath: string // template; $REPO $ID $TICKET $BRANCH are filled in
  pollSeconds: number // how often to check Linear
  maxConcurrent: number // local runs at once, across all states
  keepRunFiles: boolean // keep every run's log and folder; false deletes those of runs that leave the history
  keepRunsDays: number // runs stay in the history this many days (7-365); Claude Code's session logs are kept at least as long
  hiddenStateTypes: string[] // Linear state types left off the board
  columnOrder: string[] // board columns by state name, as arranged by dragging; empty = Linear's order
  columns: Record<string, ColumnSettings> // per board column, by state name
  projects: NightShiftProject[]
  activeProjectIds: string[] // the projects on the board; empty = every ticket in the team
  automations: Automation[]
  theme: 'system' | 'dark' | 'light' // this machine only; not in the exported file
  host: HostSettings // this machine only; not in the exported file
  mode: 'local' | 'remote' // remote: actions, runs and shared settings come from the host
  remote: RemoteTarget // the host, in remote mode
  boardRefreshMinutes: number // this machine: how often the board reloads from Linear
  mcp?: { enabled: boolean } // this machine: Claude Desktop can read the runs and read/edit the actions (local only)
  // Not stored; filled in when settings are read.
  sharedRevs?: Record<string, string> // revisions of the shared items, sent back with a save
  saveError?: { message: string; conflict?: SaveConflict } // the last save was refused (shared items)
  hasLinearKey: boolean // the key itself never leaves the main process
  hasGithubToken: boolean // likewise: for pull request status and merging
}

// The settings every machine shares (one copy, on the host), and the host machine's own.
export type SharedSettings = Pick<Settings, 'linearTeamKey' | 'baseBranch' | 'worktreeMode' | 'pollSeconds' | 'projects' | 'automations'>
export type HostMachineSettings = Pick<Settings, 'repoPath' | 'worktreePath' | 'maxConcurrent' | 'keepRunFiles' | 'keepRunsDays'>

// How one board column looks. Unset fields keep Linear's look.
export interface ColumnSettings {
  color?: string // #rrggbb, in place of the state's color in Linear
  muted?: boolean // greyed out: still shown and droppable, but set apart (On Hold, say)
}

export interface SettingsUpdate extends Partial<Omit<Settings, 'hasLinearKey' | 'hasGithubToken'>> {
  linearApiKey?: string
  githubToken?: string // '' removes it
}

export interface LinearState {
  id: string
  name: string
  type: string // backlog | unstarted | started | completed | canceled | triage
  position: number
  color: string
}

export interface LinearIssue {
  id: string
  identifier: string // IGN-644
  title: string
  url: string
  branchName: string
  stateId: string
  stateName: string
  labels: LinearLabel[]
  priority: number // 0 none, 1 urgent, 2 high, 3 medium, 4 low
  estimate: number | null
  createdAt: string
  sortOrder: number // manual order on the Linear board
  assignee: LinearPerson | null
  parent: { identifier: string; title: string } | null
  projectId: string | null // Linear project, if any
  milestone: { id: string; name: string } | null // the project milestone it belongs to
  blocked: boolean // another issue blocks this one
  blockedBy?: { id: string; identifier: string; title: string; done?: boolean }[] // tickets that block it (done: completed or canceled); missing when Linear didn't say
  subIssues: { done: number; total: number } | null
  relationCount?: number // parent + sub-issues + linked tickets; missing on data from older builds
  pullRequests: LinearPullRequest[]
  previewUrl: string | null // deploy preview link attached to the issue
  hasSpec?: boolean // a Linear document (the spec) is attached; missing on data from older builds
}

export interface LinearLabel {
  id: string
  name: string
  color: string
  groupId?: string | null // the label group it belongs to (e.g. Initiative, Area), if any
}

// A Linear label group, such as Initiative or Area. The board filters and groups by these.
export interface LabelGroup {
  id: string
  name: string
  color: string
}

export interface LinearPerson {
  id: string
  name: string
  avatarUrl: string | null
}

// What the card menus can offer, loaded with the board.
export interface TeamMeta {
  id: string
  estimates: { value: number; label: string }[] // empty when the team doesn't use estimates
  members: LinearPerson[]
  labels: LinearLabel[]
  labelGroups?: LabelGroup[] // groups that have labels, sorted by name
  projects: LinearProject[] // the team's Linear projects, for linking Night Shift projects
}

export interface LinearProject {
  id: string
  name: string
  color: string
  state: string // planned | started | paused | completed | canceled | backlog
  milestones: LinearMilestone[]
}

export interface LinearMilestone {
  id: string
  name: string
  targetDate: string | null
  sortOrder: number
}

// Fields the board can change. Sent to Linear as-is; null clears a field.
export interface TextEdit {
  title: string
  body: string
  base: { title: string; body: string }
  overwrite?: boolean
}
export type EditResult = { ok: true } | { conflict: true; error: string } | { error: string }

export interface IssueUpdate {
  stateId?: string
  priority?: number
  assigneeId?: string | null
  labelIds?: string[]
  estimate?: number | null
  projectMilestoneId?: string | null
}

export interface LinearPullRequest {
  number: string
  url: string
  status: 'open' | 'draft' | 'merged' | 'closed' | 'unknown'
}

// Live status of a pull request, read from GitHub with this machine's `gh` login.
export interface PrCheck {
  name: string
  state: 'pending' | 'success' | 'failure' | 'skipped'
  url: string | null
  startedAt?: number // ms; when GitHub started it (for a commit status, when it was set)
}
// A pull request's changed files, for the Code review tab. `patch` is GitHub's unified diff for the
// file (hunks only); it's missing for binary files and diffs too big for GitHub to send.
export interface PrFile {
  path: string
  previousPath?: string // set when renamed
  status: 'added' | 'removed' | 'modified' | 'renamed' | 'copied' | 'changed' | 'unchanged'
  additions: number
  deletions: number
  patch?: string
}
export interface PrFiles {
  url: string
  title: string
  headSha: string
  headRef: string
  baseRef: string
  author: string
  additions: number
  deletions: number
  changedFiles: number
  files: PrFile[]
  comments: PrLineComment[] // review comments already on the pull request
  reviewNotes?: { author: string; body: string; createdAt: string }[] // reviews' overall comments (non-empty)
  lastCommitAt?: string // when the branch's latest own commit (not a merge from the base) was made
}

// Review feedback still waiting for a fix: comments and overall review comments made since the branch's
// latest own commit. A review fix ends by pushing one, which is what settles the comments before it.
// Replies don't count (the agent answers threads with them).
export function pendingFeedback(f: Pick<PrFiles, 'comments' | 'reviewNotes' | 'lastCommitAt'>): number {
  const since = f.lastCommitAt ?? ''
  const after = (t: string): boolean => !since || t > since
  // The same text from the same person counts once (a comment posted twice is one thing to fix).
  const seen = new Set<string>()
  const once = (who: string, where: string, body: string): boolean => {
    const k = `${who}\n${where}\n${body.trim()}`
    if (seen.has(k)) return false
    seen.add(k)
    return true
  }
  const lines = f.comments.filter((c) => !c.replyTo && after(c.createdAt) && once(c.author, `${c.path}:${c.line ?? 'file'}`, c.body))
  const notes = (f.reviewNotes ?? []).filter((r) => after(r.createdAt) && once(r.author, '', r.body))
  return lines.length + notes.length
}
export type PrReviewEvent = 'APPROVE' | 'REQUEST_CHANGES' | 'COMMENT'
// A comment on a line (or a range of lines) of a file's diff. LEFT is the old side (removed lines),
// RIGHT the new side (added and unchanged lines). `line` is null when the comment is outdated.
export interface PrLineComment {
  id: number
  path: string
  side: 'LEFT' | 'RIGHT'
  line: number | null
  startLine?: number | null
  author: string
  body: string
  createdAt: string
  replyTo?: number
  onFile?: boolean // on the whole file, not a line (line is null then too, but it isn't outdated)
}
// A comment written here and sent with the review. onFile: on the whole file (side and line unused, line 0).
export interface PrDraftComment {
  path: string
  side: 'LEFT' | 'RIGHT'
  line: number
  startSide?: 'LEFT' | 'RIGHT'
  startLine?: number
  body: string
  onFile?: boolean
}

export interface PrStatus {
  url: string
  number: number
  state: 'open' | 'draft' | 'merged' | 'closed'
  // clean: ready to merge. conflicts: merge conflicts. behind: base branch has moved on (and the repo requires up to date).
  // blocked: branch protection (reviews or required checks). unstable: mergeable, but some checks failed. unknown: GitHub is still working it out.
  merge: 'clean' | 'conflicts' | 'behind' | 'blocked' | 'unstable' | 'unknown'
  // Set by the app, not GitHub: GitHub is working out again whether this can merge (another PR just
  // merged, or it says "unknown"). `merge` then holds the last answer it gave, which may be out of date.
  rechecking?: boolean
  review: 'approved' | 'changes_requested' | 'review_required' | null
  checks: { state: 'none' | 'pending' | 'success' | 'failure'; items: PrCheck[] }
  autoMerge: boolean
  headRef: string
  headSha?: string // the branch's latest commit, so views of its code know when to reload
  baseRef: string
  mergeMethod: 'squash' | 'merge' | 'rebase' // the first one the repo allows, in that order
}

// cleanup: removes the worktrees of tickets that are done or canceled in Linear (built in, no command)
// decision: runs a command; exit 0 takes its true branch, anything else its false branch
export type StepType = 'script' | 'claude' | 'linear' | 'cleanup' | 'decision'
// Step types a decision's branch can hold (no nested decisions, no cleanup).
export const BRANCH_STEP_TYPES = ['script', 'claude', 'linear'] as const
// A script step that exits with this code ends the run as done: the remaining steps are skipped.
// For a check step that decides nothing more is needed (e.g. whether Claude has anything to do).
// Scripts also get it as $NS_FINISH_CODE.
export const FINISH_RUN_EXIT_CODE = 78
export type OnFail = 'stop' | 'continue'

export interface StepDef {
  name: string
  type: StepType
  run?: string // shell command (script, claude)
  moveTo?: string // Linear state name (linear)
  cwd?: 'repo' | 'worktree' // default: worktree once it exists, else repo
  onFail?: OnFail
  only?: WorktreeMode // run this step only in that worktree mode
  // decision steps
  ifTrue?: DecisionBranch // exit code 0
  ifFalse?: DecisionBranch // any other exit code
  onError?: 'false' | 'fail' // the command couldn't run at all (not found): take the false branch (default) or fail the run
}

// One side of a decision: steps that run, then carry on with the step after the decision or end the run.
export interface DecisionBranch {
  steps: StepDef[]
  then?: 'continue' | 'end' // default continue
  endAs?: 'done' | 'failed' // with then: end (default failed)
}

// Every step of a set, branch steps included, in order.
export function allSteps(steps: StepDef[]): StepDef[] {
  return steps.flatMap((s) => (s.type === 'decision' ? [s, ...(s.ifTrue?.steps ?? []), ...(s.ifFalse?.steps ?? [])] : [s]))
}

// What a passed run does to its ticket. The first outcome whose pull request check matches wins.
export type OutcomePr = 'any' | 'ready' | 'draft' | 'none' | 'none-or-draft'
export const OUTCOME_PR: Record<OutcomePr, string> = {
  any: 'Any pull request, or none',
  ready: 'Open PR, not a draft',
  draft: 'Draft PR',
  none: 'No open PR',
  'none-or-draft': 'No PR, or a draft'
}
export interface Outcome {
  name: string
  pr?: OutcomePr // default any
  moveTo?: string // Linear state
  addLabel?: string
  comment?: string // posted on the ticket
  warn?: boolean // mark the run with a warning
}

// One set of steps, used by every Linear state listed in `states`. A state can have several
// sets; each shows as its own button (label) on the ticket's card.
export interface StepSet {
  name: string
  label?: string // button text; defaults to the name
  icon?: string // one of ACTION_ICONS (shared/actionIcons.ts); none shows the default play icon
  global?: boolean // not tied to a ticket: runs from the base branch, from the Run menu or an automation
  states: string[] // Linear state names (empty for a global action)
  worktree?: WorktreeConfig // overrides the Settings for runs of this set
  steps: StepDef[]
  onFailure?: OnFailure // what happens to the ticket in Linear when a run of this set fails
  skipWhen?: RunGuard[] // don't start on a ticket when any of these is true (shared/runGuards.ts)
  outcomes?: Outcome[] // after a passed run, the first that matches (not for global actions)
}

// When a run fails (not when you stop it): mark the ticket and send it back so it gets another run.
export interface OnFailure {
  moveTo?: string // Linear state to send the ticket back to, e.g. "Ready to Build"
  label?: string // label added while it's failing; removed when a run of this set succeeds
  comment?: boolean // post a comment with the failed step and the end of the log (default true)
  retries?: number // send it back at most this many times in a row; then leave it where it is (default 2)
}

export const DEFAULT_FAILURE_LABEL = 'Agent failed'
export const DEFAULT_FAILURE_RETRIES = 2

export interface StepsFile {
  path: string | null // where it was loaded from, null = built-in defaults
  sets: StepSet[]
  error?: string // the file couldn't be read; built-in defaults are in use
  problems?: string[] // the file loaded but has mistakes, e.g. a state in two sets
  revs?: Record<string, string> // each action's revision, sent back with a save
}

export type StepStatus = 'pending' | 'running' | 'waiting' | 'done' | 'failed' | 'skipped'
// waiting: a Claude step ended its turn needing you (a question, approval or a denied tool).
export type RunStatus = 'queued' | 'running' | 'waiting' | 'done' | 'failed' | 'stopped'

// Still going: counts toward run limits and blocks another run of the same ticket.
// A set of steps as a button: its name (to start it) and the text shown.
export interface StepChoice {
  name: string
  label: string
  icon?: string
  skipWhen?: RunGuard[] // the action's "don't run when" conditions
}

// The text on a set's button.
export function setLabel(set: { name: string; label?: string }): string {
  return set.label?.trim() || set.name
}

// What a global action's runs use in place of a ticket id, so one runs at a time per action.
export function globalRunKey(actionName: string): string {
  return `global:${actionName.trim().toLowerCase()}`
}

export function isActiveRun(status: RunStatus): boolean {
  return status === 'queued' || status === 'running' || status === 'waiting'
}

export interface RunStep {
  name: string
  type: StepType
  status: StepStatus
  startedAt?: number
  endedAt?: number
  command?: string
  sessionId?: string // Claude steps: the Claude Code session, so a finished run can be continued
  cwd?: string // where the step ran; a session can only be resumed from the same folder
  verdict?: boolean // decision steps: the branch it took
  branch?: 'true' | 'false' // a step of a decision's branch
}

// A finished run can be picked up again if one of its Claude steps has a session to resume.
export function resumableStep(run: Run): number {
  for (let i = run.steps.length - 1; i >= 0; i--) if (run.steps[i].sessionId && run.steps[i].cwd) return i
  return -1
}

export interface Run {
  id: string
  issueId: string // a global action's runs use globalRunKey(name) instead of a ticket id
  repo?: string // the checkout it works in, from the ticket's project when it started; missing = Settings' repo path
  base?: string // the base branch it started from, likewise
  global?: boolean // a global action: no ticket, runs from the base branch
  chat?: boolean // a chat from the Chat page (also global: no ticket); Claude works in the project's repo folder itself
  projectId?: string | null // chat: the Night Shift project it's about; null = Settings' repo
  prompt?: string // chat: the first message, as typed
  identifier: string
  title: string
  stepsName: string
  startedBy?: string // automation name, when one started it
  automationId?: string
  runner: 'local'
  status: RunStatus
  branch: string
  worktreeMode?: WorktreeMode // missing on runs from before this setting existed
  worktree: string // empty when the agent sets up the worktree
  steps: RunStep[]
  currentStep: number
  createdAt: number
  startedAt?: number
  endedAt?: number
  logFile: string
  logTail: string
  interactive?: boolean // the current Claude step accepts messages
  waiting?: { reason: string; since: number } | null // last part of the output, for the UI
  warning?: string // set by a passed run's outcome ("Warn on the run")
  outcome?: string // the outcome that matched a passed run
  usage?: RunUsage // what it cost, worked out from its Claude session logs once it finished (see factory.ts)
}

// One finished run's numbers for the factory cost charts, kept on the run so they can be charted
// without reading the session logs again. Includes the sub-agents its steps started.
export interface RunUsage {
  cost: number // US dollars at API list prices
  cacheWriteCost: number // the part of cost that was cache writes
  calls: number // API calls
  opusCalls: number // API calls made by an Opus model
  startContext: number | null // tokens the first Claude step was shown on its first API call; null: no Claude session found
  sessions: number // Claude sessions found for it
  missing: number // Claude sessions whose logs aren't on this machine
}

// A dated note drawn as a line on the factory cost charts ("IGN-1178 merged"), to compare before and after.
export interface UsageMarker {
  id: string
  date: string // YYYY-MM-DD
  note: string
}

// Week-by-week factory cost, from the runs' stored usage. Weeks start Monday; the last is this week, so far.
export interface FactoryWeek {
  week: string // Monday, YYYY-MM-DD
  runs: number
  cost: number
  avgCost: number | null // null: no runs that week
  avgCalls: number | null
  avgStartContext: number | null
  cacheWriteShare: number | null // cache writes as a share of cost, 0..1
  opusCallShare: number | null // share of API calls made by Opus, 0..1
}
export interface FactoryAction {
  name: string
  runs: number
  cost: number
  weeks: FactoryWeek[] // one per report week
  // The latest week's average starting context against the week before, when it grew more than 10%.
  contextAlert: { week: string; from: number; to: number; change: number } | null
}
export interface FactoryReport {
  generatedAt: number
  weeks: string[] // the Mondays covered, oldest first
  actions: FactoryAction[]
  perTicket: { week: string; tickets: number; avgCost: number | null }[] // tickets by the week of their last run
  markers: UsageMarker[]
  runs: number // runs counted
  unmeasured: number // finished runs in range whose Claude session logs aren't on this machine
}

export interface RepoBranches {
  isRepo: boolean
  root?: string // top of the checkout, when the picked folder is inside one
  current?: string // branch checked out there
  branches: { name: string; remote: boolean }[] // remote = exists on origin
  error?: string
}

export interface BoardData {
  states: LinearState[]
  issues: LinearIssue[]
  allStates?: LinearState[] // every team state, for the status menu; states holds the visible columns
  team?: TeamMeta | null
  projects?: NightShiftProject[] // the projects the issues were filtered by; empty or missing = the whole team
  fetchedAt: number | null
  error?: string
}

export type ImportGroupKey = 'linear' | 'repo' | 'worktrees' | 'runs' | 'projects' | 'automations'

export interface ImportPreview {
  fileName: string
  // empty: the file's list is empty, so importing it would clear this machine's list
  groups: { key: ImportGroupKey; label: string; summary: string; notes: string[]; empty: boolean }[]
}

// Claude Code token usage, read from the transcripts on this machine.
export interface TokenCounts {
  input: number
  output: number
  cacheWrite: number
  cacheRead: number
  messages: number
}
export interface UsageDay extends TokenCounts {
  date: string // YYYY-MM-DD, local time
  nightShift: number // tokens from sessions Night Shift started
}
export interface UsageSlice extends TokenCounts {
  name: string
}
export interface UsageReport {
  generatedAt: number
  days: number
  files: number
  sources: string[]
  today: TokenCounts
  week: TokenCounts // last 7 days including today
  period: TokenCounts // the chosen range
  nightShift: TokenCounts // the part of the range from Night Shift runs
  window: (TokenCounts & { start: number; end: number; perMinute: number }) | null // current 5-hour window
  daily: UsageDay[]
  byModel: UsageSlice[]
}

// What Night Shift's runs on one ticket used: tokens from their Claude sessions (sub-agents included)
// and what those would cost at Claude API list prices. Only runs started on this machine (or the
// host, in remote mode) count, since the session logs live there.
export interface RunCost extends TokenCounts {
  cost: number // US dollars at API list prices
  unpriced: number // tokens from models with no known price, left out of cost
  models: Record<string, number> // cost per model id
}
export interface TicketCost {
  total: RunCost
  runs: { runId: string; stepsName: string; startedAt?: number; cost: number; tokens: number }[] // newest first
  sessions: number // Claude sessions found for the runs
  missing: number // Claude steps whose session log isn't on this machine
}

// The Cost tab: every run on a ticket taken apart, from the runs' Claude session logs. Money is US
// dollars at Claude API list prices (an estimate of size, not a bill on a Claude plan).
export interface CostTokens {
  input: number
  output: number
  write5m: number // cache writes kept 5 minutes
  write1h: number // cache writes kept 1 hour (priced higher)
  cacheRead: number
  calls: number // API calls (assistant messages)
  cost: number
  costBy: { input: number; output: number; cacheWrite: number; cacheRead: number }
  unpriced: number // tokens from models with no known price, left out of cost
}
export interface AgentCost extends CostTokens {
  kind: 'step' | 'subagent'
  id: string // session id, or the sub-agent's id
  label: string // the step's name, or the sub-agent's description
  agentType?: string // sub-agents: the agent type (Explore, reviewer, …)
  model: string // the model that cost the most here
  models: Record<string, number> // cost per model
  modelCalls: Record<string, number> // API calls per model
  startedAt?: number
  endedAt?: number
  prompt: string // the first message it was given (shortened when long)
  promptChars: number // the first message's full length
  context: { start: number; peak: number; end: number; series: number[] } // context size per API call (tokens), series shortened to at most 80 points
  tools: { name: string; calls: number; resultChars: number }[] // most result text first
  subagents: AgentCost[]
}
export interface StepCostDetail {
  index: number
  name: string
  type: string
  status: string
  sessionId?: string
  agent: AgentCost | null // null: not a Claude step, or its log isn't on this machine
  missing: boolean // a Claude session whose log isn't on this machine
}
export interface RunCostDetail extends CostTokens {
  runId: string
  stepsName: string
  status: RunStatus
  startedAt?: number
  endedAt?: number
  steps: StepCostDetail[]
}
export interface TicketCostDetail {
  generatedAt: number
  total: CostTokens
  byModel: (CostTokens & { model: string })[] // most cost first
  byAgent: { name: string; kind: 'step' | 'subagent'; count: number; cost: number; tokens: number; models: Record<string, number> }[] // per step name and sub-agent type, most cost first
  runs: RunCostDetail[] // newest first
  missing: number // Claude sessions whose logs aren't on this machine
  findings: CostFinding[] // the Analyze checks, most cost first
}

// One thing the Analyze checks on the Cost tab flagged in a ticket's runs (scripted, no model call).
export type CostFindingKind = 'context' | 'repeat-command' | 'hook-retry' | 'unused-skill' | 'subagent' | 'opus-shell' | 'cache-write' | 'repeat-read'
export interface CostFinding {
  kind: CostFindingKind
  runId: string
  run: string // "Build · Dec 4, 3:12 PM"
  where?: string // the step (and sub-agent) it's in
  title: string
  numbers: string // the numbers behind it
  look: string // one line on what to look at
  cost: number // dollars it accounts for (an estimate for context it carried)
}

// Tickets completed in Linear, and what Night Shift's agents spent on them.
export interface TicketDone {
  identifier: string
  title: string
  completedAt: number
  estimate: number | null
  project?: string | null // Linear project name; missing in numbers saved before this was asked for
  runs: number // Night Shift runs on this ticket
  sessions: number // Claude sessions those runs started
  tokens: number // all tokens in those sessions
  output: number
  agentMs: number // time the runs were going
}
// Tickets completed in one day or week. agented/tokens/runs/sessions cover the ones with Night Shift runs.
export interface TicketBucket {
  count: number
  points: number
  agented: number
  tokens: number
  runs: number
  sessions: number
}
export interface TicketStats {
  generatedAt: number
  days: number
  error?: string
  today: number // completed since midnight
  thisWeek: number // completed since Monday
  lastWeek: number // the whole week before
  perDay?: number // tickets done per day over the 30 finished days before today, whatever the range
  daily: (TicketBucket & { date: string })[] // the chosen range, oldest first
  weekly: (TicketBucket & { start: string })[] // weeks starting Monday, oldest first
  tickets: TicketDone[] // the chosen range, newest first
  // over the tickets in the range that had at least one Night Shift run
  withAgents: number
  avgTokens: number
  avgOutput: number
  avgRuns: number
  avgSessions: number
  avgAgentMs: number
  tokensPerPoint: number | null
}

// Plan limits as /usage shows them, taken from Claude's own rate-limit reports.
export interface PlanWindow {
  utilization: number // 0..1
  resetsAt?: number // ms
  status?: string
}
export interface PlanLimits {
  seenAt: number // when Claude reported these
  source: 'run' | 'check'
  windows: Record<string, PlanWindow> // five_hour, seven_day, seven_day_opus, …
}

// A ticket linked to another, from the second ticket's point of view.
export interface IssueRelation {
  kind: 'parent' | 'child' | 'blocked-by' | 'blocks' | 'duplicates' | 'duplicated-by' | 'related'
  issue: { id: string; identifier: string; title: string; url: string; state: { name: string; type: string; color: string } }
}

// Everything the Linear detail panel shows for one ticket.
export interface IssueDetail {
  id: string
  identifier: string
  title: string
  url: string
  description: string // markdown
  state: { name: string; type: string; color: string }
  priority: number
  estimate: number | null
  dueDate: string | null
  createdAt: string
  updatedAt: string
  assignee: LinearPerson | null
  creator: LinearPerson | null
  labels: LinearLabel[]
  project: { name: string; color: string } | null
  milestone: { name: string } | null
  cycle: { number: number; name: string | null } | null
  parent: { identifier: string; title: string; url: string } | null
  children: { identifier: string; title: string; url: string; state: { name: string; type: string; color: string } }[]
  // Parent, blockers, blocked tickets, duplicates and related tickets (not sub-issues, which have their
  // own list). Missing on details cached by an older version.
  links?: IssueRelation[]
  attachments: { title: string; subtitle: string | null; url: string }[]
  comments: IssueComment[]
  documents: IssueDocument[] // Linear documents attached to the ticket, such as the Spec
  documentsError?: string // why documents couldn't be read
}
export interface IssueDocument {
  id: string
  title: string
  url: string
  content: string // markdown
  updatedAt: string
  updatedBy: string | null
}
export interface IssueComment {
  id: string
  body: string
  createdAt: string
  author: string
  avatarUrl: string | null
  parentId: string | null
}

// Auto-update progress, from the main process.
export interface UpdateState {
  status: 'dev' | 'idle' | 'checking' | 'downloading' | 'ready' | 'error'
  version: string // the version running now
  available?: string // the version being downloaded or ready to install
  percent?: number
  checkedAt?: number
  error?: string
}

export interface NightShiftApi {
  getSettings(): Promise<Settings>
  saveSettings(update: SettingsUpdate): Promise<Settings>
  exportSettings(): Promise<{ path: string } | { error: string } | null> // null = cancelled
  // Import in two steps: pick a file and see its parts, then apply the parts you keep.
  previewImport(): Promise<ImportPreview | { error: string } | null> // null = cancelled
  applyImport(keys: ImportGroupKey[]): Promise<{ settings: Settings; notes: string[] } | { error: string }>
  getBoard(): Promise<BoardData>
  refreshBoard(): Promise<BoardData>
  getSteps(): Promise<StepsFile>
  saveSteps(sets: StepSet[], revs?: Record<string, string>): Promise<StepsFile | { error: string; conflict?: SaveConflict }>
  openStepsFile(): Promise<void>
  getRuns(): Promise<Run[]>
  startRun(issueId: string, setName?: string, prompt?: string): Promise<Run | { error: string }> // setName picks one of the state's sets; prompt is for Ask agent
  startChat?(projectId: string | null, prompt: string): Promise<Run | { error: string }> // Chat page: ask Claude about a project's code
  startGlobalRun?(name: string): Promise<Run | { error: string }> // a global action, from the base branch
  stopRun(runId: string): Promise<void>
  openLog(runId: string): Promise<void>
  updateIssue(issueId: string, update: IssueUpdate): Promise<{ ok: true } | { error: string }>
  // Editing in the panel: the ticket's title and description, or one of its documents. `base` is the text
  // when editing started; the save is refused (conflict) if Linear's text changed since, unless overwrite.
  editIssueText?(issueId: string, edit: TextEdit): Promise<EditResult>
  editIssueDoc?(issueId: string, documentId: string, edit: TextEdit): Promise<EditResult>
  uploadToIssue?(issueId: string, file: { name: string; type: string; bytes: Uint8Array }, attach: boolean): Promise<{ url: string; attachError?: string } | { error: string }>
  readLog(runId: string): Promise<string>
  replyToRun(runId: string, text: string): Promise<{ ok: true } | { error: string }>
  finishRunStep(runId: string): Promise<{ ok: true } | { error: string }> // end the Claude session, carry on
  getHostStatus?(): Promise<HostStatus>
  getRemoteStatus?(): Promise<RemoteStatus>
  onRemoteStatus?(cb: (s: RemoteStatus) => void): () => void
  testRemote?(target: RemoteTarget): Promise<{ ok: true; name: string; appVersion: string; apiVersion: number } | { error: string }>
  onStepsChanged?(cb: () => void): () => void // the actions changed (on the host, or another machine)
  onHostStatus?(cb: (s: HostStatus) => void): () => void
  getUpdateState?(): Promise<UpdateState>
  checkForUpdates?(): Promise<UpdateState> // check the feed now (installed app only)
  onUpdateState?(cb: (s: UpdateState) => void): () => void
  installUpdate?(): Promise<void> // restart now and install the downloaded update
  getIssueDetail?(issueId: string): Promise<IssueDetail | { error: string }>
  syncIssue?(issueId: string): Promise<{ ok: true } | { error: string }> // re-read one ticket from Linear onto the board
  getIssueRelations?(issueId: string): Promise<IssueRelation[] | { error: string }>
  getPrStatuses?(urls: string[], refresh?: boolean, live?: boolean): Promise<{ statuses: Record<string, PrStatus>; error?: string }>
  mergePr?(url: string): Promise<{ ok: true } | { error: string }> // merge with the repo's method and delete the remote branch
  cancelPrChecks?(url: string): Promise<{ ok: true; cancelled: number; other: number } | { error: string }> // cancel the PR's running GitHub Actions runs
  getPrFiles?(url: string): Promise<PrFiles | { error: string }> // changed files and diffs, for the Code review tab
  reviewPr?(url: string, event: PrReviewEvent, body: string, comments?: PrDraftComment[], commitId?: string): Promise<{ ok: true; posted?: number } | { error: string }> // approve, request changes or comment, with line and file comments; posted: how many of them went
  linearImage?(url: string): Promise<string | null> // data: URL for an image uploaded to Linear
  getUsage?(days: number, refresh?: boolean): Promise<UsageReport>
  getTicketStats?(days: number, refresh?: boolean): Promise<TicketStats> // refresh: rebuild now and wait
  getTicketCost?(issueId: string): Promise<TicketCost | { error: string }> // tokens and API-price cost of the ticket's runs
  getTicketCostDetail?(issueId: string): Promise<TicketCostDetail | { error: string }> // the Cost tab: runs, steps and sub-agents taken apart
  getFactoryReport?(weeks: number): Promise<FactoryReport | { error: string }> // Usage › Factory cost
  saveUsageMarkers?(markers: UsageMarker[]): Promise<UsageMarker[] | { error: string }>
  onTicketStats?(cb: (days: number, stats: TicketStats) => void): () => void // a background rebuild finished
  onIssueSynced?(cb: (issueId: string) => void): () => void // one ticket was re-read from Linear (after a run step, an edit…)
  getMcpInfo?(): Promise<{ enabled: boolean; running: boolean; config: string }> // Claude Desktop's MCP setup
  getLimits?(): Promise<PlanLimits | null>
  checkLimits?(): Promise<PlanLimits | { error: string }>
  onLimits?(cb: (l: PlanLimits) => void): () => void
  usageProgress?(): Promise<{ done: number; total: number; scanning: boolean }>
  continueRun?(runId: string, text: string): Promise<{ ok: true } | { error: string }> // reply to a finished run: resume its Claude session (optional: older preloads lack it)
  onOpenRun(cb: (runId: string) => void): () => void // a notification was clicked
  onNavBack?(cb: () => void): () => void // the keyboard's Back key or the mouse's back button (Windows app command)
  getAutomationStatus(): Promise<Record<string, AutomationStatus>>
  runAutomationNow(id: string): Promise<{ ok: true; message: string } | { error: string }>
  onAutomationStatus(cb: (status: Record<string, AutomationStatus>) => void): () => void
  onSettings(cb: (settings: Settings) => void): () => void // whole log file (last 4 MB if bigger)
  openInBrowser(url: string): Promise<void>
  setTaskbarCount?(dataUrl: string | null, count: number): void // the taskbar icon's count of runs going (a drawn badge on Windows)
  pickFolder(startAt?: string): Promise<string | null>
  listBranches(repoPath: string, fetch?: boolean): Promise<RepoBranches>
  onBoard(cb: (board: BoardData) => void): () => void
  onRuns(cb: (runs: Run[]) => void): () => void
  onRunOutput(cb: (runId: string, chunk: string) => void): () => void
}
