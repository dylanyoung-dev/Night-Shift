import { useEffect, useLayoutEffect, useRef, useState } from 'react'
import { ASK_AGENT_ACTION, type StepChoice } from '../../../shared/types'
import { ActionIcon } from './ActionIcon'

interface Props {
  actions: StepChoice[] // the configured ones first, then Ask agent
  onPick(name: string): void
  title: string // e.g. "Actions for IGN-123"
  small?: boolean
  up?: boolean // open above the button (it sits at the bottom of a panel)
}

// One "Run action" button with a menu of the ticket's actions, instead of a button for each.
export default function ActionMenu({ actions, onPick, title, small, up = true }: Props): JSX.Element {
  const [open, setOpen] = useState(false)
  const wrap = useRef<HTMLSpanElement>(null)
  const list = useRef<HTMLUListElement>(null)
  const configured = actions.filter((a) => a.name !== ASK_AGENT_ACTION)
  const ask = actions.find((a) => a.name === ASK_AGENT_ACTION)

  // Opens rightwards from the button, unless that would run off the window: then it lines up with
  // the button's right edge instead (a button at the right of a panel).
  const [end, setEnd] = useState(false)
  useLayoutEffect(() => {
    if (!open) return setEnd(false)
    const r = list.current?.getBoundingClientRect()
    if (!r) return
    // The nearest box that cuts off what sticks out of it, or the window.
    let edge = window.innerWidth
    for (let el = wrap.current?.parentElement; el; el = el.parentElement) {
      const s = getComputedStyle(el)
      if (s.overflowX !== 'visible' || s.overflowY !== 'visible') {
        edge = Math.min(edge, el.getBoundingClientRect().right)
        break
      }
    }
    if (r.right > edge - 8) setEnd(true)
  }, [open])

  useEffect(() => {
    if (!open) return
    list.current?.querySelector<HTMLButtonElement>('button')?.focus()
    const close = (e: MouseEvent | KeyboardEvent): void => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !wrap.current?.contains(e.target as Node)) setOpen(false)
    }
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', close)
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('keydown', close)
    }
  }, [open])

  const pick = (name: string): void => {
    setOpen(false)
    onPick(name)
  }
  // Arrow keys move between the items.
  const move = (e: React.KeyboardEvent): void => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return
    e.preventDefault()
    const items = [...(list.current?.querySelectorAll<HTMLButtonElement>('button') ?? [])]
    const i = items.indexOf(document.activeElement as HTMLButtonElement)
    items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length]?.focus()
  }
  const item = (a: StepChoice): JSX.Element => (
    <li key={a.name} role="none">
      <button type="button" role="menuitem" className="issue-menu-item" onClick={() => pick(a.name)}>
        <span className="ico">
          <ActionIcon name={a.icon} />
        </span>
        <span className="lbl">{a.label}</span>
      </button>
    </li>
  )

  return (
    <span className="action-menu" ref={wrap}>
      <button type="button" className={`btn primary${small ? ' small' : ''}`} aria-haspopup="menu" aria-expanded={open} title={title} onClick={() => setOpen((o) => !o)}>
        Run action <span aria-hidden="true">▾</span>
      </button>
      {open && (
        <ul ref={list} className={`issue-menu-list action-menu-list${up ? ' up' : ''}${end ? ' end' : ''}`} role="menu" aria-label={title} onKeyDown={move}>
          {configured.map(item)}
          {configured.length > 0 && ask && <li role="separator" className="action-menu-sep" />}
          {ask && item(ask)}
        </ul>
      )}
    </span>
  )
}
