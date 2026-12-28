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

const manage = { scope: 'library:write', action: 'library:manage' } as const
const groupingModes = ['deepest', 'top_level', 'flat'] as const

export const createLibrary = defineContract({
  id: 'createLibrary',
  method: 'POST',
  path: '/libraries',
  tag: 'Libraries',
  summary: 'Add a library',
  description:
    "`in_place` points at a folder you already have (give `path`, one of the server's " +
    'library roots; see `/system/folders`) or an S3 location (give `s3`), and is never ' +
    'written to. `managed` is a folder PrintBench owns for uploads and imports. A first scan ' +
    'is queued straight away.',
  access: manage,
  bodyExample: { name: 'Uploads', kind: 'managed' },
  body: z.object({
    name: z.string().trim().min(1).max(200),
    kind: z.enum(['in_place', 'managed']),
    path: z.string().min(1).max(4000).optional(),
    s3: z.object({ connectionId: z.uuid(), prefix: z.string().max(1000).optional() }).optional(),
    /** How folders become models. */
    groupingMode: z.enum(groupingModes).default('deepest'),
    /** For `flat`: how many folder levels deep a model is. */
    groupingDepth: z.number().int().min(1).max(10).optional(),
    /** Write a sidecar file beside each model when its details are edited. */
    writeSidecar: z.boolean().default(false),
  }),
  response: librarySchema,
  status: 201,
  audited: true,
})

export const updateLibrary = defineContract({
  id: 'updateLibrary',
  method: 'PATCH',
  path: '/libraries/{id}',
  tag: 'Libraries',
  summary: 'Change a library',
  description:
    'Fields left out are unchanged. `scanCron` is a cron expression; `null` means manual ' +
    'scans only. Watching picks up changes on disk within a minute of them happening.',
  access: manage,
  params: uuidParam,
  bodyExample: { scanCron: '0 3 * * *', scanEnabled: true },
  body: z
    .object({
      name: z.string().trim().min(1).max(200),
      writeSidecar: z.boolean(),
      /** S3 libraries only: another connection that reaches the same bucket. */
      s3ConnectionId: z.uuid(),
      scanCron: z.string().max(200).nullable(),
      scanEnabled: z.boolean(),
      watchEnabled: z.boolean(),
    })
    .partial(),
  response: librarySchema,
  audited: true,
})

export const getLibraryRemovalPreview = defineContract({
  id: 'getLibraryRemovalPreview',
  method: 'GET',
  path: '/libraries/{id}/removal-preview',
  tag: 'Libraries',
  summary: 'What removing a library would do',
  description:
    'Which removal modes are open, and where models could be moved. With `countFiles=true` it ' +
    'also counts what `delete_files` would delete, which walks the library and can take a while.',
  access: manage,
  params: uuidParam,
  query: z.object({ countFiles: queryBoolean.optional() }),
  response: z.object({
    canDeleteFiles: z.boolean(),
    canMove: z.boolean(),
    /** Why deleting or moving is not open, when it is not. */
    reason: z.string().nullable(),
    destinations: z.array(z.object({ id: z.uuid(), name: z.string() })),
    deletion: z
      .object({
        files: z.number().int(),
        /** Bytes. */
        bytes: z.number(),
        /** Counting stopped at a limit; there are more. */
        truncated: z.boolean(),
        /** The folder or bucket location that would be emptied. */
        location: z.string(),
        /** Other libraries inside this one, which are left alone. */
        nested: z.array(z.string()),
      })
      .nullable(),
  }),
})

