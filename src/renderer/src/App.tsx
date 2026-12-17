import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { ASK_AGENT_ACTION, globalRunKey, isActiveRun, orderStates, setLabel, type BoardData, type ColumnSettings, type IssueUpdate, type RemoteStatus, type LinearIssue, type NightShiftProject, type Run, type Settings, type StepChoice, type StepsFile } from '../../shared/types'
import Sidebar, { View } from './components/Sidebar'
import Board, { clearRelationsCache } from './components/Board'
import TicketPanel, { type PanelTab } from './components/TicketPanel'
import { clearIssueDetailCache, markIssueStale } from './issueDetailCache'
import { refreshPrs, usePrPolling } from './prStatus'
import LogView from './components/LogView'
import StepsView from './components/StepsView'
import SettingsView from './components/SettingsView'
import ProjectsView from './components/ProjectsView'
import RunsView from './components/RunsView'
import UsageView from './components/UsageView'
import UpdateBanner from './components/UpdateBanner'
import FilterBar from './components/FilterBar'
import { applyFilters, type Filters } from './filters'
import { DEFAULT_STATE, forSaving, loadState, loadViews, saveState, saveViews, type SavedView, type ViewConfig, type ViewState } from './boardViews'
import BranchPicker from './components/BranchPicker'
import { projectWhere, selectionKey } from '../../shared/projects'
import AskAgentDialog from './components/AskAgentDialog'
import HomeView from './components/HomeView'
import { ActionIcon, setActionIcons } from './components/ActionIcon'
import { Icon, PlayIcon } from './components/Icons'
import { useWide, useWideSidebar } from './useWide'

const api = window.nightShift

const LIVE_LOG_CHARS = 400_000 // about the last few thousand lines; Open log shows all of it

