import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import type { LinearIssue, Run, StepDef } from '../shared/types'

// Script steps run for real (through the shell, in a temp folder). Claude steps don't: `claude -p …`
// is swapped for a stand-in that records what the runner sends on stdin and ends its turn at once.
const h = vi.hoisted(() => ({ userData: '', stdin: [] as string[] }))

vi.mock('electron', () => ({ app: { getPath: () => h.userData } }))

vi.mock('child_process', async (importOriginal) => {
  const actual = await importOriginal<typeof import('child_process')>()
  const { EventEmitter } = await import('events')
  const { PassThrough, Writable } = await import('stream')
  return {
    ...actual,
    spawn: (command: string, options: Parameters<typeof actual.spawn>[2]) => {
      if (!/^claude -p/.test(command)) return actual.spawn(command, options)
      const child = Object.assign(new EventEmitter(), {
        stdout: new PassThrough(),
        stderr: new PassThrough(),
        pid: undefined,
        stdin: new Writable({
          write(chunk, _enc, done) {
            h.stdin.push(chunk.toString())
            done()
          },
          final(done) {
            done()
            setImmediate(() => child.emit('close', 0))
          }
        })
      })
      // One finished turn that needs nobody: the runner ends the session.
      setImmediate(() => child.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, result: 'Done.' }) + '\n'))
      return child
    }
  }
})

const { Runner, withRunContext, RUN_CONTEXT_MAX, RUN_CONTEXT_FILE } = await import('./runner')

let root: string
let repo: string

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'ns-runner-'))
  h.userData = join(root, 'userData')
  repo = join(root, 'repo')
  mkdirSync(repo, { recursive: true })
  h.stdin = []
})
afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

function makeRunner(keepRunFiles = true): InstanceType<typeof Runner> {
  return new Runner({
    getRepoPath: () => repo,
    getBaseBranch: () => 'main',
    getWorktreeMode: () => 'agent', // steps run in the repo folder; no worktree to set up
    getWorktreePath: () => '',
    getMaxConcurrent: () => 3,
    keepRunFiles: () => keepRunFiles,
    moveIssue: async () => undefined,
    onRuns: () => undefined,
    onOutput: () => undefined,
    onWaiting: () => undefined,
    applyFailurePlan: async () => ({ removedLabel: false }),
    getSet: () => undefined,
    cleanupWorktrees: async () => true
  })
}

const issue = { id: 'issue-1', identifier: 'IGN-1', title: 'Test ticket', branchName: 'chore/ign-1' } as LinearIssue

async function runSteps(runner: InstanceType<typeof Runner>, steps: StepDef[]): Promise<Run> {
  const run = runner.start(issue, { name: 'Test', states: [], steps })
  await vi.waitFor(() => expect(['done', 'failed', 'stopped']).toContain(run.status), { timeout: 15_000, interval: 50 })
  return run
}

// A script step running a line of Node, quoted so it works in cmd, PowerShell and bash.
const node = (code: string): string => `node -e "${code}"`
const script = (name: string, run: string): StepDef => ({ name, type: 'script', run })
const claude = (prompt: string): StepDef => ({ name: 'Claude', type: 'claude', run: `claude -p "${prompt}" --permission-mode auto` })
const sentPrompt = (): string => JSON.parse(h.stdin[0]).message.content as string

describe('RUN_DIR', () => {
  it('is replaced in step text and set as NS_RUN_DIR, in a folder made for the run', async () => {
    const runner = makeRunner()
    const run = await runSteps(runner, [
      script('Write env', node("require('fs').writeFileSync(require('path').join(process.env.NS_RUN_DIR, 'env.txt'), process.env.NS_RUN_DIR)")),
      script('Echo', 'echo $RUN_DIR')
    ])
    const dir = runner.runDir(run)
    expect(run.status).toBe('done')
    expect(dir).toBe(join(h.userData, 'runs', run.id))
    expect(existsSync(dir)).toBe(true)
    expect(readFileSync(join(dir, 'env.txt'), 'utf8')).toBe(dir)
    expect(run.steps[1].command).toBe(`echo ${dir}`)
  })

  it('is set for Claude steps too', async () => {
    const runner = makeRunner()
    const run = await runSteps(runner, [{ name: 'Claude', type: 'claude', run: 'claude -p "Look in $RUN_DIR" --permission-mode auto' }])
    expect(sentPrompt()).toBe(`Look in ${runner.runDir(run)}`)
  })
})

