import type { PrCheck, PrDraftComment, PrFile, PrFiles, PrLineComment, PrReviewEvent, PrStatus } from '../shared/types'
import { log } from './log'

// Pull request status and merging, with this machine's GitHub token (Settings › GitHub), the same way
// each machine uses its own Linear key. The token is read per call and never stored here.

const PR_URL = /^https:\/\/github\.com\/([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)\/pull\/(\d+)/
const FRESH_MS = 30_000
const SHARED_MS = 5_000
const cache = new Map<string, { at: number; status: PrStatus }>()

const NO_TOKEN = 'Add a GitHub token in Settings › GitHub to see pull request checks and merge from here.'

// GitHub's hourly allowance is per user, shared with everything else using their tokens (the agents'
// gh CLI too). Once it says the allowance is used up, nothing is asked until it resets: asking anyway
// gets nothing and keeps the allowance at zero.
let pausedUntil = 0
export class RateLimited extends Error {}
const clock = (ms: number): string => new Date(ms).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })
const pausedText = (): string => `GitHub's rate limit is used up until ${clock(pausedUntil)}. Night Shift will ask again then.`

// GET answers by path, with their ETag. Asking "changed since?" costs nothing from the allowance when
// the answer is no (304), so polling checks that haven't moved is free.
const etags = new Map<string, { etag: string; json: Record<string, unknown> }>()

async function api(token: string | null, method: string, path: string, body?: unknown): Promise<unknown> {
  if (!token) throw new Error(NO_TOKEN)
  if (Date.now() < pausedUntil) throw new RateLimited(pausedText())
  const known = method === 'GET' ? etags.get(path) : undefined
  const res = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'night-shift',
      ...(known ? { 'If-None-Match': known.etag } : {}),
      ...(body ? { 'Content-Type': 'application/json' } : {})
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30_000)
  })
  if (res.status === 304 && known) return known.json
  const text = await res.text()
  const json = text ? (JSON.parse(text) as Record<string, unknown>) : {}
  if (!res.ok) log.warn(`github: ${method} ${path} → ${res.status} ${String(json.message ?? res.statusText)} (scopes: ${res.headers.get('x-oauth-scopes') ?? 'n/a'})`)
  if ((res.status === 403 || res.status === 429) && (res.headers.get('x-ratelimit-remaining') === '0' || /rate limit/i.test(String(json.message ?? '')))) {
    const reset = Number(res.headers.get('x-ratelimit-reset')) * 1000
    const retry = Number(res.headers.get('retry-after')) * 1000
    pausedUntil = Math.max(pausedUntil, reset > Date.now() ? reset : Date.now() + (retry > 0 ? retry : 60_000))
    log.warn(`github: rate limit used up; not asking GitHub again until ${new Date(pausedUntil).toISOString()}`)
    throw new RateLimited(pausedText())
  }
  if (res.status === 401) throw new Error('GitHub turned down the token. Check it in Settings › GitHub.')
  if (!res.ok) throw new Error(`GitHub: ${String(json.message ?? res.statusText)}`)
  const errors = json.errors as { message: string }[] | undefined
  if (errors?.length && !json.data) throw new Error(`GitHub: ${errors[0].message}`)
  const etag = res.headers.get('etag')
  if (method === 'GET' && etag) {
    etags.delete(path)
    etags.set(path, { etag, json })
    if (etags.size > 500) etags.delete(etags.keys().next().value as string)
  }
  return json
}

// Asked in separate calls, so a token that can read pull requests but not checks still gets the rest.
const FIELDS_FULL = 'number url state isDraft mergeable mergeStateStatus reviewDecision headRefName baseRefName headRefOid autoMergeRequest { enabledAt }'
const FIELDS_MIN = 'number url state isDraft mergeable headRefName baseRefName headRefOid'
const CHECK_FIELDS = `commits(last: 1) { nodes { commit { statusCheckRollup { contexts(first: 100) { nodes {
    __typename
    ... on CheckRun { name status conclusion detailsUrl startedAt }
    ... on StatusContext { context state targetUrl createdAt }
  } } } } } }`

