/**
 * The print queue: requests for something to be printed.
 */

import { z } from 'zod'
import type { PrintRequestPriority, PrintRequestStatus } from '@pb/core/requests'
import { allOf, defineContract } from '../contract'
import { pageQuerySchema, pageSchema } from '../pagination'
import { queryList, uuidParam } from './common'
import { printerKinds } from './printers'

export const requestStatuses = allOf<PrintRequestStatus>()([
  'requested',
  'printing',
  'done',
  'cancelled',
  'failed',
  'reprint',
])
export const requestPriorities = allOf<PrintRequestPriority>()(['low', 'normal', 'high'])

export const queueItemSchema = z
  .object({
    id: z.uuid(),
    /** What people quote, such as PB-001. Never changes and is never reused. */
    reference: z.string(),
    title: z.string(),
    notes: z.string().nullable(),
    /** Who it is for, as typed when it was asked for. */
    requestedBy: z.string().nullable(),
    /** The person of that name in `/queue/requesters`. Null once they are removed from the list. */
    requesterId: z.uuid().nullable(),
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
    /** The printer it is assigned to. `id` is null once that printer has been removed. */
    printer: z.object({ id: z.uuid().nullable(), name: z.string() }).nullable(),
    dueAt: z.iso.datetime().nullable(),
    closedAt: z.iso.datetime().nullable(),
    /** The print its current status logged: a success when `done`, a failure when `failed`. */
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
    '`failed` and `reprint` count as open. Pages follow queue order, which changes as work is done.',
  access: { scope: 'queue:read', action: 'model:view' },
  query: pageQuerySchema.extend({
    status: queryList(z.enum(requestStatuses)).optional(),
    modelPublicId: z.string().max(64).optional(),
    requesterId: z.uuid().optional(),
    printerId: z.uuid().optional(),
    /** Open requests past their due date, or due in the next three days. */
    due: z.enum(['overdue', 'soon']).optional(),
    /** Matches the reference, title, linked model, who asked or the Shopify order number. */
    q: z.string().max(200).optional(),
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
    /** Everything still to come off a printer: waiting, printing, failed and re-print. */
    open: z.number().int(),
    waiting: z.number().int(),
    printing: z.number().int(),
    failed: z.number().int(),
    reprint: z.number().int(),
    done: z.number().int(),
    cancelled: z.number().int(),
    /** Open and past their due date. */
    overdue: z.number().int(),
    /** Open and due in the next three days, not counting the overdue. */
    dueSoon: z.number().int(),
  }),
})

export const requesterSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    requestCount: z.number().int(),
    /** How many of those are still open. */
    openCount: z.number().int(),
    lastRequestedAt: z.iso.datetime().nullable(),
  })
  .meta({ id: 'Requester' })

export const listQueueRequesters = defineContract({
  id: 'listQueueRequesters',
  method: 'GET',
  path: '/queue/requesters',
  tag: 'Queue',
  summary: 'List the people who have asked for prints',
  description:
    'Ordered by name. Someone is added the first time a request names them in `requestedBy`. ' +
    'Adding, renaming and removing people is done in PrintBench, under Manage → People.',
  access: { scope: 'queue:read', action: 'model:view' },
  query: pageQuerySchema,
  response: pageSchema(requesterSchema),
})

export const queuePrinterSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    /** What PrintBench can do with it; see `/printers`. */
    kind: z.enum(printerKinds),
  })
  .meta({ id: 'QueuePrinter' })

export const listQueuePrinters = defineContract({
  id: 'listQueuePrinters',
  method: 'GET',
  path: '/queue/printers',
  tag: 'Queue',
  summary: 'List the printers a request can be assigned to',
  description:
    'Ordered by name. The same printers as `/printers`, for tokens that only have `queue:read`.',
  access: { scope: 'queue:read', action: 'model:view' },
  query: pageQuerySchema,
  response: pageSchema(queuePrinterSchema),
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

const colorHex = z.string().regex(/^#[0-9a-fA-F]{6}$/, 'A hex colour like #1a2b3c')

/** Fields a request can be created with or changed to. `null` clears on PATCH. */
const queueFields = {
  notes: z.string().max(5000).nullable(),
  /** Who it is for, as a name. Your own name links it to your account. */
  requestedBy: z.string().max(120).nullable(),
  quantity: z.number().int().min(1).max(999),
  priority: z.enum(requestPriorities),
  material: z.string().max(120).nullable(),
  colorHex: colorHex.nullable(),
  dueAt: z.iso.datetime({ offset: true }).nullable(),
  /** From `/queue/printers`. Needs a member. This records the assignment; nothing is sent. */
  printerId: z.uuid().nullable(),
}

export const createQueueItem = defineContract({
  id: 'createQueueItem',
  method: 'POST',
  path: '/queue',
  tag: 'Queue',
  summary: 'Ask for something to be printed',
  description:
    'Without `modelPublicId`, a model whose name matches the title exactly is linked ' +
    'automatically. Each copy is a request of its own, with its own reference and status: a ' +
    '`quantity` of 4 adds four requests with a `quantity` of 1. The response is the first, and ' +
    '`alsoAdded` lists the rest.',
  access: { scope: 'queue:write', action: 'request:create' },
  bodyExample: {
    title: 'Cable clips',
    quantity: 4,
    priority: 'normal',
    material: 'PETG',
    notes: 'Any colour',
  },
  body: z
    .object(queueFields)
    .partial()
    .extend({
      title: z.string().trim().min(1).max(200),
      modelPublicId: z.string().max(64).optional(),
      /** A file of that model, when one part is wanted. Needs `modelPublicId`. */
      fileId: z.uuid().optional(),
    }),
  response: queueItemSchema
    .extend({
      /** The other requests added when `quantity` was more than 1. */
      alsoAdded: z.array(z.object({ id: z.uuid(), reference: z.string() })),
    })
    .meta({ id: 'AddedQueueItem' }),
  status: 201,
  idempotent: true,
  audited: true,
})

export const updateQueueItem = defineContract({
  id: 'updateQueueItem',
  method: 'PATCH',
  path: '/queue/{id}',
  tag: 'Queue',
  summary: 'Change a queue request, move it along, or link it to a model',
  description:
    'Fields left out are unchanged; `null` clears. Anyone may change their own open request; ' +
    "marking one `printing`, `done` or `failed`, assigning a printer, or changing someone else's, " +
    'needs a member. Marking a linked request `done` or `failed` logs a print of its model. ' +
    'Going back to `requested` withdraws that print; `reprint` keeps it. ' +
    '`modelPublicId: null` unlinks it.',
  access: { scope: 'queue:write', action: 'request:create' },
  params: uuidParam,
  bodyExample: { status: 'printing' },
  body: z
    .object(queueFields)
    .extend({
      title: z.string().trim().min(1).max(200),
      status: z.enum(requestStatuses),
      modelPublicId: z.string().max(64).nullable(),
      fileId: z.uuid().nullable(),
    })
    .partial(),
  response: queueItemSchema,
  audited: true,
})

export const deleteQueueItem = defineContract({
  id: 'deleteQueueItem',
  method: 'DELETE',
  path: '/queue/{id}',
  tag: 'Queue',
  summary: 'Remove a request from the queue',
  description:
    "Your own requests, or anyone's with a member role. To keep a record, set it `cancelled` instead.",
  access: { scope: 'queue:write', action: 'request:create' },
  params: uuidParam,
  audited: true,
})
