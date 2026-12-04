import { useEffect, useState } from 'react'
import { isActiveRun, type Run, type TicketCost } from '../../../shared/types'

// The "Agent cost" card on the ticket's Run tab: tokens used by every run on the ticket and what
// they'd cost at Claude API list prices. Hover for the split by model and by run.

const ACTIVE_POLL_MS = 30_000

const money = (n: number): string => (n === 0 ? '$0' : n < 0.01 ? '<$0.01' : n < 100 ? `$${n.toFixed(2)}` : `$${Math.round(n).toLocaleString()}`)
function tokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(1)}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  if (n >= 1e3) return `${Math.round(n / 1e3)}K`
  return String(n)
}
const modelName = (id: string): string => id.replace(/^claude-/, '').replace(/-(\d+)-(\d+)$/, ' $1.$2').replace(/-(\d+)$/, ' $1')

export default function TicketCostFact({ issueId, runs }: { issueId: string | null; runs: Run[] }): JSX.Element {
  const [cost, setCost] = useState<TicketCost | null>(null)
  const [error, setError] = useState<string | null>(null)
  // Ask again when a run starts, moves to another step or ends; every 30 s while one is going.
  const runsKey = runs.map((r) => `${r.id}:${r.status}:${r.currentStep}`).join('|')
  const active = runs.some((r) => isActiveRun(r.status))

  useEffect(() => {
    setCost(null)
    setError(null)
  }, [issueId])

  useEffect(() => {
    if (!issueId || !runs.length || !window.nightShift.getTicketCost) return
    let live = true
    const load = (): void =>
      void window.nightShift.getTicketCost!(issueId)
        .then((r) => {
          if (!live) return
          if ('error' in r) setError(r.error)
          else {
            setCost(r)
            setError(null)
          }
        })
        .catch((err: Error) => live && setError(err.message))
    load()
    const t = active ? setInterval(load, ACTIVE_POLL_MS) : undefined
    return () => {
      live = false
      if (t) clearInterval(t)
    }
    // runs is summarised by runsKey
  }, [issueId, runsKey, active])

  const t = cost?.total
  const used = t ? t.input + t.output + t.cacheWrite + t.cacheRead : 0
  const value = !runs.length ? 'No runs yet' : error ? 'Unavailable' : !cost ? '…' : !cost.sessions ? 'No session logs' : `${money(t!.cost)} · ${tokens(used)} tokens`

  const lines: string[] = []
  if (error) lines.push(error)
  if (cost && t) {
    lines.push(`At Claude API list prices, for ${cost.runs.length} ${cost.runs.length === 1 ? 'run' : 'runs'} (${cost.sessions} Claude ${cost.sessions === 1 ? 'session' : 'sessions'}, sub-agents included).`)
    lines.push(`Input ${tokens(t.input)} · output ${tokens(t.output)} · cache write ${tokens(t.cacheWrite)} · cache read ${tokens(t.cacheRead)}`)
    const models = Object.entries(t.models).sort((a, b) => b[1] - a[1])
    if (models.length) lines.push('', ...models.map(([m, c]) => `${modelName(m)}: ${money(c)}`))
    const priced = cost.runs.filter((r) => r.tokens > 0)
    if (priced.length > 1) lines.push('', ...priced.slice(0, 8).map((r) => `${r.stepsName}${r.startedAt ? ` (${new Date(r.startedAt).toLocaleDateString([], { month: 'short', day: 'numeric' })})` : ''}: ${money(r.cost)}`))
    if (priced.length > 8) lines.push(`…and ${priced.length - 8} more`)
    if (t.unpriced) lines.push('', `${tokens(t.unpriced)} tokens from models without a known price aren't in the total.`)
    if (cost.missing) lines.push('', `${cost.missing} Claude ${cost.missing === 1 ? 'session has' : 'sessions have'} no log on this machine and aren't counted.`)
  }

  return (
    <div className="fact" title={lines.join('\n') || undefined}>
      <div className="fact-k">Agent cost</div>
      <div className="fact-v">{value}</div>
    </div>
  )
}