interface RawPr {
  number: number
  url: string
  state: 'OPEN' | 'CLOSED' | 'MERGED'
  isDraft: boolean
  mergeable: 'MERGEABLE' | 'CONFLICTING' | 'UNKNOWN'
  mergeStateStatus: string
  reviewDecision: 'APPROVED' | 'CHANGES_REQUESTED' | 'REVIEW_REQUIRED' | null
  headRefName: string
  baseRefName: string
  headRefOid?: string
  autoMergeRequest?: unknown
  commits?: { nodes: { commit: { statusCheckRollup: { state: string; contexts: { nodes: Record<string, string | null>[] } } | null } }[] }
}
interface RawRepo {
  squashMergeAllowed: boolean
  mergeCommitAllowed: boolean
  rebaseMergeAllowed: boolean
  pullRequest: RawPr | null
}

// A check as found, before uniqueChecks: a job (check run) or a commit status.
type FoundCheck = PrCheck & { kind: 'job' | 'status' }

const timeOf = (s: string | null | undefined): number | undefined => {
  const t = s ? Date.parse(s) : NaN
  return Number.isFinite(t) ? t : undefined
}

function checkOf(n: Record<string, string | null>): FoundCheck {
  if (n.__typename === 'CheckRun') {
    const c = (n.conclusion ?? '').toUpperCase()
    const state: PrCheck['state'] =
      (n.status ?? '').toUpperCase() !== 'COMPLETED'
        ? 'pending'
        : c === 'SUCCESS' || c === 'NEUTRAL'
          ? 'success'
          : c === 'SKIPPED'
            ? 'skipped'
            : 'failure' // FAILURE, TIMED_OUT, CANCELLED, ACTION_REQUIRED, STARTUP_FAILURE, STALE
    return { name: n.name ?? 'check', state, url: n.detailsUrl ?? null, startedAt: timeOf(n.startedAt), kind: 'job' }
  }
  const s = (n.state ?? '').toUpperCase()
  return { name: n.context ?? 'status', state: s === 'SUCCESS' ? 'success' : s === 'PENDING' || s === 'EXPECTED' ? 'pending' : 'failure', url: n.targetUrl ?? null, startedAt: timeOf(n.createdAt), kind: 'status' }
}

const runIdOf = (url: string | null): string | null => /^https:\/\/github\.com\/[^/]+\/[^/]+\/actions\/runs\/(\d+)/.exec(url ?? '')?.[1] ?? null

// Each of the pull request's checks once. Workflows often post a commit status of their own that links
// back to their run ("ci finished" and the like); the run's jobs are already listed, so that status
// is a copy and is left out. Two checks with the same name are one check reported twice (a workflow
// that ran again on the same commit); the first, which is the newest, is kept.
function uniqueChecks(items: FoundCheck[]): PrCheck[] {
  const runs = new Set(items.filter((c) => c.kind === 'job').map((c) => runIdOf(c.url)).filter(Boolean))
  const seen = new Set<string>()
  const out: PrCheck[] = []
  for (const { kind, ...c } of items) {
    if (kind === 'status' && runs.has(runIdOf(c.url))) continue
    if (seen.has(c.name)) continue
    seen.add(c.name)
    out.push(c)
  }
  return out
}

function statusOf(repo: RawRepo, p: RawPr, items: PrCheck[]): PrStatus {
  const checks: PrStatus['checks']['state'] = items.some((c) => c.state === 'failure')
    ? 'failure'
    : items.some((c) => c.state === 'pending')
      ? 'pending'
      : items.some((c) => c.state === 'success')
        ? 'success'
        : 'none'
  const m = p.mergeStateStatus
  const merge: PrStatus['merge'] =
    p.mergeable === 'CONFLICTING' || m === 'DIRTY'
      ? 'conflicts'
      : m === 'BEHIND'
        ? 'behind'
        : m === 'BLOCKED'
          ? 'blocked'
          : m === 'UNSTABLE'
            ? 'unstable'
            : m === 'CLEAN' || m === 'HAS_HOOKS'
              ? 'clean'
              : 'unknown'
  return {
    url: p.url,
    number: p.number,
    state: p.state === 'MERGED' ? 'merged' : p.state === 'CLOSED' ? 'closed' : p.isDraft ? 'draft' : 'open',
    merge,
    review: p.reviewDecision === 'APPROVED' ? 'approved' : p.reviewDecision === 'CHANGES_REQUESTED' ? 'changes_requested' : p.reviewDecision === 'REVIEW_REQUIRED' ? 'review_required' : null,
    checks: { state: checks, items },
    autoMerge: !!p.autoMergeRequest,
    headRef: p.headRefName,
    ...(p.headRefOid ? { headSha: p.headRefOid } : {}),
    baseRef: p.baseRefName,
    mergeMethod: repo.squashMergeAllowed ? 'squash' : repo.mergeCommitAllowed ? 'merge' : 'rebase'
  }
}

