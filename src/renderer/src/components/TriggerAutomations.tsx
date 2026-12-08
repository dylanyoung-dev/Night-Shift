import { useEffect, useState } from 'react'
import type { Automation, AutomationStatus, LinearState, Settings, StepSet } from '../../../shared/types'
import { StatusIcon } from './LinearIcons'
import { Icon } from './Icons'

// The automations that start one action, edited inline in its Trigger card. While the Actions page
// is being edited, an automation points at its action by the action's editing key (`ref`) rather than
// its name, so renaming or deleting the action carries its automations along; names are written back
// on save (toSaved).

export type EditAuto = Automation & { ref?: string }

export const copyAutos = <T,>(list: T[]): T[] => JSON.parse(JSON.stringify(list)) as T[]

// Saved automations -> editing ones, with `ref` set for those that name an action.
export function toEditing(autos: Automation[], sets: StepSet[], keys: string[]): EditAuto[] {
  return copyAutos(autos).map((a) => {
    const name = (a.kind === 'global' ? a.globalAction : a.stepSet)?.toLowerCase()
    const i = name ? sets.findIndex((s) => s.name.toLowerCase() === name && Boolean(s.global) === (a.kind === 'global')) : -1
    return i >= 0 ? { ...a, ref: keys[i] } : a
  })
}

// Editing automations -> what gets saved: the action's current name, its kind following the action's
// Global switch. Automations of a deleted action are dropped.
export function toSaved(list: EditAuto[], sets: StepSet[], keys: string[]): Automation[] {
  const out: Automation[] = []
  for (const { ref, ...a } of copyAutos(list)) {
    if (ref === undefined) {
      out.push(a)
      continue
    }
    const set = sets[keys.indexOf(ref)]
    if (!set) continue
    if (set.global) out.push({ ...a, kind: 'global', mode: 'schedule', globalAction: set.name, stepSet: null, states: [] })
    else out.push({ ...a, kind: 'tickets', globalAction: null, stepSet: set.name })
  }
  return out
}

// The automations that start an action: those pointing at it, plus (for ticket actions) those that
// name no action and run the first action of one of their states.
export function autosFor(list: EditAuto[], sets: StepSet[], keys: string[], index: number): EditAuto[] {
  const set = sets[index]
  if (!set) return []
  const key = keys[index]
  return list.filter((a) => {
    if (a.ref !== undefined) return a.ref === key
    if (a.kind === 'global' || set.global || a.stepSet) return false
    return a.states.some((st) => sets.find((s) => !s.global && s.states.some((x) => x.toLowerCase() === st.toLowerCase())) === set)
  })
}

export function newAuto(name: string, set: StepSet, ref: string): EditAuto {
  return {
    id: crypto.randomUUID(),
    name,
    enabled: false, // nothing runs until it's switched on
    mode: set.global ? 'schedule' : 'watch',
    projectId: null,
    states: set.global ? [] : [...set.states],
    stepSet: set.global ? null : set.name,
    kind: set.global ? 'global' : 'tickets',
    globalAction: set.global ? set.name : null,
    runner: 'local',
    days: [],
    window: null,
    everyMinutes: 60,
    ticketsPerRun: 1,
    onlyIfTickets: true,
    maxRuns: null,
    perTicket: 'perArrival',
    cooldownHours: 12,
    maxActive: 1,
    ref
  }
}

const DAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat']
const EVERY = [5, 10, 15, 30, 60, 120, 240, 480, 720, 1440]

function everyLabel(m: number): string {
  if (m < 60) return `${m} minutes`
  if (m === 60) return '1 hour'
  if (m < 1440) return `${m / 60} hours`
  return m === 1440 ? '1 day' : `${m / 1440} days`
}

function time12(hhmm: string): string {
  const [h, m] = hhmm.split(':').map(Number)
  return `${((h + 11) % 12) + 1}${m ? `:${String(m).padStart(2, '0')}` : ''} ${h < 12 ? 'AM' : 'PM'}`
}

const isWeekdays = (days: number[]): boolean => days.length === 5 && [1, 2, 3, 4, 5].every((d) => days.includes(d))
const dayWord = (days: number[]): string => (days.length === 0 || days.length === 7 ? 'every day' : isWeekdays(days) ? 'on weekdays' : `on ${days.map((d) => DAYS[d]).join(', ')}`)
const hoursWord = (a: Automation): string => (a.window ? `between ${time12(a.window.start)} and ${time12(a.window.end)}` : 'at any time')

