import { describe, expect, it } from 'vitest'
import { analyzeRuns } from './costAnalysis'
import type { TraceCall, TraceUse } from './ticketCostDetail'
import type { AgentCost, RunCostDetail } from '../shared/types'

const OPUS = 'claude-opus-5-5'
const SONNET = 'claude-sonnet-5-5'

function agent(over: Partial<AgentCost> = {}): AgentCost {
  return {
    kind: 'step',
    id: 's',
    label: 'Build',
    model: SONNET,
    models: {},
    modelCalls: {},
    prompt: '',
    promptChars: 0,
    context: { start: 10_000, peak: 10_000, end: 10_000, series: [] },
    tools: [],
    subagents: [],
    input: 0,
    output: 0,
    write5m: 0,
    write1h: 0,
    cacheRead: 0,
    calls: 10,
    cost: 1,
    costBy: { input: 0, output: 0, cacheWrite: 0.2, cacheRead: 0.8 },
    unpriced: 0,
    ...over
  }
}

function run(a: AgentCost | null, over: Partial<RunCostDetail> = {}): RunCostDetail {
  return {
    runId: 'r1',
    stepsName: 'Build',
    status: 'done',
    steps: [{ index: 0, name: 'Build', type: 'claude', status: 'done', agent: a, missing: false }],
    input: 0,
    output: 0,
    write5m: 0,
    write1h: 0,
    cacheRead: 0,
    calls: a?.calls ?? 0,
    cost: a?.cost ?? 0,
    costBy: a?.costBy ?? { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 },
    unpriced: 0,
    ...over
  }
}

let id = 0
const use = (name: string, arg: string, extra: Partial<TraceUse> = {}): TraceUse => ({ id: `t${id++}`, name, arg, ...extra })
const call = (uses: TraceUse[], over: Partial<TraceCall> = {}): TraceCall => ({ key: `k${id++}`, model: SONNET, kinds: uses.length ? ['tool_use'] : ['text'], uses, cost: 0.1, ...over })

function analyze(runs: RunCostDetail[], traces: Map<AgentCost, TraceCall[]>, starts: number[] = []) {
  return analyzeRuns({ runs, trace: (a) => traces.get(a) ?? [], recentStarts: () => starts })
}
const kinds = (fs: { kind: string }[]): string[] => fs.map((f) => f.kind)

describe('analyzeRuns', () => {
  it('flags nothing on a plain run', () => {
    const a = agent()
    expect(analyze([run(a)], new Map([[a, [call([use('Bash', 'npm test')]), call([use('Read', 'a.ts')])]]]), [10_000, 10_000, 10_000])).toEqual([])
  })

  it('flags a starting context more than 20% above the recent average, with at least 3 runs to compare', () => {
    const a = agent({ context: { start: 13_000, peak: 0, end: 0, series: [] } })
    expect(kinds(analyze([run(a)], new Map(), [10_000, 10_000, 10_000]))).toEqual(['context'])
    expect(analyze([run(a)], new Map(), [11_000, 11_000, 11_000])).toEqual([]) // +18%
    expect(analyze([run(a)], new Map(), [10_000, 10_000])).toEqual([]) // too few to compare
  })

  it('flags the same command run more than once in a run, across steps and sub-agents', () => {
    const sub = agent({ kind: 'subagent', label: 'check', agentType: 'Explore' })
    const a = agent({ subagents: [sub] })
    const f = analyze([run(a)], new Map([[a, [call([use('Bash', 'npm test')])]], [sub, [call([use('Bash', 'npm test')]), call([use('Bash', 'npm test')])]]]))
    expect(f).toHaveLength(1)
    expect(f[0]).toMatchObject({ kind: 'repeat-command', cost: 0.2 })
    expect(f[0].title).toContain('3 times')
  })

  it('flags a retry after a hook refusal, and not as a repeated command', () => {
    const a = agent()
    const calls = [call([use('Bash', 'git push --force', { hookError: 'PreToolUse:Bash hook error: no force pushes' })]), call([use('Bash', 'git push --force')])]
    const f = analyze([run(a)], new Map([[a, calls]]))
    expect(kinds(f)).toEqual(['hook-retry'])
    expect(f[0].numbers).toContain('1 more time')
  })

  it('flags a skill none of whose commands or files come up afterwards', () => {
    const a = agent()
    const skill = use('Skill', 'deploy', { skillChars: 8000, skillRefs: ['scripts/deploy.sh', 'npm run release'] })
    expect(kinds(analyze([run(a)], new Map([[a, [call([skill]), call([use('Bash', 'npm test')])]]])))).toEqual(['unused-skill'])
    const usedSkill = use('Skill', 'deploy', { skillChars: 8000, skillRefs: ['scripts/deploy.sh'] })
    expect(analyze([run(a)], new Map([[a, [call([usedSkill]), call([use('Bash', 'bash scripts/deploy.sh --dry')])]]]))).toEqual([])
  })

  it('flags a sub-agent that cost more than its step', () => {
    const sub = agent({ kind: 'subagent', label: 'search everything', agentType: 'Explore', cost: 2 })
    const a = agent({ cost: 0.5, subagents: [sub] })
    const f = analyze([run(a, { cost: 2.5 })], new Map())
    expect(f[0]).toMatchObject({ kind: 'subagent', cost: 2 })
  })

  it('flags Opus calls that only ran a shell command, from 3 a run', () => {
    const a = agent({ model: OPUS })
    const shell = (): TraceCall => call([use('Bash', `ls ${id}`)], { model: OPUS })
    const thought = call([use('Bash', 'git status')], { model: OPUS, kinds: ['thinking', 'tool_use'] })
    expect(kinds(analyze([run(a)], new Map([[a, [shell(), shell(), shell(), thought]]])))).toEqual(['opus-shell'])
    expect(analyze([run(a)], new Map([[a, [shell(), shell(), thought]]]))).toEqual([])
  })

  it('flags a run where cache writes are more than 60% of the cost', () => {
    const a = agent({ cost: 1, costBy: { input: 0, output: 0.1, cacheWrite: 0.7, cacheRead: 0.2 } })
    const f = analyze([run(a)], new Map())
    expect(f[0]).toMatchObject({ kind: 'cache-write', cost: 0.7 })
  })

  it('flags a step that read the same file twice, but not a re-read after editing it', () => {
    const a = agent()
    expect(kinds(analyze([run(a)], new Map([[a, [call([use('Read', 'C:\\r\\src\\a.ts')]), call([use('Read', 'C:\\r\\src\\a.ts')])]]])))).toEqual(['repeat-read'])
    expect(analyze([run(a)], new Map([[a, [call([use('Read', 'a.ts')]), call([use('Edit', 'a.ts')]), call([use('Read', 'a.ts')])]]]))).toEqual([])
  })

  it('orders findings by the cost they account for', () => {
    const sub = agent({ kind: 'subagent', label: 'x', cost: 3 })
    const a = agent({ cost: 1, costBy: { input: 0, output: 0, cacheWrite: 0.9, cacheRead: 0.1 }, subagents: [sub] })
    const f = analyze([run(a, { cost: 4, costBy: { input: 0, output: 0, cacheWrite: 3.5, cacheRead: 0.5 } })], new Map())
    expect(kinds(f)).toEqual(['cache-write', 'subagent'])
  })
})