const lit = (s: string): string => JSON.stringify(s)

let lastToken: string | null = null
let checkRunsRefused = false // set when GitHub refuses REST check runs (fine-grained tokens)
let graphqlChecksRefused = false // set when GitHub refuses checks over GraphQL (fine-grained tokens)
type GqlReply<T> = { data?: Record<string, T | null>; errors?: { message: string; type?: string }[] }
const errText = (e: { message: string; type?: string }[] | undefined): string => (e ?? []).slice(0, 5).map((x) => `${x.type ?? ''} ${x.message}`.trim()).join(' | ')

interface Wanted {
  url: string
  owner: string
  name: string
  number: number
}

async function gql<T>(token: string | null, batch: Wanted[], body: (w: Wanted) => string): Promise<GqlReply<T>> {
  const parts = batch.map((w, j) => `p${j}: repository(owner: ${lit(w.owner)}, name: ${lit(w.name)}) { ${body(w)} }`)
  const query = `query { ${parts.join(' ')} }`
  const reply = (await api(token, 'POST', '/graphql', { query })) as GqlReply<T>
  if (reply.errors?.length) log.warn(`github: graphql: ${errText(reply.errors)}`)
  return reply
}

// Checks for one commit through the REST API: the fallback when GraphQL won't give them. Fine-grained
// tokens can't read check runs at all, so GitHub Actions jobs (Actions: Read) stand in for them, plus
// commit statuses (Commit statuses: Read) from services like Vercel.
// A refused call leaves that part out, except running out of allowance: then the whole answer would be
// wrong, so the error goes up and the checks already known are kept.
const orNull = (err: Error): null => {
  if (err instanceof RateLimited) throw err
  return null
}

async function restChecks(token: string | null, w: Wanted, sha: string): Promise<FoundCheck[]> {
  const repo = `/repos/${encodeURIComponent(w.owner)}/${encodeURIComponent(w.name)}`
  const items: FoundCheck[] = []
  // Fine-grained tokens can't be given Checks access, so GitHub refuses check runs with a 403. Ask once,
  // then go straight to the Actions and commit status routes (until the token changes or the app restarts).
  const runs = checkRunsRefused
    ? null
    : ((await api(token, 'GET', `${repo}/commits/${sha}/check-runs?per_page=100`).catch((err: Error) => {
        if (err instanceof RateLimited) throw err
        if (/not accessible|forbidden/i.test(err.message)) {
          checkRunsRefused = true
          log.info('github: this token cannot read check runs (normal for fine-grained tokens); using GitHub Actions and commit statuses from now on')
        }
        return null
      })) as { check_runs?: Record<string, string | null>[] } | null)
  for (const c of runs?.check_runs ?? []) items.push(checkOf({ __typename: 'CheckRun', name: c.name, status: (c.status ?? '').toUpperCase(), conclusion: (c.conclusion ?? '').toUpperCase(), detailsUrl: c.details_url ?? c.html_url, startedAt: c.started_at }))
  let via = `check runs ${items.length}`
  if (!items.length) {
    const wf = (await api(token, 'GET', `${repo}/actions/runs?head_sha=${sha}&per_page=50`).catch(orNull)) as { workflow_runs?: { id: number; name: string; status: string; conclusion: string | null; html_url: string; run_started_at?: string | null }[] } | null
    const found: { workflow: string; job: { name: string; status: string; conclusion: string | null; html_url: string; started_at?: string | null } }[] = []
    for (const run of wf?.workflow_runs ?? []) {
      const jobs = (await api(token, 'GET', `${repo}/actions/runs/${run.id}/jobs?per_page=100`).catch(orNull)) as { jobs?: { name: string; status: string; conclusion: string | null; html_url: string; started_at?: string | null }[] } | null
      for (const job of jobs?.jobs?.length ? jobs.jobs : [{ ...run, started_at: run.run_started_at }]) found.push({ workflow: run.name, job })
    }
    // Different workflows can have jobs with the same name ("Build, lint, typecheck, test"); those are
    // named "Workflow / job", as GitHub does, so they aren't taken for one check reported twice.
    const workflowsOf = new Map<string, Set<string>>()
    for (const f of found) workflowsOf.set(f.job.name, (workflowsOf.get(f.job.name) ?? new Set()).add(f.workflow))
    for (const { workflow, job: j } of found) {
      const name = (workflowsOf.get(j.name)?.size ?? 0) > 1 ? `${workflow} / ${j.name}` : j.name
      items.push(checkOf({ __typename: 'CheckRun', name, status: j.status.toUpperCase(), conclusion: (j.conclusion ?? '').toUpperCase(), detailsUrl: j.html_url, startedAt: j.started_at ?? null }))
    }
    via += `, actions ${items.length}`
  }
  const before = items.length
  const st = (await api(token, 'GET', `${repo}/commits/${sha}/status`).catch(orNull)) as { statuses?: Record<string, string | null>[] } | null
  for (const c of st?.statuses ?? []) items.push(checkOf({ __typename: 'StatusContext', context: c.context, state: (c.state ?? '').toUpperCase(), targetUrl: c.target_url, createdAt: c.created_at }))
  log.info(`github: #${w.number} checks via REST: ${via}, statuses ${items.length - before}`)
  return items
}

