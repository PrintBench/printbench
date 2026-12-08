/**
 * Print history: what was printed, how, and how it went.
 */

import { z } from 'zod'
import type { PrintStatus } from '@pb/core'
import { allOf, defineContract } from '../contract'
import { pageQuerySchema, pageSchema } from '../pagination'
import { queryList, uuidParam } from './common'

export const printStatuses = allOf<PrintStatus>()(['in_progress', 'success', 'partial', 'failed'])

export const filamentUseSchema = z
  .object({
    spoolId: z.uuid(),
    /** Grams. */
    grams: z.number(),
    /** Cost of one gram when the print was logged, if the spool had a price. */
    costPerGram: z.number().nullable(),
    /** The filament as it was when the print was logged, so later edits do not rewrite history. */
    filament: z.object({
      name: z.string(),
      brand: z.string().nullable(),
      material: z.string(),
      colorName: z.string().nullable(),
      colorHex: z.string().nullable(),
      diameterMm: z.number(),
      nozzleTempC: z.number().nullable(),
      bedTempC: z.number().nullable(),
      spoolLabel: z.string().nullable(),
    }),
  })
  .meta({ id: 'FilamentUse' })

export const printSchema = z
  .object({
    id: z.uuid(),
    model: z.object({ publicId: z.string(), name: z.string() }),
    file: z.object({ id: z.uuid(), filename: z.string().nullable() }).nullable(),
    status: z.enum(printStatuses),
    printedBy: z.string().nullable(),
    printerName: z.string().nullable(),
    startedAt: z.iso.datetime().nullable(),
    finishedAt: z.iso.datetime().nullable(),
    durationMinutes: z.number().int().nullable(),
    /** Grams. */
    filamentUsed: z.number().nullable(),
    filamentCost: z.number().nullable(),
    filamentUsage: z.array(filamentUseSchema),
    rating: z.number().int().nullable(),
    notes: z.string().nullable(),
    settings: z.object({
      material: z.string().nullable(),
      colorHex: z.string().nullable(),
      colorName: z.string().nullable(),
      filamentBrand: z.string().nullable(),
      layerHeightMm: z.number().nullable(),
      nozzleMm: z.number().nullable(),
      /** An open list, e.g. `brass`, `hardened_steel`; more may be added. */
      nozzleType: z.string().nullable(),
      infillPercent: z.number().nullable(),
      wallCount: z.number().int().nullable(),
      supports: z.boolean().nullable(),
      /** `none`, `skirt`, `brim` or `raft`; more may be added. */
      adhesion: z.string().nullable(),
      nozzleTempC: z.number().nullable(),
      bedTempC: z.number().nullable(),
      slicerName: z.string().nullable(),
      slicerVersion: z.string().nullable(),
      slicerProfile: z.string().nullable(),
    }),
    createdAt: z.iso.datetime(),
  })
  .meta({ id: 'Print' })

export const listPrints = defineContract({
  id: 'listPrints',
  method: 'GET',
  path: '/prints',
  tag: 'Prints',
  summary: 'List print history',
  description: 'Newest first, by start time where there is one.',
  access: { scope: 'print:read', action: 'model:view' },
  query: pageQuerySchema.extend({
    status: queryList(z.enum(printStatuses)).optional(),
    modelPublicId: z.string().max(64).optional(),
  }),
  response: pageSchema(printSchema),
})

export const getPrintStats = defineContract({
  id: 'getPrintStats',
  method: 'GET',
  path: '/prints/stats',
  tag: 'Prints',
  summary: 'Print totals, overall or for one model',
  access: { scope: 'print:read', action: 'model:view' },
  query: z.object({ modelPublicId: z.string().max(64).optional() }),
  response: z.object({
    total: z.number().int(),
    successes: z.number().int(),
    failures: z.number().int(),
    /** Between 0 and 1; null until something has finished. */
    successRate: z.number().nullable(),
    lastPrintedAt: z.iso.datetime().nullable(),
    /** Grams. */
    totalFilament: z.number(),
    totalDurationMinutes: z.number(),
  }),
})

export const getPrint = defineContract({
  id: 'getPrint',
  method: 'GET',
  path: '/prints/{id}',
  tag: 'Prints',
  summary: 'Get a logged print',
  access: { scope: 'print:read', action: 'model:view' },
  params: uuidParam,
  response: printSchema,
})
