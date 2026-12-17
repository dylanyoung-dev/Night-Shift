import type { LinearPullRequest, PrStatus } from '../../../shared/types'
import { prProblem, usePrStatus } from '../prStatus'
import { PullRequestIcon } from './LinearIcons'

// The pull request chip on a card: number, checks, and what (if anything) is holding it up, live from GitHub.

export function ChecksIcon({ state }: { state: PrStatus['checks']['state'] }): JSX.Element | null {
  if (state === 'none') return null
  if (state === 'pending') return <span className="pr-checks pending" aria-label="Checks running" />
  return (
    <svg className={`pr-checks ${state}`} width="12" height="12" viewBox="0 0 12 12" aria-label={state === 'success' ? 'Checks passed' : 'Checks failed'}>
      <circle cx="6" cy="6" r="5.4" fill="currentColor" />
      {state === 'success' ? (
        <path d="M3.6 6.2 L5.3 7.8 L8.4 4.4" fill="none" stroke="var(--panel)" strokeWidth="1.4" strokeLinecap="round" strokeLinejoin="round" />
      ) : (
        <path d="M4.2 4.2 L7.8 7.8 M7.8 4.2 L4.2 7.8" fill="none" stroke="var(--panel)" strokeWidth="1.4" strokeLinecap="round" />
      )}
    </svg>
  )
}

// Turning arrows: this status is being looked at again and may change.
export function RecheckIcon(): JSX.Element {
  return (
    <svg className="pr-recheck" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-label="Rechecking">
      <path d="M20 12a8 8 0 0 1-14 5.3M4 12a8 8 0 0 1 14-5.3" />
      <path d="M18 2.5v4.2h-4.2M6 21.5v-4.2h4.2" />
    </svg>
  )
}

export const isRechecking = (s: PrStatus | null): boolean => !!s && (s.state === 'open' || s.state === 'draft') && (!!s.rechecking || s.merge === 'unknown')

export function prSummary(s: PrStatus): string {
  const failing = s.checks.items.filter((c) => c.state === 'failure').map((c) => c.name)
  const parts = [
    `Pull request #${s.number}: ${s.state}`,
    s.merge === 'conflicts' ? 'merge conflicts' : s.merge === 'behind' ? 'behind the base branch' : s.merge === 'blocked' ? 'blocked by branch protection' : null,
    s.checks.state === 'failure' ? `failed: ${failing.join(', ')}` : s.checks.state === 'pending' ? 'checks running' : s.checks.state === 'success' ? 'checks passed' : null,
    s.review === 'approved' ? 'approved' : s.review === 'changes_requested' ? 'changes requested' : s.review === 'review_required' ? 'needs review' : null,
    isRechecking(s) ? 'GitHub is rechecking whether it can merge' : null
  ]
  return parts.filter(Boolean).join(' · ')
}

export default function PrChip({ pr, onOpen }: { pr: LinearPullRequest; onOpen(e: React.MouseEvent): void }): JSX.Element {
  const { status, error } = usePrStatus(pr.url)
  const failed = !status && !!error && pr.status !== 'merged' && pr.status !== 'closed'
  const problem = status ? prProblem(status) : null
  // Nothing holding it up and checks green: say so in green.
  const good = !!status && !problem && status.state === 'open' && status.checks.state === 'success'
  return (
    <button
      type="button"
      className={`prop link pr-chip${problem ? ` ${problem.tone}` : good ? ' good' : status?.state === 'merged' ? ' merged' : ''}`}
      title={`${status ? prSummary(status) : failed ? `Couldn't get checks: ${error}` : `Pull request #${pr.number} (${pr.status})`} · open on GitHub`}
      onClick={onOpen}
    >
      <PullRequestIcon status={status?.state ?? pr.status} />#{pr.number}
      {status && <ChecksIcon state={status.checks.state} />}
      {problem && <span className="pr-problem">{problem.text}</span>}
      {isRechecking(status) && <RecheckIcon />}
      {failed && <span className="pr-problem pr-unknown" aria-label="Couldn't get checks from GitHub">?</span>}
    </button>
  )
}