// Checks per pull request, with the commit they belong to and when they were read. The board only
// needs them again when something can have changed: a new commit, or checks still running.
const knownChecks = new Map<string, { sha: string; at: number; items: FoundCheck[] }>()
const LIVE_CHECKS_MS = 20_000 // the ticket that's open: checks that may still change, read again this often
const BOARD_CHECKS_MS = 5 * 60_000 // every other ticket: running checks, read again this often

// Whether a pull request's checks need asking for. Finished checks on the same commit never change
// (short of someone re-running them, which the open ticket picks up within a minute).
export function checksDue(known: { sha: string; at: number; items: { state: string }[] } | undefined, sha: string, live: boolean, now = Date.now()): boolean {
  if (!known || known.sha !== sha) return true
  const age = now - known.at
  const running = known.items.some((c) => c.state === 'pending')
  if (live) return age >= (running ? LIVE_CHECKS_MS : 60_000)
  return running && age >= BOARD_CHECKS_MS
}

// Status of each pull request URL. Results stay fresh for 30 s unless refresh is set. The pull requests
// themselves come in one call for up to 40; checks cost a few calls each (fine-grained tokens), so they're
// only asked for when checksDue says so. live is for the ticket that's open, whose checks are watched.
// The same question asked again while the first is still out (two machines, or a screen asking twice)
// gets the first one's answer instead of a second round of GitHub calls.
const asking = new Map<string, Promise<{ statuses: Record<string, PrStatus>; error?: string }>>()
export function fetchPrStatuses(token: string | null, urls: string[], refresh = false, live = false): Promise<{ statuses: Record<string, PrStatus>; error?: string }> {
  const key = `${refresh}|${live}|${[...new Set(urls)].sort().join(' ')}`
  const going = asking.get(key)
  if (going) return going
  const p = askPrStatuses(token, urls, refresh, live).finally(() => asking.delete(key))
  asking.set(key, p)
  return p
}

