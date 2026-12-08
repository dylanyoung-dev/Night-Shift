import { app } from 'electron'
import { ACTION_ICONS, DEFAULT_ACTION_ICON } from '../shared/actionIcons'
import { guardToYaml, parseGuards } from '../shared/runGuards'
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs'
import { dirname, join } from 'path'
import YAML from 'yaml'
import { BRANCH_STEP_TYPES, DEFAULT_CLAUDE_COMMAND, OUTCOME_PR, setLabel, type DecisionBranch, type OnFailure, type Outcome, type OutcomePr, type StepDef, type StepSet, type StepsFile, type WorktreeConfig } from '../shared/types'

// Actions are Night Shift's own settings, so they live with the app's data (next to settings.json),
// never in the repo the agents work in, where a checkout, clean or reset could remove them.
export function stepsFilePath(): string {
  return join(app.getPath('userData'), 'steps.yml')
}
// Where older versions kept them. Read once to bring them over, never written.
const LEGACY_RELATIVE_PATH = join('.nightshift', 'steps.yml')
function migrateLegacy(repoPath: string, path: string): void {
  if (existsSync(path) || !repoPath) return
  const old = join(repoPath, LEGACY_RELATIVE_PATH)
  if (!existsSync(old)) return
  try {
    mkdirSync(dirname(path), { recursive: true })
    copyFileSync(old, path)
  } catch {
    /* fall back to the defaults below */
  }
}

export const DEFAULT_SETS: StepSet[] = [
  {
    name: 'Build steps',
    states: ['Ready to Build'],
    steps: [
      { name: 'Create worktree', type: 'script', cwd: 'repo', run: 'git fetch origin $BASE && git worktree add $WORKTREE -b $BRANCH origin/$BASE', onFail: 'stop' },
      { name: 'Install packages', type: 'script', run: 'npm ci', onFail: 'stop', only: 'nightshift' },
      { name: 'Move to Building', type: 'linear', moveTo: 'Building', onFail: 'continue' },
      { name: 'Build', type: 'claude', run: DEFAULT_CLAUDE_COMMAND, onFail: 'stop' }
    ],
    onFailure: { moveTo: 'Ready to Build' }
  }
]

type Raw = Record<string, unknown>

const STEP_TYPES = ['script', 'claude', 'linear', 'cleanup', 'decision'] as const

function normalizeStep(raw: Raw, i: number, inBranch = false): StepDef {
  const known = (STEP_TYPES as readonly unknown[]).includes(raw.type) ? (raw.type as StepDef['type']) : raw.moveTo ? 'linear' : 'script'
  // A branch holds plain steps only: a nested decision or a cleanup becomes a script.
  const type: StepDef['type'] = inBranch && !(BRANCH_STEP_TYPES as readonly string[]).includes(known) ? 'script' : known
  const out: StepDef = {
    name: String(raw.name || (type === 'cleanup' ? 'Clean up worktrees' : `Step ${i + 1}`)),
    type,
    run: raw.run !== undefined && raw.run !== null ? String(raw.run) : undefined,
    moveTo: raw.moveTo !== undefined && raw.moveTo !== null ? String(raw.moveTo) : undefined,
    cwd: raw.cwd === 'repo' || raw.cwd === 'worktree' ? raw.cwd : undefined,
    onFail: raw.onFail === 'continue' ? 'continue' : 'stop',
    only: raw.only === 'nightshift' || raw.only === 'agent' ? raw.only : undefined
  }
  if (type === 'decision') {
    out.ifTrue = normalizeBranch(raw.ifTrue)
    out.ifFalse = normalizeBranch(raw.ifFalse)
    if (raw.onError === 'fail') out.onError = 'fail'
  }
  return out
}

function normalizeBranch(raw: unknown): DecisionBranch {
  const r = raw && typeof raw === 'object' ? (raw as Raw) : {}
  const out: DecisionBranch = { steps: (Array.isArray(r.steps) ? (r.steps as Raw[]) : []).map((st, i) => normalizeStep(st ?? {}, i, true)) }
  if (r.then === 'end') {
    out.then = 'end'
    out.endAs = r.endAs === 'done' ? 'done' : 'failed'
  }
  return out
}

