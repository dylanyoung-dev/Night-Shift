import { Fragment, createContext, memo, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react'
import { pendingFeedback, type LinearPullRequest, type PrDraftComment, type PrFile, type PrFiles, type PrLineComment, type StepChoice } from '../../../shared/types'
import { refreshPrs, usePrStatus } from '../prStatus'
import { Icon } from './Icons'
import ActionMenu from './ActionMenu'
import Markdown from './Markdown'

// The Code review tab: the pull request's changed files from GitHub, each with its diff (unified or
// side by side), a list to jump between them, "Viewed" marks that clear when a file changes again,
// comments on a line, a range of lines or a whole file (like GitHub's diff view), and a footer that
// posts them. Fixing them is the ticket's review fix action (Run action); merging is the panel's Merge.
//
// Line comments: click the + beside a line to comment on it; shift-click another line on the same side
// of the same file to comment on the range. A file's Comment button comments on the whole file.
// Comments wait as drafts (kept if the panel closes) and go to GitHub together with the review. Nothing
// runs on its own: the footer's Run action starts the ticket's own review fix action when you're ready.

const filesCache = new Map<string, PrFiles>()
const BIG = 600 // diff lines; bigger files start folded

type Side = 'LEFT' | 'RIGHT'
type Draft = PrDraftComment & { id: string }
type Sel = { side: Side; start: number; end: number }

const VIEW_KEY = 'nightshift.reviewView'
const savedView = (): 'unified' | 'split' => {
  try {
    return localStorage.getItem(VIEW_KEY) === 'split' ? 'split' : 'unified'
  } catch {
    return 'unified'
  }
}
function readJson<T>(key: string, fallback: T): T {
  try {
    const v = localStorage.getItem(key)
    return v ? (JSON.parse(v) as T) : fallback
  } catch {
    return fallback
  }
}
function writeJson(key: string, v: unknown): void {
  try {
    localStorage.setItem(key, JSON.stringify(v))
  } catch {
    /* per-viewer nicety only */
  }
}

// Viewed marks: per pull request, the file path and a hash of its diff, so a new push un-marks it.
const viewedKey = (url: string): string => `nightshift.viewed.${url}`
const draftsKey = (url: string): string => `nightshift.reviewDrafts.${url}`
function hash(s: string): string {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return (h >>> 0).toString(36)
}
const fileSig = (f: PrFile): string => hash(`${f.status}|${f.patch ?? ''}|${f.additions}|${f.deletions}`)

// ---- diff parsing ----
type Line = { kind: 'ctx' | 'add' | 'del' | 'hunk' | 'note'; text: string; old?: number; new?: number }
function parsePatch(patch: string): Line[] {
  const out: Line[] = []
  let o = 0
  let n = 0
  for (const raw of patch.split('\n')) {
    const h = /^@@ -(\d+)(?:,\d+)? \+(\d+)(?:,\d+)? @@(.*)$/.exec(raw)
    if (h) {
      o = Number(h[1])
      n = Number(h[2])
      out.push({ kind: 'hunk', text: raw })
      continue
    }
    const c = raw[0]
    const text = raw.slice(1)
    if (c === '+') out.push({ kind: 'add', text, new: n++ })
    else if (c === '-') out.push({ kind: 'del', text, old: o++ })
    else if (c === '\\') out.push({ kind: 'note', text: raw.slice(2) })
    else out.push({ kind: 'ctx', text, old: o++, new: n++ })
  }
  return out
}
// Side by side: removed and added lines in a run are paired row by row.
type Row = { left?: Line; right?: Line; hunk?: Line }
function toRows(lines: Line[]): Row[] {
  const rows: Row[] = []
  let dels: Line[] = []
  let adds: Line[] = []
  const flush = (): void => {
    for (let i = 0; i < Math.max(dels.length, adds.length); i++) rows.push({ left: dels[i], right: adds[i] })
    dels = []
    adds = []
  }
  for (const l of lines) {
    if (l.kind === 'del') dels.push(l)
    else if (l.kind === 'add') adds.push(l)
    else {
      flush()
      if (l.kind === 'hunk' || l.kind === 'note') rows.push({ hunk: l })
      else rows.push({ left: l, right: l })
    }
  }
  flush()
  return rows
}
// The line a diff line is commented on: removed lines on the old side, the rest on the new side.
const anchorOf = (l: Line): { side: Side; line: number } | null =>
  l.kind === 'del' && l.old ? { side: 'LEFT', line: l.old } : (l.kind === 'add' || l.kind === 'ctx') && l.new ? { side: 'RIGHT', line: l.new } : null
const key = (side: Side, line: number): string => `${side}:${line}`

const STATUS: Record<PrFile['status'], { letter: string; tone: string; label: string }> = {
  added: { letter: 'A', tone: 'add', label: 'Added' },
  removed: { letter: 'D', tone: 'del', label: 'Deleted' },
  modified: { letter: 'M', tone: 'mod', label: 'Modified' },
  changed: { letter: 'M', tone: 'mod', label: 'Changed' },
  renamed: { letter: 'R', tone: 'ren', label: 'Renamed' },
  copied: { letter: 'C', tone: 'ren', label: 'Copied' },
  unchanged: { letter: '·', tone: 'mod', label: 'Unchanged' }
}

// The changed files as folders, like GitHub's file tree: folders first, then files, each A–Z, and a
// folder holding just one folder (and no files) shown as one row ("apps/orchestrator").
export type TreeNode = { kind: 'dir'; name: string; path: string; children: TreeNode[] } | { kind: 'file'; name: string; file: PrFile }
export function fileTree(files: PrFile[]): TreeNode[] {
  type Dir = { dirs: Map<string, Dir>; files: PrFile[] }
  const root: Dir = { dirs: new Map(), files: [] }
  for (const f of files) {
    const parts = f.path.split('/')
    let d = root
    for (const p of parts.slice(0, -1)) {
      if (!d.dirs.has(p)) d.dirs.set(p, { dirs: new Map(), files: [] })
      d = d.dirs.get(p)!
    }
    d.files.push(f)
  }
  const cmp = (a: string, b: string): number => a.localeCompare(b, undefined, { sensitivity: 'base', numeric: true })
  const build = (d: Dir, at: string): TreeNode[] => [
    ...[...d.dirs.entries()]
      .sort(([a], [b]) => cmp(a, b))
      .map(([name, sub]): TreeNode => {
        let label = name
        let path = at ? `${at}/${name}` : name
        while (sub.files.length === 0 && sub.dirs.size === 1) {
          const [[n, only]] = [...sub.dirs.entries()]
          label += `/${n}`
          path += `/${n}`
          sub = only
        }
        return { kind: 'dir', name: label, path, children: build(sub, path) }
      }),
    ...[...d.files].sort((a, b) => cmp(a.path, b.path)).map((f): TreeNode => ({ kind: 'file', name: f.path.slice(f.path.lastIndexOf('/') + 1), file: f }))
  ]
  return build(root, '')
}
const treeFiles = (nodes: TreeNode[]): PrFile[] => nodes.flatMap((n) => (n.kind === 'file' ? [n.file] : treeFiles(n.children)))

const ago = (iso: string): string => {
  const s = (Date.now() - new Date(iso).getTime()) / 1000
  if (!Number.isFinite(s)) return ''
  if (s < 60) return 'just now'
  if (s < 3600) return `${Math.floor(s / 60)}m ago`
  if (s < 86400) return `${Math.floor(s / 3600)}h ago`
  return new Date(iso).toLocaleDateString([], { month: 'short', day: 'numeric' })
}

interface CodeReviewProps {
  prs: LinearPullRequest[]
  onOpen(url: string): void
  actions?: StepChoice[] // the ticket's actions, to start the review fix once the comments are in
  onRun?(name: string): void
}

export default function CodeReview({ prs, onOpen, actions, onRun }: CodeReviewProps): JSX.Element {
  const usable = prs.filter((p) => /github\.com\/.+\/pull\/\d+/.test(p.url))
  const pick = (): string => (usable.find((p) => p.status === 'open' || p.status === 'draft') ?? usable[usable.length - 1])?.url ?? ''
  const [url, setUrl] = useState(pick)
  useEffect(() => {
    if (!usable.some((p) => p.url === url)) setUrl(pick())
  }, [usable.map((p) => p.url).join(' ')]) // eslint-disable-line react-hooks/exhaustive-deps

  const [data, setData] = useState<PrFiles | null>(() => filesCache.get(url) ?? null)
  const [error, setError] = useState<string | null>(null)
  const [loading, setLoading] = useState(false)
  async function load(force = false): Promise<void> {
    if (!url) return
    if (!force && filesCache.has(url)) {
      setData(filesCache.get(url) ?? null)
      return
    }
    setLoading(true)
    setError(null)
    try {
      const r = (await window.nightShift.getPrFiles?.(url)) ?? { error: 'Code review needs a newer build of Night Shift.' }
      if ('error' in r) setError(r.error)
      else {
        filesCache.set(url, r)
        setData(r)
      }
    } catch (err) {
      setError((err as Error).message)
    } finally {
      setLoading(false)
    }
  }
  useEffect(() => {
    setData(filesCache.get(url) ?? null)
    void load()
  }, [url]) // eslint-disable-line react-hooks/exhaustive-deps
  // New commits on the branch (a review fix pushed): the saved diff is out of date, so fetch it again.
  const headSha = usePrStatus(url || undefined).status?.headSha
  useEffect(() => {
    if (headSha && data && data.url === url && data.headSha && data.headSha !== headSha && !loading) void load(true)
  }, [headSha, data?.headSha]) // eslint-disable-line react-hooks/exhaustive-deps

  const [view, setViewState] = useState(savedView)
  const setView = (v: 'unified' | 'split'): void => {
    setViewState(v)
    try {
      localStorage.setItem(VIEW_KEY, v)
    } catch {
      /* per-viewer nicety only */
    }
  }

  const [viewed, setViewed] = useState<Record<string, string>>(() => readJson(viewedKey(url), {}))
  useEffect(() => setViewed(readJson(viewedKey(url), {})), [url])
  const isViewed = (f: PrFile): boolean => viewed[f.path] === fileSig(f)
  // Callbacks the diffs get are stable, so a diff only redraws when its own file, comments or marks
  // change: a big pull request has thousands of rows, and the panel redraws often (a run's live log).
  const toggleViewed = useCallback(
    (f: PrFile): void =>
      setViewed((prev) => {
        const next = { ...prev }
        if (prev[f.path] === fileSig(f)) delete next[f.path]
        else next[f.path] = fileSig(f)
        writeJson(viewedKey(url), next)
        return next
      }),
    [url]
  )

  // Draft line comments, kept per pull request until the review is sent.
  const [drafts, setDraftsState] = useState<Draft[]>(() => readJson(draftsKey(url), []))
  useEffect(() => setDraftsState(readJson(draftsKey(url), [])), [url])
  const setDrafts = useCallback(
    (change: (prev: Draft[]) => Draft[]): void =>
      setDraftsState((prev) => {
        const next = change(prev)
        writeJson(draftsKey(url), next)
        return next
      }),
    [url]
  )
  const addDraft = useCallback((d: PrDraftComment): void => setDrafts((prev) => [...prev, { ...d, id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}` }]), [setDrafts])
  const removeDraft = useCallback((id: string): void => setDrafts((prev) => prev.filter((d) => d.id !== id)), [setDrafts])

  const [filter, setFilter] = useState('')
  const files = useMemo(() => treeFiles(fileTree(data?.files ?? [])), [data])
  const q = filter.trim().toLowerCase()
  const tree = useMemo(() => fileTree(q ? files.filter((f) => f.path.toLowerCase().includes(q)) : files), [files, q])
  const shown = useMemo(() => treeFiles(tree), [tree]) // in the tree's order, so the diffs read top to bottom like the list
  // Folded folders, per pull request for as long as the panel lives. A filter shows everything it finds.
  const [folded, setFolded] = useState<Set<string>>(new Set())
  useEffect(() => setFolded(new Set()), [url])
  const toggleFold = (path: string): void => {
    const next = new Set(folded)
    if (next.has(path)) next.delete(path)
    else next.add(path)
    setFolded(next)
  }
  const viewedCount = files.filter(isViewed).length
  const commentsByPath = useMemo(() => {
    const m = new Map<string, PrLineComment[]>()
    for (const c of data?.comments ?? []) m.set(c.path, [...(m.get(c.path) ?? []), c])
    return m
  }, [data])

  const [current, setCurrent] = useState<string | null>(null)
  const bodyRef = useRef<HTMLDivElement>(null)
  function jump(path: string): void {
    setCurrent(path)
    const box = bodyRef.current
    const el = box?.querySelector<HTMLElement>(`[data-file="${CSS.escape(path)}"]`)
    if (box && el) box.scrollTo({ top: el.offsetTop - box.offsetTop - 8, behavior: 'smooth' })
  }

  // Editors with typed text not yet added; the count is only for the label beside Post comments.
  const [unsavedCount, setUnsavedCount] = useState(0)
  const unsaved = useMemo<Unsaved>(() => {
    const all: Unsaved['all'] = new Map()
    return { all, changed: () => setUnsavedCount([...all.values()].filter((e) => e.get()).length) }
  }, [])

  if (!usable.length) return <div className="empty">No pull request is linked to this ticket yet, so there&apos;s nothing to review.</div>

  return (
    <UnsavedCtx.Provider value={unsaved}>
    <div className="cr">
      <div className="cr-top">
        {usable.length > 1 && (
          <div className="seg-tabs cr-prs" role="tablist" aria-label="Pull request">
            {usable.map((p) => (
              <button key={p.url} type="button" role="tab" aria-selected={p.url === url} className={p.url === url ? 'on' : ''} onClick={() => setUrl(p.url)}>
                #{p.number}
              </button>
            ))}
          </div>
        )}
        {data && (
          <span className="cr-sum">
            <span className="mono">{data.headRef}</span> → <span className="mono">{data.baseRef}</span>
            <span className="cr-dot">·</span>
            {data.changedFiles} {data.changedFiles === 1 ? 'file' : 'files'}
            <span className="cr-add">+{data.additions}</span>
            <span className="cr-del">−{data.deletions}</span>
            <span className="cr-dot">·</span>
            {viewedCount}/{files.length} viewed
          </span>
        )}
        <span className="spacer" />
        <div className="seg-tabs" role="radiogroup" aria-label="Diff layout">
          <button type="button" role="radio" aria-checked={view === 'unified'} className={view === 'unified' ? 'on' : ''} onClick={() => setView('unified')}>
            Unified
          </button>
          <button type="button" role="radio" aria-checked={view === 'split'} className={view === 'split' ? 'on' : ''} onClick={() => setView('split')}>
            Split
          </button>
        </div>
        <button className={`icon-btn bordered${loading ? ' spinning' : ''}`} type="button" onClick={() => void load(true)} disabled={loading} title="Reload the changes and comments from GitHub" aria-label="Reload changes">
          <Icon name="refresh" size={14} />
        </button>
      </div>

      {error && <div className="note warn cr-msg">{error}</div>}
      {!data && !error && <div className="empty cr-msg">Loading the changes from GitHub…</div>}

      {data && (
        <div className="cr-body">
          <div className="cr-list">
            <input className="cr-filter" type="search" placeholder="Filter files" value={filter} onChange={(e) => setFilter(e.target.value)} aria-label="Filter files" />
            <ul className="cr-tree" role="tree" aria-label="Changed files">
              {(function rows(nodes: TreeNode[], depth: number): JSX.Element[] {
                return nodes.flatMap((n) => {
                  const pad = { paddingLeft: 6 + depth * 14 }
                  if (n.kind === 'dir') {
                    const isOpen = !!q || !folded.has(n.path)
                    const all = treeFiles(n.children)
                    return [
                      <li key={`d:${n.path}`} role="treeitem" aria-expanded={isOpen} className={`cr-dir-row${all.every(isViewed) ? ' viewed' : ''}`}>
                        <button type="button" style={pad} onClick={() => toggleFold(n.path)} title={n.path}>
                          <svg className="cr-tree-chev" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ transform: isOpen ? 'rotate(90deg)' : undefined }}>
                            <path d="m9 6 6 6-6 6" />
                          </svg>
                          <Icon name="folder" size={14} />
                          <span className="cr-name">
                            <span className="cr-base">{n.name}</span>
                          </span>
                          {!isOpen && <span className="cr-dir">{all.length}</span>}
                        </button>
                      </li>,
                      ...(isOpen ? rows(n.children, depth + 1) : [])
                    ]
                  }
                  const f = n.file
                  const st = STATUS[f.status]
                  const notes = drafts.filter((d) => d.path === f.path).length + (commentsByPath.get(f.path)?.length ?? 0)
                  return [
                    <li key={f.path} role="treeitem" className={`${current === f.path ? 'on' : ''}${isViewed(f) ? ' viewed' : ''}`}>
                      <button type="button" style={{ paddingLeft: 6 + depth * 14 + 18 }} onClick={() => jump(f.path)} title={f.previousPath ? `${f.previousPath} → ${f.path}` : f.path}>
                        <span className={`cr-st ${st.tone}`} title={st.label}>
                          {st.letter}
                        </span>
                        <span className="cr-name">
                          <span className="cr-base">{n.name}</span>
                        </span>
                        {notes > 0 && (
                          <span className="cr-notes" title={`${notes} comment${notes === 1 ? '' : 's'}`}>
                            {notes}
                          </span>
                        )}
                        <span className="cr-n">
                          {f.additions > 0 && <span className="cr-add">+{f.additions}</span>}
                          {f.deletions > 0 && <span className="cr-del">−{f.deletions}</span>}
                        </span>
                      </button>
                    </li>
                  ]
                })
              })(tree, 0)}
              {!shown.length && <li className="note">No files match.</li>}
            </ul>
          </div>

          <div className="cr-files" ref={bodyRef}>
            {shown.map((f) => (
              <FileDiff
                key={`${url}|${f.path}`}
                file={f}
                view={view}
                viewed={isViewed(f)}
                onViewed={toggleViewed}
                comments={commentsByPath.get(f.path)}
                drafts={drafts}
                onAddDraft={addDraft}
                onRemoveDraft={removeDraft}
              />
            ))}
          </div>
        </div>
      )}

      {data && (
        <ReviewBox
          key={url}
          url={url}
          commitId={data.headSha}
          drafts={drafts}
          unsaved={unsaved}
          unsavedCount={unsavedCount}
          pending={pendingFeedback(data)}
          actions={actions}
          onRun={onRun}
          onSent={() => {
            setDrafts(() => [])
            void load(true)
          }}
          onOpen={onOpen}
        />
      )}
    </div>
    </UnsavedCtx.Provider>
  )
}

interface FileDiffProps {
  file: PrFile
  view: 'unified' | 'split'
  viewed: boolean
  onViewed(f: PrFile): void
  comments?: PrLineComment[]
  drafts: Draft[]
  onAddDraft(d: PrDraftComment): void
  onRemoveDraft(id: string): void
}

const FileDiff = memo(function FileDiff({ file, view, viewed, onViewed, comments, drafts: allDrafts, onAddDraft, onRemoveDraft }: FileDiffProps): JSX.Element {
  const lines = useMemo(() => (file.patch ? parsePatch(file.patch) : []), [file.patch])
  const [open, setOpen] = useState(!viewed && lines.length <= BIG)
  useEffect(() => {
    if (viewed) setOpen(false)
  }, [viewed])
  const drafts = useMemo(() => allDrafts.filter((d) => d.path === file.path), [allDrafts, file.path])

  // The line or range being commented on; the editor opens under its last line.
  const [sel, setSel] = useState<Sel | null>(null)
  function pickLine(side: Side, line: number, extend: boolean): void {
    if (extend && sel && sel.side === side) setSel({ side, start: Math.min(sel.start, line), end: Math.max(sel.end, line) })
    else setSel({ side, start: line, end: line })
  }
  const inSel = (side: Side, line?: number): boolean => !!sel && !!line && sel.side === side && line >= sel.start && line <= sel.end

  // Threads (existing comments and replies) and drafts, by the line they end on.
  const threads = useMemo(() => {
    const m = new Map<string, PrLineComment[][]>()
    const all = comments ?? []
    for (const c of all) {
      if (c.replyTo || c.line === null || c.onFile) continue
      const thread = [c, ...all.filter((r) => r.replyTo === c.id).sort((a, b) => a.createdAt.localeCompare(b.createdAt))]
      const k = key(c.side, c.line)
      m.set(k, [...(m.get(k) ?? []), thread])
    }
    return m
  }, [comments])
  const outdated = (comments ?? []).filter((c) => !c.replyTo && c.line === null && !c.onFile).length
  const draftsAt = (k: string): Draft[] => drafts.filter((d) => !d.onFile && key(d.side, d.line) === k)

  // Comments on the whole file (not a line): GitHub's, the drafts, and the editor, under the header.
  const [fileEditor, setFileEditor] = useState(false)
  const fileThreads = useMemo(() => {
    const all = comments ?? []
    return all.filter((c) => c.onFile && !c.replyTo).map((c) => [c, ...all.filter((r) => r.replyTo === c.id).sort((a, b) => a.createdAt.localeCompare(b.createdAt))])
  }, [comments])
  const fileDrafts = drafts.filter((d) => d.onFile)
  const fileNotes =
    fileThreads.length || fileDrafts.length || fileEditor ? (
      <div className="cr-extras cr-file-notes">
        {fileThreads.map((t) => (
          <Thread key={`t${t[0].id}`} thread={t} />
        ))}
        {fileDrafts.map((d) => (
          <DraftCard key={`d${d.id}`} draft={d} onRemove={() => onRemoveDraft(d.id)} />
        ))}
        {fileEditor && (
          <Editor
            label="Whole file"
            placeholder="Comment on this file (Markdown)…"
            make={(body) => ({ path: file.path, side: 'RIGHT', line: 0, onFile: true, body })}
            onCancel={() => setFileEditor(false)}
            onAdd={(body) => {
              onAddDraft({ path: file.path, side: 'RIGHT', line: 0, onFile: true, body })
              setFileEditor(false)
            }}
          />
        )}
      </div>
    ) : null

  // What goes under a row: threads, drafts and the editor, for each anchor the row has.
  function extras(keys: string[]): JSX.Element | null {
    const items: JSX.Element[] = []
    for (const k of keys) {
      for (const t of threads.get(k) ?? []) items.push(<Thread key={`t${t[0].id}`} thread={t} />)
      for (const d of draftsAt(k)) items.push(<DraftCard key={`d${d.id}`} draft={d} onRemove={() => onRemoveDraft(d.id)} />)
      if (sel && key(sel.side, sel.end) === k) {
        items.push(
          <Editor
            key="editor"
            label={rangeLabel(sel.side, sel.start, sel.end)}
            hint="shift-click another line to change the range"
            make={(body) => ({ path: file.path, side: sel.side, line: sel.end, ...(sel.start < sel.end ? { startLine: sel.start, startSide: sel.side } : {}), body })}
            onCancel={() => setSel(null)}
            onAdd={(body) => {
              onAddDraft({ path: file.path, side: sel.side, line: sel.end, ...(sel.start < sel.end ? { startLine: sel.start, startSide: sel.side } : {}), body })
              setSel(null)
            }}
          />
        )
      }
    }
    return items.length ? <div className="cr-extras">{items}</div> : null
  }

  const st = STATUS[file.status]
  const noteCount = drafts.length + (comments?.length ?? 0)
  // Nothing under the header (folded, no file comments): it drops its bottom line.
  const bare = !open && !fileNotes && !(file.patch && lines.length > BIG && !viewed)
  return (
    <section className={`cr-file${viewed ? ' viewed' : ''}${bare ? ' bare' : ''}`} data-file={file.path}>
      <header className="cr-file-head">
        <button type="button" className="cr-fold" onClick={() => setOpen(!open)} aria-expanded={open} aria-label={open ? 'Fold diff' : 'Show diff'}>
          <svg width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2.4" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" style={{ transform: open ? 'rotate(90deg)' : undefined }}>
            <path d="m9 6 6 6-6 6" />
          </svg>
        </button>
        <span className={`cr-st ${st.tone}`} title={st.label}>
          {st.letter}
        </span>
        <span className="cr-path mono" title={file.path}>
          {file.previousPath ? (
            <>
              <span className="cr-dir">{file.previousPath} → </span>
              {file.path}
            </>
          ) : (
            file.path
          )}
        </span>
        {noteCount > 0 && (
          <span className="cr-notes" title={`${noteCount} comment${noteCount === 1 ? '' : 's'}${outdated ? `, ${outdated} outdated` : ''}`}>
            {noteCount}
          </span>
        )}
        <span className="cr-n">
          {file.additions > 0 && <span className="cr-add">+{file.additions}</span>}
          {file.deletions > 0 && <span className="cr-del">−{file.deletions}</span>}
        </span>
        <button type="button" className={`cr-file-comment${fileEditor ? ' on' : ''}`} onClick={() => setFileEditor(true)} disabled={fileEditor} title="Comment on this file as a whole, not a line">
          <Icon name="chat" size={13} />
          <span>Comment</span>
        </button>
        <label className="cr-viewed">
          <input type="checkbox" checked={viewed} onChange={() => onViewed(file)} />
          Viewed
        </label>
      </header>
      {fileNotes}
      {open &&
        (file.patch ? (
          <div className="cr-diff-wrap">
            {view === 'split' ? (
              <SplitDiff lines={lines} inSel={inSel} pick={pickLine} extras={extras} />
            ) : (
              <UnifiedDiff lines={lines} inSel={inSel} pick={pickLine} extras={extras} />
            )}
          </div>
        ) : (
          <div className="cr-nodiff note">{file.status === 'removed' ? 'File deleted.' : file.additions + file.deletions === 0 ? 'No text changes (binary file, or only renamed).' : "GitHub didn't send this diff because it's too big."}</div>
        ))}
      {open && outdated > 0 && <div className="cr-nodiff note">{outdated === 1 ? '1 comment is' : `${outdated} comments are`} on code that has changed since, so not shown here.</div>}
      {!open && file.patch && lines.length > BIG && !viewed && (
        <button type="button" className="cr-nodiff cr-load" onClick={() => setOpen(true)}>
          Large diff ({lines.length} lines). Show it
        </button>
      )}
    </section>
  )
})

interface DiffProps {
  lines: Line[]
  inSel(side: Side, line?: number): boolean
  pick(side: Side, line: number, extend: boolean): void
  extras(keys: string[]): JSX.Element | null
}

// The + that starts a comment; shift-click extends the selection to a range.
function AddBtn({ side, line, pick }: { side: Side; line: number; pick: DiffProps['pick'] }): JSX.Element {
  return (
    <button
      type="button"
      className="cr-add-btn"
      onClick={(e) => pick(side, line, e.shiftKey)}
      title="Comment on this line (shift-click another line for a range)"
      aria-label={`Comment on line ${line}`}
    >
      +
    </button>
  )
}

function UnifiedDiff({ lines, inSel, pick, extras }: DiffProps): JSX.Element {
  return (
    <table className="cr-diff unified">
      <tbody>
        {lines.map((l, i) => {
          if (l.kind === 'hunk' || l.kind === 'note')
            return (
              <tr key={i} className={l.kind}>
                <td className="ln" />
                <td className="ln" />
                <td className="cr-code">{l.text}</td>
              </tr>
            )
          const a = anchorOf(l)
          const keys = a ? [key(a.side, a.line), ...(l.kind === 'ctx' && l.old ? [key('LEFT', l.old)] : [])] : []
          const more = extras(keys)
          return (
            <Fragment key={i}>
              <tr className={`${l.kind}${a && inSel(a.side, a.line) ? ' sel' : ''}`}>
                <td className="ln">{l.old ?? ''}</td>
                <td className="ln">{l.new ?? ''}</td>
                <td className="cr-code">
                  {a && <AddBtn side={a.side} line={a.line} pick={pick} />}
                  <span className="sign">{l.kind === 'add' ? '+' : l.kind === 'del' ? '−' : ' '}</span>
                  {l.text}
                </td>
              </tr>
              {more && (
                <tr className="cr-extra-row">
                  <td colSpan={3}>{more}</td>
                </tr>
              )}
            </Fragment>
          )
        })}
      </tbody>
    </table>
  )
}

function SplitDiff({ lines, inSel, pick, extras }: DiffProps): JSX.Element {
  const rows = useMemo(() => toRows(lines), [lines])
  const side = (l: Line | undefined, which: Side): JSX.Element[] => {
    const tone = !l ? 'empty' : l.kind === 'ctx' ? 'ctx' : l.kind
    const num = l ? (which === 'LEFT' ? l.old : l.new) : undefined
    const sel = inSel(which, num) ? ' sel' : ''
    return [
      <td key={`${which}n`} className={`ln ${tone}${sel}`}>
        {num ?? ''}
      </td>,
      <td key={`${which}c`} className={`cr-code ${tone}${sel}`}>
        {l && num ? <AddBtn side={which} line={num} pick={pick} /> : null}
        {l?.text ?? ''}
      </td>
    ]
  }
  return (
    <table className="cr-diff split">
      <colgroup>
        <col className="lnc" />
        <col />
        <col className="lnc" />
        <col />
      </colgroup>
      <tbody>
        {rows.map((r, i) => {
          if (r.hunk)
            return (
              <tr key={i} className={r.hunk.kind}>
                <td className="ln" />
                <td className="cr-code" colSpan={3}>
                  {r.hunk.text}
                </td>
              </tr>
            )
          const keys = [...(r.left?.old ? [key('LEFT', r.left.old)] : []), ...(r.right?.new ? [key('RIGHT', r.right.new)] : [])]
          const more = extras(keys)
          return (
            <Fragment key={i}>
              <tr>
                {side(r.left, 'LEFT')}
                {side(r.right, 'RIGHT')}
              </tr>
              {more && (
                <tr className="cr-extra-row">
                  <td colSpan={4}>{more}</td>
                </tr>
              )}
            </Fragment>
          )
        })}
      </tbody>
    </table>
  )
}

const rangeLabel = (side: Side, start: number | undefined, end: number): string =>
  `${start && start < end ? `Lines ${start}–${end}` : `Line ${end}`}${side === 'LEFT' ? ' (old)' : ''}`

function Thread({ thread }: { thread: PrLineComment[] }): JSX.Element {
  const root = thread[0]
  return (
    <div className="cr-thread">
      <div className="cr-thread-range">{root.onFile ? 'Whole file' : rangeLabel(root.side, root.startLine ?? undefined, root.line ?? 0)}</div>
      {thread.map((c) => (
        <div key={c.id} className="cr-comment">
          <div className="cr-comment-head">
            <strong>{c.author || 'Someone'}</strong>
            <span className="note">{ago(c.createdAt)}</span>
          </div>
          <div className="cr-comment-body">
            <Markdown text={c.body} />
          </div>
        </div>
      ))}
    </div>
  )
}

function DraftCard({ draft, onRemove }: { draft: Draft; onRemove(): void }): JSX.Element {
  return (
    <div className="cr-thread draft">
      <div className="cr-thread-range">
        <span className="cr-pending">Pending</span>
        {draft.onFile ? 'Whole file' : rangeLabel(draft.side, draft.startLine, draft.line)}
        <span className="spacer" />
        <button type="button" className="cr-link" onClick={onRemove}>
          Delete
        </button>
      </div>
      <div className="cr-comment-body">
        <Markdown text={draft.body} />
      </div>
    </div>
  )
}

// Comments typed into an editor but not yet added with "Add to review". Post comments sends them too
// (and closes their editors), and the count beside it includes them: typing a comment is enough.
interface Unsaved {
  all: Map<number, { get(): PrDraftComment | null; close(): void }>
  changed(): void
}
const UnsavedCtx = createContext<Unsaved | null>(null)
let editorSeq = 0

interface EditorProps {
  label: string
  hint?: string
  placeholder?: string
  make(body: string): PrDraftComment // the draft this editor's text becomes
  onCancel(): void
  onAdd(body: string): void
}

function Editor({ label, hint, placeholder, make, onCancel, onAdd }: EditorProps): JSX.Element {
  // Uncontrolled: React writing the text back on each key also resets the textarea's default text, a DOM
  // change that has the browser re-check styles across the whole diff. Only "is it empty" is kept here.
  const [empty, setEmpty] = useState(true)
  const ref = useRef<HTMLTextAreaElement>(null)
  useEffect(() => ref.current?.focus(), [])
  const text = (): string => ref.current?.value.trim() ?? ''
  const latest = useRef({ make, onCancel })
  latest.current = { make, onCancel }
  const unsaved = useContext(UnsavedCtx)
  const [id] = useState(() => ++editorSeq)
  useEffect(() => {
    if (!unsaved) return
    unsaved.all.set(id, { get: () => (text() ? latest.current.make(text()) : null), close: () => latest.current.onCancel() })
    return () => {
      unsaved.all.delete(id)
      unsaved.changed()
    }
  }, [unsaved, id]) // eslint-disable-line react-hooks/exhaustive-deps
  useEffect(() => unsaved?.changed(), [empty, unsaved])
  return (
    <div className="cr-thread editor">
      <div className="cr-thread-range">
        {label}
        {hint && <span className="note"> · {hint}</span>}
      </div>
      <textarea
        ref={ref}
        defaultValue=""
        onChange={(e) => setEmpty(!e.target.value.trim())}
        placeholder={placeholder ?? 'Comment on this code (Markdown)…'}
        rows={3}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            e.stopPropagation()
            onCancel()
          }
          if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && text()) onAdd(text())
        }}
      />
      <div className="cr-review-row">
        <span className="note">Ctrl+Enter to add</span>
        <span className="spacer" />
        <button type="button" className="btn small" onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="btn small primary" disabled={empty} onClick={() => text() && onAdd(text())}>
          Add to review
        </button>
      </div>
    </div>
  )
}

interface ReviewBoxProps {
  url: string
  commitId: string
  drafts: Draft[]
  unsaved: Unsaved
  unsavedCount: number
  pending: number // posted review comments not fixed yet
  actions?: StepChoice[]
  onRun?(name: string): void
  onSent(): void
  onOpen(url: string): void
}

function ReviewBox({ url, commitId, drafts, unsaved, unsavedCount, pending, actions, onRun, onSent, onOpen }: ReviewBoxProps): JSX.Element {
  // Uncontrolled, like the line comment box (see Editor): the text lives in the textarea.
  const box = useRef<HTMLTextAreaElement>(null)
  // Saved as you type, like the line comments, so a reload doesn't lose it.
  const bodyKey = `nightshift.reviewBody.${url}`
  const [saved] = useState(() => {
    const v = readJson<unknown>(bodyKey, '')
    return typeof v === 'string' ? v : ''
  })
  const [hasBody, setHasBody] = useState(!!saved.trim())
  const keepBody = (v: string): void => {
    setHasBody(!!v.trim())
    writeJson(bodyKey, v)
  }
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<{ ok: boolean; text: string } | null>(null)
  // Everything Post comments will send: the drafts, comments still in their editors, and the overall comment.
  const total = drafts.length + unsavedCount + (hasBody ? 1 : 0)
  const hasSomething = total > 0

  // Posts the comments to the pull request, and that's all: fixing them is your review fix action's job
  // (Run action), and a pull request that looks good gets merged from the panel's Merge button.
  async function post(): Promise<void> {
    setBusy(true)
    setNote(null)
    try {
      const open = [...unsaved.all.values()].flatMap((e) => {
        const d = e.get()
        return d ? [{ d, close: e.close }] : []
      })
      const comments: PrDraftComment[] = [...drafts.map(({ id: _id, ...d }) => d), ...open.map((o) => o.d)]
      const body = box.current?.value ?? ''
      const r = (await window.nightShift.reviewPr?.(url, 'COMMENT', body, comments, commitId)) ?? { error: 'Posting needs a newer build of Night Shift.' }
      if ('error' in r) setNote({ ok: false, text: r.error })
      else if (r.posted !== comments.length) {
        // An older backend (the app not restarted since an update) can skip comments it doesn't know,
        // like whole-file ones. Keep the drafts rather than lose them.
        const went = r.posted ?? 'an unknown number'
        setNote({ ok: false, text: `Only ${went} of ${comments.length} comments were confirmed, so they're kept here. Restart Night Shift and post again.` })
      } else {
        const n = comments.length + (body.trim() ? 1 : 0)
        setNote({ ok: true, text: `Posted ${n} comment${n === 1 ? '' : 's'} and labelled the PR needs-review-fix. Run Review fix when you want them fixed.` })
        if (box.current) box.current.value = ''
        keepBody('')
        for (const o of open) o.close()
        onSent()
        void refreshPrs([url], true, true)
      }
    } catch (err) {
      setNote({ ok: false, text: (err as Error).message })
    } finally {
      setBusy(false)
    }
  }
  return (
    <footer className="cr-review">
      <textarea ref={box} defaultValue={saved} onChange={(e) => keepBody(e.target.value)} placeholder="Overall comment (Markdown)…" rows={2} aria-label="Overall comment" />
      <div className="cr-review-row">
        {pending > 0 && (
          <span className="cr-pending" title="Review comments on the pull request made since its latest commit, so not fixed yet. Run Review fix to fix them.">
            {pending} pending
          </span>
        )}
        {total > 0 && (
          <span className="note" title="Line and file comments, any still being typed, and the overall comment">
            {total} not posted yet
          </span>
        )}
        {note && <span className={`note${note.ok ? '' : ' warn'}`}>{note.text}</span>}
        <button type="button" className="cr-link" onClick={() => onOpen(`${url}/files`)}>
          Open on GitHub
        </button>
        <span className="spacer" />
        <button type="button" className={`btn small${hasSomething ? ' primary' : ''}${busy ? ' busy' : ''}`} disabled={busy || !hasSomething} onClick={() => void post()} title="Post your comments to the pull request. Nothing runs: run your review fix action when you want them fixed.">
          {busy && <span className="btn-spin" aria-hidden="true" />}
          {busy ? 'Posting…' : 'Post comments'}
        </button>
        {actions && actions.length > 0 && onRun && <ActionMenu actions={actions} onPick={onRun} title="Run one of this ticket's actions, like your review fix, once the comments are posted" small />}
      </div>
    </footer>
  )
}
