import { describe, expect, it } from 'vitest'
import { costJson, factoryJson } from './mcpCost'
import type { AgentCost, FactoryReport, TicketCostDetail } from '../shared/types'

const tokens = { input: 100, output: 50, write5m: 0, write1h: 1000, cacheRead: 5000, calls: 4, cost: 0.5, costBy: { input: 0.01, output: 0.04, cacheWrite: 0.3, cacheRead: 0.15 }, unpriced: 0 }
const sub: AgentCost = {
  ...tokens,
  kind: 'subagent',
  id: 'a1',
  label: 'find usages',
  agentType: 'Explore',
  model: 'claude-sonnet-5-5',
  models: {},
  modelCalls: {},
  prompt: '',
  promptChars: 300,
  context: { start: 2000, peak: 9000, end: 8000, series: [] },
  tools: [{ name: 'Grep', calls: 3, resultChars: 4000 }],
  subagents: []
}
const step: AgentCost = { ...sub, kind: 'step', id: 's1', label: 'Build', agentType: undefined, promptChars: 1200, context: { start: 12_000, peak: 40_000, end: 38_000, series: [] }, tools: [{ name: 'Read', calls: 5, resultChars: 20_000 }, { name: 'Bash', calls: 2, resultChars: 0 }], subagents: [sub] }
const detail: TicketCostDetail = {
  generatedAt: 0,
  total: tokens,
  byModel: [{ ...tokens, model: 'claude-sonnet-5-5' }],
  byAgent: [{ name: 'Build', kind: 'step', count: 1, cost: 0.5, tokens: 6150, models: { 'claude-sonnet-5-5': 0.5 } }],
  runs: [{ ...tokens, runId: 'r1', stepsName: 'Build', status: 'done', startedAt: 1, steps: [{ index: 0, name: 'Build', type: 'claude', status: 'done', agent: step, missing: false }] }],
  missing: 0,
  findings: []
}

describe('costJson', () => {
  it('breaks the cost down by kind, model, agent and run', () => {
    const j = costJson('IGN-1', detail) as Record<string, any>
    expect(j.byKind.cacheWrite).toEqual({ tokens: 1000, write5m: 0, write1h: 1000, usd: 0.3 })
    expect(j.byModel[0].model).toBe('claude-sonnet-5-5')
    expect(j.byAgent[0]).toMatchObject({ name: 'Build', times: 1, avgUsd: 0.5 })
    const r = j.runsDetail[0]
    expect(r.context).toEqual({ start: 12_000, peak: 40_000, end: 38_000 })
    expect(r.steps[0].contextFilledBy).toEqual([
      { source: 'tool: Read', calls: 5, chars: 20_000 },
      { source: 'first prompt', chars: 1200 }
    ])
    expect(r.steps[0].subagents[0]).toMatchObject({ subagent: 'Explore', description: 'find usages', context: { start: 2000, peak: 9000, end: 8000 } })
  })
  it('caps the runs given in full and says how many were left out', () => {
    const many = { ...detail, runs: [detail.runs[0], { ...detail.runs[0], runId: 'r2' }] }
    const j = costJson('IGN-1', many, 1) as Record<string, any>
    expect(j.runsDetail).toHaveLength(1)
    expect(j.runsLeftOut).toBe(1)
  })
})

describe('factoryJson', () => {
  const week = { week: '2026-12-07', runs: 2, cost: 3, avgCost: 1.5, avgCalls: 12.34, avgStartContext: 20_123.4, cacheWriteShare: 0.41234, opusCallShare: 0.5 }
  const report: FactoryReport = {
    generatedAt: new Date('2026-12-09T12:00:00').getTime(),
    weeks: ['2026-12-07'],
    actions: [
      { name: 'Planner', runs: 1, cost: 1, weeks: [week], contextAlert: null },
      { name: 'Build', runs: 2, cost: 3, weeks: [week], contextAlert: { week: '2026-12-07', from: 10_000, to: 12_000, change: 0.2 } }
    ],
    perTicket: [{ week: '2026-12-07', tickets: 1, avgCost: 4 }],
    markers: [{ id: 'm', date: '2026-12-08', note: 'IGN-1178 merged' }],
    runs: 3,
    unmeasured: 0
  }
  it('gives each action its weekly numbers, the markers and cost per ticket', () => {
    const j = factoryJson(report) as Record<string, any>
    expect(j.inProgressWeek).toBe('2026-12-07')
    expect(j.markers).toEqual([{ date: '2026-12-08', note: 'IGN-1178 merged' }])
    expect(j.actions[1].startingContextAlert).toEqual({ week: '2026-12-07', from: 10_000, to: 12_000, change: 0.2 })
    expect(j.actions[0].weekly[0]).toEqual({ week: '2026-12-07', runs: 2, usd: 3, avgUsdPerRun: 1.5, avgCalls: 12.3, avgStartContext: 20_123, cacheWriteShareOfCost: 0.412, opusShareOfCalls: 0.5 })
    expect(j.costPerTicket).toEqual([{ week: '2026-12-07', tickets: 1, avgUsd: 4 }])
  })
  it('narrows to one action, and lists the actions when the name matches none', () => {
    expect((factoryJson(report, 'build') as Record<string, any>).actions.map((a: any) => a.action)).toEqual(['Build'])
    expect((factoryJson(report, 'Deploy') as Record<string, any>).actionsWithRuns).toEqual(['Planner', 'Build'])
  })
})