async function askPrStatuses(token: string | null, urls: string[], refresh: boolean, live: boolean): Promise<{ statuses: Record<string, PrStatus>; error?: string }> {
  // A new token may have more access: ask GitHub for everything again.
  if (token !== lastToken) {
    lastToken = token
    checkRunsRefused = false
    graphqlChecksRefused = false
    etags.clear()
    knownChecks.clear()
  }
  const out: Record<string, PrStatus> = {}
  let error: string | undefined
  const wanted: Wanted[] = []
  for (const url of new Set(urls)) {
    const m = PR_URL.exec(url)
    if (!m) continue
    const hit = cache.get(url)
    // Even a forced refresh takes an answer from the last few seconds: with remotes asking through the
    // host, two machines refreshing the same PR at once share one GitHub call.
    if (hit && Date.now() - hit.at < (refresh ? SHARED_MS : FRESH_MS)) out[url] = hit.status
    else wanted.push({ url, owner: m[1], name: m[2], number: Number(m[3]) })
  }
  for (let i = 0; i < wanted.length; i += 40) {
    const batch = wanted.slice(i, i + 40)
    // 1. The pull requests themselves. If GitHub refuses some fields, ask again with only the basics.
    const repoFields = 'squashMergeAllowed mergeCommitAllowed rebaseMergeAllowed'
    let reply = await gql<RawRepo>(token, batch, (w) => `${repoFields} pullRequest(number: ${w.number}) { ${FIELDS_FULL} }`)
    const got = (r: GqlReply<RawRepo>): number => batch.filter((_w, j) => r.data?.[`p${j}`]?.pullRequest).length
    if (got(reply) < batch.length && reply.errors?.length) {
      const retry = await gql<RawRepo>(token, batch, (w) => `pullRequest(number: ${w.number}) { ${FIELDS_MIN} }`)
      if (got(retry) > got(reply)) reply = retry
    }
    const data = reply.data ?? {}
    const missing = batch.filter((_w, j) => !data[`p${j}`]?.pullRequest)
    if (missing.length) {
      const first = reply.errors?.[0]
      const repoName = `${missing[0].owner}/${missing[0].name}`
      error =
        !first || first.type === 'NOT_FOUND' || /resolve to a Repository/i.test(first.message)
          ? `GitHub won't show ${repoName} to this token. Give the token access to that repository, or use a classic token with the repo scope.`
          : `GitHub: ${first.message}`
    }

    // 2. Their checks, only where due: in one GraphQL call, or per pull request through REST if GraphQL refuses.
    const shaOf = (w: Wanted): string => data[`p${batch.indexOf(w)}`]?.pullRequest?.headRefOid ?? ''
    const found = batch.filter((_w, j) => data[`p${j}`]?.pullRequest)
    const due = found.filter((w) => checksDue(knownChecks.get(w.url), shaOf(w), live))
    log.info(`github: asked for ${batch.length} pull requests, got ${found.length}; checks for ${due.length}${live ? ' (open ticket)' : ''}`)
    if (due.length) {
      const cr = graphqlChecksRefused ? ({} as GqlReply<{ pullRequest: RawPr | null }>) : await gql<{ pullRequest: RawPr | null }>(token, due, (w) => `pullRequest(number: ${w.number}) { ${CHECK_FIELDS} }`).catch((err: Error) => {
        log.warn(`github: checks query failed: ${err.message}`)
        return {} as GqlReply<{ pullRequest: RawPr | null }>
      })
      // A fine-grained token is refused here every time; after the first no, go straight to REST.
      if (cr.errors?.some((e) => e.type === 'FORBIDDEN')) graphqlChecksRefused = true
      for (const [j, w] of due.entries()) {
        // GitHub answers in part when it refuses some checks: those come back as null. A list with
        // gaps isn't the pull request's checks, so REST is asked instead.
        const nodes = cr.data?.[`p${j}`]?.pullRequest?.commits?.nodes?.[0]?.commit?.statusCheckRollup?.contexts?.nodes
        const sha = shaOf(w)
        try {
          const items = nodes && nodes.every(Boolean) ? nodes.map((n) => checkOf(n)) : sha ? await restChecks(token, w, sha) : []
          knownChecks.set(w.url, { sha, at: Date.now(), items })
        } catch (err) {
          // Out of allowance part way: keep what's known and say why it isn't fresher.
          if (!(err instanceof RateLimited)) throw err
          error = err.message
          break
        }
      }
    }
    if (knownChecks.size > 300) for (const k of [...knownChecks.keys()].slice(0, knownChecks.size - 300)) knownChecks.delete(k)

    batch.forEach((w, j) => {
      const repo = data[`p${j}`]
      if (!repo?.pullRequest) return
      const status = statusOf(repo, repo.pullRequest, uniqueChecks(knownChecks.get(w.url)?.items ?? []))
      cache.set(w.url, { at: Date.now(), status })
      out[w.url] = status
    })
  }
  if (cache.size > 300) for (const k of [...cache.keys()].slice(0, cache.size - 300)) cache.delete(k)
  return { statuses: out, error }
}

