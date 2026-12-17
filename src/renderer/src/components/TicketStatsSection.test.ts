import { describe, it, expect } from 'vitest'
import { weekProjection } from './TicketStatsSection'
import type { TicketStats } from '../../../shared/types'

const bucket = { points: 0, agented: 0, tokens: 0, runs: 0, sessions: 0 }

describe('this week’s tickets, projected', () => {
  // Wednesday Dec 16, noon. The range: Dec 10 to Dec 16, 2 tickets a day before today.
  const now = new Date('2026-12-16T12:00:00').getTime()
  const daily = ['10', '11', '12', '13', '14', '15', '16'].map((d) => ({ ...bucket, date: `2026-12-${d}`, count: d === '16' ? 1 : 2 }))
  const stats = {
    daily,
    weekly: [
      { ...bucket, start: '2026-12-07', count: 9 },
      { ...bucket, start: '2026-12-14', count: 5 } // Mon 2 + Tue 2 + today 1
    ]
  } as unknown as TicketStats

  it('uses the 30-day average when the stats carry it, whatever the range', () => {
    const p = weekProjection({ ...stats, perDay: 1 }, now)!
    expect(p.projected).toBeCloseTo(5 + 4.5)
  })

  it('without a 30-day average, adds the average finished day for the time left until Monday', () => {
    const p = weekProjection(stats, now)!
    expect(p.soFar).toBe(5)
    expect(p.perDay).toBe(2) // today isn't finished, so it's left out of the average
    expect(p.daysLeft).toBeCloseTo(4.5) // the rest of Wednesday, then Thursday to Sunday
    expect(p.projected).toBeCloseTo(14)
  })

  it('has no projection once the last week in the stats is over', () => {
    expect(weekProjection(stats, new Date('2026-12-22T09:00:00').getTime())).toBeNull()
  })
})
