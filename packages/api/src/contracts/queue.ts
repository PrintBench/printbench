/**
 * The print queue: requests for something to be printed.
 */

import { z } from 'zod'
import type { PrintRequestPriority, PrintRequestStatus } from '@pb/core/requests'
import { allOf, defineContract } from '../contract'
import { pageQuerySchema, pageSchema } from '../pagination'
import { queryList, uuidParam } from './common'

export const requestStatuses = allOf<PrintRequestStatus>()([
  'requested',
  'printing',
  'done',
  'cancelled',
])
export const requestPriorities = allOf<PrintRequestPriority>()(['low', 'normal', 'high'])

export const queueItemSchema = z
  .object({
    id: z.uuid(),
    title: z.string(),
    notes: z.string().nullable(),
    /** Who it is for, as typed when it was asked for. */
    requestedBy: z.string().nullable(),
    /** The account it is for, when it is for one. */
    requestedByUserId: z.string().nullable(),
    model: z
      .object({
        publicId: z.string(),
        name: z.string(),
        /** Gone from disk since the last scan. */
        missing: z.boolean(),
      })
      .nullable(),
    file: z.object({ id: z.uuid(), filename: z.string().nullable() }).nullable(),
    quantity: z.number().int(),
    priority: z.enum(requestPriorities),
    status: z.enum(requestStatuses),
    material: z.string().nullable(),
    colorHex: z.string().nullable(),
    dueAt: z.iso.datetime().nullable(),
    closedAt: z.iso.datetime().nullable(),
    /** The logged print that fulfilled it. */
    printId: z.uuid().nullable(),
    createdBy: z.object({ id: z.string(), name: z.string().nullable() }).nullable(),
    createdAt: z.iso.datetime(),
  })
  .meta({ id: 'QueueItem' })

export const listQueue = defineContract({
  id: 'listQueue',
  method: 'GET',
  path: '/queue',
  tag: 'Queue',
  summary: 'List the print queue',
  description:
    'Open requests come first, most urgent first: by priority, then due date, then how long they ' +
    'have waited. Asking only for `done` and `cancelled` lists them newest first instead. ' +
    'Pages follow queue order, which changes as work is done.',
  access: { scope: 'queue:read', action: 'model:view' },
  query: pageQuerySchema.extend({
    status: queryList(z.enum(requestStatuses)).optional(),
    modelPublicId: z.string().max(64).optional(),
  }),
  response: pageSchema(queueItemSchema),
})

export const getQueueStats = defineContract({
  id: 'getQueueStats',
  method: 'GET',
  path: '/queue/stats',
  tag: 'Queue',
  summary: 'How many requests are in each state',
  access: { scope: 'queue:read', action: 'model:view' },
  response: z.object({
    waiting: z.number().int(),
    printing: z.number().int(),
    done: z.number().int(),
    cancelled: z.number().int(),
    /** Open and past their due date. */
    overdue: z.number().int(),
  }),
})

export const getQueueItem = defineContract({
  id: 'getQueueItem',
  method: 'GET',
  path: '/queue/{id}',
  tag: 'Queue',
  summary: 'Get a queue request',
  access: { scope: 'queue:read', action: 'model:view' },
  params: uuidParam,
  response: queueItemSchema,
})
