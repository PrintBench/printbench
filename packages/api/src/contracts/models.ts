/**
 * Models, their files, search and likes.
 *
 * Models are addressed by their public id, the one in PrintBench's own URLs.
 * File bytes are never sent through the API: content and archive answer with
 * a short-lived signed redirect to wherever the bytes are served from.
 */

import { z } from 'zod'
import { defineContract } from '../contract'
import { pageQuerySchema, pageSchema } from '../pagination'
import {
  boundingBoxSchema,
  modelSummarySchema,
  publicIdParam,
  queryBoolean,
  uuidParam,
} from './common'

export const modelFileSchema = z
  .object({
    id: z.uuid(),
    filename: z.string(),
    /** Lower case, without the dot. */
    extension: z.string(),
    /** `model`, `slicer`, `image`, `document`, `archive`, `video` or `other`; more may be added. */
    category: z.string(),
    /** Bytes. */
    size: z.number(),
    presupported: z.boolean(),
    /** Gone from disk since the last scan. */
    missing: z.boolean(),
    triangleCount: z.number().int().nullable(),
    boundingBox: boundingBoxSchema,
    /** Whether `/files/{id}/thumbnail` has an image. */
    hasThumbnail: z.boolean(),
  })
  .meta({ id: 'ModelFile' })

export const modelSchema = modelSummarySchema
  .extend({
    notes: z.string().nullable(),
    /** Gone from disk since the last scan. */
    missing: z.boolean(),
    creator: z.object({ id: z.uuid(), name: z.string() }).nullable(),
    tags: z.array(z.string()),
    collections: z.array(z.object({ id: z.uuid(), name: z.string() })),
    links: z.array(z.object({ url: z.string(), title: z.string().nullable() })),
    license: z
      .object({
        name: z.string().nullable(),
        url: z.string().nullable(),
        commercialUse: z.boolean().nullable(),
        /** A calendar date, YYYY-MM-DD. */
        expiresAt: z.iso.date().nullable(),
        notes: z.string().nullable(),
      })
      .nullable(),
    /** The package this model sits inside, if any. */
    parentPackage: z.object({ publicId: z.string(), name: z.string() }).nullable(),
    /** Whether the user behind the token has liked it. */
    liked: z.boolean(),
    printCount: z.number().int(),
    files: z.array(modelFileSchema),
  })
  .meta({ id: 'Model' })

export const listModels = defineContract({
  id: 'listModels',
  method: 'GET',
  path: '/models',
  tag: 'Models',
  summary: 'List models',
  description:
    'Models present on disk, ordered by name. Filters combine: every one given must match. ' +
    'For text search use `/search`.',
  access: { scope: 'model:read', action: 'model:view' },
  query: pageQuerySchema.extend({
    libraryId: z.uuid().optional(),
    creatorId: z.uuid().optional(),
    tagId: z.uuid().optional(),
    collectionId: z.uuid().optional(),
  }),
  response: pageSchema(modelSummarySchema),
})

export const getModel = defineContract({
  id: 'getModel',
  method: 'GET',
  path: '/models/{publicId}',
  tag: 'Models',
  summary: 'Get a model with its files, tags and links',
  access: { scope: 'model:read', action: 'model:view' },
  params: publicIdParam,
  response: modelSchema,
})

export const listModelFiles = defineContract({
  id: 'listModelFiles',
  method: 'GET',
  path: '/models/{publicId}/files',
  tag: 'Models',
  summary: "List a model's files",
  description: 'Ordered by category, then filename. A model rarely has more than a page of them.',
  access: { scope: 'model:read', action: 'model:view' },
  params: publicIdParam,
  response: pageSchema(modelFileSchema),
})

export const getModelArchive = defineContract({
  id: 'getModelArchive',
  method: 'GET',
  path: '/models/{publicId}/archive',
  tag: 'Models',
  summary: 'Download a whole model as a ZIP',
  access: { scope: 'model:read', action: 'file:download' },
  params: publicIdParam,
  status: 302,
})

export const getFileContent = defineContract({
  id: 'getFileContent',
  method: 'GET',
  path: '/files/{id}/content',
  tag: 'Models',
  summary: "Download a file's bytes",
  description: 'The redirect target supports `Range` requests.',
  access: { scope: 'model:read', action: 'file:download' },
  params: uuidParam,
  status: 302,
})

export const getFileThumbnail = defineContract({
  id: 'getFileThumbnail',
  method: 'GET',
  path: '/files/{id}/thumbnail',
  tag: 'Models',
  summary: "A file's rendered thumbnail",
  description: 'A WebP image. The bytes for a given file only change when the file does.',
  access: { scope: 'model:read', action: 'model:view' },
  params: uuidParam,
  binary: 'image/webp',
})

export const searchHitSchema = modelSummarySchema
  .extend({ rank: z.number() })
  .meta({ id: 'SearchHit' })

export const quickHitSchema = z
  .object({
    kind: z.enum(['model', 'creator', 'tag', 'collection']),
    id: z.string(),
    /** For models, the id to use with `/models/{publicId}`. */
    publicId: z.string().nullable(),
    label: z.string(),
    detail: z.string().nullable(),
  })
  .meta({ id: 'QuickHit' })

export const searchModels = defineContract({
  id: 'searchModels',
  method: 'GET',
  path: '/search',
  tag: 'Search',
  summary: 'Search models',
  description:
    'Uses the same query language as the search page, so `tag:`, `creator:` and quoted phrases work ' +
    'as they do there. `sort` defaults to `relevance` with a query and `name` without. ' +
    'Pages follow result order, which can change as the library does.',
  access: { scope: 'model:read', action: 'model:view' },
  query: pageQuerySchema.extend({
    q: z.string().max(500).optional(),
    sort: z.enum(['relevance', 'name', 'recent', 'largest', 'oldest']).optional(),
    libraryId: z.uuid().optional(),
    creatorId: z.uuid().optional(),
    tagId: z.uuid().optional(),
    /** Only models with no logged print. */
    neverPrinted: queryBoolean.optional(),
  }),
  response: pageSchema(searchHitSchema),
})

export const quickSearch = defineContract({
  id: 'quickSearch',
  method: 'GET',
  path: '/search/quick',
  tag: 'Search',
  summary: 'Type-ahead across models, creators, tags and collections',
  description: 'A handful of best matches for a search box, not a full result list.',
  access: { scope: 'model:read', action: 'model:view' },
  query: z.object({
    q: z.string().min(1).max(200),
    limit: z.coerce.number().int().min(1).max(50).default(12),
  }),
  response: z.object({ data: z.array(quickHitSchema) }),
})

export const likedModelSchema = modelSummarySchema
  .extend({ likedAt: z.iso.datetime() })
  .meta({ id: 'LikedModel' })

export const listMyLikes = defineContract({
  id: 'listMyLikes',
  method: 'GET',
  path: '/me/likes',
  tag: 'Likes',
  summary: 'Models the user behind the token has liked',
  description: 'Most recently liked first.',
  access: { scope: 'model:read', action: 'model:view' },
  query: pageQuerySchema,
  response: pageSchema(likedModelSchema),
})
