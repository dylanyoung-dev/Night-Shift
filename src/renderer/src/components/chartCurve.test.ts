import { describe, it, expect } from 'vitest'
import { smoothBand, smoothLine, type Pt } from './chartCurve'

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
