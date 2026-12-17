import { describe, expect, it } from 'vitest'
import { pendingFeedback, type PrLineComment } from './types'

// PR #599 as it is on GitHub: one review fixed by the 20:16 commit, then the same overall comment
// posted twice and one line comment.
const line = (createdAt: string, extra: Partial<PrLineComment> = {}): PrLineComment => ({
  id: 1,
  path: 'apps/orchestrator/lib/sentry/route-segments.json',
  side: 'RIGHT',
  line: 146,
  author: 'me',
  body: 'Lets not add sentry tracking for the marketing side of the application',
  createdAt,
  ...extra
})
const note = (createdAt: string, body: string): { author: string; body: string; createdAt: string } => ({ author: 'me', body, createdAt })

describe('pendingFeedback', () => {
  const pr = {
    lastCommitAt: '2026-12-17T20:16:37Z',
    comments: [line('2026-12-17T22:03:38Z')],
    reviewNotes: [
      note('2026-12-17T19:30:27Z', 'Use one Article type.'),
      note('2026-12-17T21:46:31Z', 'Ideally the /learning page itself should be mapped and controlled by amplifyup as well.'),
      note('2026-12-17T22:03:38Z', 'Ideally the /learning page itself should be mapped and controlled by amplifyup as well.')
    ]
  }

  it('counts what came after the last commit, a duplicate once', () => {
    expect(pendingFeedback(pr)).toBe(2)
  })

  it('leaves out replies, and everything once a fix is pushed', () => {
    expect(pendingFeedback({ ...pr, comments: [...pr.comments, line('2026-12-17T22:10:00Z', { id: 2, replyTo: 1, body: 'Fixed.' })] })).toBe(2)
    expect(pendingFeedback({ ...pr, lastCommitAt: '2026-12-17T22:30:00Z' })).toBe(0)
  })
})
