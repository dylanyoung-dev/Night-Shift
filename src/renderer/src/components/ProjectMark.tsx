import type { NightShiftProject } from '../../../shared/types'
import { ACTION_ICONS } from '../../../shared/actionIcons'
import { projectColor } from '../../../shared/projects'
import { ActionIcon } from './ActionIcon'

// A project's mark in its color: its icon when one is picked, otherwise a small square.
export function ProjectMark({ project, projects, big = false }: { project: NightShiftProject; projects: NightShiftProject[]; big?: boolean }): JSX.Element {
  const color = projectColor(projects, project)
  if (project.icon && ACTION_ICONS[project.icon]) {
    return (
      <span className={`proj-icon${big ? ' big' : ''}`} style={{ color }} aria-hidden="true">
        <ActionIcon name={project.icon} size={big ? 16 : 12} />
      </span>
    )
  }
  return <span className={`proj-dot${big ? ' big' : ''}`} style={{ background: color }} aria-hidden="true" />
}
