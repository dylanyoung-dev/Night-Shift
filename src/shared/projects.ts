import type { NightShiftProject } from './types'

// The Night Shift project a ticket belongs to: the first one linked to its Linear project. Projects
// on the board (prefer) win over the rest, so a Linear project in two of them follows what's shown.
export function projectForIssue(projects: NightShiftProject[], linearProjectId: string | null | undefined, prefer: string[] = []): NightShiftProject | null {
  if (!linearProjectId) return null
  const linked = projects.filter((p) => p.linearProjectIds.includes(linearProjectId))
  return linked.find((p) => prefer.includes(p.id)) ?? linked[0] ?? null
}

// Where a project's agents work: its own folder and base branch, or the defaults from Settings.
export function projectWhere(project: NightShiftProject | null, defaults: { repoPath: string; baseBranch: string }): { repo: string; base: string } {
  return { repo: project?.repoPath?.trim() || defaults.repoPath, base: project?.baseBranch?.trim() || defaults.baseBranch }
}

// Colors to pick for a project, readable on light and dark. A project without its own takes one of
// these by its place in the list, so neighbours differ.
export const PROJECT_COLORS = ['#5e6ad2', '#26b5ce', '#4cb782', '#f2994a', '#eb5757', '#bb87fc', '#f7c948', '#e86fb6', '#8a96a8', '#2f9e8f']

export function projectColor(projects: NightShiftProject[], project: NightShiftProject): string {
  if (project.color) return project.color
  const i = Math.max(0, projects.findIndex((p) => p.id === project.id))
  return PROJECT_COLORS[i % PROJECT_COLORS.length]
}

// The projects on the board, as one key (for caches and saved board views).
export const selectionKey = (ids: string[]): string => [...ids].sort().join(',')
