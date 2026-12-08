import type { LinearIssue, StepSet } from './types'

// "Don't run when": conditions on an action that stop it starting on a ticket, from the card, the
// ticket panel, the MCP server or an automation alike. Each is a Linear field, a check and, for some
// checks, a value: { field: milestone, check: empty }, { field: label, check: is, value: Spike }.
// Any one that holds stops the run. Checked against the board's copy of the ticket.
//
// For a check that needs a shell command, make the action's first step a script that exits 78
// ($NS_FINISH_CODE): the run then ends as done and skips the rest.

export type GuardCheck = 'empty' | 'set' | 'is' | 'is-not' | 'open'

export const GUARD_CHECKS: Record<GuardCheck, string> = {
  empty: 'is empty',
  set: 'is set',
  is: 'is',
  'is-not': 'is not',
  open: 'include an open one'
}

export const GUARD_FIELDS = {
  assignee: { name: 'Assignee', checks: ['empty', 'set', 'is', 'is-not'], hint: 'a name' },
  milestone: { name: 'Milestone', checks: ['empty', 'set', 'is', 'is-not'], hint: 'a milestone name' },
  estimate: { name: 'Estimate', checks: ['empty', 'set', 'is', 'is-not'], hint: 'a number' },
  priority: { name: 'Priority', checks: ['empty', 'set', 'is', 'is-not'], hint: 'Urgent, High, Medium or Low' },
  label: { name: 'Labels', checks: ['empty', 'set', 'is', 'is-not'], hint: 'a label name' },
  parent: { name: 'Parent ticket', checks: ['empty', 'set', 'is', 'is-not'], hint: 'a ticket id' },
  'sub-tickets': { name: 'Sub-tickets', checks: ['empty', 'set', 'open'] },
  blockers: { name: 'Blocking tickets', checks: ['empty', 'set', 'open'] },
  'pull-request': { name: 'Pull requests', checks: ['empty', 'set', 'open'] },
  spec: { name: 'Spec document', checks: ['empty', 'set'] }
} as const satisfies Record<string, { name: string; checks: readonly GuardCheck[]; hint?: string }>

export type GuardField = keyof typeof GUARD_FIELDS
export interface RunGuard {
  field: GuardField
  check: GuardCheck
  value?: string // for is and is-not
}

const PRIORITY = ['', 'Urgent', 'High', 'Medium', 'Low']

const isField = (v: unknown): v is GuardField => typeof v === 'string' && Object.prototype.hasOwnProperty.call(GUARD_FIELDS, v)
export const checksOf = (f: GuardField): readonly GuardCheck[] => GUARD_FIELDS[f].checks
export const needsValue = (c: GuardCheck): boolean => c === 'is' || c === 'is-not'

// One condition as written in steps.yml, the Actions page or an MCP call; null when it isn't valid.
export function parseGuard(raw: unknown): RunGuard | null {
  if (!raw || typeof raw !== 'object') return null
  const o = raw as Record<string, unknown>
  const field = typeof o.field === 'string' ? o.field.trim().toLowerCase() : ''
  const check = typeof o.check === 'string' ? o.check.trim().toLowerCase() : ''
  if (!isField(field) || !(checksOf(field) as readonly string[]).includes(check)) return null
  const c = check as GuardCheck
  if (!needsValue(c)) return { field, check: c }
  const value = typeof o.value === 'string' || typeof o.value === 'number' ? String(o.value).trim() : ''
  return value ? { field, check: c, value } : null
}

// Valid conditions only, no repeats.
export function parseGuards(raw: unknown): RunGuard[] {
  if (!Array.isArray(raw)) return []
  const out: RunGuard[] = []
  for (const r of raw) {
    const g = parseGuard(r)
    if (g && !out.some((x) => x.field === g.field && x.check === g.check && (x.value ?? '').toLowerCase() === (g.value ?? '').toLowerCase())) out.push(g)
  }
  return out
}

// Why each problem with a list of conditions (for the MCP server, so a bad one isn't dropped silently).
export function guardProblems(raw: unknown): string[] {
  if (raw === undefined) return []
  if (!Array.isArray(raw)) return ['skipWhen must be a list of conditions.']
  return raw.flatMap((r, i) => {
    if (parseGuard(r)) return []
    const o = (r ?? {}) as Record<string, unknown>
    const field = String(o.field ?? '')
    if (!isField(field)) return [`Condition ${i + 1}: field must be one of ${Object.keys(GUARD_FIELDS).join(', ')}.`]
    if (!(checksOf(field) as readonly string[]).includes(String(o.check ?? ''))) return [`Condition ${i + 1}: ${field} takes the checks ${checksOf(field).join(', ')}.`]
    return [`Condition ${i + 1}: "${o.check}" needs a value.`]
  })
}

