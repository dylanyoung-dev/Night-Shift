import { useEffect, useRef, useState, useSyncExternalStore } from 'react'
import { ACTION_ICONS, ACTION_ICON_NAMES, DEFAULT_ACTION_ICON } from '../../../shared/actionIcons'
import { ASK_AGENT_ACTION, type StepSet } from '../../../shared/types'

// Each action's chosen icon by name, so anything showing an action's name (runs, history, logs) can
// show its icon too. App keeps it up to date from the actions file.
let iconsByName = new Map<string, string>()
const listeners = new Set<() => void>()
export function setActionIcons(sets: StepSet[]): void {
  const next = new Map<string, string>([[ASK_AGENT_ACTION.toLowerCase(), 'chat']])
  for (const s of sets) if (s.icon && ACTION_ICONS[s.icon]) next.set(s.name.trim().toLowerCase(), s.icon)
  iconsByName = next
  listeners.forEach((l) => l())
}
function subscribe(l: () => void): () => void {
  listeners.add(l)
  return () => listeners.delete(l)
}

// The icon picked for the action with this name, before its name. Nothing when none was picked.
export function ActionNameIcon({ name, size = 13 }: { name: string; size?: number }): JSX.Element | null {
  const map = useSyncExternalStore(subscribe, () => iconsByName)
  const icon = map.get(name.trim().toLowerCase())
  return icon ? (
    <span className="action-name-icon">
      <ActionIcon name={icon} size={size} />
    </span>
  ) : null
}

// An action's icon; an unknown or missing name shows the default play triangle.
export function ActionIcon({ name, size = 14 }: { name?: string; size?: number }): JSX.Element {
  const icon = ACTION_ICONS[name ?? ''] ?? ACTION_ICONS[DEFAULT_ACTION_ICON]
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill={icon.fill ? 'currentColor' : 'none'}
      stroke={icon.fill ? 'none' : 'currentColor'}
      strokeWidth={2}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
      focusable="false"
    >
      <path d={icon.d} />
    </svg>
  )
}

// Picks an icon from the built-in list. undefined means the default: the play triangle, or `none` when
// given (a project with no icon shows its colored square).
export function IconPicker({ value, onChange, none }: { value?: string; onChange(name: string | undefined): void; none?: { label: string; mark: JSX.Element } }): JSX.Element {
  const [open, setOpen] = useState(false)
  const wrap = useRef<HTMLDivElement>(null)
  const current = value && ACTION_ICONS[value] ? value : undefined

  useEffect(() => {
    if (!open) return
    wrap.current?.querySelector<HTMLButtonElement>('.icon-grid button[aria-pressed="true"]')?.focus()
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

  const choose = (name: string | undefined): void => {
    onChange(name)
    setOpen(false)
  }

  return (
    <div className="icon-picker" ref={wrap}>
      <button type="button" className="a-input icon-picker-btn" aria-haspopup="dialog" aria-expanded={open} onClick={() => setOpen((o) => !o)}>
        {current || !none ? <ActionIcon name={current} size={16} /> : none.mark}
        <span>{current ? ACTION_ICONS[current].label : none?.label ?? 'Default'}</span>
        <span className="chev" aria-hidden="true">▾</span>
      </button>
      {open && (
        <div className="icon-grid" role="dialog" aria-label="Choose an icon">
          <button type="button" className="icon-default" aria-pressed={!current} title={none ? none.label : 'Default (play)'} onClick={() => choose(undefined)}>
            {none ? none.mark : <ActionIcon size={16} />}
            <span>{none?.label ?? 'Default'}</span>
          </button>
          {ACTION_ICON_NAMES.filter((n) => none || n !== DEFAULT_ACTION_ICON).map((n) => (
            <button key={n} type="button" aria-pressed={current === n} aria-label={ACTION_ICONS[n].label} title={ACTION_ICONS[n].label} onClick={() => choose(n)}>
              <ActionIcon name={n} size={18} />
            </button>
          ))}
        </div>
      )}
    </div>
  )
}
