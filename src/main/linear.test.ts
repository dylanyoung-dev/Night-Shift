import { describe, it, expect } from 'vitest'
import { linksOf } from './linear'

const t = (identifier: string, type = 'unstarted'): { id: string; identifier: string; title: string; url: string; state: { name: string; type: string; color: string } } => ({
  id: identifier,
  identifier,
  title: identifier,
  url: '',
  state: { name: type, type, color: '#000' }
})

describe('linked tickets in the panel', () => {
  it('names each link from this ticket’s side and lists the parent and blockers first', () => {
    const links = linksOf(
      t('P-1'),
      [
        { type: 'related', relatedIssue: t('R-1') },
        { type: 'blocks', relatedIssue: t('B-1') },
        { type: 'similar', relatedIssue: t('S-1') }, // Linear's suggestions, not links
        { type: 'duplicate', relatedIssue: t('D-1') }
      ],
      [
        { type: 'blocks', issue: t('X-1') },
        { type: 'related', issue: t('R-2') },
        { type: 'blocks', issue: null } // a ticket the key can't see
      ]
    )
    expect(links.map((l) => [l.kind, l.issue.identifier])).toEqual([
      ['parent', 'P-1'],
      ['blocked-by', 'X-1'],
      ['blocks', 'B-1'],
      ['duplicates', 'D-1'],
      ['related', 'R-2'],
      ['related', 'R-1']
    ])
  })
})
