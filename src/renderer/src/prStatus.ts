import { useEffect, useReducer } from 'react'
import type { LinearIssue, PrStatus } from '../../shared/types'

// Live pull request status from GitHub (checks, conflicts, reviews) for the cards and the panel.
// The board poller (usePrPolling, in App) asks about every open PR on the board once a minute while
// Night Shift has focus, every 5 minutes when it doesn't: one GitHub call for all of them, with checks
// only for PRs with a new commit or checks still running (see checksDue in main). The ticket that's
// open is watched closely (usePrWatch): its checks every 20 s while they run.

const POLL_MS = 60_000
const AWAY_POLL_MS = 5 * 60_000
const WATCH_MS = 20_000
let lastBoardPoll = 0
let statuses: Record<string, PrStatus> = {}
let error: string | null = null
let loading = false
let boardUrls: string[] = [] // every live PR on the board, kept by the poller
const listeners = new Set<() => void>()
const notify = (): void => listeners.forEach((l) => l())

function useStore(): void {
  const [, rerender] = useReducer((x: number) => x + 1, 0)
  useEffect(() => {
    listeners.add(rerender)
    return () => void listeners.delete(rerender)
  }, [])
}

// PRs worth asking GitHub about: anything Linear doesn't already know is merged or closed.
const live = (issues: LinearIssue[]): string[] =>
  [...new Set(issues.flatMap((i) => i.pullRequests.filter((p) => p.status !== 'merged' && p.status !== 'closed').map((p) => p.url)))].sort()

// live: fresh checks too (the open ticket); otherwise checks only where they can have changed.
export async function refreshPrs(urls: string[], force = false, live = false): Promise<void> {
  if (!urls.length || !window.nightShift.getPrStatuses) return
  loading = true
  notify()
  try {
    const r = await window.nightShift.getPrStatuses(urls, force, live)
    const fresh = Object.fromEntries(Object.entries(r.statuses).filter(([u, s]) => !keepLocal(u, s)).map(([u, s]) => [u, settle(u, s)]))
    statuses = { ...statuses, ...fresh }
    error = r.error ?? null
  } catch (err) {
    error = (err as Error).message
  } finally {
    loading = false
    notify()
  }
}

export function usePrPolling(issues: LinearIssue[]): void {
  const key = live(issues).join('\n')
  useEffect(() => {
    const urls = key ? key.split('\n') : []
    boardUrls = urls
    if (!urls.length) return
    const poll = (): void => {
      lastBoardPoll = Date.now()
      void refreshPrs(urls)
    }
    poll()
    const t = setInterval(() => {
      if (document.hasFocus() || Date.now() - lastBoardPoll >= AWAY_POLL_MS - 1_000) poll()
    }, POLL_MS)
    // While GitHub is still working out whether a PR can merge, look again sooner.
    const soon = setInterval(() => {
      const unsure = urls.filter((u) => statuses[u]?.state === 'open' && (statuses[u]?.merge === 'unknown' || statuses[u]?.rechecking))
      if (unsure.length && !loading) void refreshPrs(unsure, true)
    }, 10_000)
    // Back after a while away: catch up now rather than at the next tick.
    const onFocus = (): void => {
      if (Date.now() - lastBoardPoll >= POLL_MS) poll()
    }
    window.addEventListener('focus', onFocus)
    return () => {
      clearInterval(t)
      clearInterval(soon)
      window.removeEventListener('focus', onFocus)
    }
  }, [key])
}

// Watches the open ticket's PRs: fresh checks when it opens, then every 20 s while Night Shift has
// focus and a PR's checks are still running (finished checks are looked at once a minute, in case
// someone re-runs them). Main skips checks that aren't due, so a quiet PR costs one cheap call.
export function usePrWatch(urls: string[]): void {
  const key = [...new Set(urls)].sort().join(' ')
  useEffect(() => {
    const list = key ? key.split(' ') : []
    if (!list.length) return
    void refreshPrs(list, true, true)
    const t = setInterval(() => {
      if (document.hasFocus() && !list.some((u) => merging.has(u))) void refreshPrs(list, true, true)
    }, WATCH_MS)
    return () => clearInterval(t)
  }, [key])
}

export function usePrStatus(url: string | undefined): { status: PrStatus | null; error: string | null; loading: boolean } {
  useStore()
  return { status: url ? statuses[url] ?? null : null, error, loading }
}

// PRs being merged right now, and PRs this app merged (with when). The first stops a second merge
// request; both keep a poll that lands mid-merge, or one GitHub answers a little stale, from
// showing the PR as open again.
const merging = new Set<string>()
const mergedHere = new Map<string, number>()
const MERGED_HOLD_MS = 120_000

function keepLocal(url: string, incoming: PrStatus): boolean {
  if (incoming.state === 'merged') return false
  if (merging.has(url)) return true
  const at = mergedHere.get(url)
  return at !== undefined && Date.now() - at < MERGED_HOLD_MS
}

export const isMerging = (url: string): boolean => merging.has(url)

// After another PR merges, GitHub can keep giving its old answer for a few seconds before it says
// "unknown" and then the new one. Until then a PR isn't shown as ready to merge on GitHub's word.
const recheckUntil = new Map<string, number>()
const RECHECK_MS = 20_000

