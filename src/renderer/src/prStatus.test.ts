import { describe, expect, it } from 'vitest'
import type { PrStatus } from '../../shared/types'
import { canMerge, prProblem, settle } from './prStatus'

const pr = (over: Partial<PrStatus> = {}): PrStatus => ({
  url: 'https://github.com/o/r/pull/1',
  number: 1,
  state: 'open',
  merge: 'clean',
  review: null,
  checks: { state: 'success', items: [] },
  autoMerge: false,
  headRef: 'a',
  baseRef: 'main',
  mergeMethod: 'squash',
  ...over
})

describe('PR status while GitHub rechecks', () => {
  it('keeps showing conflicts when GitHub goes back to "unknown"', () => {
    const s = settle(pr().url, pr({ merge: 'unknown' }), pr({ merge: 'conflicts' }))
    expect(s.merge).toBe('conflicts')
    expect(s.rechecking).toBe(true)
    expect(prProblem(s)).toEqual({ text: 'Merge conflicts', tone: 'bad' })
    expect(canMerge(s)).toBe(false)
  })

  it('never shows "unknown" as ready to merge', () => {
    const fresh = settle(pr().url, pr({ merge: 'unknown' }), undefined)
    expect(prProblem(fresh)).toEqual({ text: 'Checking merge', tone: 'wait' })
    const wasClean = settle(pr().url, pr({ merge: 'unknown' }), pr())
    expect(wasClean.merge).toBe('clean')
    expect(prProblem(wasClean)?.text).toBe('Checking merge')
    expect(canMerge(wasClean)).toBe(false)
  })

  it('takes a real answer as it comes', () => {
    const s = settle(pr().url, pr(), pr({ merge: 'conflicts', rechecking: true }))
    expect(s.rechecking).toBeUndefined()
    expect(prProblem(s)).toBeNull()
    expect(canMerge(s)).toBe(true)
  })
})
