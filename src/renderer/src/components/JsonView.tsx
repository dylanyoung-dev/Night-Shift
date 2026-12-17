import { useState } from 'react'

// JSON found in a ticket's description or comments (an agent's status line, a result object), shown
// as labelled fields instead of one long line. The raw text is one click away.

type Json = null | boolean | number | string | Json[] | { [k: string]: Json }

// The JSON at the start of `lines[from]`, if the text from there parses as an object or array.
// Returns it with the number of lines it took. Only tries text that starts with { or [.
export function jsonAt(lines: string[], from: number, maxLines = 200): { value: Json; raw: string; used: number } | null {
  const first = lines[from].trim()
  if (!first.startsWith('{') && !first.startsWith('[')) return null
  let raw = ''
  for (let n = 0; n < maxLines && from + n < lines.length; n++) {
    raw += (n ? '\n' : '') + lines[from + n]
    const t = raw.trim()
    if (!t.endsWith('}') && !t.endsWith(']')) continue
    const value = parseJson(t)
    if (value !== undefined) return { value, raw: t, used: n + 1 }
  }
  return null
}

// An object or array, or undefined when the text isn't JSON (or is just a number or string).
export function parseJson(text: string): Json | undefined {
  try {
    const v = JSON.parse(text) as Json
    return v !== null && typeof v === 'object' ? v : undefined
  } catch {
    return undefined
  }
}

// "waiting_on" → "Waiting on", "avgCostPerRun" → "Avg cost per run"
export function labelOf(key: string): string {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .toLowerCase()
  return words ? words[0].toUpperCase() + words.slice(1) : key
}

// A short code-like value ("needs_input", "answer_questions", "ok") reads as a chip.
const isToken = (s: string): boolean => s.length <= 40 && /^[a-z0-9]+(?:[_-][a-z0-9]+)*$/i.test(s) && /[a-z]/i.test(s)

function Value({ v, depth }: { v: Json; depth: number }): JSX.Element {
  if (v === null) return <span className="json-null">–</span>
  if (typeof v === 'boolean') return <span className={`json-chip ${v ? 'yes' : 'no'}`}>{v ? 'Yes' : 'No'}</span>
  if (typeof v === 'number') return <span className="json-num">{v.toLocaleString()}</span>
  if (typeof v === 'string') return isToken(v) ? <span className="json-chip">{v.replace(/[_-]+/g, ' ')}</span> : <span className="json-str">{v}</span>
  if (Array.isArray(v)) {
    if (!v.length) return <span className="json-null">none</span>
    if (v.every((x) => x === null || typeof x !== 'object'))
      return (
        <span className="json-list">
          {v.map((x, i) => (
            <Value key={i} v={x} depth={depth + 1} />
          ))}
        </span>
      )
    return (
      <ol className="json-items">
        {v.map((x, i) => (
          <li key={i}>
            <Value v={x} depth={depth + 1} />
          </li>
        ))}
      </ol>
    )
  }
  return <Fields obj={v} depth={depth + 1} />
}

function Fields({ obj, depth }: { obj: { [k: string]: Json }; depth: number }): JSX.Element {
  const keys = Object.keys(obj)
  if (!keys.length) return <span className="json-null">empty</span>
  return (
    <dl className={`json-fields${depth ? ' nested' : ''}`}>
      {keys.map((k) => (
        <div key={k} className="json-row">
          <dt title={k}>{labelOf(k)}</dt>
          <dd>
            <Value v={obj[k]} depth={depth} />
          </dd>
        </div>
      ))}
    </dl>
  )
}

export default function JsonView({ value, raw }: { value: Json; raw: string }): JSX.Element {
  const [showRaw, setShowRaw] = useState(false)
  return (
    <div className="json-card">
      {showRaw ? (
        <pre className="md-code json-raw">
          <code>{JSON.stringify(value, null, 2)}</code>
        </pre>
      ) : Array.isArray(value) ? (
        <Value v={value} depth={0} />
      ) : (
        <Fields obj={value as { [k: string]: Json }} depth={0} />
      )}
      <button type="button" className="json-toggle" onClick={() => setShowRaw((s) => !s)} title={showRaw ? undefined : raw.length > 200 ? `${raw.slice(0, 200)}…` : raw}>
        {showRaw ? 'Show fields' : 'Show JSON'}
      </button>
    </div>
  )
}
