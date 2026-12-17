import { useEffect, useRef, useState } from 'react'
import type { IssueComment, IssueDetail, IssueRelation, LinearIssue, Run } from '../../../shared/types'
import { cachedIssueDetail, useIssueDetail } from '../issueDetailCache'
import { duration, runColor, runLabel } from '../util'
import { Icon } from './Icons'
import { Avatar, DocIcon, MilestoneIcon, PRIORITY_LABEL, PriorityIcon, StatusIcon } from './LinearIcons'
import Markdown from './Markdown'
import RunDetails, { type RunDetailsProps } from './RunPanel'
import CostTab from './CostTab'
import PrStrip from './PrStrip'
import CodeReview from './CodeReview'
import TextEditor, { hasDraft } from './TextEditor'
import { refreshPrs } from '../prStatus'

// 'run', 'ticket', 'cost', 'review' (code review), 'spec' (the spec document, whichever it turns out to be) or a document id
export type PanelTab = string

interface Props extends RunDetailsProps {
  wide: boolean // docked beside the board; otherwise a drawer over it
  tabRequest: { tab: PanelTab; at: number } | null // set from the card menu ("Glimpse in Linear", "View spec")
  onOpenLinear(url: string): void
  onShowIssue?(identifier: string): boolean // select another ticket on the board; false when it isn't there
  latestRun?: Map<string, Run> // the newest run on each ticket, for the linked tickets
  onClose(): void
}

// One width for every tab, so opening the ticket or spec doesn't resize the panel. It is a share of
// the window (it grows on a wide screen), can be dragged by its left edge, or switched to the expanded
// width with the button in the header. Neither is remembered: each time the panel opens it starts at
// the normal width. Min and max are in pixels; the board keeps at least BOARD_MIN.
const WIDTH = { min: 380, max: 1100, def: 0.3125 } // about 600px on a 1920px screen
const EXPANDED_MAX = 1800
const BOARD_MIN = 520
function toPx(share: number, windowW: number): number {
  return Math.round(Math.max(WIDTH.min, Math.min(WIDTH.max, windowW - BOARD_MIN, share * windowW)))
}
function useWindowWidth(): number {
  const [w, setW] = useState(window.innerWidth)
  useEffect(() => {
    const on = (): void => setW(window.innerWidth)
    window.addEventListener('resize', on)
    return () => window.removeEventListener('resize', on)
  }, [])
  return w
}

const STATUS_TONE: Record<NonNullable<Props['run']>['status'], string> = {
  queued: 'queued',
  running: 'running',
  waiting: 'needs',
  done: 'done',
  failed: 'failed',
  stopped: 'idle'
}

const when = (iso: string): string => new Date(iso).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' })
const day = (iso: string): string => new Date(`${iso.slice(0, 10)}T12:00:00`).toLocaleDateString([], { month: 'short', day: 'numeric', year: 'numeric' })
const stateOf = (s: { name: string; type: string; color: string }) => ({ id: s.name, name: s.name, type: s.type, color: s.color, position: 0 })