function normalizeOutcomes(raw: unknown): Outcome[] {
  if (!Array.isArray(raw)) return []
  return (raw as Raw[])
    .filter((r) => r && typeof r === 'object')
    .map((r, i) => {
      const text = (v: unknown): string | undefined => (typeof v === 'string' && v.trim() ? v.trim() : undefined)
      const pr = typeof r.pr === 'string' && r.pr in OUTCOME_PR && r.pr !== 'any' ? (r.pr as OutcomePr) : undefined
      const o: Outcome = { name: text(r.name) ?? `Outcome ${i + 1}` }
      if (pr) o.pr = pr
      const moveTo = text(r.moveTo)
      const addLabel = text(r.addLabel)
      const comment = text(r.comment)
      if (moveTo) o.moveTo = moveTo
      if (addLabel) o.addLabel = addLabel
      if (comment) o.comment = comment
      if (r.warn === true) o.warn = true
      return o
    })
}

function normalizeWorktree(raw: unknown): WorktreeConfig | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Raw
  const out: WorktreeConfig = {}
  if (r.mode === 'nightshift' || r.mode === 'agent') out.mode = r.mode
  if (typeof r.path === 'string' && r.path.trim()) out.path = r.path.trim()
  return out.mode || out.path ? out : undefined
}

function normalizeOnFailure(raw: unknown): OnFailure | undefined {
  if (!raw || typeof raw !== 'object') return undefined
  const r = raw as Raw
  const out: OnFailure = {}
  if (typeof r.moveTo === 'string' && r.moveTo.trim()) out.moveTo = r.moveTo.trim()
  if (typeof r.label === 'string' && r.label.trim()) out.label = r.label.trim()
  if (r.comment === false) out.comment = false
  const retries = Number(r.retries)
  if (r.retries !== undefined && r.retries !== null && Number.isFinite(retries) && retries >= 0) out.retries = Math.floor(retries)
  return out.moveTo || out.label || out.comment === false || out.retries !== undefined ? out : undefined
}

function normalizeSet(raw: Raw, fallbackName: string, states: string[]): StepSet {
  const label = typeof raw.label === 'string' && raw.label.trim() ? raw.label.trim() : undefined
  const icon = typeof raw.icon === 'string' && ACTION_ICONS[raw.icon.trim()] && raw.icon.trim() !== DEFAULT_ACTION_ICON ? raw.icon.trim() : undefined
  const global = raw.global === true
  const onFailure = global ? undefined : normalizeOnFailure(raw.onFailure) // no ticket to send back
  const skipWhen = global ? [] : parseGuards(raw.skipWhen)
  const outcomes = global ? [] : normalizeOutcomes(raw.outcomes) // no ticket to act on
  return {
    name: String(raw.name ?? fallbackName).trim() || fallbackName,
    ...(label ? { label } : {}),
    ...(icon ? { icon } : {}),
    ...(global ? { global: true } : {}),
    states: global ? [] : states,
    worktree: global ? undefined : normalizeWorktree(raw.worktree), // global: always its own checkout of the base branch
    steps: (Array.isArray(raw.steps) ? (raw.steps as Raw[]) : []).map((st, i) => normalizeStep(st, i)),
    ...(onFailure ? { onFailure } : {}),
    ...(skipWhen.length ? { skipWhen } : {}),
    ...(outcomes.length ? { outcomes } : {})
  }
}

// Reads both layouts: `sets:` (a list, each with `states:`) and the older `states:` map
// with one block per state.
export function parseSteps(text: string): StepSet[] {
  const doc = (YAML.parse(text) ?? {}) as Raw
  if (Array.isArray(doc.sets)) {
    return (doc.sets as Raw[]).map((raw, i) => {
      const states = Array.isArray(raw.states) ? (raw.states as unknown[]).map(String) : raw.state ? [String(raw.state)] : []
      return normalizeSet(raw, `Steps ${i + 1}`, states)
    })
  }
  if (doc.states && typeof doc.states === 'object') {
    return Object.entries(doc.states as Record<string, Raw>).map(([state, raw]) => normalizeSet(raw ?? {}, `${state} steps`, [state]))
  }
  return []
}

