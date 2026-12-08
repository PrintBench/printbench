/**
 * Printers PrintBench can send files to. Never their addresses or
 * credentials: those stay with the admin who set the printer up.
 */

import { z } from 'zod'
import { defineContract } from '../contract'
import { pageQuerySchema, pageSchema } from '../pagination'
import { uuidParam } from './common'

export const printerSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    protocol: z.enum(['octoprint', 'moonraker', 'prusalink']),
    /** File extensions this printer can be sent, lower case without the dot. */
    acceptedExtensions: z.array(z.string()),
    /** When PrintBench last reached it, if ever. */
    lastSeenAt: z.iso.datetime().nullable(),
  })
  .meta({ id: 'Printer' })

export const listPrinters = defineContract({
  id: 'listPrinters',
  method: 'GET',
  path: '/printers',
  tag: 'Printers',
  summary: 'List printers',
  description: 'Ordered by name.',
  access: { scope: 'printer:read', action: 'model:view' },
  query: pageQuerySchema,
  response: pageSchema(printerSchema),
})

export const getPrinter = defineContract({
  id: 'getPrinter',
  method: 'GET',
  path: '/printers/{id}',
  tag: 'Printers',
  summary: 'Get a printer',
  access: { scope: 'printer:read', action: 'model:view' },
  params: uuidParam,
  response: printerSchema,
})

export const getPrinterStatus = defineContract({
  id: 'getPrinterStatus',
  method: 'GET',
  path: '/printers/{id}/status',
  tag: 'Printers',
  summary: 'Ask a printer whether it is online',
  description:
    'Contacts the printer now, waiting up to ten seconds. Also updates its `lastSeenAt`. ' +
    'Needs the role that may send files to printers.',
  access: { scope: 'printer:send', action: 'printhost:send' },
  params: uuidParam,
  response: z.object({
    online: z.boolean(),
    /** What the printer says it is doing, when it says. */
    state: z.string().nullable(),
    /** Its firmware or host software version, when it says. */
    version: z.string().nullable(),
  }),
})

export const sendToPrinter = defineContract({
  id: 'sendToPrinter',
  method: 'POST',
  path: '/printers/{id}/jobs',
  tag: 'Printers',
  summary: 'Send a sliced file to a printer',
  description:
    "Uploads one of a model's sliced files (an extension in the printer's " +
    '`acceptedExtensions`) and, with `startPrint`, starts it. Answers once the printer has ' +
    'taken the file, which on a slow connection can take minutes. If the printer refuses it ' +
    'the answer is 409 with its reason.',
  access: { scope: 'printer:send', action: 'printhost:send' },
  params: uuidParam,
  body: z.object({ fileId: z.uuid(), startPrint: z.boolean().default(false) }),
  response: z.object({
    printerName: z.string(),
    filename: z.string(),
    model: z.object({ publicId: z.string(), name: z.string() }),
    started: z.boolean(),
  }),
  status: 201,
  idempotent: true,
  audited: true,
})
