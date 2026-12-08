import { useEffect, useMemo, useRef, useState } from 'react'
import { ActionIcon, IconPicker } from './ActionIcon'
import SaveStatus from './SaveStatus'
import ActionFlow from './ActionFlow'
import TriggerAutomations, { autosFor, newAuto, toEditing, toSaved, type EditAuto } from './TriggerAutomations'
import { CLAUDE_RUN_FLAGS, DEFAULT_CLAUDE_COMMAND, setLabel, type Automation, type AutomationStatus, type LinearState, type Run, type SaveConflict, type Settings, type StepSet, type StepsFile, type WorktreeMode } from '../../../shared/types'
import { StatusIcon } from './LinearIcons'
import { Icon } from './Icons'
import { useWide } from '../useWide'

interface Props {
  settings: Settings | null
  states: LinearState[] // every team state, so sets can cover hidden ones too
  onSettingsSaved(s: Settings): void // automations are saved into settings
}

// A global action has no ticket, so its Claude step runs a skill on the whole repo.
const GLOBAL_CLAUDE_COMMAND = `claude -p "/audit" ${CLAUDE_RUN_FLAGS}`

const RUN_WORD: Record<Run['status'], string> = { queued: 'queued', running: 'running', waiting: 'needs you', done: 'passed', failed: 'failed', stopped: 'stopped' }
function ago(ms: number): string {
  const m = Math.round((Date.now() - ms) / 60000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`
}
function lastRunText(r: Run): string {
  return `Last run ${r.global ? '' : `${r.identifier} · `}${RUN_WORD[r.status]}${r.outcome ? ` · ${r.outcome}` : ''} · ${ago(r.endedAt ?? r.startedAt ?? r.createdAt)}`
}

function copy(sets: StepSet[]): StepSet[] {
  return JSON.parse(JSON.stringify(sets)) as StepSet[]
}

export default function StepsView({ settings, states, onSettingsSaved }: Props): JSX.Element {
  const wide = useWide()
  const [file, setFile] = useState<StepsFile | null>(null)
  const [sets, setSets] = useState<StepSet[]>([])
  const [selected, setSelected] = useState(0)
  const [dirty, setDirty] = useState(false)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [saved, setSaved] = useState(false)
  const [confirmDelete, setConfirmDelete] = useState(false)
  const [conflict, setConflict] = useState<SaveConflict | null>(null) // the last save clashed with an edit elsewhere
  const [changedElsewhere, setChangedElsewhere] = useState(false)
  const [runs, setRuns] = useState<Run[]>([])
  useEffect(() => {
    void window.nightShift.getRuns().then(setRuns)
    return window.nightShift.onRuns?.(setRuns)
  }, [])
  // Automations live in settings but are edited here, in each action's Trigger card. Each action
  // gets an editing key (parallel to `sets`) so its automations follow a rename or a delete.
  const [keys, setKeys] = useState<string[]>([])
  const [autos, setAutos] = useState<EditAuto[]>([])
  const [autoRevs, setAutoRevs] = useState<Settings['sharedRevs']>(undefined)
  const [autoDirty, setAutoDirty] = useState(false)
  const [autoConflict, setAutoConflict] = useState<string | null>(null)
  const [autoStatus, setAutoStatus] = useState<Record<string, AutomationStatus>>({})
  const [openAuto, setOpenAuto] = useState<string | null>(null)
  useEffect(() => {
    void window.nightShift.getAutomationStatus().then(setAutoStatus)
    return window.nightShift.onAutomationStatus(setAutoStatus)
  }, [])
  const dirtyRef = useRef(false)
  dirtyRef.current = dirty || autoDirty
  const settingsRef = useRef(settings)
  settingsRef.current = settings

  function reset(f: StepsFile, st: Settings | null): void {
    const ks = f.sets.map(() => crypto.randomUUID())
    setFile(f)
    setSets(copy(f.sets))
    setKeys(ks)
    setAutos(toEditing(st?.automations ?? [], f.sets, ks))
    setAutoRevs(st?.sharedRevs)
    setDirty(false)
    setAutoDirty(false)
    setError(null)
    setConflict(null)
    setAutoConflict(null)
    setChangedElsewhere(false)
    setSelected((i) => Math.min(i, Math.max(0, f.sets.length - 1)))
  }
  function load(): void {
    void window.nightShift.getSteps().then((f) => reset(f, settingsRef.current))
  }
  useEffect(load, [])
  // Main may change automations (one switched itself off after its runs); pick that up unless they're being edited.
  useEffect(() => {
    if (!settings || autoDirty || !file) return
    // Match by the saved names: keys line up with `sets`, whose names may be mid-edit.
    const savedNames = sets.map((s, i) => ({ ...s, name: file.sets[i]?.name ?? '' }))
    setAutos(toEditing(settings.automations, savedNames, keys))
    setAutoRevs(settings.sharedRevs)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [settings?.automations])
  // Saved on another machine (or the host's window): reload, unless there are unsaved edits here.
  useEffect(
    () =>
      window.nightShift.onStepsChanged?.(() => {
        if (dirtyRef.current) setChangedElsewhere(true)
        else load()
      }),
    []
  )

  // After a clash: keep the edits on screen and take the latest revisions, so the next Save applies them.
  async function keepMine(): Promise<void> {
    const latest = await window.nightShift.getSteps()
    setFile(latest)
    setConflict(null)
    setChangedElsewhere(false)
  }
  useEffect(() => setConfirmDelete(false), [selected])

  const current = sets[selected] as StepSet | undefined
  const currentAutos = autosFor(autos, sets, keys, selected)
  // Automations that start none of the actions (their action was deleted elsewhere, or their states have none).
  const orphans = autos.filter((a) => !sets.some((_, i) => autosFor(autos, sets, keys, i).includes(a)))
  const anyDirty = dirty || autoDirty

  // The other sets on each state, shown on its chip. A state can have several sets.
  const others = useMemo(() => {
    const m = new Map<string, StepSet[]>()
    sets.forEach((set, i) => {
      if (i === selected) return
      set.states.forEach((st) => m.set(st.toLowerCase(), [...(m.get(st.toLowerCase()) ?? []), set]))
    })
    return m
  }, [sets, selected])

  // Two sets on one state need different buttons.
  const labelClash = current
    ? sets.find(
        (s, i) =>
          i !== selected &&
          setLabel(s).toLowerCase() === setLabel(current).toLowerCase() &&
          s.states.some((st) => current.states.some((c) => c.toLowerCase() === st.toLowerCase()))
      )
    : undefined

  function change(fn: (set: StepSet) => void): void {
    setSets((prev) => {
      const next = copy(prev)
      fn(next[selected])
      return next
    })
    setDirty(true)
    setSaved(false)
  }

  function addSet(global = false): void {
    const base = global ? 'New global action' : 'New action'
    let name = base
    for (let n = 2; sets.some((s) => s.name.toLowerCase() === name.toLowerCase()); n++) name = `${base} ${n}`
    const fresh: StepSet = global
      ? { name, global: true, states: [], steps: [{ name: 'Claude', type: 'claude', run: GLOBAL_CLAUDE_COMMAND, onFail: 'stop' }] }
      : { name, states: [], steps: [{ name: 'Claude', type: 'claude', run: DEFAULT_CLAUDE_COMMAND, onFail: 'stop' }] }
    setSets((prev) => [...copy(prev), fresh])
    setKeys((prev) => [...prev, crypto.randomUUID()])
    setSelected(sets.length)
    setDirty(true)
    setSaved(false)
  }

  // A copy of the selected set, placed right after it. Same states and steps; the name and the
  // button label get "copy" so the two don't clash on the same states.
  function duplicateSet(): void {
    const src = sets[selected]
    if (!src) return
    const taken = (n: string): boolean => sets.some((s) => s.name.toLowerCase() === n.toLowerCase())
    let name = `${src.name} copy`
    for (let n = 2; taken(name); n++) name = `${src.name} copy ${n}`
    const dup: StepSet = { ...copy([src])[0], name, label: `${setLabel(src)} (copy)` }
    setSets((prev) => [...copy(prev.slice(0, selected + 1)), dup, ...copy(prev.slice(selected + 1))])
    setKeys((prev) => [...prev.slice(0, selected + 1), crypto.randomUUID(), ...prev.slice(selected + 1)])
    setSelected(selected + 1)
    setDirty(true)
    setSaved(false)
  }

  function deleteSet(): void {
    if (!confirmDelete) return setConfirmDelete(true)
    setSets((prev) => prev.filter((_, i) => i !== selected))
    // Its automations go with it (dropped when saved).
    if (currentAutos.length) {
      const gone = new Set(currentAutos.map((a) => a.id))
      setAutos((prev) => prev.filter((a) => !gone.has(a.id)))
      setAutoDirty(true)
    }
    setKeys((prev) => prev.filter((_, i) => i !== selected))
    setSelected((i) => Math.max(0, i - 1))
    setDirty(true)
    setSaved(false)
    setConfirmDelete(false)
  }

  // Saves the actions, then the automations when they changed (edited here, or renamed with their action).
  async function save(): Promise<void> {
    setSaving(true)
    setError(null)
    try {
      let f = file
      if (dirty || !f) {
        const res = await window.nightShift.saveSteps(sets, file?.revs)
        if ('error' in res) {
          if ('conflict' in res && res.conflict) setConflict(res.conflict)
          else setError(res.error ?? 'Could not save.')
          return
        }
        f = res
      }
      // Saving can tidy names (trimmed), so take them from what was saved when it lines up.
      const named = f.sets.length === sets.length ? f.sets : sets
      const next = toSaved(autos, named, keys)
      let st = settingsRef.current
      if (st && JSON.stringify(next) !== JSON.stringify(st.automations)) {
        st = await window.nightShift.saveSettings({ automations: next, sharedRevs: autoRevs })
        onSettingsSaved(st)
        if (st.saveError) {
          // The actions saved; keep the automation edits on screen against the saved actions.
          setFile(f)
          setSets(copy(f.sets))
          setDirty(false)
          setConflict(null)
          setAutoConflict(st.saveError.message)
          return
        }
      }
      reset(f, st)
      setSaved(true)
    } finally {
      setSaving(false)
    }
  }

  function addAuto(): void {
    if (!current) return
    let name = `${current.name || 'Action'} automation`
    for (let n = 2; autos.some((a) => a.name === name); n++) name = `${current.name || 'Action'} automation ${n}`
    const a = newAuto(name, current, keys[selected])
    setAutos((prev) => [...prev, a])
    setOpenAuto(a.id)
    setAutoDirty(true)
    setSaved(false)
  }
  function changeAuto(id: string, patch: Partial<Automation>): void {
    setAutos((prev) => prev.map((a) => (a.id === id ? { ...a, ...patch } : a)))
    setAutoDirty(true)
    setSaved(false)
  }
  function removeAuto(id: string): void {
    setAutos((prev) => prev.filter((a) => a.id !== id))
    setAutoDirty(true)
    setSaved(false)
  }

  const stateNames = states.map((s) => s.name)
  const unknownStates = current ? current.states.filter((st) => !stateNames.some((n) => n.toLowerCase() === st.toLowerCase())) : []
  const wtMode: WorktreeMode | 'inherit' = current?.worktree?.mode ?? 'inherit'
  const lastRun = current ? runs.find((r) => r.stepsName.toLowerCase() === current.name.toLowerCase()) : undefined
  const stepCount = (n: number): string => (n === 1 ? '1 step' : `${n} steps`)
  const where = (s: StepSet): string => (s.global ? 'Run menu and automations' : s.states.length ? s.states.join(', ') : 'No states yet')
  // States that other actions also show on, for the note under the state chips.
  const shared = current
    ? states
        .map((st) => ({ name: st.name, also: others.get(st.name.toLowerCase()) ?? [] }))
        .filter((x) => x.also.length)
        .map((x) => `${x.name} has ${x.also.map((s) => setLabel(s)).join(' and ')}`)
    : []

  return (
    <>
      <nav className={`actions-list${wide ? ' wide' : ''}`} aria-label="Actions">
        <div className="actions-list-head">
          <h1>Actions</h1>
          <span className="count">{sets.length}</span>
        </div>
        <div className="actions-list-items">
          {sets.map((s, i) => (
            <button key={i} type="button" className={`action-item${i === selected ? ' active' : ''}`} aria-current={i === selected ? 'true' : undefined} onClick={() => setSelected(i)}>
              <span className="action-item-top">
                <span className="action-item-icon">
                  <ActionIcon name={s.icon} />
                </span>
                <span className="action-item-name">{s.name || 'Untitled'}</span>
                {s.global && <span className="global-tag">Global</span>}
                <span className="action-item-steps">{stepCount(s.steps.length)}</span>
              </span>
              <span className="action-item-where">
                {setLabel(s) !== s.name && <>&quot;{setLabel(s)}&quot; · </>}
                {where(s)}
              </span>
            </button>
          ))}
          {!sets.length && <p className="note">No actions yet.</p>}
        </div>
        <div className="actions-list-foot">
          <button className="btn" type="button" onClick={() => addSet()}>
            New action
          </button>
          <button className="btn" type="button" title="An action not tied to a ticket, run from the base branch" onClick={() => addSet(true)}>
            New global
          </button>
        </div>
      </nav>

      <main className="actions-editor">
        <header className="actions-head">
          <div className="actions-title">
            <div className="actions-title-row">
              <span className="actions-crumb" aria-hidden="true">
                Actions /
              </span>
              <h2>{current?.name || 'Actions'}</h2>
              {current?.global && <span className="global-tag">Global</span>}
              {current && (
                <span className="note">{lastRun ? lastRunText(lastRun) : 'No runs yet'}</span>
              )}
            </div>
            <div className="actions-path">
              {file?.path ? (
                settings?.mode === 'remote' ? (
                  <>
                    Saved on the host, in <span className="mono-path">{file.path}</span>. Changes show on every machine straight away.
                  </>
                ) : (
                  <>
                    Saved with Night Shift's own data, in <span className="mono-path">{file.path}</span>
                  </>
                )
              ) : (
                <>
                  Using built-in defaults. Saving stores them with Night Shift's own data, not in the repo.
                </>
              )}
            </div>
          </div>
          <SaveStatus dirty={anyDirty} saving={saving} saved={saved} onSave={() => void save()} />
          <button className="btn" type="button" onClick={load} disabled={saving}>
            {anyDirty ? 'Discard' : 'Reload'}
          </button>
          <button className="btn primary" type="button" onClick={() => void save()} disabled={!anyDirty || saving}>
            Save actions
          </button>
        </header>

        <div className="actions-scroll">
          <div className="actions-banners">
            {file?.error && <div className="banner inline">{file.error}</div>}
            {file?.problems?.length && !dirty ? <div className="banner inline">{file.problems.join(' ')}</div> : null}
            {error && <div className="banner inline">{error}</div>}
            {conflict && (
              <div className="banner inline conflict" role="alert">
                <span>{conflict.message}</span>
                <span className="row-actions">
                  <button className="btn small" type="button" onClick={load}>
                    Load their version
                  </button>
                  <button className="btn small" type="button" onClick={() => void keepMine()} title="Keep your edits on screen; saving again replaces their version">
                    Keep my edits
                  </button>
                </span>
              </div>
            )}
            {autoConflict && (
              <div className="banner inline conflict" role="alert">
                <span>The actions saved, but not the automations: {autoConflict}</span>
                <span className="row-actions">
                  <button className="btn small" type="button" onClick={load}>
                    Load their version
                  </button>
                  <button
                    className="btn small"
                    type="button"
                    title="Keep your automation edits on screen; saving again replaces their version"
                    onClick={() => (setAutoRevs(settingsRef.current?.sharedRevs), setAutoConflict(null))}
                  >
                    Keep my edits
                  </button>
                </span>
              </div>
            )}
            {orphans.length > 0 && (
              <div className="banner inline">
                <span>
                  {orphans.length === 1 ? 'An automation starts' : `${orphans.length} automations start`} none of these actions: {orphans.map((a) => a.name || 'Untitled').join(', ')}.
                  {orphans.some((a) => a.enabled) ? ' They do nothing while their action is missing.' : ''}
                </span>
                <span className="row-actions">
                  <button className="btn small" type="button" onClick={() => (setAutos((prev) => prev.filter((a) => !orphans.includes(a))), setAutoDirty(true), setSaved(false))}>
                    {orphans.length === 1 ? 'Delete it' : 'Delete them'}
                  </button>
                </span>
              </div>
            )}
            {changedElsewhere && !conflict && <div className="banner inline">Actions were changed on another machine while you were editing. Saving checks for clashes first.</div>}
          </div>

          {!current && <div className="empty actions-empty">No actions yet. Create one to get started.</div>}

          {current && (
            <div className="actions-body">
              <div className="actions-settings">
                <section className="a-card" aria-labelledby="a-basics">
                  <h3 id="a-basics">Action</h3>
                  <label className="a-field">
                    <span>Name</span>
                    <input className="a-input" value={current.name} onChange={(e) => change((s) => (s.name = e.target.value))} />
                  </label>
                  <label className="a-field">
                    <span>{current.global ? 'Name in the Run action menu' : "Button label in the ticket's Actions menu"}</span>
                    <input
                      className="a-input"
                      value={current.label ?? ''}
                      placeholder={current.name || 'Run'}
                      onChange={(e) => change((s) => (s.label = e.target.value || undefined))}
                    />
                    {labelClash && (
                      <span className="note warn">
                        &quot;{labelClash.name}&quot; already shows a &quot;{setLabel(current)}&quot; action on the same state. Pick a different label.
                      </span>
                    )}
                  </label>
                  <div className="a-field">
                    <span>Icon</span>
                    <IconPicker value={current.icon} onChange={(icon) => change((s) => (s.icon = icon))} />
                  </div>
                  {!current.global && (
                    <label className="a-field">
                      <span>Worktree</span>
                      <select
                        className="a-input"
                        value={wtMode}
                        onChange={(e) =>
                          change((s) => {
                            const v = e.target.value
                            s.worktree = v === 'inherit' ? (s.worktree?.path ? { path: s.worktree.path } : undefined) : { ...s.worktree, mode: v as WorktreeMode }
                          })
                        }
                      >
                        <option value="inherit">Use Settings ({settings?.worktreeMode === 'agent' ? 'agent decides' : 'Night Shift creates'})</option>
                        <option value="nightshift">Night Shift creates it</option>
                        <option value="agent">Let the agent decide</option>
                      </select>
                    </label>
                  )}
                  {!current.global && (wtMode === 'inherit' ? settings?.worktreeMode : wtMode) !== 'agent' && (
                    <label className="a-field">
                      <span>Worktree path (blank = Settings)</span>
                      <input
                        className="a-input mono-input"
                        value={current.worktree?.path ?? ''}
                        placeholder={settings?.worktreePath}
                        onChange={(e) =>
                          change((s) => {
                            const path = e.target.value
                            s.worktree = path || s.worktree?.mode ? { ...s.worktree, path: path || undefined } : undefined
                          })
                        }
                      />
                    </label>
                  )}
                  <label className="a-check boxed">
                    <input
                      type="checkbox"
                      checked={Boolean(current.global)}
                      onChange={(e) =>
                        change((s) => {
                          if (e.target.checked) {
                            s.global = true
                            s.states = []
                            s.worktree = undefined
                            s.onFailure = undefined
                            s.steps = s.steps.filter((st) => st.type !== 'linear') // no ticket to move
                          } else {
                            delete s.global
                          }
                        })
                      }
                    />
                    <span>
                      <strong>Global action</strong>
                      <span className="sub">
                        Not tied to a ticket or state. Runs from a fresh checkout of <span className="mono-path">{settings?.baseBranch || 'the base branch'}</span>,
                        started from Run action at the top of the board or from an automation.
                      </span>
                    </span>
                  </label>
                </section>

                {current.global ? (
                  <section className="a-card" aria-labelledby="a-where">
                    <h3 id="a-where">Where it runs</h3>
                    {current.steps.length > 0 && current.steps.every((st) => st.type === 'cleanup') ? (
                      <p className="a-note">Runs on the repo itself, so nothing is checked out first. The log lists every worktree it removed or kept, and why.</p>
                    ) : (
                      <p className="a-note">
                        Each run checks out the latest {settings?.baseBranch || 'base branch'} into its own folder (replaced every run), and every step runs
                        there. <code>$WORKTREE</code> is that folder, <code>$BASE</code> the branch. There&apos;s no ticket, so <code>$TICKET</code> is empty.
                      </p>
                    )}
                  </section>
                ) : (
                  <section className="a-card" aria-labelledby="a-states">
                    <div className="a-card-head">
                      <h3 id="a-states">Available on tickets in</h3>
                      <span className="note">{current.states.length} selected</span>
                    </div>
                    <div className="state-picks" role="group" aria-labelledby="a-states">
                      {states.map((st) => {
                        const on = current.states.some((n) => n.toLowerCase() === st.name.toLowerCase())
                        const also = others.get(st.name.toLowerCase()) ?? []
                        return (
                          <button
                            key={st.id}
                            type="button"
                            className={`state-pick${on ? ' on' : ''}`}
                            aria-pressed={on}
                            title={also.length ? `Other actions here: ${also.map((s) => (setLabel(s) === s.name ? s.name : `${s.name} ("${setLabel(s)}")`)).join(', ')}` : undefined}
                            onClick={() =>
                              change((s) => {
                                s.states = on ? s.states.filter((n) => n.toLowerCase() !== st.name.toLowerCase()) : [...s.states, st.name]
                              })
                            }
                          >
                            <StatusIcon state={st} size={12} />
                            {st.name}
                            {also.length > 0 && (
                              <span className="taken">
                                +{also.length}
                                <span className="sr-only"> other {also.length === 1 ? 'action' : 'actions'}: {also.map((s) => setLabel(s)).join(', ')}</span>
                              </span>
                            )}
                          </button>
                        )
                      })}
                      {unknownStates.map((name) => (
                        <button
                          key={name}
                          type="button"
                          className="state-pick on unknown"
                          title="Not a state in Linear. Click to remove."
                          onClick={() => change((s) => (s.states = s.states.filter((n) => n !== name)))}
                        >
                          {name} <span className="taken">not in Linear</span>
                        </button>
                      ))}
                      {!states.length && <span className="note">Linear states load once your Linear key is set.</span>}
                    </div>
                    {shared.length > 0 && <p className="a-note">A small +number means other actions also show on that state: {shared.join(', ')}.</p>}
                  </section>
                )}

                <div className="row-actions">
                  <button className="btn" type="button" title="Make a copy of this action to change" onClick={duplicateSet}>
                    Duplicate action
                  </button>
                  <button className={`btn danger${confirmDelete ? ' confirm' : ''}`} type="button" onClick={deleteSet} onBlur={() => setConfirmDelete(false)}>
                    {confirmDelete ? `Click again to delete this action${currentAutos.length ? ` and its ${currentAutos.length === 1 ? 'automation' : `${currentAutos.length} automations`}` : ''}` : 'Delete action'}
                  </button>
                </div>
              </div>

              <ActionFlow
                set={current}
                states={states}
                settings={settings}
                change={change}
                autoCount={currentAutos.length}
                automations={
                  <TriggerAutomations
                    set={current}
                    autos={currentAutos}
                    states={states}
                    settings={settings}
                    status={autoStatus}
                    dirty={anyDirty}
                    add={addAuto}
                    change={changeAuto}
                    remove={removeAuto}
                    openId={openAuto}
                    setOpenId={setOpenAuto}
                  />
                }
              />
            </div>
          )}
        </div>
      </main>
    </>
  )
}
