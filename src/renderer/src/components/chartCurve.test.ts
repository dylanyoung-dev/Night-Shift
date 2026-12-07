import { describe, it, expect } from 'vitest'
import { elapsedOf, projectCurrent, smoothBand, smoothLine, trendOf, type Pt } from './chartCurve'

// Every control point's y, from a path's C commands.
const controlYs = (d: string): number[] => [...d.matchAll(/C([\d.-]+),([\d.-]+) ([\d.-]+),([\d.-]+) ([\d.-]+),([\d.-]+)/g)].flatMap((m) => [Number(m[2]), Number(m[4]), Number(m[6])])

describe('smoothLine', () => {
  it('passes through every point', () => {
    const pts: Pt[] = [[0, 100], [10, 40], [20, 70], [30, 10]]
    const d = smoothLine(pts)
    expect(d.startsWith('M0,100')).toBe(true)
    for (const [x, y] of pts.slice(1)) expect(d).toContain(` ${x},${y}`)
  })

  it('never overshoots: a flat run stays on the baseline and a peak is not drawn higher', () => {
    // y grows downward in SVG: 200 is the baseline, 20 the peak.
    const pts: Pt[] = [[0, 200], [10, 200], [20, 200], [30, 20], [40, 200], [50, 200]]
    const ys = controlYs(smoothLine(pts))
    expect(Math.max(...ys)).toBeLessThanOrEqual(200)
    expect(Math.min(...ys)).toBeGreaterThanOrEqual(20)
    expect(smoothLine(pts).split(' C')[1]).toBe('3.33,200 6.67,200 10,200') // the flat start is flat
  })

  it('copes with zero or one point', () => {
    expect(smoothLine([])).toBe('')
    expect(smoothLine([[5, 5]])).toBe('M5,5')
  })
})

describe('smoothBand', () => {
  it('closes the shape back along the bottom edge', () => {
    const top: Pt[] = [[0, 50], [10, 20], [20, 40]]
    const bottom: Pt[] = top.map(([x]) => [x, 100])
    const d = smoothBand(top, bottom)
    expect(d).toContain('L20,100')
    expect(d.endsWith('0,100 Z')).toBe(true)
  })
})

describe('trendOf', () => {
  it('compares the later half with the earlier half, leaving out the middle', () => {
    expect(trendOf([10, 10, 999, 15, 15])).toEqual({ dir: 'up', change: 0.5, half: 2 })
    expect(trendOf([20, 20, 10, 10])).toEqual({ dir: 'down', change: -0.5, half: 2 })
  })
  it('calls small moves steady', () => {
    expect(trendOf([100, 100, 103, 103])!.dir).toBe('flat')
  })
  it('says up from nothing when the earlier half was empty, and needs two points a half', () => {
    expect(trendOf([0, 0, 3, 5])).toEqual({ dir: 'up', change: null, half: 2 })
    expect(trendOf([1, 2, 3])).toBeNull()
  })
})

describe('projectCurrent', () => {
  it('adds the usual amount for the part of the period still to come', () => {
    expect(projectCurrent(2, 0.25, [8, 12])).toBe(2 + 0.75 * 10)
  })
  it('is just what was done once the period is over, and never less than that', () => {
    expect(projectCurrent(7, 1, [100])).toBe(7)
    expect(projectCurrent(7, 0.5, [])).toBe(7)
  })
})

describe('elapsedOf', () => {
  it('measures from local midnight', () => {
    const noon = new Date('2026-12-07T12:00:00').getTime()
    expect(elapsedOf('2026-12-07', 1, noon)).toBeCloseTo(0.5)
    expect(elapsedOf('2026-12-07', 7, noon)).toBeCloseTo(0.5 / 7)
  })
})
