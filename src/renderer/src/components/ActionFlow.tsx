import { Fragment, useEffect, useState, type ReactNode } from 'react'
import CommandEditor from './CommandEditor'
import { Icon, type IconName } from './Icons'
import {
  BRANCH_STEP_TYPES,
  DEFAULT_CLAUDE_COMMAND,
  DEFAULT_FAILURE_LABEL,
  DEFAULT_FAILURE_RETRIES,
  FINISH_RUN_EXIT_CODE,
  OUTCOME_PR,
  type DecisionBranch,
  type LinearState,
  type OnFailure,
  type Outcome,
  type OutcomePr,
  type Settings,
  type StepDef,
  type StepSet,
  type StepType,
  type WorktreeMode
} from '../../../shared/types'
import { GUARD_CHECKS, GUARD_FIELDS, checksOf, needsValue, type GuardCheck, type GuardField, type RunGuard } from '../../../shared/runGuards'

// The flow of one action, top to bottom: what starts it (Trigger, with its conditions), the steps it
// runs (a decision step splits into two branches), and what happens to the ticket after (Outcomes).
// Shown as a list to edit in place, or as a flow map with the picked node's editor under it.

interface Props {
  set: StepSet
  states: LinearState[]
  settings: Settings | null
  change(fn: (set: StepSet) => void): void
  autoCount: number // automations that start this action
  automations: ReactNode // their inline editor, for the Trigger card
}

type Side = 'ifTrue' | 'ifFalse'
interface Ref {
  i: number // the top-level step (the decision, for a branch step)
  side?: Side
  j?: number // the step in that branch
}
type Then = 'continue' | 'end-failed' | 'end-done'

const keyOf = (r: Ref): string => (r.side ? `${r.i}.${r.side === 'ifTrue' ? 't' : 'f'}.${r.j}` : String(r.i))
const numOf = (r: Ref): string => (r.side ? `${r.i + 1}.${(r.j ?? 0) + 1}` : String(r.i + 1))
const at = (r: Ref): number => (r.side ? (r.j ?? 0) : r.i)
function refOf(key: string): Ref | null {
  const m = /^(\d+)(?:\.([tf])\.(\d+))?$/.exec(key)
  if (!m) return null
  return m[2] ? { i: Number(m[1]), side: m[2] === 't' ? 'ifTrue' : 'ifFalse', j: Number(m[3]) } : { i: Number(m[1]) }
}
// The list a step sits in. readList never changes the set; listOf adds a missing branch (for edits).
const readList = (set: StepSet, r: Ref): StepDef[] => (r.side ? (set.steps[r.i]?.[r.side]?.steps ?? []) : set.steps)
function listOf(set: StepSet, r: Ref): StepDef[] {
  if (!r.side) return set.steps
  const d = set.steps[r.i]
  d[r.side] ??= { steps: [] }
  return d[r.side]!.steps
}

const NEW_STEP: Record<StepType, () => StepDef> = {
  script: () => ({ name: 'New script step', type: 'script', run: '', onFail: 'stop' }),
  claude: () => ({ name: 'Claude', type: 'claude', run: DEFAULT_CLAUDE_COMMAND, onFail: 'stop' }),
  linear: () => ({ name: 'Move ticket', type: 'linear', moveTo: '', onFail: 'continue' }),
  cleanup: () => ({ name: 'Clean up worktrees', type: 'cleanup', onFail: 'stop' }),
  decision: () => ({ name: 'Tests pass?', type: 'decision', run: 'npm test', ifTrue: { steps: [] }, ifFalse: { steps: [], then: 'end', endAs: 'failed' } })
}
const TYPE_LABEL: Record<StepType, string> = { script: 'Script', claude: 'Claude', linear: 'Linear', cleanup: 'Clean up worktrees', decision: 'Decision' }
const ADD_LABEL: Record<StepType, string> = { script: 'Script', claude: 'Claude', linear: 'Linear move', cleanup: 'Worktree cleanup', decision: 'Decision' }
const TYPE_ICON: Record<StepType, IconName> = { script: 'script', claude: 'claude', linear: 'arrow', cleanup: 'trash', decision: 'branch' }

// What a Claude step needs to work unattended and show its progress live.
const HAS_PERMISSION_FLAGS = /--permission-mode|--dangerously-skip-permissions|--allowed-?tools/i
const HAS_STREAM_FLAGS = /--output-format[ =]stream-json/i
function missingFlags(run: string): { flags: string; why: string }[] {
  const out: { flags: string; why: string }[] = []
  if (!HAS_PERMISSION_FLAGS.test(run)) {
    out.push({
      flags: '--permission-mode auto --allowedTools mcp__claude_ai_Linear',
      why: "Claude runs headless and can't ask for permission, so tools it isn't allowed (Linear, edits, commands) get refused."
    })
  }
  if (!HAS_STREAM_FLAGS.test(run)) out.push({ flags: '--output-format stream-json --verbose', why: 'Without streaming output the live log stays empty until Claude finishes.' })
  return out
}