// An answer from GitHub, made safe to show: "unknown" keeps the last real answer (merging some other
// PR won't fix this one's conflicts) and is marked as rechecking, never shown as ready to merge.
export function settle(url: string, incoming: PrStatus, prev = statuses[url], now = Date.now()): PrStatus {
  if (incoming.state === 'merged' || incoming.state === 'closed') return incoming
  if (incoming.merge === 'unknown') return { ...incoming, merge: prev && prev.merge !== 'unknown' ? prev.merge : 'unknown', rechecking: true }
  // Conflicts are a real answer even mid-recheck; anything better might still be the old one.
  if ((recheckUntil.get(url) ?? 0) > now && incoming.merge !== 'conflicts') return { ...incoming, rechecking: true }
  return incoming
}

// The base branch moved: every other open PR's merge answer is now in doubt until GitHub rechecks it.
function startRecheck(urls: string[]): void {
  const until = Date.now() + RECHECK_MS
  for (const u of urls) {
    recheckUntil.set(u, until)
    const s = statuses[u]
    if (s && (s.state === 'open' || s.state === 'draft')) statuses = { ...statuses, [u]: { ...s, rechecking: true } }
  }
  notify()
}

// Shows the PR as merged straight away and merges it on GitHub. If GitHub says no, the PR goes back
// to how it was and the reason comes back to show.
export async function mergePullRequest(url: string): Promise<string | null> {
  if (!window.nightShift.mergePr) return 'Restart Night Shift to merge from here.'
  if (merging.has(url)) return null
  const before = statuses[url]
  merging.add(url)
  if (before) statuses = { ...statuses, [url]: { ...before, state: 'merged', autoMerge: false } }
  notify()
  let r: { ok: true } | { error: string }
  try {
    r = await window.nightShift.mergePr(url)
  } catch (err) {
    r = { error: (err as Error).message }
  }
  merging.delete(url)
  if ('error' in r) {
    if (before) statuses = { ...statuses, [url]: before }
    notify()
    void refreshPrs([url], true)
    return `Not merged: ${r.error}`
  }
  mergedHere.set(url, Date.now())
  notify()
  void refreshPrs([url], true, true)
  // Merging moves the base branch, so other PRs may now conflict. GitHub works that out in the
  // background (reporting "unknown" for a few seconds), so check them all now and twice more.
  const others = (): string[] => boardUrls.filter((u) => u !== url)
  startRecheck(others())
  void refreshPrs(others(), true)
  for (const ms of [8_000, 25_000]) setTimeout(() => void refreshPrs(others(), true), ms)
  return null
}

// Stops the pull request's running GitHub Actions runs. Returns a line to show: what happened, or the error.
export async function stopPrChecks(url: string): Promise<{ ok: boolean; text: string }> {
  if (!window.nightShift.cancelPrChecks) return { ok: false, text: 'Restart Night Shift to stop checks from here.' }
  const r = await window.nightShift.cancelPrChecks(url)
  await refreshPrs([url], true, true)
  setTimeout(() => void refreshPrs([url], true, true), 8_000) // GitHub takes a few seconds to mark them cancelled
  if ('error' in r) return { ok: false, text: r.error }
  const parts = [r.cancelled ? `Cancelled ${r.cancelled} GitHub Actions ${r.cancelled === 1 ? 'run' : 'runs'}.` : 'No GitHub Actions runs were going.']
  if (r.other) parts.push(`${r.other} ${r.other === 1 ? 'check comes' : 'checks come'} from another app (like Vercel) and can't be stopped from here.`)
  return { ok: true, text: parts.join(' ') }
}

// Shown beside a status that may be out of date while GitHub rechecks it.
export const RECHECK_HINT = 'GitHub is rechecking whether this can merge (the base branch just moved). Showing its last answer until then.'

// One short phrase for what's holding a PR up, or null when it's good to go (or merged/closed).
export function prProblem(s: PrStatus): { text: string; tone: 'bad' | 'wait' } | null {
  if (s.state === 'merged' || s.state === 'closed') return null
  if (s.merge === 'conflicts') return { text: 'Merge conflicts', tone: 'bad' }
  if (s.checks.state === 'failure') {
    const n = s.checks.items.filter((c) => c.state === 'failure').length
    return { text: `${n} ${n === 1 ? 'check' : 'checks'} failed`, tone: 'bad' }
  }
  if (s.review === 'changes_requested') return { text: 'Changes requested', tone: 'bad' }
  // Not yet known whether it can merge: never "ready" until GitHub says so again.
  if (s.merge === 'unknown' || (s.rechecking && (s.merge === 'clean' || s.merge === 'unstable'))) return { text: 'Checking merge', tone: 'wait' }
  if (s.checks.state === 'pending') return { text: 'Checks running', tone: 'wait' }
  if (s.merge === 'behind') return { text: 'Behind base branch', tone: 'wait' }
  if (s.state === 'draft') return { text: 'Draft', tone: 'wait' }
  if (s.review === 'review_required') return { text: 'Needs review', tone: 'wait' }
  if (s.merge === 'blocked') return { text: 'Blocked', tone: 'wait' }
  return null
}

// Rechecking: a stale "clean" isn't enough to offer the merge.
export const canMerge = (s: PrStatus): boolean => s.state === 'open' && !s.rechecking && (s.merge === 'clean' || s.merge === 'unstable' || s.merge === 'behind')
