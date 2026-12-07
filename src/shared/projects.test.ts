import { describe, expect, it } from 'vitest'
import { PROJECT_COLORS, projectColor, projectForIssue, projectWhere, selectionKey } from './projects'
import type { NightShiftProject } from './types'

const a: NightShiftProject = { id: 'a', name: 'App', linearProjectIds: ['lp1', 'lp2'], repoPath: 'C:\app', baseBranch: 'release' }
const b: NightShiftProject = { id: 'b', name: 'Site', linearProjectIds: ['lp2', 'lp3'] }

describe('projectForIssue', () => {
  it('finds the project linked to the ticket’s Linear project', () => {
    expect(projectForIssue([a, b], 'lp1')?.id).toBe('a')
    expect(projectForIssue([a, b], 'lp3')?.id).toBe('b')
  })
  it('prefers a project on the board when a Linear project is in two', () => {
    expect(projectForIssue([a, b], 'lp2')?.id).toBe('a')
    expect(projectForIssue([a, b], 'lp2', ['b'])?.id).toBe('b')
  })
  it('is null for tickets outside every project', () => {
    expect(projectForIssue([a, b], 'lp9')).toBeNull()
    expect(projectForIssue([a, b], null)).toBeNull()
  })
})

describe('projectWhere', () => {
  const defaults = { repoPath: 'C:\main', baseBranch: 'main' }
  it('uses the project’s own folder and branch', () => {
    expect(projectWhere(a, defaults)).toEqual({ repo: 'C:\app', base: 'release' })
  })
  it('falls back to Settings for what the project leaves empty', () => {
    expect(projectWhere(b, defaults)).toEqual({ repo: 'C:\main', base: 'main' })
    expect(projectWhere({ ...b, repoPath: '  ' }, defaults).repo).toBe('C:\main')
    expect(projectWhere(null, defaults)).toEqual({ repo: 'C:\main', base: 'main' })
  })
})

it('selectionKey ignores order', () => {
  expect(selectionKey(['b', 'a'])).toBe(selectionKey(['a', 'b']))
  expect(selectionKey([])).toBe('')
})

describe('projectColor', () => {
  it('uses the color picked for the project', () => {
    expect(projectColor([a, b], { ...b, color: '#123456' })).toBe('#123456')
  })
  it('otherwise takes a palette color by its place in the list', () => {
    expect(projectColor([a, b], a)).toBe(PROJECT_COLORS[0])
    expect(projectColor([a, b], b)).toBe(PROJECT_COLORS[1])
  })
})