export const deleteLibrary = defineContract({
  id: 'deleteLibrary',
  method: 'DELETE',
  path: '/libraries/{id}',
  tag: 'Libraries',
  summary: 'Remove a library',
  description:
    '`forget` drops the library and its models from PrintBench and leaves every file where ' +
    'it is; it happens at once. `delete_files` and `move` (managed libraries only) run in the ' +
    'background: the library shows `removing` until they finish. `confirmName` must be the ' +
    "library's name, so a wrong id cannot remove the wrong library.",
  access: manage,
  params: uuidParam,
  bodyExample: { mode: 'forget', confirmName: 'The name of the library' },
  body: z.discriminatedUnion('mode', [
    z.object({ mode: z.literal('forget'), confirmName: z.string() }),
    z.object({ mode: z.literal('delete_files'), confirmName: z.string() }),
    z.object({ mode: z.literal('move'), confirmName: z.string(), destinationLibraryId: z.uuid() }),
  ]),
  response: z.object({
    /** True when the work continues in the background. */
    queued: z.boolean(),
  }),
  status: 202,
  audited: true,
})

export const scanRunSchema = z
  .object({
    id: z.uuid(),
    libraryId: z.uuid(),
    /** `queued`, `running`, `succeeded`, `failed` or `aborted`; more may be added. */
    status: z.string(),
    /** `fast` or `deep`. */
    mode: z.string(),
    startedAt: z.iso.datetime().nullable(),
    finishedAt: z.iso.datetime().nullable(),
    foldersWalked: z.number().int(),
    filesSeen: z.number().int(),
    modelsCreated: z.number().int(),
    modelsUpdated: z.number().int(),
    modelsMissing: z.number().int(),
    /** Why the scan stopped before changing anything, e.g. too many files missing at once. */
    abortReason: z.string().nullable(),
    /** Files the scan could not read. The details are in the admin's health pages. */
    errorCount: z.number().int(),
    createdAt: z.iso.datetime(),
  })
  .meta({ id: 'ScanRun' })

export const startLibraryScan = defineContract({
  id: 'startLibraryScan',
  method: 'POST',
  path: '/libraries/{id}/scans',
  tag: 'Libraries',
  summary: 'Scan a library',
  description:
    'Queues a scan; `queued: false` means one was already waiting, which will pick up the ' +
    'same changes. Follow it at `/libraries/{id}/scans`. `force` (re-read every file) and ' +
    '`restoreSidecars` need an admin and a token holding `library:write` too.',
  access: { scope: 'library:scan', action: 'scan:trigger' },
  params: uuidParam,
  bodyExample: { mode: 'fast' },
  body: z.object({
    mode: z.enum(['fast', 'deep']).default('fast'),
    force: z.boolean().default(false),
    restoreSidecars: z.boolean().default(false),
  }),
  response: z.object({ queued: z.boolean() }),
  status: 202,
  audited: true,
})

export const listLibraryScans = defineContract({
  id: 'listLibraryScans',
  method: 'GET',
  path: '/libraries/{id}/scans',
  tag: 'Libraries',
  summary: "A library's recent scans",
  description: 'Newest first.',
  access: { scope: 'library:read', action: 'model:view' },
  params: uuidParam,
  query: z.object({ limit: z.coerce.number().int().min(1).max(100).default(20) }),
  response: z.object({ data: z.array(scanRunSchema) }),
})

export const getScan = defineContract({
  id: 'getScan',
  method: 'GET',
  path: '/scans/{id}',
  tag: 'Libraries',
  summary: 'Get a scan',
  access: { scope: 'library:read', action: 'model:view' },
  params: uuidParam,
  response: scanRunSchema,
})

export const browseFolders = defineContract({
  id: 'browseFolders',
  method: 'GET',
  path: '/system/folders',
  tag: 'Libraries',
  summary: 'Browse folders a library can point at',
  description:
    'Only within the library roots the server was started with. Without `path`, lists the ' +
    'first root.',
  access: manage,
  query: z.object({ path: z.string().max(4000).optional() }),
  response: z.object({
    current: z.string(),
    parent: z.string().nullable(),
    roots: z.array(z.string()),
    directories: z.array(
      z.object({
        name: z.string(),
        path: z.string(),
        /** Roughly how many entries it holds. */
        entryCount: z.number().int(),
        /** Holds files PrintBench would index. */
        looksLikeModels: z.boolean(),
      }),
    ),
  }),
})