export const guardToYaml = (g: RunGuard): Record<string, string> => ({ field: g.field, check: g.check, ...(g.value ? { value: g.value } : {}) })

export function describeGuard(g: RunGuard): string {
  const f = GUARD_FIELDS[g.field].name
  if (g.field === 'label' && g.check === 'is') return `Labels include ${g.value}`
  if (g.field === 'label' && g.check === 'is-not') return `Labels don't include ${g.value}`
  if (g.check === 'open') return `${f} include an open one`
  return `${f} ${GUARD_CHECKS[g.check]}${g.value ? ` ${g.value}` : ''}`
}

type GuardIssue = Pick<LinearIssue, 'identifier' | 'assignee' | 'milestone' | 'estimate' | 'priority' | 'labels' | 'parent' | 'subIssues' | 'blocked' | 'blockedBy' | 'pullRequests' | 'hasSpec'>

// The field's values on the ticket, the open ones for `open`, or null when Linear didn't say.
function valuesOf(field: GuardField, i: GuardIssue): { all: string[]; open: string[] } | null {
  const plain = (all: string[]): { all: string[]; open: string[] } => ({ all, open: [] })
  switch (field) {
    case 'assignee':
      return plain(i.assignee ? [i.assignee.name] : [])
    case 'milestone':
      return plain(i.milestone ? [i.milestone.name] : [])
    case 'estimate':
      return plain(i.estimate === null || i.estimate === undefined ? [] : [String(i.estimate)])
    case 'priority':
      return plain(i.priority ? [PRIORITY[i.priority] ?? String(i.priority)] : [])
    case 'label':
      return plain(i.labels.map((l) => l.name))
    case 'parent':
      return plain(i.parent ? [i.parent.identifier] : [])
    case 'sub-tickets': {
      const s = i.subIssues
      return s ? { all: Array(s.total).fill('') as string[], open: Array(s.total - s.done).fill('') as string[] } : plain([])
    }
    case 'blockers':
      if (!i.blockedBy) return i.blocked ? { all: [''], open: [''] } : plain([])
      return { all: i.blockedBy.map((b) => b.identifier), open: i.blockedBy.filter((b) => !b.done).map((b) => b.identifier) }
    case 'pull-request':
      return { all: i.pullRequests.map((p) => `#${p.number}`), open: i.pullRequests.filter((p) => p.status === 'open' || p.status === 'draft').map((p) => `#${p.number}`) }
    case 'spec':
      return i.hasSpec === undefined ? null : plain(i.hasSpec ? ['spec'] : [])
  }
}

// What makes the condition hold on this ticket, or null when it doesn't.
function holds(g: RunGuard, i: GuardIssue): string | null {
  const v = valuesOf(g.field, i)
  if (!v) return null // unknown never stops a run
  const name = GUARD_FIELDS[g.field].name.toLowerCase()
  const same = (x: string): boolean => x.toLowerCase() === (g.value ?? '').toLowerCase()
  const shown = v.all.filter(Boolean).join(', ')
  switch (g.check) {
    case 'empty':
      return v.all.length === 0 ? `${i.identifier} has no ${name}` : null
    case 'set':
      return v.all.length > 0 ? `${i.identifier} has ${name}${shown ? `: ${shown}` : ''}` : null
    case 'is':
      return v.all.some(same) ? `${i.identifier}'s ${name}: ${shown}` : null
    case 'is-not':
      return v.all.some(same) ? null : `${i.identifier}'s ${name}: ${shown || 'none'}`
    case 'open': {
      if (!v.open.length) return null
      const ids = v.open.filter(Boolean)
      return `${i.identifier} has ${v.open.length} open ${name}${ids.length ? `: ${ids.join(', ')}` : ''}`
    }
  }
}

// Why the action can't start on this ticket, or null when it can.
export function guardReason(set: Pick<StepSet, 'label' | 'name' | 'skipWhen'>, issue: GuardIssue): string | null {
  for (const g of set.skipWhen ?? []) {
    const why = holds(g, issue)
    if (!why) continue
    const d = describeGuard(g)
    return `${set.label || set.name} doesn't run when ${d[0].toLowerCase()}${d.slice(1)}. ${why}.`
  }
  return null
}
