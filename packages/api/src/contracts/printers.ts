/**
 * The printers on this instance's list. Never their addresses or credentials:
 * those stay with the admin who set the printer up.
 */

import { z } from 'zod'
import type { PrinterKind } from '@pb/core/printers'
import { allOf, defineContract } from '../contract'
import { pageQuerySchema, pageSchema } from '../pagination'
import { uuidParam } from './common'

export const printerKinds = allOf<PrinterKind>()(['network', 'bambu', 'reference'])

export const printerSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    /** As in PrintBench's printer catalogue, or typed in for one it does not list. */
    manufacturer: z.string().nullable(),
    model: z.string().nullable(),
    /**
     * `network` printers can be sent files, `bambu` ones are followed through Bambu Cloud, and
     * `reference` ones are only a name to queue work for and log prints against.
     */
    kind: z.enum(printerKinds),
    /** How files are sent to it; `none` unless its `kind` is `network`. */
    protocol: z.enum(['octoprint', 'moonraker', 'prusalink', 'none']),
    /** File extensions this printer can be sent, lower case without the dot. Empty if it takes none. */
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
  description:
    'Ordered by name. Includes printers that cannot be sent files; their `acceptedExtensions` is empty.',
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
    'Contacts the printer now, waiting up to ten seconds, and updates its `lastSeenAt`. For a ' +
    '`bambu` printer it answers with the latest report from Bambu Cloud instead, including its ' +
    'nozzle and bed temperatures while it is online. A `reference` ' +
    'printer has nothing to ask, so the answer is 409. ' +
    'Needs the role that may send files to printers.',
  access: { scope: 'printer:send', action: 'printhost:send' },
  params: uuidParam,
  response: z.object({
    online: z.boolean(),
    /** What the printer says it is doing, when it says. */
    state: z.string().nullable(),
    /** Its firmware or host software version, when it says. */
    version: z.string().nullable(),
    /**
     * Degrees Celsius, as a `bambu` printer last reported them. Null for other printers and
     * while a `bambu` one is not online. A target of 0 means that heater is off.
     */
    temperatures: z
      .object({
        nozzle: z.number().nullable(),
        nozzleTarget: z.number().nullable(),
        bed: z.number().nullable(),
        bedTarget: z.number().nullable(),
      })
      .nullable(),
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
  bodyExample: { fileId: '5b0c8c1e-7f43-4d3a-9a51-2f6f0f4f7c11', startPrint: false },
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
