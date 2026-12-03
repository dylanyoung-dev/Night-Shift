import { useEffect, useRef, useState } from 'react'
import type { LinearIssue } from '../../../shared/types'

interface Props {
  issue: LinearIssue
  onSend(prompt: string): void
  onCancel(): void
}

// The built-in "Ask agent" action: type a prompt and Claude runs it for this ticket, in its worktree
// when there is one. Ctrl+Enter sends, Escape cancels.
export default function AskAgentDialog({ issue, onSend, onCancel }: Props): JSX.Element {
  const ref = useRef<HTMLDialogElement>(null)
  const [text, setText] = useState('')

  useEffect(() => {
    const d = ref.current
    if (d && !d.open) d.showModal()
  }, [])

  const send = (): void => {
    if (text.trim()) onSend(text.trim())
  }

  return (
    <dialog
      ref={ref}
      className="ask-agent"
      aria-labelledby="ask-agent-title"
      onCancel={(e) => {
        e.preventDefault()
        onCancel()
      }}
      onMouseDown={(e) => e.target === ref.current && onCancel()}
    >
      <form
        method="dialog"
        onSubmit={(e) => {
          e.preventDefault()
          send()
        }}
      >
        <h2 id="ask-agent-title">Ask agent</h2>
        <p className="note">
          Claude works on {issue.identifier} ({issue.title}) with your prompt. You can reply while it runs, as with any Claude step.
        </p>
        <textarea
          autoFocus
          rows={7}
          value={text}
          placeholder={`What should Claude do for ${issue.identifier}?`}
          aria-label="Prompt"
          onChange={(e) => setText(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
              e.preventDefault()
              send()
            }
          }}
        />
        <div className="ask-agent-actions">
          <span className="note">Ctrl+Enter to start</span>
          <button type="button" className="btn" onClick={onCancel}>
            Cancel
          </button>
          <button type="submit" className="btn primary" disabled={!text.trim()}>
            Start
          </button>
        </div>
      </form>
    </dialog>
  )
}