export default function App(): JSX.Element {
  const [view, setView] = useState<View>('board')
  const [chatId, setChatId] = useState<string | null>(null) // the chat open on the Chat page
  const wide = useWide()
  const wideSidebar = useWideSidebar() // the full sidebar only from 2200px
  const [settings, setSettings] = useState<Settings | null>(null)
  const [board, setBoard] = useState<BoardData>({ states: [], issues: [], fetchedAt: null })
  usePrPolling(board.issues) // live pull request status from GitHub for the cards
  const [runs, setRuns] = useState<Run[]>([])
  const [logs, setLogs] = useState<Record<string, string>>({})
  // The panel's live log starts from the whole log file (read once, from the host when connected to one),
  // then new output is added as it comes. Output that arrives while the file is read is kept here and
  // joined on without repeating what the file already had.
  const seedingLogs = useRef(new Map<string, string>())
  function seedLog(runId: string): void {
    if (logs[runId] !== undefined || seedingLogs.current.has(runId)) return
    seedingLogs.current.set(runId, '')
    void api
      .readLog(runId)
      .catch(() => '')
      .then((full) => {
        const extra = seedingLogs.current.get(runId) ?? ''
        seedingLogs.current.delete(runId)
        let k = Math.min(extra.length, full.length)
        while (k > 0 && !full.endsWith(extra.slice(0, k))) k--
        setLogs((prev) => ({ ...prev, [runId]: (full + extra.slice(k)).slice(-LIVE_LOG_CHARS) }))
      })
  }
  const [selectedIssue, setSelectedIssue] = useState<string | null>(null)
  const [panelTab, setPanelTab] = useState<{ tab: PanelTab; at: number } | null>(null) // a tab the card menu asked the panel to show
  const [message, setMessage] = useState<string | null>(null)
  const [reloading, setReloading] = useState(false) // the refresh button was pressed: the board is locked until Linear answers
  // Skips every cache: the board's, and the relations loaded on cards.
  const reloadBoard = async (): Promise<void> => {
    setReloading(true)
    clearRelationsCache()
    clearIssueDetailCache()
    try {
      const fresh = await api.refreshBoard()
      setBoard(fresh)
      void refreshPrs([...new Set(fresh.issues.flatMap((i) => i.pullRequests.map((p) => p.url)))], true)
    } finally {
      setReloading(false)
    }
  }
  // Log screens opened on top of the current view, newest last. Back goes to the one before,
  // then to the view underneath (board, Agents, Run history…).
  const [logStack, setLogStack] = useState<string[]>([])
  const logRunId = logStack[logStack.length - 1] ?? null
  const setLogRunId = (id: string | null): void =>
    setLogStack((st) => (id === null ? [] : st[st.length - 1] === id ? st : [...st.filter((x) => x !== id), id]))
  const backFromLog = (): void => setLogStack((st) => st.slice(0, -1))
  // The board's view: filters, card order and swimlanes, kept per project until Reset, plus the
  // project's saved views (see boardViews.ts).
  const viewProject = selectionKey(settings?.activeProjectIds ?? [])
  const [viewState, setViewStateRaw] = useState<ViewState>(DEFAULT_STATE)
  const [savedViews, setSavedViewsRaw] = useState<SavedView[]>([])
  const [viewsFor, setViewsFor] = useState<string | null>(null) // the project they were loaded for
  useEffect(() => {
    if (!settings) return
    setViewStateRaw(loadState(viewProject))
    setSavedViewsRaw(loadViews(viewProject))
    setViewsFor(viewProject)
  }, [viewProject, !!settings]) // eslint-disable-line react-hooks/exhaustive-deps
  function setViewState(next: ViewState): void {
    setViewStateRaw(next)
    if (viewsFor !== null) saveState(viewsFor, next)
  }
  function setSavedViews(next: SavedView[]): void {
    setSavedViewsRaw(next)
    if (viewsFor !== null) saveViews(viewsFor, next)
  }
  const filters: Filters = viewState.config.filters
  const groupBy = board.team?.labelGroups?.find((g) => g.name === viewState.config.groupBy)?.id ?? null
  const viewActions = {
    onChange: (config: ViewConfig) => setViewState({ ...viewState, config }),
    onPickView: (id: string) => {
      const v = savedViews.find((x) => x.id === id)
      if (v) setViewState({ config: { ...v.config, filters: { ...v.config.filters, q: filters.q } }, viewId: id })
    },
    onSaveView: (name: string) => {
      const v: SavedView = { id: `v${Date.now().toString(36)}`, name, config: forSaving(viewState.config) }
      setSavedViews([...savedViews.filter((x) => x.name.toLowerCase() !== name.toLowerCase()), v])
      setViewState({ ...viewState, viewId: v.id })
    },
    onUpdateView: () => {
      if (!viewState.viewId) return
      setSavedViews(savedViews.map((x) => (x.id === viewState.viewId ? { ...x, config: forSaving(viewState.config) } : x)))
    },
    onDeleteView: (id: string) => {
      setSavedViews(savedViews.filter((x) => x.id !== id))
      if (viewState.viewId === id) setViewState({ ...viewState, viewId: null })
    },
    onReset: () => setViewState(DEFAULT_STATE)
  }
  const [steps, setSteps] = useState<StepsFile | null>(null)
  useEffect(() => setActionIcons(steps?.sets ?? []), [steps]) // for icons next to action names everywhere
  // Remote mode: the host this machine uses, and whether it's reachable right now.
  const [remoteStatus, setRemoteStatus] = useState<RemoteStatus | null>(null)
  const isRemote = settings?.mode === 'remote'
  const hostName = remoteStatus?.name ?? remoteStatus?.host ?? 'the host'
  const hostDown = isRemote && remoteStatus?.state !== 'connected'
  const hostDownText = !isRemote
    ? ''
    : remoteStatus?.state === 'incompatible'
      ? remoteStatus.error ?? 'The host runs a different version of Night Shift.'
      : remoteStatus?.state === 'connecting' || !remoteStatus
        ? `Connecting to ${hostName}…`
        : `Can't reach ${hostName}${remoteStatus.since ? ` since ${new Date(remoteStatus.since).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : ''}. Runs, actions and automations are paused here until it's back; the board still works. Trying again every 10 seconds.`
  const [startMenu, setStartMenu] = useState(false)
  const [switchingTo, setSwitchingTo] = useState<string | null>(null) // project name while its tickets load
  const columnOrder = settings?.columnOrder ?? []
  const columnSettings = settings?.columns ?? {}
  const shownBoard = useMemo(
    () => ({ ...board, states: orderStates(board.states, columnOrder), issues: applyFilters(board.issues, filters, board.team, runs) }),
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [board, filters, columnOrder.join('|'), (filters.agents ?? 'all') === 'all' ? null : runs]
  )
  // A column's header menu changed its color or greyed it out.
  function setColumnSettings(name: string, cfg: ColumnSettings): void {
    const next = { ...columnSettings }
    if (cfg.color || cfg.muted) next[name] = cfg
    else delete next[name]
    setSettings((s) => (s ? { ...s, columns: next } : s))
    void api.saveSettings({ columns: next }).then(setSettings)
  }
  // Dragging a column header saves the new order (by state name, so it travels with exported settings).
  function reorderColumns(names: string[]): void {
    setSettings((s) => (s ? { ...s, columnOrder: names } : s))
    void api.saveSettings({ columnOrder: names }).then(setSettings)
  }

  // Switching project saves it (so it sticks) and main reloads the board for it. add (Ctrl+click)
  // puts the project on the board beside the ones there, or takes it off.
  async function chooseProject(id: string | null, add = false): Promise<void> {
    setLogRunId(null)
    setView('board')
    setSelectedIssue(null)
    const cur = settings?.activeProjectIds ?? []
    const next = id === null ? [] : add ? (cur.includes(id) ? cur.filter((x) => x !== id) : [...cur, id]) : [id]
    if (selectionKey(next) === selectionKey(cur)) return
    const names = next.map((x) => settings?.projects.find((p) => p.id === x)?.name ?? 'project')
    setSwitchingTo(names.length ? names.join(' + ') : `team ${settings?.linearTeamKey ?? ''}`)
    setSettings(await api.saveSettings({ activeProjectIds: next }))
  }

  // A project's chip switches its own base branch; the team chip switches the default in Settings.
  function setBase(project: NightShiftProject | null, branch: string): void {
    if (!settings) return
    if (!project) return void api.saveSettings({ baseBranch: branch, sharedRevs: settings.sharedRevs }).then(setSettings)
    const projects = settings.projects.map((p) => (p.id === project.id ? { ...p, baseBranch: branch } : p))
    void api.saveSettings({ projects, sharedRevs: settings.sharedRevs }).then(setSettings)
  }

  // Esc, the mouse's back button or Alt+Left closes the ticket panel (the live log view handles its own
  // Esc first). An open menu takes Esc first; in a text box Esc just leaves the box, so a reply being
  // typed isn't lost to a stray key.
  useEffect(() => {
    if (logRunId || !selectedIssue) return
    const menuOpen = (): boolean => !!document.querySelector('.issue-menu, .branch-menu, .start-menu, .filter-pop')
    const onKey = (e: KeyboardEvent): void => {
      const back = e.key === 'BrowserBack' || (e.altKey && e.key === 'ArrowLeft')
      if ((e.key !== 'Escape' && !back) || e.defaultPrevented || menuOpen()) return
      const el = document.activeElement as HTMLElement | null
      if (e.key === 'Escape' && el && (el.matches('input, textarea, select') || el.isContentEditable)) {
        el.blur()
        return
      }
      e.preventDefault()
      setSelectedIssue(null)
    }
    const onMouse = (e: MouseEvent): void => {
      if (e.button !== 3) return // the side "back" button
      e.preventDefault()
      setSelectedIssue(null)
    }
    window.addEventListener('keydown', onKey)
    window.addEventListener('mouseup', onMouse)
    const offNav = api.onNavBack?.(() => setSelectedIssue(null)) // Back key or button as a Windows app command
    return () => {
      window.removeEventListener('keydown', onKey)
      window.removeEventListener('mouseup', onMouse)
      offNav?.()
    }
  }, [logRunId, selectedIssue])
  const logRun = logRunId ? runs.find((r) => r.id === logRunId) ?? null : null
  useEffect(() => {
    if (!selectedIssue) setPanelTab(null) // closed: next time it opens on the Run tab
  }, [selectedIssue])
  const [, setTick] = useState(0)

  useEffect(() => {
    void api.getSettings().then((s) => {
      setSettings(s)
      if (!s.hasLinearKey || (!s.repoPath && s.mode !== 'remote')) setView('settings')
    })
    void api.getBoard().then(setBoard)
    void api.getRuns().then(setRuns)
    const offSettings = api.onSettings(setSettings) // e.g. an automation switched itself off
    void api.getRemoteStatus?.().then(setRemoteStatus)
    const offRemote = api.onRemoteStatus?.(setRemoteStatus)
    const offSteps = api.onStepsChanged?.(() => void api.getSteps().then(setSteps)) // changed on another machine
    // A notification was clicked: a chat opens on the Chat page, any other run in its log.
    const offOpenRun = api.onOpenRun((runId) => {
      if (runId.startsWith('chat-')) {
        setLogRunId(null)
        setChatId(runId)
        setView('chat')
      } else setLogRunId(runId)
    })
    const offBoard = api.onBoard((b) => {
      setBoard(b)
      setSwitchingTo(null)
    })
    const offRuns = api.onRuns((r) => setRuns([...r]))
    const offSynced = api.onIssueSynced?.(markIssueStale)
    const offOut = api.onRunOutput((runId, chunk) => {
      const pending = seedingLogs.current.get(runId)
      if (pending !== undefined) seedingLogs.current.set(runId, pending + chunk)
      setLogs((prev) => (prev[runId] === undefined ? prev : { ...prev, [runId]: (prev[runId] + chunk).slice(-LIVE_LOG_CHARS) }))
    })
    const timer = setInterval(() => setTick((t) => t + 1), 1000) // keeps durations moving
    return () => {
      offRemote?.()
      offSteps?.()
      offBoard()
      offSettings()
      offOpenRun()
      offRuns()
      offSynced?.()
      offOut()
      clearInterval(timer)
    }
  }, [])

  // Running means working: a run waiting for your reply doesn't hold a slot (your reply queues if they're full).
  const runningCount = runs.filter((r) => r.status === 'running').length
  // A chat waits for you after every answer; that isn't an agent needing you.
  const waitingCount = runs.filter((r) => r.status === 'waiting' && !r.chat).length
  const queuedCount = runs.filter((r) => r.status === 'queued').length

  // The taskbar icon shows how many runs are going: a small blue badge with the count.
  useEffect(() => {
    if (!window.nightShift.setTaskbarCount) return
    if (!runningCount) return window.nightShift.setTaskbarCount(null, 0)
    window.nightShift.setTaskbarCount(taskbarBadge(runningCount), runningCount)
  }, [runningCount])

  // Latest run per ticket, for the cards.
  const latestRun = useMemo(() => {
    const map = new Map<string, Run>()
    for (const r of runs) if (!map.has(r.issueId)) map.set(r.issueId, r)
    return map
  }, [runs])

  const runsByIssue = useMemo(() => {
    const map = new Map<string, Run[]>()
    for (const r of runs) map.set(r.issueId, [...(map.get(r.issueId) ?? []), r]) // runs come newest first
    return map
  }, [runs])

  const issue = board.issues.find((i) => i.id === selectedIssue) ?? null
  const run = selectedIssue ? latestRun.get(selectedIssue) ?? null : null
  useEffect(() => {
    if (run) seedLog(run.id)
  }, [run?.id]) // eslint-disable-line react-hooks/exhaustive-deps
  const activeRuns = runs.filter((r) => isActiveRun(r.status) && !(r.chat && r.status === 'waiting'))
  const needsYou = runs.filter((r) => r.status === 'waiting' && !r.chat)

  // Shows the change right away, then main replaces the card with Linear's copy.
  // On failure main has already put Linear's version back; the banner says why.
  async function updateIssue(issueId: string, update: IssueUpdate): Promise<void> {
    setBoard((b) => ({ ...b, issues: b.issues.map((i) => (i.id === issueId ? applyLocally(i, update, b) : i)) }))
    const res = await api.updateIssue(issueId, update)
    if ('error' in res) setMessage(`Couldn't update the ticket. ${res.error}`)
    else setMessage(null)
  }

  // Actions (sets of steps), reloaded after each sync and when leaving the Actions page (edits show at once).
  useEffect(() => {
    if (view !== 'steps') void api.getSteps().then(setSteps)
  }, [board.fetchedAt, view])

  // The state's actions, then the built-in Ask agent (a prompt you type), which every ticket has.
  const setsFor = useCallback(
    (stateName: string): StepChoice[] => [
      ...(steps?.sets ?? [])
        .filter((s) => s.states.some((st) => st.toLowerCase() === stateName.toLowerCase()))
        .map((s) => ({ name: s.name, label: setLabel(s), icon: s.icon, skipWhen: s.skipWhen })),
      { name: ASK_AGENT_ACTION, label: ASK_AGENT_ACTION, icon: 'chat' }
    ],
    [steps]
  )
  // Ask agent's prompt box, and the start() waiting on it.
  const [asking, setAsking] = useState<{ issue: LinearIssue; done(prompt: string | null): void } | null>(null)
  const logIssue = logRun ? board.issues.find((i) => i.id === logRun.issueId) ?? null : null

  // Global actions (not tied to a ticket) for the Run menu at the top of the board.
  const globalActions = (steps?.sets ?? []).filter((s) => s.global)
  const startMenuRef = useRef<HTMLSpanElement>(null)
  useEffect(() => {
    if (!startMenu) return
    const close = (e: MouseEvent | KeyboardEvent): void => {
      if (e instanceof KeyboardEvent ? e.key === 'Escape' : !startMenuRef.current?.contains(e.target as Node)) setStartMenu(false)
    }
    document.addEventListener('mousedown', close)
    document.addEventListener('keydown', close)
    return () => {
      document.removeEventListener('mousedown', close)
      document.removeEventListener('keydown', close)
    }
  }, [startMenu])

  async function startGlobal(name: string): Promise<void> {
    setStartMenu(false)
    if (hostDown) return setMessage(hostDownText)
    if (!api.startGlobalRun) return setMessage('Restart Night Shift to run global actions.')
    const res = await api.startGlobalRun(name)
    if ('error' in res) return setMessage(res.error)
    setMessage(null)
    setLogRunId(res.id) // show its log straight away
  }

  async function start(issueId: string, setName?: string): Promise<Run | null> {
    setStartMenu(false)
    if (hostDown) {
      setMessage(hostDownText)
      return null
    }
    let prompt: string | undefined
    if (setName === ASK_AGENT_ACTION) {
      const issue = board.issues.find((i) => i.id === issueId)
      if (!issue) return null
      const typed = await new Promise<string | null>((done) => setAsking({ issue, done }))
      setAsking(null)
      if (!typed) return null
      prompt = typed
    }
    const res = await api.startRun(issueId, setName, prompt)
    if ('error' in res) {
      setMessage(res.error)
      return null
    }
    // Don't open the ticket: starting from a card's menu should leave the board as it was.
    setMessage(null)
    return res
  }

  return (
    <div className="app">
      <Sidebar
        view={view}
        onView={(v) => {
          setLogRunId(null)
          setView(v)
        }}
        running={activeRuns.length}
        needsYou={needsYou.length}
        teamKey={settings?.linearTeamKey}
        projects={settings?.projects ?? []}
        activeProjectIds={settings?.activeProjectIds ?? []}
        onProject={(id, add) => void chooseProject(id, add)}
        onManageProjects={() => {
          setLogRunId(null)
          setView('projects')
        }}
        wide={wideSidebar}
        runner={{ name: isRemote ? hostName : 'Local runner', busy: runningCount, slots: settings?.maxConcurrent ?? 0 }}
      />
      {/* The page underneath stays mounted (inert) while a log is open, so Back returns to it as it was:
          same scroll, filters and open details. */}
      <div className="app-stage">
        <div className={`app-view${logRun ? ' covered' : ''}`} {...(logRun ? { inert: '' } : {})}>
          {view === 'board' && (
            <>
              <div className="main">
                <header className="topbar">
                  <h1>Board</h1>
                  {settings &&
                    (board.projects?.length ? board.projects.map((p) => settings.projects.find((x) => x.id === p.id) ?? p) : [null]).map((p) => {
                      const where = projectWhere(p, settings)
                      const label = p ? p.name : `All of team ${settings.linearTeamKey}`
                      return !isRemote ? (
                        <BranchPicker key={p?.id ?? 'team'} repoPath={where.repo} baseBranch={where.base} label={label} onChange={(branch) => setBase(p, branch)} />
                      ) : (
                        <span key={p?.id ?? 'team'} className="project-pill static" title="Base branches are set on the host machine">
                          <strong>{label}</strong>
                          <span className="mono-branch">{where.base || 'no base branch'}</span>
                        </span>
                      )
                    })}
                  {isRemote && (
                    <span className={`remote-chip${hostDown ? ' down' : ''}`} title={hostDown ? hostDownText : `Runs, actions and automations come from ${hostName}`}>
                      <span className="dot" aria-hidden="true" />
                      Remote · {hostName}
                    </span>
                  )}
                  {switchingTo && <span className="status">Loading {switchingTo}…</span>}
                  <span className="spacer" />
                  <span
                    className="status runner-status"
                    title={`${runningCount} running, up to ${settings?.maxConcurrent ?? 0} at once.${waitingCount ? ` ${waitingCount} waiting for your reply (not using a slot; your reply queues if they're all taken).` : ''}`}
                  >
                    <span className="dot" style={{ background: runningCount ? 'var(--ok)' : 'var(--idle)' }} aria-hidden="true" />
                    {isRemote ? hostName : 'Local'} · {runningCount} of {settings?.maxConcurrent ?? 0} running{waitingCount ? ` · ${waitingCount} needs you` : ''}
                    {queuedCount ? ` · ${queuedCount} queued` : ''}
                  </span>
                  <span className="status">
                    {board.fetchedAt ? `Synced ${new Date(board.fetchedAt).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}` : 'Not synced yet'}
                  </span>
                  <button
                    className={`icon-btn bordered${reloading ? ' spinning' : ''}`}
                    type="button"
                    disabled={reloading}
                    aria-label="Reload the board from Linear"
                    title={`Reload the board from Linear${board.fetchedAt ? ` · last synced ${new Date(board.fetchedAt).toLocaleTimeString()}` : ''}`}
                    onClick={() => void reloadBoard()}
                  >
                    <Icon name="refresh" size={15} />
                  </button>
                  <span className="start-run" ref={startMenuRef}>
                    <button
                      className="btn primary run-action"
                      type="button"
                      disabled={!globalActions.length || hostDown}
                      aria-haspopup="menu"
                      aria-expanded={startMenu}
                      title={
                        hostDown
                          ? `Host offline: ${hostName}`
                          : globalActions.length
                          ? `Run a global action from ${settings?.baseBranch || 'the base branch'}`
                          : 'No global actions yet. Make one on the Actions page and mark it Global.'
                      }
                      onClick={() => setStartMenu((o) => !o)}
                    >
                      <PlayIcon />
                      Run action
                      <Icon name="chevron" size={14} />
                    </button>
                    {startMenu && globalActions.length > 0 && (
                      <span className="start-menu" role="menu">
                        <span className="start-menu-note">Global actions · from {settings?.baseBranch || 'the base branch'}</span>
                        {globalActions.map((s) => {
                          const going = runs.find((r) => r.issueId === globalRunKey(s.name) && isActiveRun(r.status))
                          return (
                            <button
                              key={s.name}
                              type="button"
                              role="menuitem"
                              className="issue-menu-item"
                              title={going ? 'Already running. Click to open its log.' : `Run ${s.name}`}
                              onClick={() => (going ? (setStartMenu(false), setLogRunId(going.id)) : void startGlobal(s.name))}
                            >
                              <span className="ico">
                                <ActionIcon name={s.icon} />
                              </span>
                              <span className="lbl">{setLabel(s)}</span>
                              {going && <span className="hint">running</span>}
                            </button>
                          )
                        })}
                      </span>
                    )}
                  </span>
                </header>
                {hostDown && <div className="banner">{hostDownText}</div>}
                {board.error && <div className="banner">{board.error}</div>}
                {message && <div className="banner">{message}</div>}
                <FilterBar
                  state={viewState}
                  views={savedViews}
                  team={board.team}
                  shown={shownBoard.issues.length}
                  total={board.issues.length}
                  {...viewActions}
                />
                {/* The board and the ticket panel share this row, so the panel (docked or drawer) opens below
                    the top bar and filter bar, clear of the window buttons. */}
                <div className="board-row">
                <div className="board-area" aria-busy={reloading}>
                <Board
                  board={shownBoard}
                  projects={settings?.projects}
                  latestRun={latestRun}
                  runsByIssue={runsByIssue}
                  onReorderColumns={reorderColumns}
                  columnSettings={columnSettings}
                  onColumnSettings={setColumnSettings}
                  onOpenLog={setLogRunId}
                  selectedIssue={selectedIssue}
                  onSelect={setSelectedIssue}
                  onClearSelection={() => setSelectedIssue(null)}
                  onStart={(id, setName) => void start(id, setName)}
                  setsFor={setsFor}
                  groupBy={groupBy}
                  sort={viewState.config.sort}
                  wide={wide}
                  onUpdate={(id, update) => void updateIssue(id, update)}
                  onGlimpse={(id, tab) => (setSelectedIssue(id), setPanelTab({ tab: tab ?? 'ticket', at: Date.now() }))}
                />
                {reloading && (
                  <div className="board-lock" role="status">
                    <span className="spinner" aria-hidden="true" />
                    Reloading from Linear…
                  </div>
                )}
                </div>
                {(issue || run) && !wide && (
                  <button type="button" className="drawer-scrim" aria-label="Close ticket" tabIndex={-1} onClick={() => setSelectedIssue(null)} />
                )}
                {(issue || run) && (
                <TicketPanel
                  wide={wide}
                  latestRun={latestRun}
                  tabRequest={panelTab}
                  issue={issue}
                  run={run}
                  history={selectedIssue ? runsByIssue.get(selectedIssue) ?? [] : []}
                  log={run ? logs[run.id] ?? run.logTail : ''}
                  sets={issue ? setsFor(issue.stateName) : []}
                  onStart={(id, setName) => void start(id, setName)}
                  onStop={(id) => void api.stopRun(id)}
                  onOpenLog={setLogRunId}
                  onOpenLinear={(url) => void api.openInBrowser(url)}
                  onShowIssue={(identifier) => {
                    const hit = shownBoard.issues.find((i) => i.identifier === identifier)
                    if (!hit) return false
                    setSelectedIssue(hit.id)
                    // Scrolls its card into view and flashes it, so it's easy to spot on a busy board.
                    requestAnimationFrame(() => {
                      const el = document.querySelector<HTMLElement>(`[data-issue="${CSS.escape(hit.id)}"]`)
                      if (!el) return
                      el.scrollIntoView({ block: 'nearest', inline: 'nearest', behavior: 'smooth' })
                      // An animation rather than a class, which React would drop when the card re-renders.
                      const accent = getComputedStyle(el).getPropertyValue('--proj').trim() || getComputedStyle(document.documentElement).getPropertyValue('--accent').trim()
                      el.getAnimations().forEach((a) => a.id === 'flash' && a.cancel())
                      el.animate(
                        [
                          { outline: `3px solid ${accent}`, outlineOffset: '2px', transform: 'scale(1.02)' },
                          { outline: `3px solid ${accent}`, outlineOffset: '2px', transform: 'scale(1)', offset: 0.3 },
                          { outline: '3px solid transparent', outlineOffset: '2px', transform: 'scale(1)' }
                        ],
                        { duration: 1400, easing: 'ease-out', id: 'flash' }
                      )
                    })
                    return true
                  }}
                  onClose={() => setSelectedIssue(null)}
                />
                )}
                </div>
              </div>
            </>
          )}
          {view === 'agents' && (
            <RunsView
              runs={activeRuns}
              title="Running agents"
              note={`${runningCount} running${waitingCount ? ` · ${waitingCount} waiting for you` : ''} · ${queuedCount} queued · max ${settings?.maxConcurrent ?? 0} local`}
              empty="Nothing running right now."
              live
              allRuns={runs}
              issueUrl={(id) => board.issues.find((i) => i.id === id)?.url}
              onOpenLinear={(url) => void api.openInBrowser(url)}
              onOpenBoard={(id) => {
                setLogRunId(null)
                setView('board')
                setSelectedIssue(id)
              }}
              onOpen={(r) => setLogRunId(r.id)}
              covered={!!logRun}
            />
          )}
          {view === 'runs' && (
            <RunsView
              runs={runs}
              allRuns={runs}
              issueUrl={(id) => board.issues.find((i) => i.id === id)?.url}
              onOpenLinear={(url) => void api.openInBrowser(url)}
              onOpenBoard={(id) => {
                setLogRunId(null)
                setView('board')
                setSelectedIssue(id)
              }}
              onOpen={(r) => setLogRunId(r.id)}
              covered={!!logRun}
            />
          )}
          {view === 'chat' && settings && <HomeView settings={settings} runs={runs} chatId={chatId} onChat={setChatId} onOpenLog={(id) => setLogRunId(id)} />}
          {view === 'usage' && <UsageView />}
          {view === 'steps' && <StepsView settings={settings} states={board.allStates?.length ? board.allStates : board.states} onSettingsSaved={setSettings} />}
          {view === 'settings' && settings && (
            <SettingsView settings={settings} onSaved={setSettings} />
          )}
          {view === 'projects' && settings && (
            <ProjectsView
              settings={settings}
              linearProjects={board.team?.projects ?? []}
              onSaved={setSettings}
              onShow={(id) => void chooseProject(id)}
            />
          )}
        </div>
        {logRun && (
          <div className="lv-overlay">
            <LogView
              run={logRun}
              issue={logIssue}
              onClose={backFromLog}
              onStop={(id) => void api.stopRun(id)}
              onOpenLinear={(url) => void api.openInBrowser(url)}
              onOpenBoard={(id) => {
                setLogRunId(null)
                setView('board')
                setSelectedIssue(id)
              }}
              actions={logIssue ? setsFor(logIssue.stateName) : []}
              // Start the action and follow the new run here.
              onAction={(setName) => logIssue && void start(logIssue.id, setName).then((r) => r && setLogRunId(r.id))}
            />
          </div>
        )}
      </div>
      <UpdateBanner running={runningCount} />
      {asking && <AskAgentDialog issue={asking.issue} onSend={(p) => asking.done(p)} onCancel={() => asking.done(null)} />}
    </div>
  )
}

function applyLocally(issue: LinearIssue, u: IssueUpdate, board: BoardData): LinearIssue {
  const next = { ...issue }
  if (u.stateId !== undefined) {
    const st = (board.allStates ?? board.states).find((s) => s.id === u.stateId)
    if (st) {
      next.stateId = st.id
      next.stateName = st.name
    }
  }
  if (u.priority !== undefined) next.priority = u.priority
  if (u.estimate !== undefined) next.estimate = u.estimate
  if (u.assigneeId !== undefined) next.assignee = board.team?.members.find((m) => m.id === u.assigneeId) ?? null
  if (u.projectMilestoneId !== undefined) {
    const m = board.team?.projects.flatMap((p) => p.milestones).find((x) => x.id === u.projectMilestoneId)
    next.milestone = m ? { id: m.id, name: m.name } : null
  }
  if (u.labelIds !== undefined) {
    const known = new Map([...(board.team?.labels ?? []), ...issue.labels].map((l) => [l.id, l]))
    next.labels = u.labelIds.map((id) => known.get(id)).filter((l): l is NonNullable<typeof l> => Boolean(l))
  }
  return next
}

// A 32px round badge with the count (9+ above nine), drawn for the Windows taskbar overlay.
function taskbarBadge(n: number): string | null {
  const c = document.createElement('canvas')
  c.width = c.height = 32
  const g = c.getContext('2d')
  if (!g) return null
  g.fillStyle = '#2563eb'
  g.beginPath()
  g.arc(16, 16, 15, 0, Math.PI * 2)
  g.fill()
  g.lineWidth = 2
  g.strokeStyle = '#ffffff'
  g.stroke()
  const text = n > 9 ? '9+' : String(n)
  g.fillStyle = '#ffffff'
  g.font = `bold ${text.length > 1 ? 15 : 19}px "Segoe UI", system-ui, sans-serif`
  g.textAlign = 'center'
  g.textBaseline = 'middle'
  g.fillText(text, 16, 17)
  return c.toDataURL('image/png')
}
