import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react'
import { isActiveRun, resumableStep, type Run, type Settings } from '../../../shared/types'
import { parseLog, ToolCall, type LogEvent } from './LogEvents'
import Markdown from './Markdown'
import { ProjectMark } from './ProjectMark'
import { Icon } from './Icons'
import { useWide } from '../useWide'

// Home: ask Claude about a project's code. Each chat is a run with no ticket (run.chat) where Claude
// works in the project's repo folder with the usual run permissions, so there's no setup or
// permission prompts first. Claude waits after each answer; replying after the chat ended picks the
// session back up. The transcript is read from the run's log.

interface Props {
  settings: Settings
  runs: Run[]
  chatId: string | null
  onChat(id: string | null): void
  onOpenLog(runId: string): void
}

type Part = { k: 'text'; text: string } | { k: 'tool'; ev: Extract<LogEvent, { k: 'tool' }> }
export type ChatMessage = { role: 'you'; text: string } | { role: 'claude'; parts: Part[] }

const MAX_CHARS = 4_000_000
const stripAnsi = (s: string): string => s.replace(/\x1b\[[0-9;]*m/g, '') // eslint-disable-line no-control-regex
// Night Shift's own lines in a chat's log, not part of the conversation.
const NOISE = /^(Run (done|failed|stopped)\.|You finished this step\.|Stopped by you\.|\s+Reply below, or finish the step to carry on\.|⏸ Needs you: .*)$/

// The conversation in a chat's log: your messages ("▶ You:" blocks) and Claude's text and tool calls.
export function chatMessages(log: string): ChatMessage[] {
  const out: ChatMessage[] = []
  const claude = (): Part[] => {
    const last = out[out.length - 1]
    if (last?.role === 'claude') return last.parts
    const parts: Part[] = []
    out.push({ role: 'claude', parts })
    return parts
  }
  const addText = (lines: string[]): void => {
    const text = lines.join('\n').trim()
    if (!text) return
    const parts = claude()
    const last = parts[parts.length - 1]
    if (last?.k === 'text') last.text += `\n\n${text}`
    else parts.push({ k: 'text', text })
  }
  for (const ev of parseLog(log)) {
    if (ev.k === 'tool') {
      claude().push({ k: 'tool', ev })
      continue
    }
    if (ev.k !== 'text') continue // header, step dividers, the command, "Claude started"
    let buf: string[] = []
    for (let i = 0; i < ev.lines.length; i++) {
      const line = ev.lines[i]
      if (line.startsWith('▶ You:')) {
        addText(buf)
        buf = []
        const msg = [line.slice('▶ You:'.length).trim()]
        // Its other lines are indented two spaces; a reply's "(in folder)" line isn't part of it.
        while (i + 1 < ev.lines.length && /^ {2}/.test(ev.lines[i + 1]) && !/^ {2}\(in .*\)$/.test(ev.lines[i + 1])) msg.push(ev.lines[++i].slice(2))
        if (i + 1 < ev.lines.length && /^ {2}\(in .*\)$/.test(ev.lines[i + 1])) i++
        out.push({ role: 'you', text: msg.join('\n') })
        continue
      }
      if (NOISE.test(line)) continue
      buf.push(line)
    }
    addText(buf)
  }
  return out
}

function ago(t: number): string {
  const m = Math.round((Date.now() - t) / 60000)
  if (m < 1) return 'just now'
  if (m < 60) return `${m}m ago`
  const h = Math.round(m / 60)
  return h < 48 ? `${h}h ago` : `${Math.round(h / 24)}d ago`
}

const PROJECT_KEY = 'ns.homeProject'
const EXAMPLES = [
  'How is Stripe set up here, and what do I need to configure for UAT and production?',
  'Where are environment variables defined for each environment?',
  'Explain how a request flows from the API to the database.',
  'What changed on the base branch this week?'
]

export default function HomeView({ settings, runs, chatId, onChat, onOpenLog }: Props): JSX.Element {
  const wide = useWide()
  const chats = useMemo(() => runs.filter((r) => r.chat).sort((a, b) => b.createdAt - a.createdAt), [runs])
  const chat = chatId ? chats.find((c) => c.id === chatId) : undefined
  const projects = settings.projects.filter((p) => p.repoPath || settings.repoPath)
  const choices = [...projects.map((p) => ({ id: p.id, name: p.name })), ...(settings.repoPath && !projects.length ? [{ id: '', name: 'Default repo' }] : [])]

  return (
    <>
      <nav className={`actions-list${wide ? ' wide' : ''}`} aria-label="Chats">
        <div className="actions-list-head">
          <h1>Home</h1>
          <span className="count">{chats.length}</span>
        </div>
        <div className="actions-list-items">
          {chats.map((c) => {
            const p = settings.projects.find((x) => x.id === c.projectId)
            return (
              <button key={c.id} type="button" className={`action-item${c.id === chatId ? ' active' : ''}`} aria-current={c.id === chatId ? 'true' : undefined} onClick={() => onChat(c.id)}>
                <span className="action-item-top">
                  <span className="action-item-name">{c.title}</span>
                </span>
                <span className="action-item-where hv-item-where">
                  {p ? <ProjectMark project={p} projects={settings.projects} /> : null}
                  {c.identifier} · {c.status === 'running' ? 'working' : c.status === 'queued' ? 'queued' : c.status === 'waiting' ? 'answered' : 'ended'} · {ago(c.endedAt ?? c.startedAt ?? c.createdAt)}
                </span>
              </button>
            )
          })}
          {!chats.length && <p className="note">No chats yet.</p>}
        </div>
        <div className="actions-list-foot one">
          <button className="btn" type="button" onClick={() => onChat(null)}>
            New chat
          </button>
        </div>
      </nav>
      <main className="actions-editor hv">
        {!chat && (
          <header className="actions-head">
            <div className="actions-title">
              <div className="actions-title-row">
                <h2>New chat</h2>
              </div>
              <div className="actions-path">Ask Claude about a project&apos;s code and config. It works in the project&apos;s repo folder.</div>
            </div>
          </header>
        )}
        {chat ? <Chat key={chat.id} run={chat} onOpenLog={onOpenLog} /> : <NewChat settings={settings} choices={choices} onStarted={(id) => onChat(id)} />}
      </main>
    </>
  )
}

function NewChat({ settings, choices, onStarted }: { settings: Settings; choices: { id: string; name: string }[]; onStarted(id: string): void }): JSX.Element {
  const [project, setProject] = useState<string>(() => {
    let saved = ''
    try {
      saved = localStorage.getItem(PROJECT_KEY) ?? ''
    } catch {
      // private storage: start with the first project
    }
    const active = settings.activeProjectIds?.[0]
    return choices.some((c) => c.id === saved) ? saved : choices.some((c) => c.id === active) ? active! : choices[0]?.id ?? ''
  })
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const name = choices.find((c) => c.id === project)?.name ?? 'the project'

  function pick(id: string): void {
    setProject(id)
    try {
      localStorage.setItem(PROJECT_KEY, id)
    } catch {
      // not remembered; fine
    }
  }

  async function ask(): Promise<void> {
    if (!text.trim() || sending || !window.nightShift.startChat) return
    setSending(true)
    setError(null)
    const res = await window.nightShift.startChat(project || null, text.trim())
    setSending(false)
    if ('error' in res) setError(res.error)
    else onStarted(res.id)
  }

  if (!choices.length)
    return (
      <div className="hv-empty">
        <h2>Ask Claude about your code</h2>
        <p className="note">Set a repo folder for a project in Projects, or a default repo path in Settings, and you can ask about it here.</p>
      </div>
    )

  return (
    <div className="hv-new">
      <div className="hv-new-inner">
        <h2>What do you want to know?</h2>
        <p className="note">
          Claude answers in {name}&apos;s repo folder, with the same permissions as your runs, so it can read the code and its config straight away. It won&apos;t commit or change
          files unless you ask.
        </p>
        <div className="hv-ask">
          <textarea
            autoFocus
            className="hv-input"
            rows={4}
            value={text}
            aria-label="Question"
            placeholder={`Ask about ${name}…`}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void ask()
              }
            }}
          />
          <div className="hv-ask-bar">
            {choices.length > 1 ? (
              <label className="hv-project">
                <span className="sr-only">Project</span>
                <select className="a-input" value={project} onChange={(e) => pick(e.target.value)}>
                  {choices.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                    </option>
                  ))}
                </select>
              </label>
            ) : (
              <span className="note">{name}</span>
            )}
            <span className={`note${error ? ' warn' : ''}`}>{error ?? 'Enter to ask · Shift+Enter for a new line'}</span>
            <span className="spacer" />
            <button className="btn primary" type="button" disabled={!text.trim() || sending} onClick={() => void ask()}>
              Ask
            </button>
          </div>
        </div>
        <div className="hv-examples" aria-label="Examples">
          {EXAMPLES.map((ex) => (
            <button key={ex} type="button" className="hv-example" onClick={() => setText(ex)}>
              {ex}
            </button>
          ))}
        </div>
      </div>
    </div>
  )
}

