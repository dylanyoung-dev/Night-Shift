import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'

vi.mock('./log', () => ({ log: { info: () => undefined, warn: () => undefined, error: () => undefined } }))

// A small stand-in for GitHub that answers like a fine-grained token: pull requests over GraphQL,
// checks refused there (and as check runs), so they come from Actions jobs and commit statuses.
interface Gh {
  sha: Record<number, string>
  jobState: string // 'in_progress' | 'completed'
  calls: { method: string; path: string; ifNoneMatch?: string }[]
  limited: boolean
}
let gh: Gh

const json = (body: unknown, init: { status?: number; headers?: Record<string, string> } = {}): Response =>
  new Response(init.status === 304 ? null : JSON.stringify(body), { status: init.status ?? 200, headers: init.headers })

function fakeFetch(url: string, init: RequestInit): Promise<Response> {
  const path = url.replace('https://api.github.com', '')
  const headers = (init.headers ?? {}) as Record<string, string>
  const method = init.method ?? 'GET'
  gh.calls.push({ method, path, ifNoneMatch: headers['If-None-Match'] })
  if (gh.limited) {
    const reset = String(Math.floor(Date.now() / 1000) + 600)
    return Promise.resolve(json({ message: 'API rate limit exceeded for user ID 1.' }, { status: 403, headers: { 'x-ratelimit-remaining': '0', 'x-ratelimit-reset': reset } }))
  }
  if (path === '/graphql') {
    const query = JSON.parse(String(init.body)).query as string
    if (query.includes('statusCheckRollup')) return Promise.resolve(json({ data: null, errors: [{ type: 'FORBIDDEN', message: 'Resource not accessible' }] }))
    const data: Record<string, unknown> = {}
    for (const m of query.matchAll(/p(\d+): repository\(owner: "o", name: "r"\) \{[^{]*pullRequest\(number: (\d+)\)/g)) {
      const n = Number(m[2])
      data[`p${m[1]}`] = {
        squashMergeAllowed: true,
        mergeCommitAllowed: true,
        rebaseMergeAllowed: true,
        pullRequest: { number: n, url: `https://github.com/o/r/pull/${n}`, state: 'OPEN', isDraft: false, mergeable: 'MERGEABLE', mergeStateStatus: 'CLEAN', reviewDecision: null, headRefName: `b${n}`, baseRefName: 'main', headRefOid: gh.sha[n] }
      }
    }
    return Promise.resolve(json({ data }))
  }
  if (path.includes('/check-runs')) return Promise.resolve(json({ message: 'Resource not accessible by personal access token' }, { status: 403 }))
  // REST answers carry an ETag; asking with it again gets a 304 while nothing changed.
  const tag = `"${gh.jobState}:${path}"`
  if (headers['If-None-Match'] === tag) return Promise.resolve(json(null, { status: 304 }))
  const h = { headers: { etag: tag } }
  if (path.includes('/actions/runs?head_sha=')) return Promise.resolve(json({ workflow_runs: [{ id: 7, name: 'CI', status: gh.jobState, conclusion: null, html_url: 'https://github.com/o/r/actions/runs/7' }] }, h))
  if (path.includes('/actions/runs/7/jobs')) {
    const done = gh.jobState === 'completed'
    return Promise.resolve(json({ jobs: [{ name: 'build', status: gh.jobState, conclusion: done ? 'success' : null, html_url: 'https://github.com/o/r/actions/runs/7/job/1' }] }, h))
  }
  if (path.endsWith('/status')) return Promise.resolve(json({ statuses: [] }, h))
  return Promise.resolve(json({ message: 'Not Found' }, { status: 404 }))
}

const urls = (...ns: number[]): string[] => ns.map((n) => `https://github.com/o/r/pull/${n}`)
const rest = (): Gh['calls'] => gh.calls.filter((c) => c.path !== '/graphql')
// What GitHub counts against the allowance: everything but 304s (which the stand-in never refuses).
let github: typeof import('./github')

beforeEach(async () => {
  gh = { sha: { 1: 'a1', 2: 'a2', 3: 'a3' }, jobState: 'completed', calls: [], limited: false }
  vi.stubGlobal('fetch', vi.fn(fakeFetch))
  vi.useFakeTimers({ toFake: ['Date'] })
  vi.setSystemTime(new Date('2026-12-06T12:00:00Z'))
  vi.resetModules()
  github = await import('./github')
})

afterEach(() => {
  vi.useRealTimers()
  vi.unstubAllGlobals()
})

describe('checksDue', () => {
  const at = Date.parse('2026-12-06T12:00:00Z')
  const done = [{ state: 'success' }]
  const running = [{ state: 'pending' }]
  it('asks for checks it has never seen, or for a new commit', () => {
    expect(github.checksDue(undefined, 'a', false, at)).toBe(true)
    expect(github.checksDue({ sha: 'a', at, items: done }, 'b', false, at)).toBe(true)
  })
  it('never asks again on the board for finished checks on the same commit', () => {
    expect(github.checksDue({ sha: 'a', at, items: done }, 'a', false, at + 24 * 3600_000)).toBe(false)
  })
  it('asks the board about running checks every 5 minutes', () => {
    expect(github.checksDue({ sha: 'a', at, items: running }, 'a', false, at + 4 * 60_000)).toBe(false)
    expect(github.checksDue({ sha: 'a', at, items: running }, 'a', false, at + 5 * 60_000)).toBe(true)
  })
  it('watches the open ticket closely: running checks every 20 s, finished ones every minute', () => {
    expect(github.checksDue({ sha: 'a', at, items: running }, 'a', true, at + 19_000)).toBe(false)
    expect(github.checksDue({ sha: 'a', at, items: running }, 'a', true, at + 20_000)).toBe(true)
    expect(github.checksDue({ sha: 'a', at, items: done }, 'a', true, at + 59_000)).toBe(false)
    expect(github.checksDue({ sha: 'a', at, items: done }, 'a', true, at + 60_000)).toBe(true)
  })
})

describe('fetchPrStatuses', () => {
  it('costs one call per board poll once every PR has finished checks', async () => {
    const first = await github.fetchPrStatuses('t', urls(1, 2, 3))
    expect(first.error).toBeUndefined()
    expect(first.statuses[urls(1)[0]].checks.state).toBe('success')
    expect(rest().length).toBeGreaterThan(0)

    gh.calls = []
    vi.setSystemTime(Date.now() + 60_000)
    const second = await github.fetchPrStatuses('t', urls(1, 2, 3), true)
    expect(gh.calls.map((c) => c.path)).toEqual(['/graphql'])
    expect(second.statuses[urls(2)[0]].checks.items.map((c) => c.name)).toEqual(['build'])
  })

  it('shares an answer from the last 5 s, even with a forced refresh (two machines through the host)', async () => {
    await github.fetchPrStatuses('t', urls(1, 2), true, true)
    gh.calls = []
    vi.setSystemTime(Date.now() + 3_000)
    const other = await github.fetchPrStatuses('t', urls(1, 2), true, true)
    expect(gh.calls).toHaveLength(0)
    expect(Object.keys(other.statuses)).toHaveLength(2)
    vi.setSystemTime(Date.now() + 3_000)
    await github.fetchPrStatuses('t', urls(1, 2), true)
    expect(gh.calls.map((c) => c.path)).toEqual(['/graphql'])
  })

  it('asks for checks again when a PR gets a new commit, and only for that PR', async () => {
    await github.fetchPrStatuses('t', urls(1, 2, 3))
    gh.calls = []
    gh.sha[2] = 'b2'
    vi.setSystemTime(Date.now() + 60_000)
    await github.fetchPrStatuses('t', urls(1, 2, 3), true)
    expect(rest().length).toBeGreaterThan(0)
    expect(rest().every((c) => c.path.includes('b2') || c.path.includes('/actions/runs/7/'))).toBe(true)
  })

  it('asks "changed since?" for the open ticket, which GitHub answers with a free 304', async () => {
    gh.jobState = 'in_progress'
    await github.fetchPrStatuses('t', urls(1), true, true)
    gh.calls = []
    vi.setSystemTime(Date.now() + 20_000)
    const again = await github.fetchPrStatuses('t', urls(1), true, true)
    expect(rest().length).toBeGreaterThan(0)
    expect(rest().every((c) => c.ifNoneMatch)).toBe(true)
    expect(again.statuses[urls(1)[0]].checks.state).toBe('pending')
  })

  it('stops asking GitHub once the rate limit is used up, until it resets', async () => {
    gh.limited = true
    const r = await github.fetchPrStatuses('t', urls(1, 2)).catch((err: Error) => ({ error: err.message, statuses: {} }))
    expect(r.error).toMatch(/rate limit is used up until/)
    expect(gh.calls).toHaveLength(1)

    gh.calls = []
    const again = await github.fetchPrStatuses('t', urls(1, 2), true).catch((err: Error) => ({ error: err.message, statuses: {} }))
    expect(again.error).toMatch(/rate limit is used up until/)
    expect(gh.calls).toHaveLength(0)
    await expect(github.mergePr('t', urls(1)[0])).rejects.toThrow(/rate limit is used up until/)
    expect(gh.calls).toHaveLength(0)

    gh.limited = false
    vi.setSystemTime(Date.now() + 601_000)
    const later = await github.fetchPrStatuses('t', urls(1, 2), true)
    expect(later.error).toBeUndefined()
    expect(gh.calls.length).toBeGreaterThan(0)
  })

  it('keeps the checks it knows when the allowance runs out part way', async () => {
    await github.fetchPrStatuses('t', urls(1))
    gh.sha[1] = 'b1'
    // The PR call goes through; the checks calls after it are refused.
    const real = fakeFetch
    vi.stubGlobal('fetch', vi.fn((url: string, init: RequestInit) => {
      if (!url.endsWith('/graphql')) gh.limited = true
      return real(url, init)
    }))
    vi.setSystemTime(Date.now() + 60_000)
    const r = await github.fetchPrStatuses('t', urls(1), true)
    expect(r.error).toMatch(/rate limit is used up until/)
    expect(r.statuses[urls(1)[0]].checks.items.map((c) => c.name)).toEqual(['build'])
  })
})

describe('asking twice at once', () => {
  it('shares one round of GitHub calls between identical requests in flight', async () => {
    const [a, b] = await Promise.all([github.fetchPrStatuses('t', urls(1, 2), true, true), github.fetchPrStatuses('t', urls(2, 1), true, true)])
    expect(gh.calls.filter((c) => c.path === '/graphql' && !c.ifNoneMatch)).toHaveLength(2) // PRs, then the (refused) checks query
    expect(a).toBe(b)
  })
})
