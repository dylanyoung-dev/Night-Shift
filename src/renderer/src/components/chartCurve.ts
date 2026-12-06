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
