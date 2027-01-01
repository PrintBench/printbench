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
    /** The code on its printed label. Null on spools from before labels. */
    code: z.string().nullable(),
    /** The manufacturer's barcode, the same on every roll of that product. */
    barcode: z.string().nullable(),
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

export const lookupFilament = defineContract({
  id: 'lookupFilament',
  method: 'GET',
  path: '/filament-lookup',
  tag: 'Filaments',
  summary: 'Look up a scanned label or barcode',
  description:
    "Takes what a scanner read: a spool label's link or code, or the manufacturer's barcode. " +
    'Answers 200 with `kind: unknown` when nothing matches, so a 404 means the server is older ' +
    'than this endpoint.\n\n' +
    '- `spool`: a label. `spool` and `filament` are the roll it is on.\n' +
    '- `unused_label`: a label that is not on a roll yet. Save `code` with a spool to put it on one.\n' +
    '- `product`: a barcode. `spool` is the last roll added with it, if any, and `matches` is what ' +
    'the catalogue sells under it, which can be several colours.\n' +
    '- `unknown`: save `barcode` with a spool and it will be found next time. It is null when ' +
    'the code cannot be saved.',
  access: read,
  query: z.object({ code: z.string().trim().min(1).max(500) }),
  response: z.object({
    kind: z.enum(['spool', 'unused_label', 'product', 'unknown']),
    code: z.string().nullable(),
    barcode: z.string().nullable(),
    spool: spoolSchema.nullable(),
    filament: filamentSchema.nullable(),
    /** Values from the catalogue, ready to create a filament and a spool with. */
    matches: z.array(
      z.object({
        /** A filament you already have in this colour. Add the spool to it. */
        filamentId: z.uuid().nullable(),
        catalogVariantUuid: z.string(),
        catalogSizeUuid: z.string(),
        name: z.string(),
        brand: z.string(),
        material: z.string(),
        colorName: z.string(),
        colorHex: z.string().nullable(),
        diameterMm: z.number(),
        nozzleTempC: z.number().nullable(),
        bedTempC: z.number().nullable(),
        nominalWeight: z.number().nullable(),
        emptyWeight: z.number().nullable(),
        discontinued: z.boolean(),
      }),
    ),
  }),
})

const write = { scope: 'filament:write', action: 'filament:manage' } as const

const text = (max: number) => z.string().max(max).nullable()

/** A filament as it can be written. On PATCH, fields left out are unchanged and `null` clears. */
const filamentFields = z.object({
  name: z.string().trim().min(1).max(200),
  material: z.string().trim().min(1).max(100),
  brand: text(200),
  colorName: text(100),
  colorHex: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/, 'A hex colour like #1a2b3c')
    .nullable(),
  diameterMm: z.number().min(0.01).max(10),
  nozzleTempC: z.number().int().min(0).max(500).nullable(),
  bedTempC: z.number().int().min(0).max(500).nullable(),
  notes: text(5000),
  catalogVariantUuid: z.string().max(64).nullable(),
})

/** A spool as it can be written. Grams throughout. */
const spoolFields = z.object({
  label: text(200),
  nominalWeight: z.number().positive().max(100_000),
  emptyWeight: z.number().min(0).max(100_000).nullable(),
  purchaseCost: z.number().min(0).max(1_000_000).nullable(),
  location: text(200),
  notes: text(5000),
  lowStockThreshold: z.number().min(0).max(100_000),
  catalogSizeUuid: z.string().max(64).nullable(),
  /** From a label. A new spool is given one when this is left out. */
  code: text(500),
  /** Saved with the spool, so that looking it up again finds this roll. */
  barcode: text(200),
})

