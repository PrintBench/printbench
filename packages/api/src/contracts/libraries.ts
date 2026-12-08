/**
 * Libraries: where models live.
 *
 * Everyone who can browse sees what a library is called and holds. Where it
 * lives on disk or in a bucket, and how it is scanned, is configuration: it
 * is shown only to an admin whose token may also change libraries.
 */

import { z } from 'zod'
import { defineContract } from '../contract'
import { pageQuerySchema, pageSchema } from '../pagination'
import { queryBoolean, uuidParam } from './common'

const lastScanSchema = z.object({
  status: z.string(),
  /** `fast` or `deep`. */
  mode: z.string(),
  /** Why a scan stopped before changing anything, e.g. too many files missing. */
  abortReason: z.string().nullable(),
  finishedAt: z.iso.datetime().nullable(),
  modelsCreated: z.number().int(),
  modelsMissing: z.number().int(),
})

export const librarySchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    /** `managed`: PrintBench owns the folder. `in_place`: an existing folder, read-only unless allowed. */
    kind: z.enum(['in_place', 'managed']),
    backend: z.enum(['local', 's3']),
    modelCount: z.number().int(),
    fileCount: z.number().int(),
    /** Bytes. */
    totalSize: z.number(),
    /** Whether uploads and imports may be sent here. */
    acceptsUploads: z.boolean(),
    /** Being removed; it takes nothing new. */
    removing: z.boolean(),
    createdAt: z.iso.datetime(),
    /**
     * Present only for an admin whose token holds `library:write`.
     */
    config: z
      .object({
        path: z.string().nullable(),
        s3: z
          .object({
            connectionName: z.string().nullable(),
            bucket: z.string().nullable(),
            prefix: z.string().nullable(),
          })
          .nullable(),
        groupingMode: z.enum(['deepest', 'top_level', 'flat']),
        scanEnabled: z.boolean(),
        /** Cron expression, or null for manual scans only. */
        scanCron: z.string().nullable(),
        watchEnabled: z.boolean(),
        writeSidecar: z.boolean(),
        removalError: z.string().nullable(),
        lastScan: lastScanSchema.nullable(),
      })
      .optional(),
  })
  .meta({ id: 'Library' })

export const listLibraries = defineContract({
  id: 'listLibraries',
  method: 'GET',
  path: '/libraries',
  tag: 'Libraries',
  summary: 'List libraries',
  description:
    'Ordered by name. `?acceptsUploads=true` lists only the libraries an upload or import can go to.',
  access: { scope: 'library:read', action: 'model:view' },
  query: pageQuerySchema.extend({ acceptsUploads: queryBoolean.optional() }),
  response: pageSchema(librarySchema),
})

export const getLibrary = defineContract({
  id: 'getLibrary',
  method: 'GET',
  path: '/libraries/{id}',
  tag: 'Libraries',
  summary: 'Get a library',
  access: { scope: 'library:read', action: 'model:view' },
  params: uuidParam,
  response: librarySchema,
})
