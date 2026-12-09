import { describe, it, expect } from 'vitest'
import { chatMessages } from './HomeView'

const log = [
  'Night Shift: Chat about AmplifyUP',
  'Worktree: C:/repo (the repo folder itself)',
  '',
  '▶ You: How is Stripe set up?',
  '  For UAT and prod.',
  '',
  '▸ Claude',
  '$ claude -p "..." --permission-mode auto',
  '  (in C:/repo)',
  '● Claude started · claude-opus-5-5 · auto permissions',
  '',
  'Let me look.',
  '→ Grep "stripe" in src',
  '  │ src/billing.ts',
  '→ Read src/billing.ts',
  '  (read 40 lines)',
  '',
  'Stripe keys come from **STRIPE_SECRET_KEY**.',
  '',
  '⏸ Needs you: Claude asked: anything else?',
  '  Reply below, or finish the step to carry on.',
  '',
  '▶ You: Thanks',
  '',
  'You finished this step.',
  '',
  'Run done.',
  '',
  '▸ Reply: picking up the Claude session from "Claude"',
  '▶ You: One more',
  '  (in C:/repo)',
  'Sure.'
].join('\n')

describe('chat transcript', () => {
  it('reads your messages, Claude’s text and tool calls, and leaves out Night Shift’s own lines', () => {
    const m = chatMessages(log)
    expect(m.map((x) => x.role)).toEqual(['you', 'claude', 'you', 'you', 'claude'])
    expect(m[0]).toEqual({ role: 'you', text: 'How is Stripe set up?\nFor UAT and prod.' })
    const c = m[1]
    if (c.role !== 'claude') throw new Error('expected Claude')
    expect(c.parts.map((p) => p.k)).toEqual(['text', 'tool', 'tool', 'text'])
    expect(c.parts[3]).toEqual({ k: 'text', text: 'Stripe keys come from **STRIPE_SECRET_KEY**.' })
    expect(m[3]).toEqual({ role: 'you', text: 'One more' })
    expect(m[4]).toEqual({ role: 'claude', parts: [{ k: 'text', text: 'Sure.' }] })
  })
})