function ago(t?: number): string {
  if (!t) return 'never'
  const s = Math.round((Date.now() - t) / 1000)
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.round(s / 60)} min ago`
  if (s < 86400) return `${Math.round(s / 3600)} h ago`
  return new Date(t).toLocaleString()
}

// One line for the collapsed row.
function short(a: Automation): string {
  const hours = a.window ? `${time12(a.window.start)} to ${time12(a.window.end)}` : 'any time'
  const days = a.days.length && a.days.length < 7 ? ` · ${a.days.map((d) => DAYS[d]).join(', ')}` : ''
  const what = a.mode === 'schedule' ? `Every ${everyLabel(a.everyMinutes)}` : `Watches ${a.states.join(', ') || 'no states yet'}`
  return `${what} · ${hours}${days}`
}

interface Props {
  set: StepSet
  autos: EditAuto[] // the ones that start this action
  states: LinearState[]
  settings: Settings | null
  status: Record<string, AutomationStatus>
  dirty: boolean // unsaved automation edits anywhere on the page
  add(): void
  change(id: string, patch: Partial<Automation>): void
  remove(id: string): void
  openId: string | null
  setOpenId(id: string | null): void
}

export default function TriggerAutomations({ set, autos, states, settings, status, dirty, add, change, remove, openId, setOpenId }: Props): JSX.Element {
  return (
    <div className="ta">
      {autos.map((a) =>
        a.id === openId ? (
          <AutoEditor
            key={a.id}
            a={a}
            set={set}
            states={states}
            settings={settings}
            st={status[a.id]}
            saved={Boolean(settings?.automations.some((x) => x.id === a.id))}
            dirty={dirty}
            change={(p) => change(a.id, p)}
            remove={() => remove(a.id)}
            close={() => setOpenId(null)}
          />
        ) : (
          <div key={a.id} className="ta-row">
            <button type="button" className="ta-row-main" aria-expanded={false} onClick={() => setOpenId(a.id)}>
              <span className="ta-icon" aria-hidden="true">
                <Icon name={a.mode === 'watch' ? 'eye' : 'clock'} size={14} width={2.2} />
              </span>
              <span className="ta-row-text">
                <b>{a.name || 'Untitled automation'}</b>
                <span className="fl-dim">{short(a)}</span>
              </span>
            </button>
            <OnSwitch on={a.enabled} name={a.name} toggle={() => change(a.id, { enabled: !a.enabled })} />
            <button type="button" className="icon-btn" aria-label={`Edit ${a.name}`} onClick={() => setOpenId(a.id)}>
              <Icon name="chevron" size={14} />
            </button>
          </div>
        )
      )}
      <div>
        <button className="fl-add" type="button" onClick={add}>
          <Icon name="plus" size={11} width={2.6} />
          {autos.length ? 'Add another automation' : set.global ? 'Run it on a schedule' : 'Automate it'}
        </button>
      </div>
      {!autos.length && (
        <p className="a-note">
          {set.global
            ? 'Only started by hand for now. An automation can run it every so often from the base branch.'
            : 'Only started by hand for now. An automation can watch its states and pick tickets up as they arrive, or run on a schedule.'}{' '}
          Automations obey the {settings?.maxConcurrent ?? 3}-at-once limit in Settings.
        </p>
      )}
    </div>
  )
}

function OnSwitch({ on, name, toggle }: { on: boolean; name: string; toggle(): void }): JSX.Element {
  return (
    <button type="button" role="switch" aria-checked={on} aria-label={`${name || 'Automation'} on`} className={`au-switch small${on ? ' on' : ''}`} onClick={toggle}>
      <span className="au-switch-track" aria-hidden="true">
        <span className="au-switch-knob" />
      </span>
      {on ? 'On' : 'Off'}
    </button>
  )
}

interface EditorProps {
  a: EditAuto
  set: StepSet
  states: LinearState[]
  settings: Settings | null
  st?: AutomationStatus
  saved: boolean
  dirty: boolean
  change(p: Partial<Automation>): void
  remove(): void
  close(): void
}

function AutoEditor({ a, set, states, settings, st, saved, dirty, change, remove, close }: EditorProps): JSX.Element {
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [message, setMessage] = useState<string | null>(null)
  const [, setTick] = useState(0)
  useEffect(() => {
    const t = setInterval(() => setTick((n) => n + 1), 15_000) // keeps "5 min ago" fresh
    return () => clearInterval(t)
  }, [])
  const isGlobal = Boolean(set.global)
  const savedAuto = settings?.automations.find((x) => x.id === a.id)

  // The action's states, plus any the automation already has that the action doesn't (shown so they
  // can be taken off).
  const actionStates = states.filter((s) => set.states.some((n) => n.toLowerCase() === s.name.toLowerCase()))
  const extra = a.states.filter((n) => !set.states.some((x) => x.toLowerCase() === n.toLowerCase()))
  const projectName = a.projectId ? settings?.projects.find((p) => p.id === a.projectId)?.name ?? 'a removed project' : `all of team ${settings?.linearTeamKey ?? ''}`.trim()

  let summary: string
  let warning = ''
  if (isGlobal) {
    summary = `Runs ${set.name} from ${settings?.baseBranch || 'the base branch'} every ${everyLabel(a.everyMinutes)}, ${dayWord(a.days)}, ${hoursWord(a)}${a.maxRuns !== null ? `, ${a.maxRuns} times in all` : ''}. If the last run is still going, that turn is skipped.`
  } else {
    const where = a.states.length ? a.states.join(', ') : 'no states yet'
    summary =
      a.mode === 'watch'
        ? `Watches ${projectName} for tickets arriving in ${where}, ${dayWord(a.days)}, ${hoursWord(a)}. ${a.perTicket === 'perArrival' ? 'Each ticket runs once per arrival' : `Tickets run again after a ${a.cooldownHours} hour cooldown`}, at most ${a.maxActive} at once.`
        : `Every ${everyLabel(a.everyMinutes)}, picks ${a.ticketsPerRun === 1 ? '1 ticket' : `${a.ticketsPerRun} tickets`} from ${where} in ${projectName}, ${dayWord(a.days)}, ${hoursWord(a)}.${a.cooldownHours > 0 ? ` Skips tickets that ran in the last ${a.cooldownHours} hours.` : ''}${a.maxRuns !== null ? ` Stops after ${a.maxRuns} runs.` : ''}`
    if (!set.states.length) warning = 'This action has no states yet. Pick them under "Available on tickets in" first.'
    else if (!a.states.length) warning = 'Pick at least one state so it has tickets to work on.'
    else if (extra.length) warning = `${extra.join(', ')} ${extra.length === 1 ? "isn't one of this action's states" : "aren't this action's states"}; tickets there run ${a.stepSet ? 'this action anyway' : "that state's own action"}.`
  }

  const nextText = (): string => {
    if (!savedAuto) return 'Save it first'
    if (!savedAuto.enabled) return 'Off'
    if (a.mode === 'watch') return `On every Linear sync (every ${settings?.pollSeconds ?? 60}s)${a.window || a.days.length ? ', within its hours' : ''}`
    const t = st?.nextRunAt
    return !t || t <= Date.now() ? (a.window || a.days.length ? 'As soon as its hours start' : 'Within 30 seconds') : new Date(t).toLocaleString()
  }

  async function runNow(): Promise<void> {
    setMessage('Checking…')
    const res = await window.nightShift.runAutomationNow(a.id)
    setMessage('error' in res ? res.error : res.message)
  }

  const radio = (on: boolean, label: string, desc: string, pick: () => void, disabled = false): JSX.Element => (
    <button key={label} type="button" role="radio" aria-checked={on} aria-disabled={disabled || undefined} className={`opt-card${on ? ' on' : ''}${disabled ? ' disabled' : ''}`} onClick={() => !disabled && pick()}>
      <span className="opt-radio" aria-hidden="true" />
      <span className="opt-text">
        <strong>{label}</strong>
        <span>{desc}</span>
      </span>
    </button>
  )

  return (
    <div className="ta-edit">
      <div className="ta-edit-head">
        <span className="ta-icon" aria-hidden="true">
          <Icon name={a.mode === 'watch' ? 'eye' : 'clock'} size={14} width={2.2} />
        </span>
        <input className="a-input ta-name" aria-label="Automation name" value={a.name} onChange={(e) => change({ name: e.target.value })} />
        <OnSwitch on={a.enabled} name={a.name} toggle={() => change({ enabled: !a.enabled })} />
        <button type="button" className="icon-btn" aria-label="Collapse" title="Collapse" onClick={close}>
          <Icon name="chevron" size={14} />
        </button>
      </div>
      {!a.enabled && <p className="a-note">New automations start switched off, so nothing runs until you turn it on and save.</p>}

      {!isGlobal && (
        <div className="a-field">
          <span id={`ta-mode-${a.id}`}>How it starts</span>
          <div className="opt-grid" role="radiogroup" aria-labelledby={`ta-mode-${a.id}`}>
            {radio(a.mode === 'watch', 'Watch for tickets', 'Picks tickets up as they arrive in its states.', () => change({ mode: 'watch' }))}
            {radio(a.mode === 'schedule', 'On a schedule', 'Every so often, a set number of tickets each time.', () => change({ mode: 'schedule' }))}
          </div>
        </div>
      )}

      {!isGlobal && (
        <div className="ta-inline">
          <div className="a-field ta-grow">
            <span className="au-label-row">
              <span id={`ta-states-${a.id}`}>Tickets in</span>
              <span className="note">{a.states.length} selected</span>
            </span>
            <div className="state-picks" role="group" aria-labelledby={`ta-states-${a.id}`}>
              {actionStates.map((s) => {
                const on = a.states.some((n) => n.toLowerCase() === s.name.toLowerCase())
                return (
                  <button
                    key={s.id}
                    type="button"
                    className={`state-pick${on ? ' on' : ''}`}
                    aria-pressed={on}
                    onClick={() => change({ states: on ? a.states.filter((n) => n.toLowerCase() !== s.name.toLowerCase()) : [...a.states, s.name] })}
                  >
                    <StatusIcon state={s} size={12} />
                    {s.name}
                  </button>
                )
              })}
              {extra.map((n) => (
                <button key={n} type="button" className="state-pick on unknown" title="Not one of this action's states. Click to remove." onClick={() => change({ states: a.states.filter((x) => x !== n) })}>
                  {n} <span className="taken">other action</span>
                </button>
              ))}
              {!actionStates.length && !extra.length && <span className="note">The action has no states yet.</span>}
            </div>
          </div>
          <label className="a-field">
            <span>Project</span>
            <select className="a-input" value={a.projectId ?? ''} onChange={(e) => change({ projectId: e.target.value || null })}>
              <option value="">All of team {settings?.linearTeamKey}</option>
              {(settings?.projects ?? []).map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name}
                </option>
              ))}
            </select>
          </label>
        </div>
      )}

      {a.mode === 'schedule' && (
        <div className="ta-inline">
          <label className="a-field">
            <span>Run every</span>
            <select className="a-input" value={a.everyMinutes} onChange={(e) => change({ everyMinutes: Number(e.target.value) })}>
              {(EVERY.includes(a.everyMinutes) ? EVERY : [...EVERY, a.everyMinutes].sort((x, y) => x - y)).map((m) => (
                <option key={m} value={m}>
                  {everyLabel(m)}
                </option>
              ))}
            </select>
          </label>
          {!isGlobal && (
            <label className="a-field">
              <span>Tickets each time</span>
              <input className="a-input num" type="number" min={1} max={20} value={a.ticketsPerRun} onChange={(e) => change({ ticketsPerRun: Math.max(1, Number(e.target.value) || 1) })} />
            </label>
          )}
          <label className="a-field">
            <span>Number of runs</span>
            <span className="au-pair">
              <select className="a-input" value={a.maxRuns === null ? 'none' : 'limit'} onChange={(e) => change({ maxRuns: e.target.value === 'none' ? null : a.maxRuns ?? 5 })}>
                <option value="none">No limit</option>
                <option value="limit">Stop after…</option>
              </select>
              {a.maxRuns !== null && (
                <input className="a-input num" type="number" min={1} aria-label="Stop after this many runs" value={a.maxRuns} onChange={(e) => change({ maxRuns: Math.max(1, Number(e.target.value) || 1) })} />
              )}
            </span>
          </label>
        </div>
      )}

      <div className="ta-inline">
        <div className="a-field">
          <span id={`ta-days-${a.id}`}>Days</span>
          <div className="au-days ta-days" role="group" aria-labelledby={`ta-days-${a.id}`}>
            {DAYS.map((d, i) => {
              const on = a.days.length === 0 || a.days.includes(i)
              return (
                <button
                  key={d}
                  type="button"
                  className={`au-day${on ? ' on' : ''}`}
                  aria-pressed={on}
                  onClick={() => {
                    const base = a.days.length ? a.days : [0, 1, 2, 3, 4, 5, 6]
                    const next = on ? base.filter((x) => x !== i) : [...base, i].sort()
                    change({ days: next.length === 7 ? [] : next })
                  }}
                >
                  {d}
                </button>
              )
            })}
            <button type="button" className="fl-add small" onClick={() => change({ days: isWeekdays(a.days) ? [] : [1, 2, 3, 4, 5] })}>
              {isWeekdays(a.days) ? 'Every day' : 'Weekdays'}
            </button>
          </div>
        </div>
        <label className="a-field">
          <span>Hours</span>
          <select className="a-input" value={a.window ? 'window' : 'any'} onChange={(e) => change({ window: e.target.value === 'any' ? null : { start: '20:00', end: '08:00' } })}>
            <option value="any">Any time</option>
            <option value="window">Between set hours</option>
          </select>
        </label>
        {a.window && (
          <>
            <label className="a-field">
              <span>From</span>
              <input className="a-input" type="time" value={a.window.start} onChange={(e) => e.target.value && change({ window: { ...a.window!, start: e.target.value } })} />
            </label>
            <label className="a-field">
              <span>To</span>
              <input className="a-input" type="time" value={a.window.end} onChange={(e) => e.target.value && change({ window: { ...a.window!, end: e.target.value } })} />
            </label>
          </>
        )}
      </div>
      {a.window && a.window.start > a.window.end && <p className="a-note">Runs overnight, across midnight.</p>}

      {!isGlobal &&
        (a.mode === 'schedule' ? (
          <div className="ta-inline">
            <label className="a-field">
              <span>Skip tickets that ran in the last</span>
              <span className="au-pair">
                <input className="a-input num" type="number" min={0} value={a.cooldownHours} onChange={(e) => change({ cooldownHours: Math.max(0, Number(e.target.value) || 0) })} />
                <span className="note">hours</span>
              </span>
            </label>
            <label className="a-check">
              <input type="checkbox" checked={a.onlyIfTickets} onChange={(e) => change({ onlyIfTickets: e.target.checked })} />
              <span>
                <strong>Only run when the state has tickets</strong>
                <span className="sub">An empty state doesn&apos;t use up a run; it checks again in a minute.</span>
              </span>
            </label>
          </div>
        ) : (
          <>
            <div className="opt-grid" role="radiogroup" aria-label="Runs per ticket">
              {radio(a.perTicket === 'perArrival', 'Once each time it arrives', 'Moving out and back in runs it again.', () => change({ perTicket: 'perArrival' }))}
              {radio(a.perTicket === 'repeat', 'Any number of times', 'Runs again while it stays, after a cooldown.', () => change({ perTicket: 'repeat' }))}
            </div>
            <div className="ta-inline">
              <label className="a-field">
                <span>At most running at once</span>
                <input className="a-input num" type="number" min={1} max={20} value={a.maxActive} onChange={(e) => change({ maxActive: Math.min(20, Math.max(1, Number(e.target.value) || 1)) })} />
              </label>
              {a.perTicket === 'repeat' && (
                <label className="a-field">
                  <span>Cooldown between runs of a ticket</span>
                  <span className="au-pair">
                    <input className="a-input num" type="number" min={0} value={a.cooldownHours} onChange={(e) => change({ cooldownHours: Math.max(0, Number(e.target.value) || 0) })} />
                    <span className="note">hours</span>
                  </span>
                </label>
              )}
            </div>
          </>
        ))}

      <p className="au-summary ta-summary">{summary}</p>
      {warning && (
        <div className="au-warn" role="note">
          <Icon name="warn" size={14} width={2.2} />
          <span>{warning}</span>
        </div>
      )}

      <div className="ta-foot">
        <span className="fl-dim">
          Next: {nextText()} · {a.mode === 'schedule' ? 'Last run' : 'Last pick-up'} {ago(st?.lastRunAt)}
          {a.mode === 'schedule' && a.maxRuns !== null ? ` · ${st?.runsDone ?? 0} of ${a.maxRuns} runs` : ''}
          {st?.lastResult ? ` · ${st.lastResult}` : ''}
        </span>
        {message && (
          <span className="note" role="status">
            {message}
          </span>
        )}
        <span className="spacer" />
        <button className="btn small" type="button" disabled={dirty || !saved} title={dirty || !saved ? 'Save first' : 'Checks straight away, ignoring the schedule and hours'} onClick={() => void runNow()}>
          Run now
        </button>
        <button className={`btn small danger${confirmDelete ? ' confirm' : ''}`} type="button" onClick={() => (confirmDelete ? remove() : setConfirmDelete(true))} onBlur={() => setConfirmDelete(false)}>
          {confirmDelete ? 'Click again to delete' : 'Delete'}
        </button>
      </div>
    </div>
  )
}