// Mistakes that would make runs ambiguous or fail outright.
export function checkSets(sets: StepSet[]): string[] {
  const problems: string[] = []
  const owner = new Map<string, string>()
  const names = new Set<string>()
  for (const set of sets) {
    if (!set.name.trim()) problems.push('Every action needs a name.')
    else if (names.has(set.name.trim().toLowerCase())) problems.push(`Two actions are named "${set.name}".`)
    names.add(set.name.trim().toLowerCase())
    // A state can have several sets, but their buttons must read differently.
    for (const state of set.states) {
      const key = `${state.toLowerCase()}|${setLabel(set).toLowerCase()}`
      const other = owner.get(key)
      if (other) problems.push(`"${other}" and "${set.name}" both show a "${setLabel(set)}" button on ${state}. Give one a different button label.`)
      else owner.set(key, set.name)
    }
    const check = (st: StepDef, where: string): void => {
      if (!st.name.trim()) problems.push(`${where} needs a name.`)
      if (st.type === 'linear' && set.global) problems.push(`${where} moves a ticket, but "${set.name}" is a global action with no ticket.`)
      else if (st.type === 'linear' && !st.moveTo?.trim()) problems.push(`${where} needs a Linear state to move to.`)
      if (st.type !== 'linear' && st.type !== 'cleanup' && !st.run?.trim()) problems.push(`${where} needs a command.`)
    }
    set.steps.forEach((st, i) => {
      const where = `"${set.name}" step ${i + 1}`
      check(st, where)
      if (st.type !== 'decision') return
      st.ifTrue?.steps.forEach((b, j) => check(b, `${where}, if true step ${j + 1}`))
      st.ifFalse?.steps.forEach((b, j) => check(b, `${where}, if false step ${j + 1}`))
    })
    set.outcomes?.forEach((o, i) => {
      if (!o.name.trim()) problems.push(`"${set.name}" outcome ${i + 1} needs a name.`)
    })
  }
  return problems
}

export function loadSteps(repoPath = ''): StepsFile {
  const path = stepsFilePath()
  migrateLegacy(repoPath, path)
  if (!existsSync(path)) return { path: null, sets: DEFAULT_SETS }
  try {
    const text = readFileSync(path, 'utf8')
    const sets = parseSteps(text)
    const problems = checkSets(sets)
    // Older files could start runs on their own; that moved to Automations and is ignored now.
    if (/^\s*trigger:\s*auto\b/m.test(text)) {
      problems.push('An action is marked "trigger: auto". Actions no longer start runs on their own; add an automation in its Trigger card on the Actions page. Saving here removes it.')
    }
    return { path, sets, ...(problems.length ? { problems } : {}) }
  } catch (err) {
    return { path, sets: DEFAULT_SETS, error: `Could not read ${path}: ${(err as Error).message}` }
  }
}

// Every set of steps for a ticket in this state, in file order (one button each).
export function setsForState(file: StepsFile, stateName: string): StepSet[] {
  const s = stateName.toLowerCase()
  return file.sets.filter((set) => !set.global && set.states.some((st) => st.toLowerCase() === s))
}

// Actions not tied to a ticket: the Run menu at the top of the board, and global automations.
export function globalSets(file: StepsFile): StepSet[] {
  return file.sets.filter((set) => set.global)
}

export function globalSet(file: StepsFile, name: string | null | undefined): StepSet | undefined {
  return name ? globalSets(file).find((x) => x.name.toLowerCase() === name.toLowerCase()) : undefined
}

// One set for a state: the named one if given (and it covers the state), else the first.
export function setForState(file: StepsFile, stateName: string, setName?: string | null): StepSet | undefined {
  const sets = setsForState(file, stateName)
  if (setName) return sets.find((x) => x.name.toLowerCase() === setName.toLowerCase())
  return sets[0]
}

function stepToYaml(st: StepDef): Raw {
  const out: Raw = { name: st.name.trim() || (st.type === 'cleanup' ? 'Clean up worktrees' : ''), type: st.type }
  if (st.type === 'linear') out.moveTo = st.moveTo?.trim()
  else if (st.type !== 'cleanup') out.run = st.run?.trim()
  if (st.cwd) out.cwd = st.cwd
  if (st.only) out.only = st.only
  if (st.onFail === 'continue' && st.type !== 'decision') out.onFail = 'continue'
  if (st.type === 'decision') {
    if (st.onError === 'fail') out.onError = 'fail'
    const branch = (b: DecisionBranch | undefined): Raw | undefined => {
      if (!b || (!b.steps.length && b.then !== 'end')) return undefined
      const r: Raw = { steps: b.steps.map(stepToYaml) }
      if (b.then === 'end') {
        r.then = 'end'
        r.endAs = b.endAs ?? 'failed'
      }
      return r
    }
    const t = branch(st.ifTrue)
    const f = branch(st.ifFalse)
    if (t) out.ifTrue = t
    if (f) out.ifFalse = f
  }
  return out
}