export const createFilament = defineContract({
  id: 'createFilament',
  method: 'POST',
  path: '/filaments',
  tag: 'Filaments',
  summary: 'Add a filament',
  description: 'A filament is the kind of material; add spools of it to track stock.',
  access: write,
  bodyExample: {
    name: 'Galaxy Black PLA',
    material: 'PLA',
    brand: 'Prusament',
    colorName: 'Galaxy Black',
    colorHex: '#1a1a1a',
    diameterMm: 1.75,
    nozzleTempC: 215,
    bedTempC: 60,
  },
  body: filamentFields.partial().required({ name: true, material: true }),
  response: filamentSchema,
  status: 201,
  audited: true,
})

export const updateFilament = defineContract({
  id: 'updateFilament',
  method: 'PATCH',
  path: '/filaments/{id}',
  tag: 'Filaments',
  summary: 'Change a filament',
  description: '`archived: false` brings back an archived filament.',
  access: write,
  params: uuidParam,
  bodyExample: { nozzleTempC: 220, bedTempC: 65 },
  body: filamentFields.extend({ archived: z.boolean() }).partial(),
  response: filamentSchema,
  audited: true,
})

export const archiveFilament = defineContract({
  id: 'archiveFilament',
  method: 'DELETE',
  path: '/filaments/{id}',
  tag: 'Filaments',
  summary: 'Archive a filament',
  description:
    'Archived, not deleted: print history refers to it. Its spools leave the stock totals. ' +
    'PATCH `archived: false` to bring it back.',
  access: write,
  params: uuidParam,
  audited: true,
})

export const createSpool = defineContract({
  id: 'createSpool',
  method: 'POST',
  path: '/filaments/{id}/spools',
  tag: 'Filaments',
  summary: 'Add a spool of a filament',
  description: '`remaining` defaults to `nominalWeight`, a full spool.',
  access: write,
  params: uuidParam,
  bodyExample: {
    label: 'Shelf A, 1',
    nominalWeight: 1000,
    emptyWeight: 200,
    purchaseCost: 24.99,
    lowStockThreshold: 150,
  },
  body: spoolFields.partial().extend({ remaining: z.number().min(0).max(100_000).optional() }),
  response: spoolSchema,
  status: 201,
  audited: true,
})

export const updateSpool = defineContract({
  id: 'updateSpool',
  method: 'PATCH',
  path: '/spools/{id}',
  tag: 'Filaments',
  summary: 'Change a spool',
  description:
    'What is left is not changed here; record a measurement for that, so the stock ledger ' +
    'says why. `archived: false` brings back an archived spool.',
  access: write,
  params: uuidParam,
  bodyExample: { location: 'Dry box 2' },
  body: spoolFields.extend({ archived: z.boolean() }).partial(),
  response: spoolSchema,
  audited: true,
})

export const archiveSpool = defineContract({
  id: 'archiveSpool',
  method: 'DELETE',
  path: '/spools/{id}',
  tag: 'Filaments',
  summary: 'Archive a spool',
  description: 'Archived, not deleted: print history refers to it.',
  access: write,
  params: uuidParam,
  audited: true,
})

export const measureSpool = defineContract({
  id: 'measureSpool',
  method: 'POST',
  path: '/spools/{id}/measurements',
  tag: 'Filaments',
  summary: 'Record how much is left on a spool',
  description:
    'Send `remaining` in grams, or `grossWeight`, the spool weighed whole, which needs the ' +
    "spool's empty weight (stored, or sent as `emptyWeight`). Written to the stock ledger as " +
    'a correction with your reason.',
  access: write,
  params: uuidParam,
  bodyExample: { remaining: 640, reason: 'Weighed' },
  body: z
    .object({
      remaining: z.number().min(0).max(100_000).optional(),
      grossWeight: z.number().min(0).max(100_000).optional(),
      emptyWeight: z.number().min(0).max(100_000).optional(),
      reason: z.string().trim().min(1).max(500).default('Weighed'),
    })
    .refine((body) => (body.remaining === undefined) !== (body.grossWeight === undefined), {
      message: 'Send either remaining or grossWeight.',
    }),
  response: spoolSchema,
  audited: true,
})
