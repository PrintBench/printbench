/**
 * The parts of a project the browser needs too. Free of any database import;
 * reachable as `@pb/core/projects`, and re-exported by project-service.
 */

export const PROJECT_STATUSES = ['active', 'on_hold', 'done'] as const
export type ProjectStatus = (typeof PROJECT_STATUSES)[number]

export const PROJECT_STATUS_LABELS: Record<ProjectStatus, string> = {
  active: 'Active',
  on_hold: 'On hold',
  done: 'Done',
}

export const MAX_PROJECT_NAME = 200
export const MAX_PROJECT_NOTES = 5000
/** A tonne. Anything larger is a typing mistake. */
export const MAX_PLANNED_G = 1_000_000