// One side panel for the selected card: Run (steps, live log, actions), Ticket (Linear's description,
// sub-issues, comments, properties) and the ticket's documents (the spec). Linear is only asked for
// the ticket's details once the Ticket or a document tab is opened; after that they're cached.
export default function TicketPanel(props: Props): JSX.Element {
  const { issue, run, tabRequest, onOpenLinear, onClose, wide } = props
  const [tab, setTab] = useState<PanelTab>(tabRequest?.tab ?? 'run')
  useEffect(() => {
    if (tabRequest) setTab(tabRequest.tab)
  }, [tabRequest])
  // Another card: stay on the same kind of tab, but a document of the last ticket means "its spec".
  useEffect(() => {
    setTab((t) => (t === 'run' || t === 'ticket' || t === 'cost' || t === 'review' ? t : 'spec'))
  }, [issue?.id])
  // A ticket is "in a PR" while one of its pull requests is open (or a draft); merged or closed ones
  // have nothing left to review.
  const openPrs = (issue?.pullRequests ?? []).filter((p) => p.status === 'open' || p.status === 'draft')
  const inPr = openPrs.length > 0
  useEffect(() => {
    if (!inPr) setTab((t) => (t === 'review' ? 'run' : t))
  }, [inPr])
  const reviewing = !!issue && inPr && tab === 'review'
  const costing = !!issue && tab === 'cost'
  const linear = !!issue && tab !== 'run' && !costing && !reviewing

  const sig = issue ? JSON.stringify(issue) : ''
  // Details load only while a Linear tab is open (Ticket, a file). On the Run tab the Files list uses
  // the cached copy, plus the board's word that a spec exists; opening Files re-reads a stale copy.
  const { detail, error, loading, stale, reload } = useIssueDetail(issue?.id ?? null, sig, linear)
  const d = linear ? detail : cachedIssueDetail(issue?.id ?? null)

  // Refresh: the ticket from Linear (card and details) and its pull requests from GitHub, all at once.
  const [refreshing, setRefreshing] = useState(false)
  const [refreshError, setRefreshError] = useState<string | null>(null)
  useEffect(() => setRefreshError(null), [issue?.id])
  async function refreshAll(): Promise<void> {
    if (!issue) return
    setRefreshing(true)
    setRefreshError(null)
    try {
      const [synced] = await Promise.all([
        window.nightShift.syncIssue?.(issue.id) ?? Promise.resolve({ ok: true as const }),
        refreshPrs(issue.pullRequests.map((p) => p.url), true, true)
      ])
      if (synced && 'error' in synced) setRefreshError(synced.error)
      if (linear || d) reload()
    } catch (err) {
      setRefreshError((err as Error).message)
    } finally {
      setRefreshing(false)
    }
  }
  const busy = refreshing || (linear && loading)

  const windowW = useWindowWidth()
  const [share, setShare] = useState(WIDTH.def)
  const [expanded, setExpanded] = useState(false)
  const width = expanded ? Math.max(WIDTH.min, Math.min(EXPANDED_MAX, windowW - BOARD_MIN)) : toPx(share, windowW)
  function startResize(e: React.PointerEvent<HTMLDivElement>): void {
    e.preventDefault()
    const startX = e.clientX
    const startW = Math.min(width, WIDTH.max)
    const target = e.currentTarget
    target.setPointerCapture(e.pointerId)
    document.body.classList.add('resizing')
    // Dragging goes back to a normal width, starting from where the panel is now.
    setExpanded(false)
    const move = (ev: PointerEvent): void => {
      const w = Math.max(WIDTH.min, Math.min(WIDTH.max, window.innerWidth - BOARD_MIN, startW + (startX - ev.clientX)))
      setShare(w / window.innerWidth)
    }
    const up = (): void => {
      target.removeEventListener('pointermove', move)
      target.removeEventListener('pointerup', up)
      document.body.classList.remove('resizing')
    }
    target.addEventListener('pointermove', move)
    target.addEventListener('pointerup', up)
  }

  const docs = d?.documents ?? []
  const spec = docs.find((x) => /spec/i.test(x.title)) ?? docs[0]
  // Until the details are loaded the documents aren't known: offer "Spec" when the board says there is one.
  // Same when the cached details are older than the board's news (no documents yet, but the board has
  // seen one added since): the stale copy never hides a spec the board knows about.
  const docTabs = docs.length
    ? docs.map((x) => ({ id: x.id, title: x.title }))
    : (d ? issue?.hasSpec === true : issue?.hasSpec !== false) || tab === 'spec'
      ? [{ id: 'spec', title: 'Spec' }]
      : []
  const doc = tab === 'spec' ? spec : docs.find((x) => x.id === tab)
  const tabOn = (id: string): boolean => tab === id || (id !== 'run' && id !== 'ticket' && id !== 'cost' && id !== 'review' && doc?.id === id) || (id === 'spec' && tab === 'spec')
  const identifier = issue?.identifier ?? run?.identifier ?? ''
  const onFile = docTabs.some((x) => tabOn(x.id))
  const fileName = onFile ? (docTabs.find((x) => tabOn(x.id))?.title ?? '') : ''

  // Files: the ticket's documents (spec, plan, …) in one dropdown instead of a tab each.
  const filesBtn = useRef<HTMLButtonElement>(null)
  const [filesAt, setFilesAt] = useState<{ top: number; right: number } | null>(null)
  useEffect(() => {
    if (!filesAt) return
    const close = (e: Event): void => {
      if (e instanceof KeyboardEvent && e.key !== 'Escape') return
      if (e instanceof MouseEvent && (e.target as Element | null)?.closest?.('.files-menu, .files-tab')) return
      setFilesAt(null)
    }
    window.addEventListener('mousedown', close)
    window.addEventListener('keydown', close, true)
    window.addEventListener('resize', close)
    return () => {
      window.removeEventListener('mousedown', close)
      window.removeEventListener('keydown', close, true)
      window.removeEventListener('resize', close)
    }
  }, [filesAt])
  useEffect(() => setFilesAt(null), [issue?.id])
  function toggleFiles(): void {
    if (filesAt) return setFilesAt(null)
    if (issue && d && stale && !loading) reload() // only when the cached list may be out of date
    const r = filesBtn.current?.getBoundingClientRect()
    if (r) setFilesAt({ top: r.bottom + 6, right: window.innerWidth - r.right })
  }

  const title = d?.title ?? issue?.title ?? run?.title ?? ''

  // Editing the ticket (title and description) or the open document, in place of the view. A ticket or
  // document with unsaved text opens straight in the editor. Files dropped on the view open the editor
  // and upload into it.
  const editKey = issue && d ? (tab === 'ticket' ? `${issue.id}|ticket` : doc ? `${issue.id}|${doc.id}` : null) : null
  const [editOn, setEditOn] = useState<string | null>(null)
  const [dropped, setDropped] = useState<File[]>([])
  const [dropHover, setDropHover] = useState(false)
  const editing = !!editKey && (editOn === editKey || hasDraft(editKey))
  function startEdit(files: File[] = []): void {
    if (!editKey) return
    setDropped(files)
    setEditOn(editKey)
  }
  function endEdit(saved: boolean): void {
    setEditOn(null)
    setDropped([])
    if (saved) reload()
  }
  const dropProps = editKey && !editing
    ? {
        onDragOver: (e: React.DragEvent) => {
          if (![...e.dataTransfer.types].includes('Files')) return
          e.preventDefault()
          e.dataTransfer.dropEffect = 'copy'
          setDropHover(true)
        },
        onDragLeave: (e: React.DragEvent) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDropHover(false)
        },
        onDrop: (e: React.DragEvent) => {
          setDropHover(false)
          const files = [...e.dataTransfer.files]
          if (!files.length) return
          e.preventDefault()
          startEdit(files)
        }
      }
    : {}
  const tone = run ? STATUS_TONE[run.status] : 'idle'

  return (
    <aside
      className={`glimpse ticket-panel${wide ? '' : ' drawer'}${expanded ? ' expanded' : ''}`}
      style={wide ? { flexBasis: width, width, minWidth: Math.min(WIDTH.min, width) } : undefined}
      aria-label={`${identifier} details`}
    >
      {wide && <div className="glimpse-resize" role="separator" aria-orientation="vertical" aria-label="Resize" onPointerDown={startResize} />}
      {/* One header row: close on the left (away from the window buttons), the ticket and its status,
          then the tabs and refresh. */}
      <header className="glimpse-head panel-head">
        <button className="icon-btn panel-close" type="button" onClick={onClose} title="Close panel (Esc)" aria-label="Close panel">
          <svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            <path d="m6 7 5 5-5 5M13 7l5 5-5 5" />
          </svg>
        </button>
        <span className="panel-head-sep" aria-hidden="true" />
        <span className="mono panel-id">{identifier}</span>
        {(run || issue) && (
          <span className={`status-pill ${tone}`}>
            <span className="dot" style={{ background: run ? runColor[run.status] : 'currentColor' }} aria-hidden="true" />
            {run ? runLabel[run.status] : issue?.stateName}
          </span>
        )}
        <span className="spacer" />
        {issue && (
          <div className="seg-tabs" role="tablist" aria-label="Run, ticket and documents">
            <button type="button" role="tab" aria-selected={tab === 'run'} className={tab === 'run' ? 'on' : ''} onClick={() => setTab('run')}>
              Run
            </button>
            <button type="button" role="tab" aria-selected={tab === 'ticket'} className={tab === 'ticket' ? 'on' : ''} onClick={() => setTab('ticket')}>
              Ticket
            </button>
            <button type="button" role="tab" aria-selected={tab === 'cost'} className={tab === 'cost' ? 'on' : ''} onClick={() => setTab('cost')} title="What the agents' runs on this ticket cost">
              Cost
            </button>
            {docTabs.length > 0 && (
              <button
                ref={filesBtn}
                type="button"
                role="tab"
                aria-selected={onFile}
                aria-haspopup="menu"
                aria-expanded={!!filesAt}
                className={`files-tab${onFile ? ' on' : ''}`}
                onClick={toggleFiles}
                title={onFile ? `Files: ${fileName}` : "The ticket's files (spec, plan, …)"}
              >
                Files
                <svg width="10" height="10" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="m6 9 6 6 6-6" />
                </svg>
              </button>
            )}
            {/* Code review: last, set off by a thin divider, only while a pull request is open. */}
            {inPr && (
              <button type="button" role="tab" aria-selected={tab === 'review'} className={`cr-tab${tab === 'review' ? ' on' : ''}`} onClick={() => setTab('review')} title="Code review" aria-label="Code review">
                <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <circle cx="6" cy="6" r="2.5" />
                  <circle cx="18" cy="18" r="2.5" />
                  <path d="M6 8.5V21M13 6h3a2 2 0 0 1 2 2v7.5" />
                  <path d="m15.5 3.5-2.5 2.5 2.5 2.5" />
                </svg>
              </button>
            )}
          </div>
        )}
        {filesAt && (
          <div className="files-menu" role="menu" style={{ top: filesAt.top, right: filesAt.right }}>
            {docTabs.map((x) => (
              <button
                key={x.id}
                type="button"
                role="menuitemradio"
                aria-checked={tabOn(x.id)}
                className={tabOn(x.id) ? 'on' : ''}
                onClick={() => {
                  setTab(x.id)
                  setFilesAt(null)
                }}
                title={x.title}
              >
                <DocIcon />
                <span className="t">{x.title}</span>
                {tabOn(x.id) && (
                  <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.6" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                    <path d="m5 12 5 5 9-10" />
                  </svg>
                )}
              </button>
            ))}
          </div>
        )}
        <button
          className={`icon-btn bordered${expanded ? ' on' : ''}`}
          type="button"
          onClick={() => setExpanded(!expanded)}
          title={expanded ? 'Back to the normal width' : 'Make the panel wider'}
          aria-label={expanded ? 'Collapse panel' : 'Expand panel'}
          aria-pressed={expanded}
        >
          <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
            {expanded ? <path d="M4 14h6v6M20 10h-6V4M14 10l7-7M3 21l7-7" /> : <path d="M15 3h6v6M9 21H3v-6M21 3l-7 7M3 21l7-7" />}
          </svg>
        </button>
        {issue && (
          <button
            className={`icon-btn bordered${busy ? ' spinning' : ''}`}
            type="button"
            onClick={() => void refreshAll()}
            disabled={busy}
            title={busy ? 'Refreshing…' : 'Refresh this ticket from Linear and its pull request from GitHub'}
            aria-label="Refresh ticket and pull request"
          >
            <Icon name="refresh" size={14} />
          </button>
        )}
      </header>

      <div className="panel-titleblock">
        {refreshError && <div className="note warn">{refreshError}</div>}
        {title && <h2 className="panel-title">{title}</h2>}
        {issue && <PrStrip prs={issue.pullRequests} openUrl={onOpenLinear} />}
      </div>

      {!linear && !reviewing && !costing && <RunDetails {...props} />}
      {costing && issue && <CostTab issueId={issue.id} runs={props.history?.length ? props.history : run ? [run] : []} />}

      {reviewing && issue && (
        <div className="glimpse-body cr-panel" role="tabpanel">
          <CodeReview prs={openPrs} onOpen={onOpenLinear} actions={props.sets} onRun={(name) => props.onStart(issue.id, name)} />
        </div>
      )}

      {linear && issue && (
        <div className={`glimpse-body${editing ? ' editing' : ''}${dropHover ? ' drop-hover' : ''}`} role="tabpanel" {...dropProps}>
          {error && <div className="note warn">{d ? `Couldn't refresh from Linear: ${error}` : error}</div>}
          {!d && !error && <div className="empty">Loading {issue.identifier} from Linear…</div>}
          {d && editing && editKey && (
            <TextEditor
              key={editKey}
              issueId={issue.id}
              target={
                tab === 'ticket' || !doc
                  ? { key: editKey, kind: 'ticket', title: d.title, body: d.description }
                  : { key: editKey, kind: 'document', title: doc.title, body: doc.content }
              }
              pendingFiles={dropped}
              onSave={async (t, b, base, overwrite) => {
                const edit = { title: t, body: b, base, overwrite }
                const api = window.nightShift
                const r = tab === 'ticket' || !doc ? await api.editIssueText?.(issue.id, edit) : await api.editIssueDoc?.(issue.id, doc.id, edit)
                return r ?? { error: 'Editing needs a restart of Night Shift.' }
              }}
              onDone={endEdit}
            />
          )}
          {d && !editing && editKey && (
            <div className="edit-row">
              <span className="note">Drop images or files here to add them</span>
              <button type="button" className="btn small" onClick={() => startEdit()} title={tab === 'ticket' ? 'Edit the title and description' : `Edit ${doc?.title ?? 'this document'}`}>
                <svg width="13" height="13" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
                  <path d="M12 20h9M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z" />
                </svg>
                Edit
              </button>
            </div>
          )}
          {dropHover && <div className="te-drop">Drop to add to {tab === 'ticket' ? issue.identifier : (doc?.title ?? 'the document')}</div>}
          {d && !editing && tab === 'ticket' && <TicketDetails d={d} onOpen={onOpenLinear} onShow={props.onShowIssue} onOpenDoc={setTab} latestRun={props.latestRun} onOpenLog={props.onOpenLog} />}
          {d && !editing && tab !== 'ticket' && (
            <article className="glimpse-doc">
              {doc ? (
                <>
                  <h2 className="glimpse-title">{doc.title}</h2>
                  <div className="note">
                    Updated {when(doc.updatedAt)}
                    {doc.updatedBy ? ` by ${doc.updatedBy}` : ''}
                  </div>
                  {doc.content.trim() ? <Markdown text={doc.content} /> : <p className="note">This document is empty.</p>}
                </>
              ) : (
                <div className="empty">{d.documentsError ? `Couldn't read documents from Linear: ${d.documentsError}` : `No spec is attached to ${issue.identifier} yet.`}</div>
              )}
            </article>
          )}
        </div>
      )}
    </aside>
  )
}