function Chat({ run, onOpenLog }: { run: Run; onOpenLog(id: string): void }): JSX.Element {
  const [log, setLog] = useState<string | null>(null)
  const [openTools, setOpenTools] = useState<Set<string>>(new Set())
  const [text, setText] = useState('')
  const [sending, setSending] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const scrollRef = useRef<HTMLDivElement>(null)
  const follow = useRef(true)
  const inputRef = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    let loaded = false
    let live = true
    // Subscribe before reading: chunks that arrive before the read are already in the file.
    const off = window.nightShift.onRunOutput((id, chunk) => {
      if (loaded && id === run.id) setLog((t) => ((t ?? '') + stripAnsi(chunk)).slice(-MAX_CHARS))
    })
    void window.nightShift.readLog(run.id).then((full) => {
      if (!live) return
      loaded = true
      setLog(stripAnsi(full).slice(-MAX_CHARS))
    })
    return () => {
      live = false
      off()
    }
  }, [run.id])

  const messages = useMemo(() => (log ? chatMessages(log) : []), [log])
  const working = run.status === 'running'
  const queued = run.status === 'queued'
  const active = isActiveRun(run.status)
  const ended = !active && resumableStep(run) >= 0

  useLayoutEffect(() => {
    const el = scrollRef.current
    if (el && follow.current) el.scrollTop = el.scrollHeight
  }, [messages, working])
  useEffect(() => {
    if (run.status === 'waiting') inputRef.current?.focus()
  }, [run.status])

  async function send(): Promise<void> {
    const msg = text.trim()
    if (!msg || sending) return
    setSending(true)
    setError(null)
    follow.current = true
    const res = !active && window.nightShift.continueRun ? await window.nightShift.continueRun(run.id, msg) : await window.nightShift.replyToRun(run.id, msg)
    setSending(false)
    if ('error' in res) setError(res.error)
    else setText('')
  }

  const toggle = (key: string): void =>
    setOpenTools((s) => {
      const n = new Set(s)
      if (n.has(key)) n.delete(key)
      else n.add(key)
      return n
    })

  return (
    <div className="hv-chat">
      <header className="actions-head hv-chat-head">
        <div className="hv-chat-title">
          <h2>{run.title}</h2>
          <span className="note">
            {run.identifier} · {run.repo}
          </span>
        </div>
        <button className="btn small" type="button" onClick={() => onOpenLog(run.id)}>
          Full log
        </button>
        {active && (
          <button className="btn small" type="button" title="End Claude's session. You can reply later to pick it back up." onClick={() => void (run.interactive ? window.nightShift.finishRunStep(run.id) : window.nightShift.stopRun(run.id))}>
            {run.interactive ? 'End chat' : 'Stop'}
          </button>
        )}
      </header>
      <div
        className="hv-scroll"
        ref={scrollRef}
        onScroll={(e) => {
          const el = e.currentTarget
          follow.current = el.scrollHeight - el.scrollTop - el.clientHeight < 60
        }}
      >
        <div className="hv-thread">
          {log === null && <p className="note">Loading…</p>}
          {messages.map((m, i) =>
            m.role === 'you' ? (
              <div key={i} className="hv-msg you">
                <div className="hv-bubble">{m.text}</div>
              </div>
            ) : (
              <div key={i} className="hv-msg claude">
                <span className="hv-avatar" aria-hidden="true">
                  <Icon name="claude" size={14} />
                </span>
                <div className="hv-parts">
                  {groupParts(m.parts).map((g, j) =>
                    g.k === 'text' ? (
                      <div key={j} className="hv-text md">
                        <Markdown text={g.text} />
                      </div>
                    ) : (
                      <ToolGroup key={j} id={`${i}.${j}`} tools={g.tools} open={openTools} toggle={toggle} />
                    )
                  )}
                </div>
              </div>
            )
          )}
          {(working || queued) && (
            <div className="hv-msg claude">
              <span className="hv-avatar" aria-hidden="true">
                <Icon name="claude" size={14} />
              </span>
              <span className="hv-working" role="status">
                {queued ? 'Waiting for a free slot…' : 'Claude is working…'}
              </span>
            </div>
          )}
          {run.status === 'failed' && <p className="note warn hv-ended">The chat stopped with an error. See the full log for details{ended ? ', or reply to try again' : ''}.</p>}
        </div>
      </div>
      <div className="hv-reply">
        <div className="hv-ask">
          <textarea
            ref={inputRef}
            className="hv-input"
            rows={2}
            value={text}
            aria-label="Reply"
            placeholder={ended ? 'Reply to pick this chat back up…' : working ? 'Claude reads this when it finishes what it’s doing…' : 'Reply…'}
            disabled={!active && !ended}
            onChange={(e) => setText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && !e.shiftKey) {
                e.preventDefault()
                void send()
              }
            }}
          />
          <div className="hv-ask-bar">
            <span className={`note${error ? ' warn' : ''}`}>{error ?? (ended ? 'The chat ended; replying picks the session back up.' : 'Enter to send · Shift+Enter for a new line')}</span>
            <span className="spacer" />
            <button className="btn primary" type="button" disabled={!text.trim() || sending || (!active && !ended)} onClick={() => void send()}>
              Send
            </button>
          </div>
        </div>
      </div>
    </div>
  )
}