function summary(st: StepDef): { text: string; mono: boolean } {
  if (st.type === 'linear') return { text: st.moveTo ? `Ticket → ${st.moveTo}` : 'Pick a state to move to', mono: false }
  if (st.type === 'cleanup') return { text: 'Remove worktrees of done and canceled tickets', mono: false }
  const run = st.run?.trim()
  return { text: run || 'No command yet', mono: Boolean(run) }
}

const thenOf = (b: DecisionBranch | undefined): Then => (b?.then === 'end' ? (b.endAs === 'done' ? 'end-done' : 'end-failed') : 'continue')

function TypePill({ type }: { type: StepType }): JSX.Element {
  return (
    <span className={`fl-pill t-${type}`}>
      <Icon name={TYPE_ICON[type]} size={11} width={2.2} />
      {TYPE_LABEL[type]}
    </span>
  )
}

const VIEW_KEY = 'ns.actionFlowView'

export default function ActionFlow({ set, states, settings, change, autoCount, automations }: Props): JSX.Element {
  const [view, setViewRaw] = useState<'list' | 'map'>(() => {
    try {
      return localStorage.getItem(VIEW_KEY) === 'map' ? 'map' : 'list'
    } catch {
      return 'list'
    }
  })
  function setView(v: 'list' | 'map'): void {
    setViewRaw(v)
    try {
      localStorage.setItem(VIEW_KEY, v)
    } catch {
      /* the choice just isn't remembered */
    }
  }
  const [open, setOpen] = useState<string | null>(null) // list: the step open for editing
  const [pick, setPick] = useState('trigger') // map: the node whose editor shows under the map
  const [openOutcome, setOpenOutcome] = useState<number | 'failed' | null>(null)
  useEffect(() => {
    setOpen(null)
    setPick('trigger')
    setOpenOutcome(null)
  }, [set.name])

  const stateNames = states.map((s) => s.name)
  const isGlobal = Boolean(set.global)
  const focus = (key: string): void => (view === 'map' ? setPick(key) : setOpen(key))

  function changeStep(r: Ref, patch: Partial<StepDef>): void {
    change((s) => Object.assign(listOf(s, r)[at(r)], patch))
  }
  function moveStep(r: Ref, by: number): void {
    const to = at(r) + by
    if (to < 0 || to >= readList(set, r).length) return
    change((s) => {
      const l = listOf(s, r)
      ;[l[at(r)], l[to]] = [l[to], l[at(r)]]
    })
    const moved = keyOf(r.side ? { ...r, j: to } : { i: to })
    if (open === keyOf(r)) setOpen(moved)
    if (pick === keyOf(r)) setPick(moved)
  }
  function removeStep(r: Ref): void {
    change((s) => listOf(s, r).splice(at(r), 1))
    setOpen(null)
    setPick(r.side ? String(r.i) : 'trigger')
  }
  function addStep(type: StepType, branch?: { i: number; side: Side }): void {
    const r: Ref = branch ? { ...branch, j: readList(set, { ...branch, j: 0 }).length } : { i: set.steps.length }
    change((s) => listOf(s, r).push(NEW_STEP[type]()))
    focus(keyOf(r))
  }
  function setThen(i: number, side: Side, then: Then): void {
    change((s) => {
      const b = (s.steps[i][side] ??= { steps: [] })
      if (then === 'continue') {
        delete b.then
        delete b.endAs
      } else {
        b.then = 'end'
        b.endAs = then === 'end-done' ? 'done' : 'failed'
      }
    })
  }

  // ---- Steps ----

  function stepEditor(r: Ref, closable: boolean): JSX.Element | null {
    const st = readList(set, r)[at(r)]
    if (!st) return null
    const n = numOf(r)
    const last = at(r) === readList(set, r).length - 1
    const types: StepType[] = (r.side ? [...BRANCH_STEP_TYPES] : (['script', 'claude', 'linear', 'decision'] as StepType[])).filter((t) => !(isGlobal && t === 'linear'))
    const missing = st.type === 'claude' ? missingFlags(st.run ?? '') : []
    const tools = (
      <span className="fl-tools">
        <button className="icon-btn" type="button" aria-label={`Move step ${n} up`} title="Move up" disabled={at(r) === 0} onClick={() => moveStep(r, -1)}>
          <Icon name="up" size={14} width={2.2} />
        </button>
        <button className="icon-btn" type="button" aria-label={`Move step ${n} down`} title="Move down" disabled={last} onClick={() => moveStep(r, 1)}>
          <Icon name="down" size={14} width={2.2} />
        </button>
        <button className="icon-btn remove" type="button" aria-label={`Remove step ${n}`} title="Remove step" onClick={() => removeStep(r)}>
          <Icon name="close" size={14} width={2.2} />
        </button>
        {closable && (
          <button className="icon-btn" type="button" aria-label={`Close step ${n}`} title="Done editing" onClick={() => setOpen(null)}>
            <Icon name="check" size={14} width={2.2} />
          </button>
        )}
      </span>
    )
    if (st.type === 'cleanup') {
      return (
        <div className={`fl-edit t-${st.type}`}>
          <div className="fl-edit-top">
            <TypePill type="cleanup" />
            <b className="fl-edit-title">{st.name}</b>
            <span className="spacer" />
            {tools}
          </div>
          <p className="a-note">
            Removes the worktrees of tickets that are Done or Canceled in Linear. Nothing to set up. It keeps worktrees with a run going or uncommitted changes, and local
            branches whose commits aren&apos;t on the remote.
          </p>
        </div>
      )
    }
    return (
      <div className={`fl-edit t-${st.type}`}>
        <div className="fl-edit-top">
          <label className={`fl-pill t-${st.type} fl-type-pick`}>
            <Icon name={TYPE_ICON[st.type]} size={11} width={2.2} />
            <span className="sr-only">Step {n} type</span>
            <select
              value={st.type}
              onChange={(e) => {
                const type = e.target.value as StepType
                const base: Partial<StepDef> = { type, ifTrue: undefined, ifFalse: undefined, onError: undefined }
                changeStep(
                  r,
                  type === 'linear'
                    ? { ...base, run: undefined, moveTo: st.moveTo ?? '' }
                    : type === 'decision'
                      ? { ...base, moveTo: undefined, run: st.run ?? '', ifTrue: { steps: [] }, ifFalse: { steps: [] } }
                      : { ...base, moveTo: undefined, run: st.run ?? '' }
                )
              }}
            >
              {types.map((t) => (
                <option key={t} value={t}>
                  {TYPE_LABEL[t]}
                </option>
              ))}
            </select>
          </label>
          <input className="pipe-name" aria-label={`Step ${n} name`} value={st.name} onChange={(e) => changeStep(r, { name: e.target.value })} />
          {tools}
        </div>
        <div className="fl-edit-opts">
          {st.type !== 'decision' && (
            <select
              className={`pipe-sel${st.onFail === 'continue' ? ' soft' : ''}`}
              aria-label={`Step ${n} on fail`}
              value={st.onFail ?? 'stop'}
              onChange={(e) => changeStep(r, { onFail: e.target.value as StepDef['onFail'] })}
            >
              <option value="stop">On fail: stop run</option>
              <option value="continue">On fail: keep going</option>
            </select>
          )}
          <select
            className="pipe-sel"
            aria-label={`Step ${n} runs when`}
            value={st.only ?? ''}
            onChange={(e) => changeStep(r, { only: (e.target.value || undefined) as WorktreeMode | undefined })}
          >
            <option value="">Any worktree mode</option>
            <option value="nightshift">Only if Night Shift creates it</option>
            <option value="agent">Only if the agent decides</option>
          </select>
        </div>
        {st.type === 'linear' ? (
          <label className="pipe-move">
            <span>Move the ticket to</span>
            <select className="pipe-sel big" value={st.moveTo ?? ''} onChange={(e) => changeStep(r, { moveTo: e.target.value })}>
              <option value="">Pick a state…</option>
              {st.moveTo && !stateNames.includes(st.moveTo) && <option value={st.moveTo}>{st.moveTo} (not in Linear)</option>}
              {stateNames.map((name) => (
                <option key={name} value={name}>
                  {name}
                </option>
              ))}
            </select>
          </label>
        ) : (
          <>
            {st.type === 'decision' && (
              <div className="a-grid2">
                <div className="a-field">
                  <span>Decide by</span>
                  <div className="a-input fl-static">Command exit code</div>
                </div>
                <label className="a-field">
                  <span>If the command can&apos;t run</span>
                  <select className="a-input" value={st.onError ?? 'false'} onChange={(e) => changeStep(r, { onError: e.target.value === 'fail' ? 'fail' : undefined })}>
                    <option value="false">Take the false branch</option>
                    <option value="fail">Fail the run</option>
                  </select>
                </label>
              </div>
            )}
            {st.type === 'decision' && <span className="fl-dim">Command: exit 0 is true, anything else is false.</span>}
            <CommandEditor
              label={`Step ${n} command`}
              language={st.type === 'claude' ? 'claude' : 'shell'}
              placeholder={st.type === 'claude' ? 'claude -p "/build $TICKET"' : st.type === 'decision' ? 'npm test' : 'npm ci'}
              value={st.run ?? ''}
              onChange={(run) => changeStep(r, { run })}
            />
          </>
        )}
        {st.type === 'script' && (
          <p className="pipe-hint">
            Exit with code {FINISH_RUN_EXIT_CODE} (<span className="mono">exit $NS_FINISH_CODE</span>) to end the run as done and skip the steps after this one.
          </p>
        )}
        {missing.length > 0 && (
          <div className="step-warn">
            {missing.map((m) => m.why).join(' ')}
            <button className="btn small" type="button" onClick={() => changeStep(r, { run: [(st.run ?? '').trim(), ...missing.map((m) => m.flags)].join(' ').trim() })}>
              Add {missing.map((m) => m.flags).join(' ')}
            </button>
          </div>
        )}
      </div>
    )
  }

  function stepRow(r: Ref, st: StepDef): JSX.Element {
    const s = summary(st)
    return (
      <button type="button" className={`fl-row t-${st.type}`} aria-expanded={false} aria-label={`Step ${numOf(r)}, ${TYPE_LABEL[st.type]}: ${st.name}. Edit`} onClick={() => focus(keyOf(r))}>
        <TypePill type={st.type} />
        <b className="fl-row-name">{st.name || 'Untitled step'}</b>
        <span className={`fl-row-sum${s.mono ? ' mono' : ''}`}>{s.text}</span>
        {st.only && <span className="fl-pill">{st.only === 'nightshift' ? 'Only if Night Shift creates it' : 'Only if the agent decides'}</span>}
        {st.type !== 'decision' && st.type !== 'cleanup' && (
          <span className={`fl-pill${st.onFail === 'continue' ? '' : ' stop'}`}>{st.onFail === 'continue' ? 'Keep going on fail' : 'Stop on fail'}</span>
        )}
        <Icon name="chevron" size={14} className="fl-row-go" />
      </button>
    )
  }

  // One step on the rail: its number, then its row, or its editor while open (list view).
  function stepLine(r: Ref): JSX.Element | null {
    const st = readList(set, r)[at(r)]
    if (!st) return null
    const editing = view === 'list' && open === keyOf(r)
    return (
      <div className={`fl-step${r.side ? ' sub' : ''}`}>
        <span className={`fl-num t-${st.type}${r.side ? ' small' : ''}`} aria-hidden="true">
          {numOf(r)}
        </span>
        {editing ? stepEditor(r, true) : stepRow(r, st)}
      </div>
    )
  }

  function branches(i: number): JSX.Element {
    const d = set.steps[i]
    const next = i + 1 < set.steps.length ? `Continue to step ${i + 2}` : isGlobal ? 'Continue to the end of the run' : 'Continue to the outcomes'
    return (
      <div className="fl-branches">
        {(['ifTrue', 'ifFalse'] as Side[]).map((side) => {
          const b = d[side]
          const steps = b?.steps ?? []
          const then = thenOf(b)
          const yes = side === 'ifTrue'
          return (
            <div key={side} className={`fl-branch ${yes ? 'yes' : 'no'}`} role="group" aria-label={`Step ${i + 1}, if ${yes ? 'true' : 'false'}`}>
              <div className="fl-branch-head">
                <span className={`fl-pill ${yes ? 'ok' : 'bad'}`}>If {yes ? 'true' : 'false'}</span>
                <span className="fl-dim">{yes ? 'exit code 0' : 'any other exit code'}</span>
              </div>
              {steps.map((_, j) => (
                <Fragment key={j}>{stepLine({ i, side, j })}</Fragment>
              ))}
              <div className="fl-step sub">
                <span className="fl-num add small" aria-hidden="true">
                  <Icon name="plus" size={11} width={2.6} />
                </span>
                <div className="fl-adds">
                  {BRANCH_STEP_TYPES.filter((t) => !(isGlobal && t === 'linear')).map((t) => (
                    <button key={t} className="fl-add small" type="button" onClick={() => addStep(t, { i, side })}>
                      <Icon name={TYPE_ICON[t]} size={11} width={2.2} />
                      {ADD_LABEL[t]}
                    </button>
                  ))}
                </div>
              </div>
              <div className="fl-step sub">
                {then === 'continue' ? (
                  <span className="fl-num cont small" aria-hidden="true">
                    <Icon name="down" size={12} width={2.4} />
                  </span>
                ) : (
                  <span className="fl-num end small" aria-hidden="true">
                    <i />
                  </span>
                )}
                <div className={`fl-then${then === 'continue' ? '' : ' end'}`}>
                  <b>{then === 'continue' ? next : 'End execution'}</b>
                  <span className="spacer" />
                  <select className="pipe-sel" aria-label={`Step ${i + 1}, after the ${yes ? 'true' : 'false'} branch`} value={then} onChange={(e) => setThen(i, side, e.target.value as Then)}>
                    <option value="continue">Continue</option>
                    <option value="end-failed">End as failed</option>
                    <option value="end-done">End as done</option>
                  </select>
                </div>
              </div>
            </div>
          )
        })}
      </div>
    )
  }

  function addBar(): JSX.Element {
    const types: StepType[] = ['script', 'claude', ...(isGlobal ? [] : (['linear'] as StepType[])), 'decision', ...(set.steps.some((s) => s.type === 'cleanup') ? [] : (['cleanup'] as StepType[]))]
    return (
      <div className="fl-adds">
        {types.map((t) => (
          <button key={t} className="fl-add" type="button" title={t === 'cleanup' ? 'Remove the worktrees of tickets that are Done or Canceled in Linear' : undefined} onClick={() => addStep(t)}>
            <Icon name={TYPE_ICON[t]} size={12} width={2.2} />
            {ADD_LABEL[t]}
          </button>
        ))}
      </div>
    )
  }

  const vars = (
    <span className="fl-vars mono">
      $TICKET $ID $BRANCH $BASE $WORKTREE $REPO
    </span>
  )

  const stepsCard = (
    <section className="fl-card" aria-labelledby="fl-steps">
      <div className="fl-card-head">
        <div>
          <span className="fl-label">Steps</span>
          <h3 id="fl-steps">Run top to bottom</h3>
        </div>
        <span className="spacer" />
        {vars}
      </div>
      <div className="fl-rail">
        {set.steps.map((st, i) => (
          <Fragment key={i}>
            {stepLine({ i })}
            {st.type === 'decision' && branches(i)}
          </Fragment>
        ))}
        {!set.steps.length && <p className="note">No steps yet.</p>}
        <div className="fl-step">
          <span className="fl-num add" aria-hidden="true">
            <Icon name="plus" size={12} width={2.6} />
          </span>
          {addBar()}
        </div>
      </div>
    </section>
  )

  // ---- Trigger ----

  const guards = set.skipWhen ?? []
  const triggerCard = (
    <section className="fl-card fl-trigger" aria-labelledby="fl-trigger">
      <div className="fl-card-head">
        <span className="fl-tile trigger" aria-hidden="true">
          <Icon name="auto" size={15} width={2.2} />
        </span>
        <div>
          <span className="fl-label accent">Trigger</span>
          <h3 id="fl-trigger">{autoCount ? `Manual and ${autoCount === 1 ? '1 automation' : `${autoCount} automations`}` : 'Manual'}</h3>
        </div>
        <span className="spacer" />
        <span className="fl-dim">{isGlobal ? 'Starts from Run action at the top of the board' : "Starts from the ticket's Actions menu"}</span>
      </div>
      <div className="fl-conds">
        <div className="fl-conds-head">
          <span>Automations</span>
        </div>
        {automations}
      </div>
      {!isGlobal && (
        <div className="fl-conds">
          <div className="fl-conds-head">
            <span>Don&apos;t start when any of these holds</span>
          </div>
          {guards.map((g, gi) => {
            const edit = (patch: Partial<RunGuard>): void =>
              change((s) => {
                const list = [...(s.skipWhen ?? [])]
                const next = { ...list[gi], ...patch }
                // A field that can't take the current check falls back to its first one.
                if (!checksOf(next.field).includes(next.check)) next.check = checksOf(next.field)[0]
                if (!needsValue(next.check)) delete next.value
                list[gi] = next
                s.skipWhen = list
              })
            return (
              <div key={gi} className="guard-row fl-cond">
                <select className="a-input" aria-label={`Condition ${gi + 1}: Linear field`} value={g.field} onChange={(e) => edit({ field: e.target.value as GuardField })}>
                  {(Object.keys(GUARD_FIELDS) as GuardField[]).map((f) => (
                    <option key={f} value={f}>
                      {GUARD_FIELDS[f].name}
                    </option>
                  ))}
                </select>
                <select className="a-input" aria-label={`Condition ${gi + 1}: check`} value={g.check} onChange={(e) => edit({ check: e.target.value as GuardCheck })}>
                  {checksOf(g.field).map((c) => (
                    <option key={c} value={c}>
                      {g.field === 'label' && c === 'is' ? 'include' : g.field === 'label' && c === 'is-not' ? "don't include" : GUARD_CHECKS[c]}
                    </option>
                  ))}
                </select>
                {needsValue(g.check) ? (
                  <input
                    className="a-input"
                    aria-label={`Condition ${gi + 1}: value`}
                    value={g.value ?? ''}
                    placeholder={'hint' in GUARD_FIELDS[g.field] ? (GUARD_FIELDS[g.field] as { hint: string }).hint : ''}
                    onChange={(e) => edit({ value: e.target.value })}
                  />
                ) : (
                  <span />
                )}
                <button
                  className="icon-btn remove"
                  type="button"
                  aria-label={`Remove condition ${gi + 1}`}
                  title="Remove condition"
                  onClick={() =>
                    change((s) => {
                      const list = (s.skipWhen ?? []).filter((_, x) => x !== gi)
                      s.skipWhen = list.length ? list : undefined
                    })
                  }
                >
                  <Icon name="close" size={14} />
                </button>
              </div>
            )
          })}
          <div>
            <button className="fl-add" type="button" onClick={() => change((s) => (s.skipWhen = [...(s.skipWhen ?? []), { field: 'milestone', check: 'empty' }]))}>
              <Icon name="plus" size={11} width={2.6} />
              Add condition
            </button>
          </div>
          <p className="a-note">
            {guards.length
              ? "It won't start on a ticket while any of these holds: not from its card, the ticket panel, Claude or an automation. The card's menu says why. A condition with no value yet is left out when saved."
              : 'It can start on any ticket in its states.'}
          </p>
        </div>
      )}
    </section>
  )

  // ---- Outcomes ----

  function changeOutcome(k: number, patch: Partial<Outcome>): void {
    change((s) => {
      const list = [...(s.outcomes ?? [])]
      const next: Outcome = { ...list[k], ...patch }
      for (const f of Object.keys(next) as (keyof Outcome)[]) if (next[f] === undefined || next[f] === '' || next[f] === false) delete next[f]
      next.name ??= ''
      list[k] = next
      s.outcomes = list
    })
  }
  function moveOutcome(k: number, by: number): void {
    const to = k + by
    if (to < 0 || to >= (set.outcomes ?? []).length) return
    change((s) => {
      const l = s.outcomes!
      ;[l[k], l[to]] = [l[to], l[k]]
    })
    if (openOutcome === k) setOpenOutcome(to)
  }
  function changeFailure(patch: Partial<OnFailure>): void {
    change((s) => {
      const next: OnFailure = { ...s.onFailure, ...patch }
      for (const k of Object.keys(next) as (keyof OnFailure)[]) if (next[k] === undefined) delete next[k]
      s.onFailure = Object.keys(next).length ? next : undefined
    })
  }

  const stateSelect = (value: string | undefined, onChange: (v: string | undefined) => void, none: string, label: string): JSX.Element => (
    <select className="a-input" aria-label={label} value={value ?? ''} onChange={(e) => onChange(e.target.value || undefined)}>
      <option value="">{none}</option>
      {value && !stateNames.includes(value) && <option value={value}>{value} (not in Linear)</option>}
      {stateNames.map((name) => (
        <option key={name} value={name}>
          {name}
        </option>
      ))}
    </select>
  )

  function outcomeCard(o: Outcome, k: number): JSX.Element {
    const editing = openOutcome === k
    const effects = [
      o.moveTo && (
        <>
          Move ticket to <b>{o.moveTo}</b>
        </>
      ),
      o.addLabel && (
        <>
          Label it <b>{o.addLabel}</b>
        </>
      ),
      o.comment && <>Comment on the ticket</>,
      o.warn && <>Warn on the run</>
    ].filter(Boolean)
    return (
      <div key={k} className={`fl-outcome ${o.warn ? 'warn' : 'ok'}${editing ? ' editing' : ''}`}>
        <div className="fl-outcome-top">
          <b>{o.name || 'Untitled outcome'}</b>
          <span className="spacer" />
          <span className="fl-dim">#{k + 1}</span>
        </div>
        <div className="fl-pills">
          <span className="fl-pill">Run passed</span>
          {(o.pr ?? 'any') !== 'any' && <span className="fl-pill">{OUTCOME_PR[o.pr!]}</span>}
        </div>
        {effects.length ? effects.map((e, x) => <span key={x}>→ {e}</span>) : <span className="fl-dim">→ Nothing yet</span>}
        {editing ? (
          <div className="fl-outcome-form">
            <label className="a-field">
              <span>Name</span>
              <input className="a-input" value={o.name} onChange={(e) => changeOutcome(k, { name: e.target.value })} />
            </label>
            <label className="a-field">
              <span>When the ticket&apos;s branch has</span>
              <select className="a-input" value={o.pr ?? 'any'} onChange={(e) => changeOutcome(k, { pr: e.target.value === 'any' ? undefined : (e.target.value as OutcomePr) })}>
                {(Object.keys(OUTCOME_PR) as OutcomePr[]).map((x) => (
                  <option key={x} value={x}>
                    {OUTCOME_PR[x]}
                  </option>
                ))}
              </select>
            </label>
            <label className="a-field">
              <span>Move the ticket to</span>
              {stateSelect(o.moveTo, (v) => changeOutcome(k, { moveTo: v }), 'Leave it where it is', `Outcome ${k + 1}: move to`)}
            </label>
            <label className="a-field">
              <span>Add a label</span>
              <input className="a-input" value={o.addLabel ?? ''} placeholder="None" onChange={(e) => changeOutcome(k, { addLabel: e.target.value })} />
            </label>
            <label className="a-field">
              <span>Comment on the ticket</span>
              <textarea className="a-input fl-textarea" value={o.comment ?? ''} placeholder="None" onChange={(e) => changeOutcome(k, { comment: e.target.value })} />
            </label>
            <label className="a-check">
              <input type="checkbox" checked={Boolean(o.warn)} onChange={(e) => changeOutcome(k, { warn: e.target.checked })} />
              <span>Warn on the run</span>
            </label>
            <div className="fl-tools">
              <button className="icon-btn" type="button" aria-label={`Move outcome ${k + 1} up`} title="Move up" disabled={k === 0} onClick={() => moveOutcome(k, -1)}>
                <Icon name="up" size={14} width={2.2} />
              </button>
              <button className="icon-btn" type="button" aria-label={`Move outcome ${k + 1} down`} title="Move down" disabled={k === (set.outcomes ?? []).length - 1} onClick={() => moveOutcome(k, 1)}>
                <Icon name="down" size={14} width={2.2} />
              </button>
              <button
                className="icon-btn remove"
                type="button"
                aria-label={`Remove outcome ${k + 1}`}
                title="Remove outcome"
                onClick={() => {
                  change((s) => {
                    const list = (s.outcomes ?? []).filter((_, x) => x !== k)
                    s.outcomes = list.length ? list : undefined
                  })
                  setOpenOutcome(null)
                }}
              >
                <Icon name="close" size={14} width={2.2} />
              </button>
              <span className="spacer" />
              <button className="btn small" type="button" onClick={() => setOpenOutcome(null)}>
                Done
              </button>
            </div>
          </div>
        ) : (
          <button className="fl-link" type="button" onClick={() => setOpenOutcome(k)}>
            Edit<span className="sr-only"> {o.name}</span>
          </button>
        )}
      </div>
    )
  }

  const f = set.onFailure
  const failedCard = (
    <div className={`fl-outcome bad${openOutcome === 'failed' ? ' editing' : ''}`}>
      <div className="fl-outcome-top">
        <b>Run failed</b>
        <span className="spacer" />
        <span className="fl-dim">Always last</span>
      </div>
      <div className="fl-pills">
        <span className="fl-pill">A step stopped the run</span>
      </div>
      {f?.moveTo ? (
        <span>
          → Send back to <b>{f.moveTo}</b>, up to {(f.retries ?? DEFAULT_FAILURE_RETRIES) + 1} times in a row
        </span>
      ) : (
        <span>→ Leave it where it is</span>
      )}
      {f && (
        <span>
          → Label it <b>{f.label || DEFAULT_FAILURE_LABEL}</b> until a run passes
        </span>
      )}
      {f?.comment !== false && f && <span>→ Comment the failed step and log</span>}
      {openOutcome === 'failed' ? (
        <div className="fl-outcome-form">
          <label className="a-field">
            <span>Send the ticket back to</span>
            {stateSelect(f?.moveTo, (v) => changeFailure({ moveTo: v }), 'Leave it where it is', 'Run failed: send back to')}
          </label>
          <div className="a-grid2">
            <label className="a-field">
              <span>Label it in Linear</span>
              <input className="a-input" value={f?.label ?? ''} placeholder={DEFAULT_FAILURE_LABEL} onChange={(e) => changeFailure({ label: e.target.value || undefined })} />
            </label>
            <label className="a-field">
              <span>Give up after failures in a row</span>
              <input
                className="a-input"
                type="number"
                min={1}
                max={20}
                value={(f?.retries ?? DEFAULT_FAILURE_RETRIES) + 1}
                disabled={!f?.moveTo}
                title={f?.moveTo ? undefined : 'Pick a state to send it back to first'}
                onChange={(e) => changeFailure({ retries: Math.max(0, Math.floor(Number(e.target.value) || 1) - 1) })}
              />
            </label>
          </div>
          <label className="a-check">
            <input type="checkbox" checked={f?.comment !== false} onChange={(e) => changeFailure({ comment: e.target.checked ? undefined : false })} />
            <span>Comment on the ticket with the failed step and the end of the log</span>
          </label>
          <p className="a-note">
            {f?.moveTo
              ? `A failed run labels the ticket "${f.label || DEFAULT_FAILURE_LABEL}" and moves it to ${f.moveTo}, so an automation there runs it again. After ${(f.retries ?? DEFAULT_FAILURE_RETRIES) + 1} failures in a row it stays put. A run that passes removes the label. Stopping a run yourself does none of this.`
              : 'Pick a state to send it back to, so an automation on that state gives it another run.'}
          </p>
          <div className="fl-tools">
            <span className="spacer" />
            <button className="btn small" type="button" onClick={() => setOpenOutcome(null)}>
              Done
            </button>
          </div>
        </div>
      ) : (
        <button className="fl-link" type="button" onClick={() => setOpenOutcome('failed')}>
          Edit<span className="sr-only"> what a failed run does</span>
        </button>
      )}
    </div>
  )

  const outcomesCard = isGlobal ? null : (
    <section className="fl-card" aria-labelledby="fl-outcomes">
      <div className="fl-card-head">
        <span className="fl-tile outcomes" aria-hidden="true">
          <Icon name="flag" size={14} width={2.2} />
        </span>
        <div>
          <span className="fl-label">Outcomes</span>
          <h3 id="fl-outcomes">After the steps</h3>
        </div>
        <span className="spacer" />
        <span className="fl-dim">First match wins</span>
      </div>
      <div className="fl-outcomes">
        {(set.outcomes ?? []).map(outcomeCard)}
        {failedCard}
      </div>
      <div>
        <button
          className="fl-add"
          type="button"
          onClick={() => {
            change((s) => (s.outcomes = [...(s.outcomes ?? []), { name: 'PR ready', pr: 'ready', moveTo: '' }]))
            setOpenOutcome((set.outcomes ?? []).length)
          }}
        >
          <Icon name="plus" size={11} width={2.6} />
          Add outcome
        </button>
      </div>
      {(set.outcomes ?? []).some((o) => (o.pr ?? 'any') !== 'any') && !settings?.hasGithubToken && settings?.mode !== 'remote' && (
        <p className="a-note warn">Outcomes that check the pull request need a GitHub token (Settings › GitHub). Without one they never match.</p>
      )}
    </section>
  )

  // ---- Flow map ----

  const node = (key: string, cls: string, label: string, body: JSX.Element): JSX.Element => (
    <button type="button" className={`fl-node ${cls}${pick === key ? ' sel' : ''}`} aria-pressed={pick === key} aria-label={label} onClick={() => setPick(key)}>
      {body}
    </button>
  )
  const short = (st: StepDef): string => st.name || TYPE_LABEL[st.type]
  const map = (
    <section className="fl-card" aria-labelledby="fl-map">
      <div className="fl-card-head">
        <span className="fl-label" id="fl-map">
          Map
        </span>
        <span className="spacer" />
        <span className="fl-dim">Click a node to edit it</span>
      </div>
      <div className="fl-map-scroll">
        <div className="fl-map">
          {node(
            'trigger',
            'trigger',
            'Trigger',
            <>
              <span className="fl-node-title">
                <Icon name="auto" size={12} width={2.2} />
                Trigger
              </span>
              <span className="fl-dim">
                Manual{autoCount ? ` + ${autoCount}` : ''} · {guards.length} {guards.length === 1 ? 'condition' : 'conditions'}
              </span>
            </>
          )}
          {set.steps.map((st, i) => (
            <Fragment key={i}>
              <span className="fl-edge" />
              {st.type === 'decision' ? (
                <>
                  <button type="button" className={`fl-diamond${pick === String(i) ? ' sel' : ''}`} aria-pressed={pick === String(i)} aria-label={`Step ${i + 1}, decision: ${st.name}`} onClick={() => setPick(String(i))}>
                    <span>{i + 1}</span>
                  </button>
                  <span className="fl-edge" />
                  <div className="fl-fork">
                    {(['ifTrue', 'ifFalse'] as Side[]).map((side) => {
                      const b = st[side]
                      return (
                        <div key={side} className="fl-fork-row">
                          <span className={`fl-edge ${side === 'ifTrue' ? 'ok' : 'bad'}`} />
                          <span className={`fl-pill tiny ${side === 'ifTrue' ? 'ok' : 'bad'}`}>{side === 'ifTrue' ? 'true' : 'false'}</span>
                          {(b?.steps ?? []).map((bs, j) => (
                            <Fragment key={j}>
                              <span className="fl-edge" />
                              {node(keyOf({ i, side, j }), `t-${bs.type} small`, `Step ${i + 1}.${j + 1}: ${bs.name}`, (
                                <>
                                  <b>
                                    {i + 1}.{j + 1}
                                  </b>
                                  <span className="fl-node-name">{short(bs)}</span>
                                </>
                              ))}
                            </Fragment>
                          ))}
                          {b?.then === 'end' && (
                            <>
                              <span className="fl-edge" />
                              <span className="fl-end-chip">
                                <i aria-hidden="true" />
                                End · {b.endAs === 'done' ? 'done' : 'failed'}
                              </span>
                            </>
                          )}
                        </div>
                      )
                    })}
                  </div>
                </>
              ) : (
                node(String(i), `t-${st.type}`, `Step ${i + 1}: ${st.name}`, (
                  <>
                    <b>{i + 1}</b>
                    <span className="fl-node-name">{short(st)}</span>
                  </>
                ))
              )}
            </Fragment>
          ))}
          {!isGlobal && (
            <>
              <span className="fl-edge" />
              {node(
                'outcomes',
                'outcomes',
                'Outcomes',
                <>
                  <span className="fl-node-title">
                    <Icon name="flag" size={12} width={2.2} />
                    Outcomes
                  </span>
                  <span className="fl-dim">{(set.outcomes?.length ?? 0) + 1} rules</span>
                </>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  )

  const picked = refOf(pick)
  const pickedStep = picked ? readList(set, picked)[at(picked)] : undefined
  const mapEditor =
    pick === 'outcomes' && outcomesCard ? (
      outcomesCard
    ) : picked && pickedStep ? (
      <section className={`fl-card fl-picked t-${pickedStep.type}`} aria-label={`Step ${numOf(picked)}`}>
        <span className="fl-label">Step {numOf(picked)}</span>
        {stepEditor(picked, false)}
        {!picked.side && pickedStep.type === 'decision' && branches(picked.i)}
      </section>
    ) : (
      triggerCard
    )

  return (
    <main className="fl" aria-labelledby="fl-title">
      <div className="fl-head">
        <h2 id="fl-title">Flow</h2>
        <div className="fl-seg" role="group" aria-label="Flow view">
          <button type="button" aria-pressed={view === 'list'} className={view === 'list' ? 'on' : ''} onClick={() => setView('list')}>
            <Icon name="tickets" size={13} />
            List
          </button>
          <button type="button" aria-pressed={view === 'map'} className={view === 'map' ? 'on' : ''} onClick={() => setView('map')}>
            <Icon name="branch" size={13} />
            Flow map
          </button>
        </div>
      </div>
      {view === 'list' ? (
        <div className="fl-list">
          {triggerCard}
          <span className="fl-join" aria-hidden="true" />
          {stepsCard}
          {outcomesCard && (
            <>
              <span className="fl-join" aria-hidden="true" />
              {outcomesCard}
            </>
          )}
        </div>
      ) : (
        <div className="fl-list gap">
          {map}
          {mapEditor}
          <section className="fl-card fl-addbar" aria-label="Add to flow">
            <span className="fl-label">Add to flow</span>
            {addBar()}
            <span className="spacer" />
            {vars}
          </section>
        </div>
      )}
    </main>
  )
}
