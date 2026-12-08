import { afterEach, describe, expect, it } from 'vitest'
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { keepClaudeLogs } from './claudeRetention'

const dirs: string[] = []
const file = (content?: string): string => {
  const dir = mkdtempSync(join(tmpdir(), 'claude-ret-'))
  dirs.push(dir)
  const path = join(dir, 'settings.json')
  if (content !== undefined) writeFileSync(path, content)
  return path
}
const read = (path: string): Record<string, unknown> => JSON.parse(readFileSync(path, 'utf8'))
afterEach(() => dirs.splice(0).forEach((d) => rmSync(d, { recursive: true, force: true })))

describe('keepClaudeLogs', () => {
  it('raises cleanupPeriodDays to the run history, keeping the other settings', () => {
    const path = file(JSON.stringify({ effortLevel: 'medium', autoMode: { allow: ['$defaults'] } }))
    expect(keepClaudeLogs(90, path)).toEqual({ days: 90, changed: true })
    expect(read(path)).toEqual({ effortLevel: 'medium', autoMode: { allow: ['$defaults'] }, cleanupPeriodDays: 90 })
  })
  it('never lowers a longer setting', () => {
    const path = file(JSON.stringify({ cleanupPeriodDays: 180 }))
    expect(keepClaudeLogs(90, path)).toEqual({ days: 180, changed: false })
    expect(read(path).cleanupPeriodDays).toBe(180)
  })
  it('creates the file when there is none', () => {
    const path = file()
    keepClaudeLogs(90, path)
    expect(read(path)).toEqual({ cleanupPeriodDays: 90 })
  })
  it("leaves a file it can't read alone", () => {
    const path = file('{ not json')
    expect('error' in keepClaudeLogs(90, path)).toBe(true)
    expect(readFileSync(path, 'utf8')).toBe('{ not json')
  })
})