describe('agent-context.md', () => {
  it('is added to a later Claude step prompt when an earlier step wrote it', async () => {
    const runner = makeRunner()
    const run = await runSteps(runner, [
      script('Gather', node("require('fs').writeFileSync(require('path').join(process.env.NS_RUN_DIR, 'agent-context.md'), 'From the check step')")),
      claude('Do the thing')
    ])
    expect(run.status).toBe('done')
    expect(sentPrompt()).toBe('Do the thing\n\n## Context from earlier steps\n\nFrom the check step')
    const log = readFileSync(run.logFile, 'utf8')
    expect(log).toContain(`Added ${RUN_CONTEXT_FILE} to the prompt (0.0 KB).`)
  })

  it('adds nothing when the file is absent', async () => {
    const runner = makeRunner()
    const run = await runSteps(runner, [script('Nothing', node('0')), claude('Do the thing')])
    expect(run.status).toBe('done')
    expect(sentPrompt()).toBe('Do the thing')
    expect(readFileSync(run.logFile, 'utf8')).not.toContain(RUN_CONTEXT_FILE)
  })

  it('is cut at 40 KB, with a line saying so', () => {
    const dir = join(root, 'cap')
    mkdirSync(dir)
    writeFileSync(join(dir, RUN_CONTEXT_FILE), 'x'.repeat(50 * 1024))
    const r = withRunContext('Prompt', dir)
    const added = r.prompt.slice('Prompt\n\n## Context from earlier steps\n\n'.length)
    expect(added.startsWith('x'.repeat(RUN_CONTEXT_MAX))).toBe(true)
    expect(added).not.toContain('x'.repeat(RUN_CONTEXT_MAX + 1))
    expect(added.endsWith(`\n\n[Cut at 40.0 KB: ${RUN_CONTEXT_FILE} is 50.0 KB.]`)).toBe(true)
    expect(r.note).toBe(`Added ${RUN_CONTEXT_FILE} to the prompt (50.0 KB, cut to 40.0 KB).`)
  })

  it('is not cut at exactly 40 KB, and a cut never leaves half a character', () => {
    const dir = join(root, 'edge')
    mkdirSync(dir)
    writeFileSync(join(dir, RUN_CONTEXT_FILE), 'y'.repeat(RUN_CONTEXT_MAX))
    expect(withRunContext('P', dir).note).toBe(`Added ${RUN_CONTEXT_FILE} to the prompt (40.0 KB).`)
    // "é" is two bytes; the 40 KB mark falls in the middle of the last one.
    writeFileSync(join(dir, RUN_CONTEXT_FILE), 'z'.repeat(RUN_CONTEXT_MAX - 1) + 'é'.repeat(10))
    const r = withRunContext('P', dir)
    expect(r.prompt).not.toContain('�')
    expect(r.prompt).toContain('z'.repeat(RUN_CONTEXT_MAX - 1) + '\n\n[Cut at')
  })
})

describe('unchanged behaviour', () => {
  it('exit code 78 still ends the run as done and skips the rest', async () => {
    const runner = makeRunner()
    const run = await runSteps(runner, [script('Check', node('process.exit(78)')), claude('Never runs')])
    expect(run.status).toBe('done')
    expect(run.steps[1].status).toBe('skipped')
    expect(h.stdin).toHaveLength(0)
  })
})

describe('run files', () => {
  // Writes runs.json with these runs, and a log, events file and folder for each id given.
  function seed(runIds: string[], withFiles: string[]): string {
    const dir = join(h.userData, 'runs')
    mkdirSync(join(dir, 'logs'), { recursive: true })
    const runs = runIds.map((id, i) => ({
      id,
      issueId: 'issue-1',
      identifier: 'IGN-1',
      title: 't',
      stepsName: 'Test',
      runner: 'local',
      status: 'done',
      branch: 'b',
      worktree: '',
      steps: [],
      currentStep: -1,
      createdAt: 1_000_000 - i,
      logFile: join(dir, 'logs', `${id}.log`),
      logTail: ''
    }))
    writeFileSync(join(dir, 'runs.json'), JSON.stringify(runs))
    for (const id of withFiles) {
      writeFileSync(join(dir, 'logs', `${id}.log`), 'log')
      writeFileSync(join(dir, 'logs', `${id}.events.jsonl`), '{}')
      mkdirSync(join(dir, id), { recursive: true })
      writeFileSync(join(dir, id, RUN_CONTEXT_FILE), 'ctx')
    }
    return dir
  }
  const filesOf = (dir: string, id: string): boolean[] => [join(dir, 'logs', `${id}.log`), join(dir, 'logs', `${id}.events.jsonl`), join(dir, id)].map((p) => existsSync(p))

  it('with Keep run files off, removes the folder with the logs of runs no longer in the history', () => {
    const dir = seed(['ign-1-kept'], ['ign-1-kept', 'ign-1-gone'])
    makeRunner(false)
    expect(filesOf(dir, 'ign-1-kept')).toEqual([true, true, true])
    expect(filesOf(dir, 'ign-1-gone')).toEqual([false, false, false])
  })

  it('with Keep run files off, removes them as a run drops past the last 200', async () => {
    const ids = Array.from({ length: 200 }, (_, i) => `ign-1-r${i}`)
    const dir = seed(ids, [ids[0], ids[199]])
    const runner = makeRunner(false)
    expect(filesOf(dir, ids[199])).toEqual([true, true, true])
    const run = await runSteps(runner, [script('One', node('0'))])
    expect(runner.list()).toHaveLength(200)
    expect(runner.list()[0].id).toBe(run.id)
    expect(filesOf(dir, ids[199])).toEqual([false, false, false])
    expect(filesOf(dir, ids[0])).toEqual([true, true, true])
  })

  it('with Keep run files on (the default), removes nothing', () => {
    const dir = seed(['ign-1-kept'], ['ign-1-kept', 'ign-1-gone'])
    makeRunner(true)
    expect(filesOf(dir, 'ign-1-gone')).toEqual([true, true, true])
  })
})
