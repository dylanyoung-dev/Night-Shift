import { describe, expect, it } from 'vitest'
import { guardProblems, guardReason, parseGuards, type RunGuard } from './runGuards'
import { prIsOthers } from '../main/linear'
import type { LinearIssue } from './types'

type Issue = Parameters<typeof guardReason>[1]
const issue = (over: Partial<Issue> = {}): Issue => ({
  identifier: 'IGN-332',
  assignee: { id: 'u', name: 'Dylan', avatarUrl: null },
  milestone: { id: 'm', name: 'December' },
  estimate: 3,
  priority: 2,
  labels: [{ id: 'l', name: 'Chore', color: '' }],
  parent: null,
  subIssues: null,
  blocked: false,
  blockedBy: [],
  pullRequests: [],
  hasSpec: true,
  ...over
})
const action = (...skipWhen: RunGuard[]) => ({ name: 'Planner', skipWhen })

describe('guardReason', () => {
  it('lets an action with no conditions run on anything', () => {
    expect(guardReason({ name: 'Build' }, issue({ blocked: true, milestone: null }))).toBeNull()
  })

  it('holds a ticket back until it has a milestone, an estimate and an assignee', () => {
    const planner = action({ field: 'milestone', check: 'empty' }, { field: 'estimate', check: 'empty' }, { field: 'assignee', check: 'empty' })
    expect(guardReason(planner, issue())).toBeNull()
    expect(guardReason(planner, issue({ milestone: null }))).toBe("Planner doesn't run when milestone is empty. IGN-332 has no milestone.")
    expect(guardReason(planner, issue({ estimate: null }))).toContain('no estimate')
    expect(guardReason(planner, issue({ assignee: null }))).toContain('no assignee')
  })

  it('holds back a ticket with open blockers, naming them, and lets it go once they are done', () => {
    const a = action({ field: 'blockers', check: 'open' })
    const blockedBy = [
      { id: 'a', identifier: 'IGN-996', title: '', done: false },
      { id: 'b', identifier: 'IGN-999', title: '', done: true }
    ]
    const why = guardReason(a, issue({ blocked: true, blockedBy }))
    expect(why).toContain('IGN-996')
    expect(why).not.toContain('IGN-999')
    expect(guardReason(a, issue({ blockedBy: blockedBy.map((b) => ({ ...b, done: true })) }))).toBeNull()
  })

  it('checks sub-tickets, open pull requests and labels', () => {
    expect(guardReason(action({ field: 'sub-tickets', check: 'open' }), issue({ subIssues: { done: 2, total: 5 } }))).toContain('3 open')
    expect(guardReason(action({ field: 'sub-tickets', check: 'open' }), issue({ subIssues: { done: 5, total: 5 } }))).toBeNull()
    const prs = (status: LinearIssue['pullRequests'][number]['status']) => [{ number: '485', url: 'u', status }]
    expect(guardReason(action({ field: 'pull-request', check: 'open' }), issue({ pullRequests: prs('merged') }))).toBeNull()
    expect(guardReason(action({ field: 'pull-request', check: 'open' }), issue({ pullRequests: prs('draft') }))).toContain('#485')
    expect(guardReason(action({ field: 'label', check: 'is', value: 'chore' }), issue())).toContain('labels include chore')
    expect(guardReason(action({ field: 'label', check: 'is-not', value: 'Ready' }), issue())).toContain("don't include Ready")
  })

  it('matches values case-insensitively, priority by name', () => {
    expect(guardReason(action({ field: 'priority', check: 'is', value: 'high' }), issue())).not.toBeNull()
    expect(guardReason(action({ field: 'assignee', check: 'is-not', value: 'dylan' }), issue())).toBeNull()
  })

  it("never stops a run on what Linear didn't say", () => {
    expect(guardReason(action({ field: 'spec', check: 'empty' }), issue({ hasSpec: undefined }))).toBeNull()
  })
})

describe('parsing conditions', () => {
  it('keeps valid conditions, drops repeats and ones missing a value', () => {
    expect(
      parseGuards([
        { field: 'Milestone', check: 'empty' },
        { field: 'milestone', check: 'empty' },
        { field: 'label', check: 'is' },
        { field: 'estimate', check: 'is', value: 3 },
        { field: 'nope', check: 'empty' }
      ])
    ).toEqual([
      { field: 'milestone', check: 'empty' },
      { field: 'estimate', check: 'is', value: '3' }
    ])
  })
  it('says what is wrong, for the MCP server', () => {
    expect(guardProblems([{ field: 'spec', check: 'open' }])[0]).toContain('spec takes the checks empty, set')
    expect(guardProblems([{ field: 'label', check: 'is' }])[0]).toContain('needs a value')
    expect(guardProblems(undefined)).toEqual([])
  })
})

describe('prIsOthers', () => {
  it("drops a sub-ticket's PR that only mentions the parent in its description", () => {
    expect(prIsOthers('IGN-332', 'IGN-999: Tests: forms-delivery-metrics, webhook delivery', 'chore/ign-999')).toBe(true)
  })
  it("keeps the ticket's own PR, and one that names no ticket", () => {
    expect(prIsOthers('IGN-999', 'IGN-999: Tests', 'chore/ign-999')).toBe(false)
    expect(prIsOthers('IGN-332', 'Fix utf-8 handling', '')).toBe(false)
    expect(prIsOthers('IGN-332', 'Covers IGN-332 and IGN-333', '')).toBe(false)
  })
})