const LINK_LABEL: Record<IssueRelation['kind'], string> = {
  parent: 'Parent',
  child: 'Sub-issue',
  'blocked-by': 'Blocked by',
  blocks: 'Blocks',
  duplicates: 'Duplicate of',
  'duplicated-by': 'Duplicated by',
  related: 'Related'
}
// "5m ago", "3h ago", "2d ago"
function ago(t: number): string {
  const m = Math.max(0, Math.round((Date.now() - t) / 60000))
  if (m < 1) return 'just now'
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  return h < 24 ? `${h}h ago` : `${Math.round(h / 24)}d ago`
}

// The newest Night Shift run on a linked ticket, under its row: action, status, when and how long.
// Opens the run's log.
function LinkRun({ run, onOpenLog }: { run: Run; onOpenLog?(runId: string): void }): JSX.Element {
  const live = run.status === 'running' || run.status === 'queued'
  const when = run.endedAt ?? run.startedAt ?? run.createdAt
  const took = run.startedAt ? duration(run.startedAt, run.endedAt) : ''
  // "Build · Running · for 4m 2s" while it goes; "Build · Failed · 3h ago · took 12m 5s" after.
  const text = [run.stepsName, runLabel[run.status], live ? (took ? `for ${took}` : '') : ago(when), !live && took ? `took ${took}` : ''].filter(Boolean).join(' · ')
  return (
    <button type="button" className="glimpse-link-run" onClick={() => onOpenLog?.(run.id)} disabled={!onOpenLog} title={`Latest run: ${text}. Open its log.`}>
      <span className="dot" style={{ background: runColor[run.status] }} aria-hidden="true" />
      <span className="t">{text}</span>
    </button>
  )
}

