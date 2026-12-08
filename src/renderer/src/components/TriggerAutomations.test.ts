import { describe, it, expect } from 'vitest'
import { autosFor, newAuto, toEditing, toSaved } from './TriggerAutomations'
import type { Automation, StepSet } from '../../../shared/types'

const set = (name: string, states: string[], global = false): StepSet => ({ name, states, steps: [], ...(global ? { global: true } : {}) })
const auto = (name: string, patch: Partial<Automation>): Automation => {
  const { ref: _ref, ...a } = newAuto(name, set('x', []), 'k')
  return { ...a, ...patch }
}

describe('automations edited in the Trigger card', () => {
  const sets = [set('Build', ['Ready']), set('Spec', ['Todo', 'Ready']), set('Audit', [], true)]
  const keys = ['k1', 'k2', 'k3']

  it('points named automations at their action and finds the ones that start each action', () => {
    const list = toEditing(
      [
        auto('named', { stepSet: 'spec', states: ['Ready'] }),
        auto('first set', { stepSet: null, states: ['Ready'] }),
        auto('global', { kind: 'global', globalAction: 'Audit', stepSet: null }),
        auto('lost', { stepSet: 'Gone', states: ['Ready'] })
      ],
      sets,
      keys
    )
    expect(list.map((a) => a.ref)).toEqual(['k2', undefined, 'k3', undefined])
    expect(autosFor(list, sets, keys, 0).map((a) => a.name)).toEqual(['first set']) // Build is Ready's first action
    expect(autosFor(list, sets, keys, 1).map((a) => a.name)).toEqual(['named'])
    expect(autosFor(list, sets, keys, 2).map((a) => a.name)).toEqual(['global'])
  })

  it('follows a rename and drops the automations of a deleted action', () => {
    const list = toEditing([auto('a', { stepSet: 'Spec', states: ['Todo'] }), auto('b', { stepSet: 'Build', states: ['Ready'] }), auto('c', { stepSet: 'Gone' })], sets, keys)
    // Spec renamed, Build deleted
    const after = toSaved(list, [set('Write spec', ['Todo']), sets[2]], ['k2', 'k3'])
    expect(after.map((a) => [a.name, a.stepSet])).toEqual([
      ['a', 'Write spec'],
      ['c', 'Gone']
    ])
    expect(after.some((a) => 'ref' in a)).toBe(false)
  })

  it('switches an automation to a global schedule when its action becomes global', () => {
    const list = toEditing([auto('a', { stepSet: 'Build', states: ['Ready'], mode: 'watch' })], sets, keys)
    const [a] = toSaved(list, [set('Build', [], true)], ['k1'])
    expect(a).toMatchObject({ kind: 'global', mode: 'schedule', globalAction: 'Build', stepSet: null, states: [] })
  })

  it('starts a new automation on the action, switched off, watching its states', () => {
    const a = newAuto('n', sets[1], 'k2')
    expect(a).toMatchObject({ enabled: false, mode: 'watch', kind: 'tickets', stepSet: 'Spec', states: ['Todo', 'Ready'], ref: 'k2' })
    expect(newAuto('g', sets[2], 'k3')).toMatchObject({ mode: 'schedule', kind: 'global', globalAction: 'Audit', states: [] })
  })
})
