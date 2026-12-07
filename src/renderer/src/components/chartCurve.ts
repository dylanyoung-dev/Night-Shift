// Smooth lines through chart points that never overshoot: a monotone cubic (like d3's curveMonotoneX).
// Between two points the curve stays between their values, so a run of zeros stays flat on the
// baseline and a peak isn't drawn higher than it was.

export type Pt = [number, number]

// The slope at each point: 0 at peaks and valleys, otherwise a weighted mean of the slopes either side.
function tangents(pts: Pt[]): number[] {
  const n = pts.length
  const d: number[] = []
  for (let i = 0; i < n - 1; i++) {
    const dx = pts[i + 1][0] - pts[i][0]
    d.push(dx ? (pts[i + 1][1] - pts[i][1]) / dx : 0)
  }
  const m: number[] = new Array(n).fill(0)
  if (n < 2) return m
  m[0] = d[0]
  m[n - 1] = d[n - 2]
  for (let i = 1; i < n - 1; i++) {
    if (d[i - 1] * d[i] <= 0) continue
    const h0 = pts[i][0] - pts[i - 1][0]
    const h1 = pts[i + 1][0] - pts[i][0]
    m[i] = (3 * (h0 + h1)) / ((2 * h1 + h0) / d[i - 1] + (h1 + 2 * h0) / d[i])
  }
  return m
}

// The curve's segments after its first point, as SVG "C" commands.
function curveTo(pts: Pt[]): string {
  const m = tangents(pts)
  let out = ''
  for (let i = 0; i < pts.length - 1; i++) {
    const [x0, y0] = pts[i]
    const [x1, y1] = pts[i + 1]
    const h = (x1 - x0) / 3
    out += ` C${r(x0 + h)},${r(y0 + m[i] * h)} ${r(x1 - h)},${r(y1 - m[i + 1] * h)} ${r(x1)},${r(y1)}`
  }
  return out
}

const r = (n: number): number => Math.round(n * 100) / 100

// A smooth line through the points.
export function smoothLine(pts: Pt[]): string {
  if (!pts.length) return ''
  return `M${r(pts[0][0])},${r(pts[0][1])}${curveTo(pts)}`
}

// The band between a smooth top edge and a smooth bottom edge (same x's), for stacked areas. For a
// plain area, give the baseline as the bottom.
export function smoothBand(top: Pt[], bottom: Pt[]): string {
  if (!top.length) return ''
  const back = [...bottom].reverse()
  return `${smoothLine(top)} L${r(back[0][0])},${r(back[0][1])}${curveTo(back)} Z`
}

// Trends. A missing value (null) is skipped, as on the chart.

export interface Trend {
  dir: 'up' | 'down' | 'flat'
  change: number | null // the later half against the earlier half: 0.38 is 38% more; null when the earlier half was empty
  half: number // how many points each half covers
}

const FLAT = 0.05 // within 5% either way reads as flat

// The later half of the range against the earlier half (the middle point is left out when the count
// is odd). Halves compare like with like and aren't thrown by one big day the way endpoints are.
export function trendOf(vals: (number | null)[]): Trend | null {
  const half = Math.floor(vals.length / 2)
  if (half < 2) return null
  const mean = (xs: (number | null)[]): number | null => {
    const ok = xs.filter((v): v is number => v !== null)
    return ok.length ? ok.reduce((s, v) => s + v, 0) / ok.length : null
  }
  const before = mean(vals.slice(0, half))
  const after = mean(vals.slice(vals.length - half))
  if (before === null || after === null) return null
  if (before === 0) return after === 0 ? { dir: 'flat', change: 0, half } : { dir: 'up', change: null, half }
  const change = after / before - 1
  return { dir: Math.abs(change) < FLAT ? 'flat' : change > 0 ? 'up' : 'down', change, half }
}

// Where the current, unfinished day or week is heading: what's done so far, plus the usual amount for
// the part still to come (the average of the recent finished ones). Unlike scaling by pace, this isn't
// wild early on: one ticket by 9am Monday doesn't project to forty.
export function projectCurrent(soFar: number, elapsed: number, recent: number[]): number {
  const left = Math.min(1, Math.max(0, 1 - elapsed))
  const usual = recent.length ? recent.reduce((s, v) => s + v, 0) / recent.length : 0
  return soFar + left * usual
}

// How much of the period starting at local midnight on `start` (YYYY-MM-DD) has passed.
export function elapsedOf(start: string, days: number, now = Date.now()): number {
  const t0 = new Date(`${start}T00:00:00`).getTime()
  return Math.min(1, Math.max(0, (now - t0) / (days * 86_400_000)))
}

// A round number at or above v for the top of a chart's scale: 1, 2, 2.5 or 5 times a power of ten.
export function niceMax(v: number): number {
  const p = 10 ** Math.floor(Math.log10(v))
  for (const k of [1, 2, 2.5, 5, 10]) if (k * p >= v) return k * p
  return 10 * p
}