const isDone = (r: IssueRelation): boolean => r.issue.state.type === 'completed' || r.issue.state.type === 'canceled'

function TicketDetails({
  d,
  onOpen,
  onShow,
  onOpenDoc,
  latestRun,
  onOpenLog
}: {
  d: IssueDetail
  onOpen(url: string): void
  onShow?(identifier: string): boolean
  onOpenDoc(id: string): void
  latestRun?: Map<string, Run>
  onOpenLog?(runId: string): void
}): JSX.Element {
  const openUrl = (url: string) => () => onOpen(url)
  // A ticket on the board opens here; only one that isn't (done, hidden, filtered out) opens in Linear.
  const showTicket = (identifier: string, url: string) => () => onShow?.(identifier) || onOpen(url)
  const docs = d.documents ?? []
  // Linked tickets by kind, blockers first. Details from a main process older than this panel have
  // no links, so they're asked for on their own (the call behind a card's Relations list).
  const [extra, setExtra] = useState<IssueRelation[] | null>(null)
  useEffect(() => {
    setExtra(null)
    if (d.links || !window.nightShift.getIssueRelations) return
    let live = true
    void window.nightShift.getIssueRelations(d.id).then((r) => live && !('error' in r) && setExtra(r.filter((x) => x.kind !== 'child')))
    return () => {
      live = false
    }
  }, [d.id, d.links])
  const ORDER: IssueRelation['kind'][] = ['parent', 'blocked-by', 'blocks', 'duplicates', 'duplicated-by', 'related']
  const groups: [IssueRelation['kind'], IssueRelation[]][] = []
  for (const r of [...(d.links ?? extra ?? [])].sort((a, b) => ORDER.indexOf(a.kind) - ORDER.indexOf(b.kind))) {
    const g = groups.find(([k]) => k === r.kind)
    if (g) g[1].push(r)
    else groups.push([r.kind, [r]])
  }
  const roots = d.comments.filter((c) => !c.parentId || !d.comments.some((p) => p.id === c.parentId))
  const replies = (id: string): IssueComment[] => d.comments.filter((c) => c.parentId === id)
  return (
    <div className="glimpse-grid">
      <article className="glimpse-main">
        {d.description.trim() ? <Markdown text={d.description} /> : <p className="note">No description.</p>}

        {d.children.length > 0 && (
          <section className="glimpse-section">
            <h3>
              Sub-issues <span className="note">{d.children.filter((c) => c.state.type === 'completed' || c.state.type === 'canceled').length}/{d.children.length}</span>
            </h3>
            <ul className="glimpse-list">
              {d.children.map((c) => (
                <li key={c.identifier}>
                  <button type="button" onClick={showTicket(c.identifier, c.url)}>
                    <StatusIcon state={stateOf(c.state)} />
                    <span className="mono">{c.identifier}</span>
                    <span className="t">{c.title}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {groups.length > 0 && (
          <section className="glimpse-section">
            <h3>Linked tickets</h3>
            {groups.map(([kind, items]) => (
              <div key={kind} className={`glimpse-links${kind === 'blocked-by' && items.some((r) => !isDone(r)) ? ' blocking' : ''}`}>
                <div className="glimpse-links-kind">
                  {LINK_LABEL[kind]}
                  {kind === 'blocked-by' && <span className="note"> · {items.filter((r) => !isDone(r)).length ? `${items.filter((r) => !isDone(r)).length} open` : 'all done'}</span>}
                </div>
                <ul className="glimpse-list">
                  {items.map((r) => {
                    const lr = latestRun?.get(r.issue.id)
                    return (
                      <li key={r.issue.id}>
                        <button type="button" className={isDone(r) ? 'done' : undefined} onClick={showTicket(r.issue.identifier, r.issue.url)} title={`${r.issue.identifier} ${r.issue.title} (${r.issue.state.name})`}>
                          <StatusIcon state={stateOf(r.issue.state)} />
                          <span className="mono">{r.issue.identifier}</span>
                          <span className="t">{r.issue.title}</span>
                          <span className="note">{r.issue.state.name}</span>
                        </button>
                        {lr && <LinkRun run={lr} onOpenLog={onOpenLog} />}
                      </li>
                    )
                  })}
                </ul>
              </div>
            ))}
          </section>
        )}

        {docs.length > 0 && (
          <section className="glimpse-section">
            <h3>Documents</h3>
            <ul className="glimpse-list">
              {docs.map((x) => (
                <li key={x.id}>
                  <button type="button" onClick={() => onOpenDoc(x.id)}>
                    <DocIcon />
                    <span className="t">{x.title}</span>
                    <span className="note">updated {when(x.updatedAt)}</span>
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        {d.attachments.length > 0 && (
          <section className="glimpse-section">
            <h3>Links</h3>
            <ul className="glimpse-list">
              {d.attachments.map((a) => (
                <li key={a.url}>
                  <button type="button" onClick={openUrl(a.url)} title={a.url}>
                    <span className="t">{a.title || a.url}</span>
                    {a.subtitle && <span className="note">{a.subtitle}</span>}
                  </button>
                </li>
              ))}
            </ul>
          </section>
        )}

        <section className="glimpse-section">
          <h3>Activity</h3>
          <div className="note">
            Created {when(d.createdAt)}
            {d.creator ? ` by ${d.creator.name}` : ''} · updated {when(d.updatedAt)}
          </div>
          {roots.map((c) => (
            <div key={c.id} className="comment">
              <CommentView c={c} />
              {replies(c.id).map((r) => (
                <div key={r.id} className="comment reply">
                  <CommentView c={r} />
                </div>
              ))}
            </div>
          ))}
          {!roots.length && <div className="note">No comments.</div>}
        </section>
      </article>

      <aside className="glimpse-props" aria-label="Properties">
        <Prop label="Status">
          <StatusIcon state={stateOf(d.state)} /> {d.state.name}
        </Prop>
        <Prop label="Priority">
          <PriorityIcon priority={d.priority} /> {PRIORITY_LABEL[d.priority] ?? 'No priority'}
        </Prop>
        <Prop label="Assignee">
          <Avatar person={d.assignee} /> {d.assignee?.name ?? 'Unassigned'}
        </Prop>
        {d.estimate != null && <Prop label="Estimate">{d.estimate} points</Prop>}
        {d.labels.length > 0 && (
          <Prop label="Labels">
            <span className="glimpse-labels">
              {d.labels.map((l) => (
                <span key={l.id} className="chip">
                  <span className="dot" style={{ background: l.color }} /> {l.name}
                </span>
              ))}
            </span>
          </Prop>
        )}
        {d.project && (
          <Prop label="Project">
            <span className="dot" style={{ background: d.project.color }} /> {d.project.name}
          </Prop>
        )}
        {d.milestone && (
          <Prop label="Milestone">
            <MilestoneIcon /> {d.milestone.name}
          </Prop>
        )}
        {d.cycle && <Prop label="Cycle">{d.cycle.name || `Cycle ${d.cycle.number}`}</Prop>}
        {d.dueDate && <Prop label="Due">{day(d.dueDate)}</Prop>}
      </aside>
    </div>
  )
}

function Prop({ label, children }: { label: string; children: React.ReactNode }): JSX.Element {
  return (
    <div className="glimpse-prop">
      <div className="k">{label}</div>
      <div className="v">{children}</div>
    </div>
  )
}

function CommentView({ c }: { c: IssueComment }): JSX.Element {
  return (
    <>
      <div className="comment-head">
        <Avatar person={{ name: c.author, avatarUrl: c.avatarUrl }} />
        <b>{c.author}</b>
        <span className="note">{when(c.createdAt)}</span>
      </div>
      <Markdown text={c.body} />
    </>
  )
}
