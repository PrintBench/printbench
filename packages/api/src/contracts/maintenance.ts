/**
 * The upkeep each printer is due, as the Maintenance page shows it.
 *
 * Top level rather than under `/printers/{id}`, so a client needs one call for
 * the count it puts beside its navigation.
 */

import { z } from 'zod'
import type { MaintenanceStatus } from '@pb/core'
import { allOf, defineContract } from '../contract'
import { pageQuerySchema, pageSchema } from '../pagination'
import { uuidParam } from './common'

export const maintenanceStatuses = allOf<MaintenanceStatus>()(['due', 'soon', 'ok', 'as-needed'])

export const maintenanceTaskSchema = z
  .object({
    /** Stable between releases. Unique within a printer, not across them. */
    id: z.string(),
    name: z.string(),
    /** `as-needed` tasks have no interval that can be counted, so they are never due. */
    status: z.enum(maintenanceStatuses),
    /** Share of the interval used up. 1 or more is due. */
    progress: z.number(),
    /** Why, for a person to read: "Due since 3 Dec", "2.1 of 3 spools". */
    reason: z.string().nullable(),
    /** How often, for a person to read. The first to run out makes the task due. */
    intervals: z.array(z.string()),
    /** Reasons to do it whatever the intervals say. */
    triggers: z.array(z.string()),
    /** Optional parts the printer must be fitted with for the task to apply. */
    requires: z.array(z.string()),
    /** Whether the printer should be off or on for the work; `both` is on for some steps only. */
    power: z.enum(['off', 'on', 'both']).nullable(),
    tools: z.array(z.string()),
    supplies: z.array(z.string()),
    warnings: z.array(z.string()),
    instructions: z.array(z.string()),
    /** The maker's own guide to this task. */
    guideUrl: z.string().nullable(),
    lastDone: z
      .object({
        /** The record, for `DELETE /maintenance/records/{id}`. */
        id: z.uuid(),
        at: z.iso.datetime(),
        /** Who did it. Null once their account is gone. */
        userName: z.string().nullable(),
        /** Whether the caller's role lets them remove it: members their own, admins anyone's. */
        canUndo: z.boolean(),
      })
      .nullable(),
    /** An admin has said this printer does not need it. Left out of the counts. */
    skipped: z.boolean(),
  })
  .meta({ id: 'MaintenanceTask' })

export const printerMaintenanceSchema = z
  .object({
    /** The printer's id, as in `/printers/{id}`. */
    id: z.uuid(),
    name: z.string(),
    manufacturer: z.string().nullable(),
    model: z.string().nullable(),
    /** Where tasks that have never been recorded are counted from. */
    since: z.iso.datetime(),
    /** Null when PrintBench knows no schedule for this make and model. */
    schedule: z
      .object({ publisher: z.string(), sourceUrl: z.string(), notes: z.array(z.string()) })
      .nullable(),
    /** How many tasks are `due`, and how many `soon`. */
    due: z.number().int(),
    soon: z.number().int(),
    /**
     * No print was logged on it in the last 30 days, so tasks counted in spools or print hours
     * may be due sooner than they say.
     */
    usageUnknown: z.boolean(),
    /** Most pressing first. */
    tasks: z.array(maintenanceTaskSchema),
  })
  .meta({ id: 'PrinterMaintenance' })

export const listMaintenance = defineContract({
  id: 'listMaintenance',
  method: 'GET',
  path: '/maintenance',
  tag: 'Maintenance',
  summary: 'List the maintenance each printer is due',
  description:
    'Every printer, ordered by name, with its tasks. A printer whose make and model has no ' +
    'schedule is listed with `schedule` null and no tasks. Needs the role that may log ' +
    'maintenance.',
  access: { scope: 'printer:read', action: 'maintenance:log' },
  query: pageQuerySchema,
  response: pageSchema(printerMaintenanceSchema),
})

export const recordMaintenance = defineContract({
  id: 'recordMaintenance',
  method: 'POST',
  path: '/maintenance/records',
  tag: 'Maintenance',
  summary: 'Record maintenance as done',
  description:
    'Takes several tasks at once, for a printer serviced in one sitting, and records all of them ' +
    'or none. Answers with the printer as it now stands.',
  access: { scope: 'print:write', action: 'maintenance:log' },
  bodyExample: {
    printerId: '00000000-0000-4000-8000-000000000001',
    taskIds: ['x-axis-rods-clean'],
  },
  body: z.object({
    printerId: z.uuid(),
    taskIds: z.array(z.string().min(1).max(200)).min(1).max(100),
    /** Now, if left out. Not in the future. */
    doneAt: z.iso.datetime({ offset: true }).optional(),
  }),
  response: printerMaintenanceSchema,
  status: 201,
  idempotent: true,
  audited: true,
})

export const undoMaintenance = defineContract({
  id: 'undoMaintenance',
  method: 'DELETE',
  path: '/maintenance/records/{id}',
  tag: 'Maintenance',
  summary: 'Remove a maintenance record made by mistake',
  description:
    'The record before it, if any, counts again. Members may remove their own and admins ' +
    "anyone's; somebody else's answers 404.",
  access: { scope: 'print:write', action: 'maintenance:log' },
  params: uuidParam,
  audited: true,
})
