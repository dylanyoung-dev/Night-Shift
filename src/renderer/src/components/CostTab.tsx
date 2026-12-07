import { useEffect, useMemo, useState } from 'react'
import { isActiveRun, type AgentCost, type CostTokens, type Run, type TicketCostDetail } from '../../../shared/types'
import { duration, runColor, runLabel } from '../util'

// The ticket panel's Cost tab: what every run on the ticket used, taken apart by kind of token,
// model, step and sub-agent, with what each agent was given and how full its context got.
// Money is at Claude API list prices: on a Claude plan it measures size, it isn't a bill.

const POLL_MS = 30_000

const KINDS = [
  { key: 'input', label: 'Input', color: 'var(--cv-1)' },
  { key: 'output', label: 'Output', color: 'var(--cv-2)' },
  { key: 'cacheWrite', label: 'Cache write', color: 'var(--cv-3)' },
  { key: 'cacheRead', label: 'Cache read', color: 'var(--cv-4)' }
] as const
type Kind = (typeof KINDS)[number]['key']

const tokensOf = (t: CostTokens): number => t.input + t.output + t.write5m + t.write1h + t.cacheRead
const kindTokens = (t: CostTokens, k: Kind): number => (k === 'cacheWrite' ? t.write5m + t.write1h : t[k])
// Share of everything the model was shown that came from the cache.
const cacheHit = (t: CostTokens): number => {
  const shown = t.input + t.write5m + t.write1h + t.cacheRead
  return shown ? t.cacheRead / shown : 0
}

export function money(n: number): string {
  if (n === 0) return '$0'
  if (n < 0.01) return '<$0.01'
  if (n < 1000) return `$${n.toFixed(2)}`
  return `$${Math.round(n).toLocaleString()}`
}
export function tokens(n: number): string {
  if (n >= 1e9) return `${(n / 1e9).toFixed(2)}B`
  if (n >= 1e6) return `${(n / 1e6).toFixed(1)}M`
  if (n >= 1e4) return `${Math.round(n / 1e3)}K`
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`
  return String(n)
}
const pct = (n: number): string => `${Math.round(n * 100)}%`
const modelName = (id: string): string => id.replace(/^claude-/, '').replace(/-(\d+)-(\d+)$/, ' $1.$2').replace(/-(\d+)$/, ' $1')
const when = (t?: number): string => (t ? new Date(t).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' }) : '')

// One horizontal bar split by kind of token, with a 2px gap between segments and a hover readout.
function KindBar({ t }: { t: CostTokens }): JSX.Element {
  const [hover, setHover] = useState<Kind | null>(null)
  const parts = KINDS.map((k) => ({ ...k, cost: t.costBy[k.key] })).filter((p) => p.cost > 0)
  const total = parts.reduce((s, p) => s + p.cost, 0)
  const shown = parts.find((p) => p.key === hover)
  return (
    <div className="cost-kindbar-wrap">
      <div className="cost-kindbar" role="img" aria-label={`Cost by kind of token: ${parts.map((p) => `${p.label} ${money(p.cost)}`).join(', ')}`}>
        {parts.map((p) => (
          <div
            key={p.key}
            className={`cost-seg${hover && hover !== p.key ? ' dim' : ''}`}
            style={{ flexGrow: p.cost, background: p.color }}
            onMouseEnter={() => setHover(p.key)}
            onMouseLeave={() => setHover(null)}
          />
        ))}
      </div>
      <div className="cost-tip-line" aria-live="polite">
        {shown ? `${shown.label}: ${money(shown.cost)} · ${pct(shown.cost / total)} of the cost · ${tokens(kindTokens(t, shown.key))} tokens` : ' '}
      </div>
    </div>
  )
}

// How full the context was on each API call: a 2px line with a hover readout of the call under the pointer.
function ContextLine({ series, height = 36 }: { series: number[]; height?: number }): JSX.Element | null {
  const [at, setAt] = useState<number | null>(null)
  if (series.length < 2) return null
  const W = 240
  const max = Math.max(...series) || 1
  const x = (i: number): number => (i / (series.length - 1)) * W
  const y = (v: number): number => height - 2 - (v / max) * (height - 6)
  const d = series.map((v, i) => `${i ? 'L' : 'M'}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(' ')
  return (
    <div className="cost-ctx">
      <svg
        viewBox={`0 0 ${W} ${height}`}
        preserveAspectRatio="none"
        width="100%"
        height={height}
        role="img"
        aria-label={`Context size per call, from ${tokens(series[0])} to a peak of ${tokens(max)}`}
        onMouseMove={(e) => {
          const r = e.currentTarget.getBoundingClientRect()
          setAt(Math.max(0, Math.min(series.length - 1, Math.round(((e.clientX - r.left) / r.width) * (series.length - 1)))))
        }}
        onMouseLeave={() => setAt(null)}
      >
        <line x1="0" x2={W} y1={height - 2} y2={height - 2} className="cost-ctx-base" />
        <path d={d} className="cost-ctx-line" vectorEffect="non-scaling-stroke" />
        {at !== null && (
          <>
            <line x1={x(at)} x2={x(at)} y1="0" y2={height} className="cost-ctx-cross" vectorEffect="non-scaling-stroke" />
            <circle cx={x(at)} cy={y(series[at])} r="3" className="cost-ctx-dot" vectorEffect="non-scaling-stroke" />
          </>
        )}
      </svg>
      <div className="cost-tip-line">{at !== null ? `Point ${at + 1} of ${series.length}: ${tokens(series[at])} tokens in context` : ' '}</div>
    </div>
  )
}

