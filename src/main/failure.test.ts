import { describe, expect, it } from 'vitest'
import { outcomeMatches, planOutcome } from './failure'
import type { Run, StepSet } from '../shared/types'

const run = { identifier: 'IGN-1', status: 'done' } as Run
const set = (outcomes: StepSet['outcomes']): StepSet => ({ name: 'Build', states: [], steps: [], outcomes })

describe('outcomes', () => {
  it('matches the pull request checks', () => {
    expect(outcomeMatches({ name: 'a' }, null)).toBe(true)
    expect(outcomeMatches({ name: 'a', pr: 'ready' }, 'ready')).toBe(true)
    expect(outcomeMatches({ name: 'a', pr: 'ready' }, 'draft')).toBe(false)
    expect(outcomeMatches({ name: 'a', pr: 'none-or-draft' }, 'draft')).toBe(true)
    expect(outcomeMatches({ name: 'a', pr: 'none-or-draft' }, 'none')).toBe(true)
    expect(outcomeMatches({ name: 'a', pr: 'none' }, null)).toBe(false)
  })

  it('picks the first match and turns it into a plan for the ticket', () => {
    const plan = planOutcome(run, set([{ name: 'PR ready', pr: 'ready', moveTo: 'In Review' }, { name: 'Any', addLabel: 'x' }]), 'ready')
    expect(plan).toMatchObject({ moveTo: 'In Review', outcome: 'PR ready' })
    expect(plan?.addLabel).toBeUndefined()
  })

  it("says why nothing matched when the pull request couldn't be checked", () => {
    expect(planOutcome(run, set([{ name: 'PR ready', pr: 'ready', moveTo: 'In Review' }]), null)?.note).toContain("couldn't check the pull request")
    expect(planOutcome(run, set(undefined), 'ready')).toBeNull()
  })
})
