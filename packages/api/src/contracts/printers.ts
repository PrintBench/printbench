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