// Merges with the repo's preferred method and deletes the branch on GitHub. The local branch and
// worktree are left for the "Clean up worktrees" step, so an open editor or a running agent isn't disturbed.
// One merge per pull request at a time: asking again while one is going gets the same answer.
const mergesGoing = new Map<string, Promise<void>>()

export function mergePr(token: string | null, url: string): Promise<void> {
  const going = mergesGoing.get(url)
  if (going) return going
  const p = doMerge(token, url).finally(() => mergesGoing.delete(url))
  mergesGoing.set(url, p)
  return p
}

async function doMerge(token: string | null, url: string): Promise<void> {
  const m = PR_URL.exec(url)
  if (!m) throw new Error('Not a GitHub pull request link.')
  const [, owner, name, number] = m
  const repo = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`
  // Just the pull request and the repo's merge settings, not its checks, so the merge starts quickly.
  type RestPr = { state?: string; merged?: boolean; draft?: boolean; mergeable?: boolean | null; head?: { ref?: string; repo?: { full_name?: string } | null } }
  type RestRepo = { allow_squash_merge?: boolean; allow_merge_commit?: boolean }
  const [pr, settings] = await Promise.all([
    api(token, 'GET', `${repo}/pulls/${number}`) as Promise<RestPr>,
    (api(token, 'GET', repo) as Promise<RestRepo>).catch(() => null)
  ])
  if (pr.merged) return
  if (pr.state !== 'open') throw new Error('It is closed.')
  if (pr.draft) throw new Error('It is still a draft. Mark it ready for review first.')
  if (pr.mergeable === false) throw new Error('It has merge conflicts. Resolve them first.')
  const known = cache.get(url)?.status.mergeMethod
  const method = settings ? (settings.allow_squash_merge !== false ? 'squash' : settings.allow_merge_commit !== false ? 'merge' : 'rebase') : (known ?? 'squash')
  await api(token, 'PUT', `${repo}/pulls/${number}/merge`, { merge_method: method })
  cache.delete(url)
  // Delete the branch, but only when it lives in this repo (not a fork) and isn't the base of anything.
  const head = pr.head
  if (head?.ref && head.repo?.full_name?.toLowerCase() === `${owner}/${name}`.toLowerCase()) {
    await api(token, 'DELETE', `${repo}/git/refs/heads/${head.ref.split('/').map(encodeURIComponent).join('/')}`).catch(() => undefined)
  }
}

// Cancels the GitHub Actions workflow runs still going (or queued) on the pull request's latest commit.
// Checks from other apps (Vercel and the like, reported as commit statuses) can't be stopped from here.
// Needs the token's Actions permission set to Read and write.
export async function cancelPrChecks(token: string | null, url: string): Promise<{ cancelled: number; other: number }> {
  const m = PR_URL.exec(url)
  if (!m) throw new Error('Not a GitHub pull request link.')
  const [, owner, name, number] = m
  const repo = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`
  const pr = (await api(token, 'GET', `${repo}/pulls/${number}`)) as { head?: { sha?: string } }
  const sha = pr.head?.sha
  if (!sha) throw new Error("Couldn't find the pull request's latest commit.")
  const wf = (await api(token, 'GET', `${repo}/actions/runs?head_sha=${sha}&per_page=100`)) as { workflow_runs?: { id: number; status: string }[] }
  const going = (wf.workflow_runs ?? []).filter((r) => r.status !== 'completed')
  let cancelled = 0
  let firstError: string | null = null
  for (const run of going) {
    try {
      await api(token, 'POST', `${repo}/actions/runs/${run.id}/cancel`)
      cancelled++
    } catch (err) {
      firstError ??= (err as Error).message
    }
  }
  if (going.length && !cancelled && firstError) {
    throw new Error(/not accessible|forbidden|403/i.test(firstError) ? "GitHub won't let this token cancel runs. Give it Actions: Read and write in Settings › GitHub." : firstError)
  }
  // Statuses still pending after this come from other apps.
  const st = (await api(token, 'GET', `${repo}/commits/${sha}/status`).catch(orNull)) as { statuses?: { state: string }[] } | null
  const other = (st?.statuses ?? []).filter((s) => s.state === 'pending').length
  cache.delete(url)
  knownChecks.delete(url) // cancelled runs change the checks
  return { cancelled, other }
}

