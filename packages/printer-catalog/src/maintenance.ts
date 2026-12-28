/**
 * What each printer's maker says to do to keep it running.
 *
 * Its own entry point: it is far larger than the list of printers, which the
 * printer form carries into the browser. Import this only on the server.
 */

import data from './maintenance.json' with { type: 'json' }
import { catalogKey, type MaintenanceSchedule } from './normalise'

export type {
  FilamentClass,
  MaintenanceCondition,
  MaintenanceInterval,
  MaintenanceSchedule,
  MaintenanceTask,
  MaintenanceUnit,
} from './normalise'

export const MAINTENANCE_SCHEDULES = data.schedules as MaintenanceSchedule[]

const byKey = new Map(MAINTENANCE_SCHEDULES.map((entry) => [catalogKey(entry), entry]))

/** Null for a printer nobody has written a schedule for, which is most of them. */
export function findMaintenanceSchedule(
  manufacturer: string | null | undefined,
  model: string | null | undefined,
): MaintenanceSchedule | null {
  if (!manufacturer || !model) return null
  return byKey.get(catalogKey({ manufacturer, model })) ?? null
}