function Share({ value, max }: { value: number; max: number }): JSX.Element {
  return (
    <div className="meter cost-meter" aria-hidden="true">
      <div style={{ width: `${max ? Math.max(2, (value / max) * 100) : 0}%` }} />
    </div>
  )
}

function ModelChips({ models }: { models: Record<string, number> }): JSX.Element {
  const list = Object.entries(models).sort((a, b) => b[1] - a[1])
  return (
    <span className="cost-chips">
      {list.map(([m, c]) => (
        <span key={m} className="cost-chip" title={`${m}: ${money(c)}`}>
          {modelName(m)}
        </span>
      ))}
    </span>
  )
}

// One agent: a step's Claude session or a sub-agent it started.
function AgentBlock({ a, depth = 0 }: { a: AgentCost; depth?: number }): JSX.Element {
  const [open, setOpen] = useState(depth === 0)
  const shownTokens = tokensOf(a)
  const subCost = a.subagents.reduce((s, x) => s + x.cost, 0)
  const resultTokens = a.tools.reduce((s, t) => s + t.resultChars, 0) / 4
  return (
    <div className={`cost-agent${depth ? ' sub' : ''}`}>
      <button type="button" className="cost-agent-head" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        <svg className={`cost-chev${open ? ' open' : ''}`} width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
          <path d="m9 6 6 6-6 6" />
        </svg>
        <span className="cost-agent-name" title={a.label}>
          {a.kind === 'subagent' && <span className="cost-agent-type">{a.agentType || 'agent'}</span>}
          {a.label}
        </span>
        {a.model && <span className="cost-chip">{modelName(a.model)}</span>}
        <span className="cost-agent-cost">{money(a.cost)}</span>
      </button>
      {open && (
        <div className="cost-agent-body">
          <dl className="cost-stats">
            <div>
              <dt>Tokens</dt>
              <dd>{tokens(shownTokens)}</dd>
            </div>
            <div>
              <dt>API calls</dt>
              <dd>{a.calls}</dd>
            </div>
            <div>
              <dt>Cache hit</dt>
              <dd>{pct(cacheHit(a))}</dd>
            </div>
            <div>
              <dt>Time</dt>
              <dd>{a.startedAt && a.endedAt ? duration(a.startedAt, a.endedAt) : '—'}</dd>
            </div>
            {a.subagents.length > 0 && (
              <div>
                <dt>Sub-agents</dt>
                <dd>
                  {a.subagents.length} · {money(subCost)}
                </dd>
              </div>
            )}
          </dl>

          <KindBar t={a} />
          <table className="cost-table compact">
            <thead>
              <tr>
                <th>Kind</th>
                <th>Tokens</th>
                <th>Cost</th>
              </tr>
            </thead>
            <tbody>
              {KINDS.map((k) => (
                <tr key={k.key}>
                  <td>
                    <span className="cost-swatch" style={{ background: k.color }} aria-hidden="true" />
                    {k.label}
                    {k.key === 'cacheWrite' && a.write1h > 0 && <span className="muted"> ({pct(a.write1h / Math.max(1, a.write5m + a.write1h))} 1-hour)</span>}
                  </td>
                  <td>{tokens(kindTokens(a, k.key))}</td>
                  <td>{money(a.costBy[k.key])}</td>
                </tr>
              ))}
            </tbody>
          </table>

          <div className="cost-sub">
            <div className="cost-sub-head">
              Context
              <span className="muted">
                starts at {tokens(a.context.start)} · peaks at {tokens(a.context.peak)} · ends at {tokens(a.context.end)}
              </span>
            </div>
            <ContextLine series={a.context.series} />
          </div>

          {a.tools.length > 0 && (
            <div className="cost-sub">
              <div className="cost-sub-head">
                What filled the context
                <span className="muted">≈{tokens(resultTokens)} tokens of tool results</span>
              </div>
              <table className="cost-table compact">
                <thead>
                  <tr>
                    <th>Tool</th>
                    <th>Calls</th>
                    <th>≈ Result tokens</th>
                    <th className="meter-cell" aria-label="Share" />
                  </tr>
                </thead>
                <tbody>
                  {a.tools.slice(0, 12).map((t) => (
                    <tr key={t.name}>
                      <td className="name" title={t.name}>
                        {t.name.replace(/^mcp__(claude_ai_)?/, '').replace(/__/g, ' · ')}
                      </td>
                      <td>{t.calls}</td>
                      <td>{tokens(Math.round(t.resultChars / 4))}</td>
                      <td className="meter-cell">
                        <Share value={t.resultChars} max={a.tools[0].resultChars} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
              {a.tools.length > 12 && <div className="note">…and {a.tools.length - 12} more tools</div>}
            </div>
          )}

          {a.prompt && (
            <details className="cost-prompt">
              <summary>
                Prompt it was given <span className="muted">({tokens(Math.round(a.promptChars / 4))} tokens)</span>
              </summary>
              <pre>{a.prompt}</pre>
            </details>
          )}

          {a.subagents.length > 0 && (
            <div className="cost-sub">
              <div className="cost-sub-head">Sub-agents</div>
              {a.subagents.map((s) => (
                <AgentBlock key={s.id} a={s} depth={depth + 1} />
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  )
}

// Text with `commands` in it, the backticked parts shown as code.
function withCode(s: string): JSX.Element[] {
  return s.split('`').map((part, i) => (i % 2 ? <code key={i}>{part}</code> : <span key={i}>{part}</span>))
}

export default function CostTab({ issueId, runs }: { issueId: string; runs: Run[] }): JSX.Element {
  const [data, setData] = useState<TicketCostDetail | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  const [nonce, setNonce] = useState(0)
  const runsKey = runs.map((r) => `${r.id}:${r.status}:${r.currentStep}`).join('|')
  const active = runs.some((r) => isActiveRun(r.status))

  useEffect(() => {
    setData(null)
    setError(null)
  }, [issueId])

  useEffect(() => {
    if (!window.nightShift.getTicketCostDetail) {
      setError('Restart Night Shift to see costs.')
      return
    }
    let live = true
    const load = (): void => {
      setLoading(true)
      void window.nightShift.getTicketCostDetail!(issueId)
        .then((r) => {
          if (!live) return
          if ('error' in r) setError(r.error)
          else {
            setData(r)
            setError(null)
          }
        })
        .catch((err: Error) => live && setError(err.message))
        .finally(() => live && setLoading(false))
    }
    load()
    const t = active ? setInterval(load, POLL_MS) : undefined
    return () => {
      live = false
      if (t) clearInterval(t)
    }
  }, [issueId, runsKey, active, nonce])

  const t = data?.total
  const agentMax = useMemo(() => Math.max(0, ...(data?.byAgent ?? []).map((a) => a.cost)), [data])
  const modelMax = useMemo(() => Math.max(0, ...(data?.byModel ?? []).map((m) => m.cost)), [data])
  const agentMs = runs.reduce((s, r) => s + (r.startedAt ? Math.max(0, (r.endedAt ?? Date.now()) - r.startedAt) : 0), 0)

  return (
    <div className="run-tab cost-tab" role="tabpanel" aria-label="Cost">
      <div className="run-scroll">
        {error && <div className="note warn">{error}</div>}
        {!runs.length && <div className="note">No runs on this ticket yet. Costs show here once an agent has worked on it.</div>}
        {runs.length > 0 && !data && !error && <div className="note">Reading the session logs…</div>}

        {data && t && (
          <>
            <div className="cost-hero">
              <div>
                <div className="cost-hero-v">{money(t.cost)}</div>
                <div className="note">
                  at Claude API list prices, across {data.runs.length} {data.runs.length === 1 ? 'run' : 'runs'}
                </div>
              </div>
              <button className={`btn small${loading ? ' busy' : ''}`} type="button" onClick={() => setNonce((n) => n + 1)} disabled={loading}>
                {loading && <span className="btn-spin" aria-hidden="true" />}
                Refresh
              </button>
            </div>
            <div className="facts">
              <div className="fact">
                <div className="fact-k">Tokens</div>
                <div className="fact-v">{tokens(tokensOf(t))}</div>
              </div>
              <div className="fact">
                <div className="fact-k">API calls</div>
                <div className="fact-v">{t.calls.toLocaleString()}</div>
              </div>
              <div className="fact">
                <div className="fact-k">Cache hit</div>
                <div className="fact-v" title="Share of everything the models were shown that came from the cache">
                  {pct(cacheHit(t))}
                </div>
              </div>
              <div className="fact">
                <div className="fact-k">Agent time</div>
                <div className="fact-v">{agentMs ? duration(1, 1 + agentMs) : '—'}</div>
              </div>
            </div>
            {(data.missing > 0 || t.unpriced > 0) && (
              <div className="note warn">
                {data.missing > 0 && `${data.missing} Claude ${data.missing === 1 ? 'session has' : 'sessions have'} no log on this machine and ${data.missing === 1 ? "isn't" : "aren't"} counted. `}
                {t.unpriced > 0 && `${tokens(t.unpriced)} tokens from models without a known price aren't in the cost.`}
              </div>
            )}

            {data.findings && (
              <section className="run-sec" aria-labelledby="cost-analyze">
                <div className="sec-label" id="cost-analyze">
                  Analyze<span className="sec-label-note">scripted checks on these runs, most cost first</span>
                </div>
                {data.findings.length === 0 ? (
                  <div className="cost-nothing">Nothing flagged</div>
                ) : (
                  <ul className="cost-findings">
                    {data.findings.map((f, i) => (
                      <li key={`${f.runId}-${f.kind}-${i}`} className="cost-finding">
                        <div className="cost-finding-top">
                          <span className="cost-finding-title">{withCode(f.title)}</span>
                          <span className="cost-agent-cost" title="What this accounts for, at API list prices">
                            {money(f.cost)}
                          </span>
                        </div>
                        <div className="cost-finding-where">
                          {f.run}
                          {f.where ? ` · ${f.where}` : ''}
                        </div>
                        <div className="cost-finding-numbers">{f.numbers}</div>
                        <div className="cost-finding-look">{f.look}</div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            )}

            <section className="run-sec">
              <div className="sec-label">Where the money went</div>
              <KindBar t={t} />
              <div className="cost-legend">
                {KINDS.map((k) => (
                  <span key={k.key}>
                    <span className="cost-swatch" style={{ background: k.color }} aria-hidden="true" />
                    {k.label} <b>{money(t.costBy[k.key])}</b> <span className="muted">· {tokens(kindTokens(t, k.key))}</span>
                  </span>
                ))}
              </div>
            </section>

            <section className="run-sec">
              <div className="sec-label">By model</div>
              <table className="cost-table">
                <thead>
                  <tr>
                    <th>Model</th>
                    <th>Calls</th>
                    <th>Tokens</th>
                    <th>Cache hit</th>
                    <th>Cost</th>
                    <th className="meter-cell" aria-label="Share" />
                  </tr>
                </thead>
                <tbody>
                  {data.byModel.map((m) => (
                    <tr key={m.model}>
                      <td className="name" title={m.model}>
                        {modelName(m.model)}
                      </td>
                      <td>{m.calls.toLocaleString()}</td>
                      <td>{tokens(tokensOf(m))}</td>
                      <td>{pct(cacheHit(m))}</td>
                      <td>{money(m.cost)}</td>
                      <td className="meter-cell">
                        <Share value={m.cost} max={modelMax} />
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </section>

            {data.byAgent.length > 0 && (
              <section className="run-sec">
                <div className="sec-label">
                  By agent<span className="sec-label-note">steps and the sub-agents they started</span>
                </div>
                <table className="cost-table">
                  <thead>
                    <tr>
                      <th>Agent</th>
                      <th>Times</th>
                      <th>Models</th>
                      <th>Avg</th>
                      <th>Cost</th>
                      <th className="meter-cell" aria-label="Share" />
                    </tr>
                  </thead>
                  <tbody>
                    {data.byAgent.map((a) => (
                      <tr key={`${a.kind}|${a.name}`}>
                        <td className="name" title={a.name}>
                          {a.kind === 'subagent' && <span className="cost-agent-type">sub-agent</span>}
                          {a.name}
                        </td>
                        <td>{a.count}</td>
                        <td className="chips-cell">
                          <ModelChips models={a.models} />
                        </td>
                        <td>{money(a.cost / a.count)}</td>
                        <td>{money(a.cost)}</td>
                        <td className="meter-cell">
                          <Share value={a.cost} max={agentMax} />
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </section>
            )}

            <section className="run-sec">
              <div className="sec-label">Runs</div>
              {data.runs.map((r, i) => (
                <details key={r.runId} className="cost-run" open={i === 0}>
                  <summary>
                    <span className="dot" style={{ background: runColor[r.status] }} aria-hidden="true" />
                    <span className="cost-run-name">{r.stepsName}</span>
                    <span className="muted">
                      {when(r.startedAt)}
                      {r.status !== 'done' ? ` · ${runLabel[r.status]}` : ''}
                    </span>
                    <span className="spacer" />
                    <span className="muted">{tokens(tokensOf(r))}</span>
                    <span className="cost-agent-cost">{money(r.cost)}</span>
                  </summary>
                  <div className="cost-run-body">
                    {r.steps.map((s) =>
                      s.agent ? (
                        <AgentBlock key={s.index} a={s.agent} />
                      ) : (
                        <div key={s.index} className="cost-step-plain">
                          <span>{s.name}</span>
                          <span className="muted">{s.missing ? 'session log not on this machine' : s.type === 'claude' ? 'no session' : 'not an agent step'}</span>
                        </div>
                      )
                    )}
                  </div>
                </details>
              ))}
            </section>
          </>
        )}
      </div>
    </div>
  )
}