// Runs of tool calls fold into one "Worked" row between Claude's paragraphs.
function groupParts(parts: Part[]): ({ k: 'text'; text: string } | { k: 'tools'; tools: Extract<LogEvent, { k: 'tool' }>[] })[] {
  const out: ({ k: 'text'; text: string } | { k: 'tools'; tools: Extract<LogEvent, { k: 'tool' }>[] })[] = []
  for (const p of parts) {
    if (p.k === 'text') out.push(p)
    else {
      const last = out[out.length - 1]
      if (last?.k === 'tools') last.tools.push(p.ev)
      else out.push({ k: 'tools', tools: [p.ev] })
    }
  }
  return out
}

function ToolGroup({ id, tools, open, toggle }: { id: string; tools: Extract<LogEvent, { k: 'tool' }>[]; open: Set<string>; toggle(key: string): void }): JSX.Element {
  const shown = open.has(id)
  const names = [...new Set(tools.map((t) => t.tool))].slice(0, 4).join(', ')
  return (
    <div className="hv-tools">
      <button type="button" className="hv-tools-head" aria-expanded={shown} onClick={() => toggle(id)}>
        <Icon name="chevron" size={12} width={2.4} />
        Worked · {tools.length === 1 ? '1 step' : `${tools.length} steps`} <span className="note">({names})</span>
      </button>
      {shown && (
        <div className="hv-tools-list">
          {tools.map((t) => (
            <ToolCall key={t.id} ev={t} open={open.has(`${id}:${t.id}`)} onToggle={() => toggle(`${id}:${t.id}`)} />
          ))}
        </div>
      )}
    </div>
  )
}
