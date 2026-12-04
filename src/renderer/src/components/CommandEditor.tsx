import { Fragment, useLayoutEffect, useRef } from 'react'

// A step's command in a small code editor: a dark editor surface with shell highlighting. A
// transparent textarea sits over a highlighted copy of the same text, so typing, selection, undo
// and the browser's own editing all stay native. It grows with the command (at least three lines).

type Kind = 'cmd' | 'flag' | 'str' | 'var' | 'op' | 'text'

const VAR = /\$\{[A-Za-z_][A-Za-z0-9_]*\}|\$[A-Za-z_][A-Za-z0-9_]*|%[A-Za-z_][A-Za-z0-9_]*%/y
const OP = /&&|\|\||2>&1|>>|[|;>]/y

// Splits a shell command into highlighted pieces. Rough on purpose: it only needs to look right.
export function tokenize(src: string): { kind: Kind; text: string }[] {
  const out: { kind: Kind; text: string }[] = []
  const push = (kind: Kind, text: string): void => {
    const last = out[out.length - 1]
    if (last && last.kind === kind && kind === 'text') last.text += text
    else out.push({ kind, text })
  }
  let i = 0
  let expectCmd = true // the next word is a command: at the start and after an operator
  while (i < src.length) {
    const ch = src[i]
    if (/\s/.test(ch)) {
      push('text', ch)
      i++
      continue
    }
    if (ch === '"' || ch === "'") {
      // A quoted string; inside double quotes, $VARS still stand out.
      let j = i + 1
      while (j < src.length && src[j] !== ch) j += src[j] === '\\' && ch === '"' ? 2 : 1
      const body = src.slice(i, Math.min(j + 1, src.length))
      if (ch === '"') {
        let k = 0
        let run = ''
        while (k < body.length) {
          VAR.lastIndex = k
          const m = VAR.exec(body)
          if (m && body[k] !== '"') {
            if (run) push('str', run)
            run = ''
            push('var', m[0])
            k += m[0].length
          } else run += body[k++]
        }
        if (run) push('str', run)
      } else push('str', body)
      i += body.length
      expectCmd = false
      continue
    }
    OP.lastIndex = i
    const op = OP.exec(src)
    if (op) {
      push('op', op[0])
      i += op[0].length
      expectCmd = true
      continue
    }
    VAR.lastIndex = i
    const v = VAR.exec(src)
    if (v) {
      push('var', v[0])
      i += v[0].length
      expectCmd = false
      continue
    }
    // A plain word, up to whitespace, a quote, an operator or a variable.
    let j = i
    while (j < src.length && !/[\s"'|;&>$%]/.test(src[j])) j++
    if (j === i) j = i + 1
    const word = src.slice(i, j)
    push(expectCmd ? 'cmd' : /^--?[A-Za-z]/.test(word) ? 'flag' : 'text', word)
    expectCmd = false
    i = j
  }
  return out
}

interface Props {
  value: string
  onChange(value: string): void
  label: string // what a screen reader announces
  placeholder?: string
  language?: string // shown in the editor's top bar
}

export default function CommandEditor({ value, onChange, label, placeholder, language = 'shell' }: Props): JSX.Element {
  const area = useRef<HTMLTextAreaElement>(null)
  const hl = useRef<HTMLPreElement>(null)

  // Grow with the text (the CSS keeps it at least three lines tall).
  useLayoutEffect(() => {
    const el = area.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${el.scrollHeight + 2}px`
  }, [value])

  return (
    <div className="code-editor">
      <div className="code-editor-bar" aria-hidden="true">
        <span className="code-editor-dots">
          <i />
          <i />
          <i />
        </span>
        <span>{language}</span>
      </div>
      <div className="code-editor-body">
        <pre ref={hl} className="code-editor-hl" aria-hidden="true">
          {tokenize(value).map((t, i) =>
            t.kind === 'text' ? <Fragment key={i}>{t.text}</Fragment> : <span key={i} className={`tk-${t.kind}`}>{t.text}</span>
          )}
          {/* Keeps the copy as tall as the textarea when the text ends in a wrapped line. */}
          {'​'}
        </pre>
        <textarea
          ref={area}
          className="code-editor-input"
          aria-label={label}
          spellCheck={false}
          autoCapitalize="off"
          autoComplete="off"
          placeholder={placeholder}
          value={value}
          onChange={(e) => onChange(e.target.value.replace(/\r?\n/g, ' '))}
          // One command: Enter doesn't add a line (long commands still wrap).
          onKeyDown={(e) => e.key === 'Enter' && e.preventDefault()}
          onScroll={(e) => {
            if (hl.current) hl.current.scrollTop = e.currentTarget.scrollTop
          }}
        />
      </div>
    </div>
  )
}
