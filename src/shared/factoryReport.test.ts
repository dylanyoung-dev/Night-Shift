import { describe, expect, it } from 'vitest'
import { cleanMarkers, contextAlertOf, factoryReport, mondayOf, needsUsage, weeksBetween, weeksUpTo } from './factoryReport'
import type { FactoryWeek, Run, RunUsage } from './types'

const NOW = new Date('2026-12-09T15:00:00').getTime() // a Wednesday
const at = (d: string): number => new Date(`${d}T10:00:00`).getTime()

let n = 0
function run(stepsName: string, day: string, usage: Partial<RunUsage> | null, issueId = 'i1'): Run {
  return {
    id: `r${n++}`,
    issueId,
    identifier: 'IGN-1',
    title: 't',
    stepsName,
    runner: 'local',
    status: 'done',
    branch: 'b',
    worktree: '',
    steps: [],
    currentStep: -1,
    createdAt: at(day),
    startedAt: at(day),
    logFile: '',
    logTail: '',
    ...(usage ? { usage: { cost: 1, cacheWriteCost: 0.25, calls: 10, opusCalls: 5, startContext: 20_000, sessions: 1, missing: 0, ...usage } } : {})
  }
}

describe('weeks', () => {
  it('finds the Monday of a day', () => {
    expect(mondayOf(NOW)).toBe('2026-12-07')
    expect(mondayOf(at('2026-12-06'))).toBe('2026-11-30') // a Sunday belongs to the week before
  })
  it('lists the last weeks, oldest first, ending this week', () => {
    expect(weeksUpTo(NOW, 3)).toEqual(['2026-11-23', '2026-11-30', '2026-12-07'])
  })
})

describe('factoryReport', () => {
  it('averages each action per week', () => {
    const runs = [
      run('Build', '2026-12-01', { cost: 2, calls: 20, opusCalls: 10, cacheWriteCost: 1, startContext: 10_000 }),
      run('Build', '2026-12-02', { cost: 4, calls: 40, opusCalls: 0, cacheWriteCost: 1, startContext: 30_000 }),
      run('Planner', '2026-12-08', { cost: 1 })
    ]
    const r = factoryReport(runs, [], 2, NOW)
    expect(r.actions.map((a) => a.name)).toEqual(['Planner', 'Build']) // pipeline order
    const build = r.actions[1].weeks[0]
    expect(build).toMatchObject({ week: '2026-11-30', runs: 2, cost: 6, avgCost: 3, avgCalls: 30, avgStartContext: 20_000 })
    expect(build.cacheWriteShare).toBeCloseTo(2 / 6)
    expect(build.opusCallShare).toBeCloseTo(10 / 60)
    expect(r.actions[1].weeks[1]).toMatchObject({ runs: 0, avgCost: null, avgStartContext: null })
  })
  it('matches action names regardless of case', () => {
    const r = factoryReport([run('review FIX', '2026-12-08', {})], [], 1, NOW)
    expect(r.actions[0].name).toBe('Review fix')
  })
  it('leaves out runs with no session logs and counts them as unmeasured', () => {
    const r = factoryReport([run('Build', '2026-12-08', { sessions: 0, missing: 1 }), run('Build', '2026-12-08', {})], [], 1, NOW)
    expect(r.runs).toBe(1)
    expect(r.unmeasured).toBe(1)
  })
  it('totals each ticket across all its runs, in the week of its last run', () => {
    const runs = [
      run('Planner', '2026-11-20', { cost: 1 }, 'a'), // before the range, still part of ticket a
      run('Build', '2026-12-08', { cost: 3 }, 'a'),
      run('Build', '2026-12-08', { cost: 2 }, 'b')
    ]
    const r = factoryReport(runs, [], 2, NOW)
    expect(r.perTicket).toEqual([
      { week: '2026-11-30', tickets: 0, avgCost: null },
      { week: '2026-12-07', tickets: 2, avgCost: 3 }
    ])
  })
})

describe('contextAlertOf', () => {
  const wk = (week: string, runs: number, ctx: number | null): FactoryWeek => ({ week, runs, cost: 0, avgCost: null, avgCalls: null, avgStartContext: ctx, cacheWriteShare: null, opusCallShare: null })
  it('flags more than 10% growth on the week before', () => {
    expect(contextAlertOf([wk('a', 3, 10_000), wk('b', 2, 11_500)])).toMatchObject({ week: 'b', from: 10_000, to: 11_500 })
  })
  it('stays quiet at 10% or less, or with no week before to compare', () => {
    expect(contextAlertOf([wk('a', 3, 10_000), wk('b', 2, 11_000)])).toBeNull()
    expect(contextAlertOf([wk('a', 0, null), wk('b', 2, 50_000)])).toBeNull()
  })
  it('compares the latest week with runs, skipping an empty current week', () => {
    expect(contextAlertOf([wk('a', 3, 10_000), wk('b', 2, 12_000), wk('c', 0, null)])?.week).toBe('b')
  })
})

describe('needsUsage and cleanMarkers', () => {
  it('measures only finished ticket runs not yet measured', () => {
    expect(needsUsage(run('Build', '2026-12-08', null))).toBe(true)
    expect(needsUsage(run('Build', '2026-12-08', {}))).toBe(false)
    expect(needsUsage({ ...run('Build', '2026-12-08', null), status: 'running' })).toBe(false)
  })
  it('keeps markers with a real date and a note, sorted by date', () => {
    const m = cleanMarkers([
      { id: 'x', date: '2026-12-03', note: ' IGN-1178 merged ' },
      { id: 'y', date: '2026-11-01', note: 'Opus for Build' },
      { date: 'soon', note: 'bad' },
      { date: '2026-12-01', note: '   ' }
    ])
    expect(m).toEqual([
      { id: 'y', date: '2026-11-01', note: 'Opus for Build' },
      { id: 'x', date: '2026-12-03', note: 'IGN-1178 merged' }
    ])
  })
})

describe('date ranges', () => {
  it('lists the weeks between two days, in either order', () => {
    expect(weeksBetween('2026-11-25', '2026-12-08')).toEqual(['2026-11-23', '2026-11-30', '2026-12-07'])
    expect(weeksBetween('2026-12-08', '2026-11-25')).toHaveLength(3)
    expect(weeksBetween('nope', '2026-12-08')).toEqual([])
  })
  it('covers only the weeks asked for, markers included', () => {
    const runs = [run('Build', '2026-11-10', {}), run('Build', '2026-11-25', {})]
    const markers = [
      { id: 'a', date: '2026-11-12', note: 'old' },
      { id: 'b', date: '2026-11-26', note: 'in range' }
    ]
    const r = factoryReport(runs, markers, weeksBetween('2026-11-23', '2026-11-29'), NOW)
    expect(r.weeks).toEqual(['2026-11-23'])
    expect(r.runs).toBe(1)
    expect(r.markers.map((m) => m.id)).toEqual(['b'])
  })
})