// The pull request's changed files with their diffs, for the Code review tab. GitHub returns up to
// 3000 files, 100 a page; a file whose diff is too big comes back without a patch.
export async function fetchPrFiles(token: string | null, url: string): Promise<PrFiles> {
  const m = PR_URL.exec(url)
  if (!m) throw new Error('Not a GitHub pull request link.')
  const [, owner, name, number] = m
  const repo = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`
  const pr = (await api(token, 'GET', `${repo}/pulls/${number}`)) as {
    title?: string
    head?: { sha?: string; ref?: string }
    base?: { ref?: string }
    additions?: number
    deletions?: number
    changed_files?: number
    user?: { login?: string }
  }
  type RawFile = { filename: string; previous_filename?: string; status: string; additions: number; deletions: number; patch?: string }
  const files: PrFile[] = []
  for (let page = 1; page <= 30; page++) {
    const batch = (await api(token, 'GET', `${repo}/pulls/${number}/files?per_page=100&page=${page}`)) as unknown as RawFile[]
    if (!Array.isArray(batch)) break
    for (const f of batch) {
      files.push({
        path: f.filename,
        ...(f.previous_filename ? { previousPath: f.previous_filename } : {}),
        status: (['added', 'removed', 'modified', 'renamed', 'copied', 'changed', 'unchanged'].includes(f.status) ? f.status : 'modified') as PrFile['status'],
        additions: f.additions ?? 0,
        deletions: f.deletions ?? 0,
        ...(typeof f.patch === 'string' ? { patch: f.patch } : {})
      })
    }
    if (batch.length < 100) break
  }
  // Review comments already on the pull request, to show beside their lines.
  // Plus the reviews' overall comments and the latest own commit, to tell which feedback is still to fix.
  type RawReview = { body?: string; submitted_at?: string; user?: { login?: string } }
  type RawCommit = { parents?: unknown[]; commit?: { committer?: { date?: string } } }
  const [comments, reviews, commits] = await Promise.all([
    reviewComments(token, repo, number).catch(() => []),
    (api(token, 'GET', `${repo}/pulls/${number}/reviews?per_page=100`) as unknown as Promise<RawReview[]>).catch(() => []),
    (api(token, 'GET', `${repo}/pulls/${number}/commits?per_page=100`) as unknown as Promise<RawCommit[]>).catch(() => [])
  ])
  const reviewNotes = (Array.isArray(reviews) ? reviews : [])
    .filter((r) => r.body?.trim() && r.submitted_at)
    .map((r) => ({ author: r.user?.login ?? '', body: r.body ?? '', createdAt: r.submitted_at ?? '' }))
  const own = (Array.isArray(commits) ? commits : []).filter((c) => (c.parents?.length ?? 1) < 2)
  const lastCommitAt = own[own.length - 1]?.commit?.committer?.date
  return {
    url,
    title: pr.title ?? '',
    headSha: pr.head?.sha ?? '',
    headRef: pr.head?.ref ?? '',
    baseRef: pr.base?.ref ?? '',
    author: pr.user?.login ?? '',
    additions: pr.additions ?? files.reduce((n, f) => n + f.additions, 0),
    deletions: pr.deletions ?? files.reduce((n, f) => n + f.deletions, 0),
    changedFiles: pr.changed_files ?? files.length,
    files,
    comments,
    reviewNotes,
    ...(lastCommitAt ? { lastCommitAt } : {})
  }
}

// The pull request's line and file comments (and replies), 1000 at most.
async function reviewComments(token: string | null, repo: string, number: string): Promise<PrLineComment[]> {
  type RawComment = { id: number; path: string; side?: string; line?: number | null; start_line?: number | null; body?: string; created_at?: string; user?: { login?: string }; in_reply_to_id?: number; subject_type?: string }
  const comments: PrLineComment[] = []
  for (let page = 1; page <= 10; page++) {
    const batch = (await api(token, 'GET', `${repo}/pulls/${number}/comments?per_page=100&page=${page}`)) as unknown as RawComment[]
    if (!Array.isArray(batch)) break
    for (const c of batch) {
      comments.push({
        id: c.id,
        path: c.path,
        side: c.side === 'LEFT' ? 'LEFT' : 'RIGHT',
        line: typeof c.line === 'number' ? c.line : null,
        ...(typeof c.start_line === 'number' ? { startLine: c.start_line } : {}),
        author: c.user?.login ?? '',
        body: c.body ?? '',
        createdAt: c.created_at ?? '',
        ...(c.in_reply_to_id ? { replyTo: c.in_reply_to_id } : {}),
        ...(c.subject_type === 'file' ? { onFile: true } : {})
      })
    }
    if (batch.length < 100) break
  }
  return comments
}

// The label that sends a pull request to the review fix action (its first step, and /review-fix, need it).
export const REVIEW_FIX_LABEL = 'needs-review-fix'

// Submits a review on the pull request: approve, request changes or just comment. Needs the token's
// Pull requests permission set to Read and write. GitHub doesn't let you approve your own pull request.
export async function submitPrReview(token: string | null, url: string, event: PrReviewEvent, body: string, comments: PrDraftComment[] = [], commitId?: string): Promise<void> {
  const m = PR_URL.exec(url)
  if (!m) throw new Error('Not a GitHub pull request link.')
  const [, owner, name, number] = m
  const repo = `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(name)}`
  // A review's comments can only be on lines; comments on a whole file go on their own, after it.
  const fileComments = comments.filter((c) => c.onFile)
  const lineComments = comments
    .filter((c) => !c.onFile)
    .map((c) => ({
      path: c.path,
      body: c.body,
      side: c.side,
      line: c.line,
      ...(c.startLine && c.startLine !== c.line ? { start_line: c.startLine, start_side: c.startSide ?? c.side } : {})
    }))
  let text = body.trim()
  if (!text && event === 'REQUEST_CHANGES' && !lineComments.length) text = 'See the comments on the files.'
  try {
    // A plain comment with only file comments needs no review around them.
    if (event !== 'COMMENT' || text || lineComments.length)
      await api(token, 'POST', `${repo}/pulls/${number}/reviews`, {
        event,
        ...(text ? { body: text } : {}),
        ...(commitId ? { commit_id: commitId } : {}),
        ...(lineComments.length ? { comments: lineComments } : {})
      })
    let sha = commitId
    if (fileComments.length && !sha) sha = ((await api(token, 'GET', `${repo}/pulls/${number}`)) as { head?: { sha?: string } }).head?.sha
    for (const [i, c] of fileComments.entries()) {
      try {
        await api(token, 'POST', `${repo}/pulls/${number}/comments`, { body: c.body, path: c.path, commit_id: sha, subject_type: 'file' })
      } catch (err) {
        const sent = lineComments.length || text ? 'The review went, but ' : ''
        throw new Error(`${sent}${fileComments.length - i} of ${fileComments.length} file comments didn't (${c.path}): ${(err as Error).message}`)
      }
    }
    // Comments posted from here are feedback to fix: label the pull request the way a review that found
    // problems does, or the review fix action (and /review-fix) stops at once with "nothing to fix".
    if (event !== 'APPROVE' && (text || comments.length)) {
      try {
        await api(token, 'POST', `${repo}/issues/${number}/labels`, { labels: [REVIEW_FIX_LABEL] })
      } catch (err) {
        throw new Error(`The comments went, but the ${REVIEW_FIX_LABEL} label didn't, so Review fix will skip them. Add it on GitHub: ${(err as Error).message}`)
      }
    }
  } catch (err) {
    const msg = (err as Error).message
    if (/not accessible|forbidden|403/i.test(msg)) throw new Error("GitHub won't let this token review. Give it Pull requests: Read and write in Settings › GitHub.")
    throw err
  }
  cache.delete(url)
}

// The open pull request from this branch, for a passed run's outcomes: ready, draft or none.
export async function branchPr(token: string | null, repo: { owner: string; name: string }, branch: string): Promise<'ready' | 'draft' | 'none'> {
  const path = `/repos/${repo.owner}/${repo.name}/pulls?state=open&head=${encodeURIComponent(`${repo.owner}:${branch}`)}`
  const list = (await api(token, 'GET', path)) as unknown
  const prs = Array.isArray(list) ? (list as { draft?: boolean }[]) : []
  if (!prs.length) return 'none'
  return prs.some((p) => !p.draft) ? 'ready' : 'draft'
}
