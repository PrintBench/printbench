/**
 * Filaments, the spools of them on the shelf, and the bundled catalogue of
 * filaments on the market.
 */

import { z } from 'zod'
import { defineContract } from '../contract'
import { pageQuerySchema, pageSchema } from '../pagination'
import { queryBoolean, uuidParam } from './common'

export const filamentSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    material: z.string(),
    brand: z.string().nullable(),
    colorName: z.string().nullable(),
    colorHex: z.string().nullable(),
    diameterMm: z.number(),
    nozzleTempC: z.number().nullable(),
    bedTempC: z.number().nullable(),
    notes: z.string().nullable(),
    /** The catalogue colour it was made from, if any. */
    catalogVariantUuid: z.string().nullable(),
    archived: z.boolean(),
    /** Grams left across its spools that are not archived. */
    remaining: z.number(),
    spoolCount: z.number().int(),
  })
  .meta({ id: 'Filament' })

export const spoolSchema = z
  .object({
    id: z.uuid(),
    filamentId: z.uuid(),
    label: z.string().nullable(),
    /** Grams of filament on a full spool. */
    nominalWeight: z.number(),
    /** Grams left, from the stock ledger. */
    remaining: z.number(),
    /** Grams the empty spool weighs, for weigh-ins. */
    emptyWeight: z.number().nullable(),
    purchaseCost: z.number().nullable(),
    location: z.string().nullable(),
    notes: z.string().nullable(),
    /** Grams at which it counts as low. */
    lowStockThreshold: z.number(),
    lowStock: z.boolean(),
    catalogSizeUuid: z.string().nullable(),
    /** True when the spool or its filament is archived. */
    archived: z.boolean(),
  })
  .meta({ id: 'Spool' })

const read = { scope: 'filament:read', action: 'filament:view' } as const

export const listFilaments = defineContract({
  id: 'listFilaments',
  method: 'GET',
  path: '/filaments',
  tag: 'Filaments',
  summary: 'List filaments',
  description: 'Ordered by name. Archived ones are left out unless `archived=true`.',
  access: read,
  query: pageQuerySchema.extend({ archived: queryBoolean.optional() }),
  response: pageSchema(filamentSchema),
})

export const getFilament = defineContract({
  id: 'getFilament',
  method: 'GET',
  path: '/filaments/{id}',
  tag: 'Filaments',
  summary: 'Get a filament',
  access: read,
  params: uuidParam,
  response: filamentSchema,
})

export const listFilamentSpools = defineContract({
  id: 'listFilamentSpools',
  method: 'GET',
  path: '/filaments/{id}/spools',
  tag: 'Filaments',
  summary: "List a filament's spools",
  description: 'Oldest first. Archived spools are left out unless `archived=true`.',
  access: read,
  params: uuidParam,
  query: z.object({ archived: queryBoolean.optional() }),
  response: z.object({ data: z.array(spoolSchema) }),
})

export const getSpoolHistory = defineContract({
  id: 'getSpoolHistory',
  method: 'GET',
  path: '/spools/{id}/history',
  tag: 'Filaments',
  summary: "A spool's stock changes and the prints that used it",
  access: read,
  params: uuidParam,
  response: z.object({
    spool: spoolSchema,
    /** Newest first. Each change is in grams: negative for use, positive for restocks and corrections. */
    changes: z.array(
      z.object({
        id: z.uuid(),
        amount: z.number(),
        kind: z.string(),
        reason: z.string(),
        by: z.string().nullable(),
        printId: z.uuid().nullable(),
        model: z.object({ publicId: z.string(), name: z.string() }).nullable(),
        at: z.iso.datetime(),
      }),
    ),
    /** Newest first, including prints still in progress. */
    prints: z.array(
      z.object({
        id: z.uuid(),
        model: z.object({ publicId: z.string(), name: z.string() }),
        status: z.string(),
        /** Grams. */
        grams: z.number(),
        at: z.iso.datetime(),
      }),
    ),
  }),
})

export const catalogFilamentSchema = z
  .object({
    uuid: z.string(),
    name: z.string(),
    material: z.string(),
    brand: z.object({ uuid: z.string(), name: z.string() }),
    minPrintTempC: z.number().nullable(),
    maxPrintTempC: z.number().nullable(),
    minBedTempC: z.number().nullable(),
    maxBedTempC: z.number().nullable(),
    discontinued: z.boolean(),
    /** Colours matching the search; all of them without one. */
    colors: z.array(
      z.object({
        uuid: z.string(),
        name: z.string(),
        colorHex: z.string().nullable(),
        discontinued: z.boolean(),
      }),
    ),
    totalColors: z.number().int(),
  })
  .meta({ id: 'CatalogFilament' })

export const searchFilamentCatalog = defineContract({
  id: 'searchFilamentCatalog',
  method: 'GET',
  path: '/filament-catalog',
  tag: 'Filaments',
  summary: 'Search the bundled filament catalogue',
  description:
    'Read-only data from the Open Filament Database snapshot bundled with this release. ' +
    'Discontinued products are left out unless `discontinued=true`.',
  access: read,
  query: pageQuerySchema.extend({
    q: z.string().max(200).optional(),
    material: z.string().max(60).optional(),
    diameterMm: z.coerce.number().positive().max(10).optional(),
    discontinued: queryBoolean.optional(),
  }),
  response: pageSchema(catalogFilamentSchema),
})
