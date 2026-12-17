import { describe, it, expect } from 'vitest'
import { fromFirstUsed, weekHeading } from './FactoryView'
import type { FactoryReport } from '../../../shared/types'

const week = (runs: number) => ({ runs }) as never

describe('factory cost charts', () => {
  it('start at the first week with runs or tickets', () => {
    const r = {
      weeks: ['2026-11-16', '2026-11-23', '2026-11-30', '2026-12-07'],
      actions: [{ name: 'Build', weeks: [week(0), week(0), week(3), week(5)] }],
      perTicket: [0, 0, 2, 4].map((tickets, i) => ({ week: `w${i}`, tickets, avgCost: null })),
      markers: []
    } as unknown as FactoryReport
    const t = fromFirstUsed(r)
    expect(t.skipped).toBe(2)
    expect(t.weeks).toEqual(['2026-11-30', '2026-12-07'])
    expect(t.actions[0].weeks.map((w) => w.runs)).toEqual([3, 5])
    expect(t.perTicket.map((p) => p.tickets)).toEqual([2, 4])
  })

  it('draw this week’s runs where they’re heading', () => {
    // Wednesday noon: 4.5 days left; the last four weeks averaged 70 runs, 10 a day.
    const now = new Date('2026-12-16T12:00:00').getTime()
    const weeks = ['2026-11-16', '2026-11-23', '2026-11-30', '2026-12-07', '2026-12-14']
    expect(weekHeading(weeks, [70, 70, 70, 70, 20], now)).toBeCloseTo(20 + 45)
    expect(weekHeading(weeks, [70, 70, 70, 70, 20], new Date('2026-12-22T09:00:00').getTime())).toBeNull()
  })
})
