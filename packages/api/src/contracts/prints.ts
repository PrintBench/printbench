/**
 * Print history: what was printed, how, and how it went.
 */

import { z } from 'zod'
import type { PrintStatus } from '@pb/core'
import { BED_ADHESIONS, NOZZLE_TYPES } from '@pb/core/prints'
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
    /** One of `/printers`. Null when the name is not one of them, or it has been removed. */
    printerId: z.uuid().nullable(),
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
    printerId: z.uuid().optional(),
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

const optionalNumber = (min: number, max: number) => z.number().min(min).max(max).nullable()

/** What can be said about a print. On PATCH, fields left out are unchanged and `null` clears. */
const printFields = z.object({
  status: z.enum(printStatuses),
  /** A file of the model, when one part was printed. */
  fileId: z.uuid().nullable(),
  /** One of `/printers`. Its name is recorded, whatever `printerName` says. */
  printerId: z.uuid().nullable(),
  /** Any name. One that belongs to a printer in `/printers` is linked to it. */
  printerName: z.string().max(200).nullable(),
  startedAt: z.iso.datetime({ offset: true }).nullable(),
  finishedAt: z.iso.datetime({ offset: true }).nullable(),
  durationMinutes: z.number().int().min(0).max(100_000).nullable(),
  /** Grams. Worked out from `filamentUsage` when that is given. */
  filamentUsed: optionalNumber(0, 100_000),
  filamentCost: optionalNumber(0, 1_000_000),
  /**
   * Spools used, which takes the grams off their stock (never below zero). On
   * PATCH this replaces the list; `[]` gives everything back.
   */
  filamentUsage: z
    .array(z.object({ spoolId: z.uuid(), grams: z.number().positive().max(100_000) }))
    .max(16),
  rating: z.number().int().min(1).max(5).nullable(),
  notes: z.string().max(10_000).nullable(),
  settings: z
    .object({
      material: z.string().max(100).nullable(),
      colorHex: z
        .string()
        .regex(/^#[0-9a-fA-F]{6}$/)
        .nullable(),
      colorName: z.string().max(100).nullable(),
      filamentBrand: z.string().max(100).nullable(),
      layerHeightMm: optionalNumber(0, 10),
      nozzleMm: optionalNumber(0, 10),
      nozzleType: z.enum(NOZZLE_TYPES).nullable(),
      infillPercent: optionalNumber(0, 100),
      wallCount: z.number().int().min(0).max(100).nullable(),
      supports: z.boolean().nullable(),
      adhesion: z.enum(BED_ADHESIONS).nullable(),
      nozzleTempC: optionalNumber(0, 600),
      bedTempC: optionalNumber(0, 200),
      slicerName: z.string().max(100).nullable(),
      slicerVersion: z.string().max(100).nullable(),
      slicerProfile: z.string().max(200).nullable(),
    })
    .partial(),
})

export const createPrint = defineContract({
  id: 'createPrint',
  method: 'POST',
  path: '/prints',
  tag: 'Prints',
  summary: 'Log a print',
  description:
    'Status defaults to `success`. Log a print still running as `in_progress` and PATCH it ' +
    'when it finishes.',
  access: { scope: 'print:write', action: 'print:log' },
  bodyExample: {
    modelPublicId: 'the-model-public-id',
    status: 'success',
    durationMinutes: 95,
    filamentUsed: 14.2,
    rating: 5,
    settings: { material: 'PLA', layerHeightMm: 0.2, infillPercent: 15 },
  },
  body: printFields.partial().extend({ modelPublicId: z.string().min(1).max(64) }),
  response: printSchema,
  status: 201,
  idempotent: true,
  audited: true,
})

export const updatePrint = defineContract({
  id: 'updatePrint',
  method: 'PATCH',
  path: '/prints/{id}',
  tag: 'Prints',
  summary: 'Change a logged print',
  access: { scope: 'print:write', action: 'print:log' },
  params: uuidParam,
  bodyExample: { status: 'success', rating: 4 },
  body: printFields.partial(),
  response: printSchema,
  audited: true,
})

export const deletePrint = defineContract({
  id: 'deletePrint',
  method: 'DELETE',
  path: '/prints/{id}',
  tag: 'Prints',
  summary: 'Delete a logged print',
  description: 'Filament it used goes back on its spools.',
  access: { scope: 'print:write', action: 'print:log' },
  params: uuidParam,
  audited: true,
})

export const listPrintPhotos = defineContract({
  id: 'listPrintPhotos',
  method: 'GET',
  path: '/prints/{id}/photos',
  tag: 'Prints',
  summary: 'List photos attached to this print, newest first',
  access: { scope: 'print:read', action: 'model:view' },
  params: uuidParam,
  response: z.object({
    nextCursor: z.null(),
    data: z.array(
      z.object({ id: z.uuid(), caption: z.string().nullable(), createdAt: z.iso.datetime() }),
    ),
  }),
})

export const uploadPrintPhoto = defineContract({
  id: 'uploadPrintPhoto',
  method: 'POST',
  path: '/prints/{id}/photos',
  tag: 'Prints',
  summary: 'Attach a photo to a logged print',
  description:
    'Send one JPEG, PNG or WebP as the raw request body, up to 25 MiB. The server derives the model from the print, strips metadata and stores display and thumbnail images.',
  access: { scope: 'print:write', action: 'photo:create' },
  params: uuidParam,
  binaryInput: ['image/jpeg', 'image/png', 'image/webp'],
  response: z.object({ id: z.uuid() }),
  status: 201,
  idempotent: true,
  audited: true,
})

export const getPrintPhoto = defineContract({
  id: 'getPrintPhoto',
  method: 'GET',
  path: '/prints/{id}/photos/{photoId}',
  tag: 'Prints',
  summary: 'View a photo attached to this print',
  access: { scope: 'print:read', action: 'model:view' },
  params: uuidParam.extend({ photoId: z.uuid() }),
  query: z.object({ variant: z.enum(['image', 'thumb']).optional() }),
  binary: 'image/webp',
})