const HEADER = `# Night Shift actions, kept with the app's own data (not in the repo). Edit from the Actions page or by hand.
# Each entry under "sets:" is an action: a named list of steps for tickets in any of its states,
# shown in their cards' Actions menu (label). A state can have several actions, each with its own label.
#
# Variables: $TICKET (IGN-644) $ID (ign-644) $BRANCH $BASE $WORKTREE $REPO $WORKTREE_MODE $RUN_DIR
#   (also set as environment variables NS_TICKET, NS_ID, ...)
# Actions say what runs. Automations, set up in an action's Trigger card, start runs on their own.
# global: true  makes an action global: no states or ticket. It runs from a fresh checkout of
#   $BASE (in $WORKTREE), started from the Run menu at the top of the board or an automation.
# worktree (optional, per action): mode: nightshift | agent, path: "D:/worktrees/$ID"  (overrides Settings)
# step type: script | claude | linear     onFail: stop | continue
# A script step that exits with code 78 ($NS_FINISH_CODE) ends the run as done and skips the rest.
# $RUN_DIR is the run's own folder. A file a step writes at $RUN_DIR/agent-context.md is added to the
#   prompt of each later Claude step in the run (up to 40 KB).
# cwd: repo | worktree     only: nightshift | agent  (run the step only in that worktree mode)
# In agent mode, steps that use $WORKTREE or cwd: worktree are skipped.
# onFailure (optional, per action): when a run fails, label the ticket, comment, and send it back.
#   moveTo: "Ready to Build"  label: "Agent failed"  comment: true|false  retries: 2
#   After \`retries\` failures in a row the ticket is left where it is, still labelled.
# skipWhen (optional, per action): don't start it on a ticket when any of these holds. Each is a Linear
#   field, a check and, for is / is-not, a value:
#   field: assignee | milestone | estimate | priority | label | parent  check: empty | set | is | is-not
#   field: sub-tickets | blockers | pull-request                       check: empty | set | open
#   field: spec                                                        check: empty | set
#   e.g. skipWhen: [{ field: milestone, check: empty }, { field: blockers, check: open }, { field: label, check: is, value: Spike }]
#   For a check that needs a command, make the first step a script that exits 78 to end the run there.
# type: decision  runs its command; exit 0 takes ifTrue, anything else ifFalse. Each branch has its own steps
#   (script, claude or linear), then: continue (go on to the next step) or then: end with endAs: done | failed.
#   onError: fail  fails the run when the command can't run at all (default: take the false branch).
#   e.g. { name: Tests pass?, type: decision, run: npm test, ifFalse: { steps: [...], then: end, endAs: failed } }
# outcomes (optional, per action): after a run passes, the first that matches applies to the ticket.
#   pr: any | ready | draft | none | none-or-draft   moveTo: "In Review"  addLabel: "..."  comment: "..."  warn: true
`

export function stringifySteps(sets: StepSet[]): string {
  const doc = {
    sets: sets.map((set) => {
      const out: Raw = { name: set.name.trim() }
      if (set.label?.trim() && set.label.trim() !== set.name.trim()) out.label = set.label.trim()
      if (set.icon && ACTION_ICONS[set.icon] && set.icon !== DEFAULT_ACTION_ICON) out.icon = set.icon
      if (set.global) out.global = true
      else out.states = set.states
      if (set.worktree?.mode || set.worktree?.path) {
        const wt: Raw = {}
        if (set.worktree.mode) wt.mode = set.worktree.mode
        if (set.worktree.path) wt.path = set.worktree.path
        out.worktree = wt
      }
      const skip = set.global ? [] : parseGuards(set.skipWhen)
      if (skip.length) out.skipWhen = skip.map(guardToYaml)
      out.steps = set.steps.map(stepToYaml)
      const outcomes = set.global ? [] : normalizeOutcomes(set.outcomes)
      if (outcomes.length) out.outcomes = outcomes
      const f = set.onFailure
      if (f && (f.moveTo || f.label || f.comment === false || f.retries !== undefined)) {
        const of: Raw = {}
        if (f.moveTo) of.moveTo = f.moveTo
        if (f.label) of.label = f.label
        if (f.comment === false) of.comment = false
        if (f.retries !== undefined) of.retries = f.retries
        out.onFailure = of
      }
      return out
    })
  }
  return `${HEADER}\n${YAML.stringify(doc, { lineWidth: 0 })}`
}

// Writes the file after checking it. Comments other than the header are not kept.
export function saveSteps(sets: StepSet[]): StepsFile | { error: string } {
  const clean = sets.map((set, i) => normalizeSet(set as unknown as Raw, `Steps ${i + 1}`, [...new Set(set.states.map((s) => s.trim()).filter(Boolean))]))
  const problems = checkSets(clean)
  if (problems.length) return { error: problems.join(' ') }
  const path = stepsFilePath()
  try {
    mkdirSync(dirname(path), { recursive: true })
    writeFileSync(path, stringifySteps(clean))
  } catch (err) {
    return { error: `Could not write ${path}: ${(err as Error).message}` }
  }
  return loadSteps()
}

export function starterSteps(): string {
  return stringifySteps(DEFAULT_SETS)
}
