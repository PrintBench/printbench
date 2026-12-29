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
    /** What it is a remix of. `publicId` is null for a model that is not in PrintBench. */
    remixOf: z.array(
      z.object({
        publicId: z.string().nullable(),
        name: z.string(),
        url: z.string().nullable(),
      }),
    ),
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

export const likeModel = defineContract({
  id: 'likeModel',
  method: 'PUT',
  path: '/models/{publicId}/like',
  tag: 'Likes',
  summary: 'Like a model',
  description: 'Idempotent: liking a model already liked changes nothing.',
  access: { scope: 'like:write', action: 'like:toggle' },
  params: publicIdParam,
  audited: false,
})

export const unlikeModel = defineContract({
  id: 'unlikeModel',
  method: 'DELETE',
  path: '/models/{publicId}/like',
  tag: 'Likes',
  summary: 'Stop liking a model',
  description: 'Idempotent: unliking a model not liked changes nothing.',
  access: { scope: 'like:write', action: 'like:toggle' },
  params: publicIdParam,
  audited: false,
})

export const updateModel = defineContract({
  id: 'updateModel',
  method: 'PATCH',
  path: '/models/{publicId}',
  tag: 'Models',
  summary: "Change a model's details",
  description:
    'Fields left out are unchanged; `null` clears. `tags`, `links` and `remixOf` replace ' +
    'the whole set. ' +
    'A creator or tag named that does not exist yet is created. Where the library allows it, ' +
    'the change is also written to the sidecar file beside the model.',
  access: { scope: 'model:write', action: 'model:edit' },
  params: publicIdParam,
  bodyExample: { creator: 'Jo Maker', tags: ['dragon', 'articulated'] },
  body: z
    .object({
      name: z.string().trim().min(1).max(300),
      notes: z.string().max(20_000).nullable(),
      /** A creator's name. */
      creator: z.string().trim().max(200).nullable(),
      tags: z.array(z.string().trim().min(1).max(100)).max(100),
      links: z
        .array(
          z.object({ url: z.url().max(2000), title: z.string().max(200).nullable().optional() }),
        )
        .max(20),
      /**
       * What it is a remix of: a model here by `publicId`, or one published elsewhere by `name`,
       * `url` or both.
       */
      remixOf: z
        .array(
          z
            .object({
              publicId: z.string().min(1).max(128),
              name: z.string().trim().min(1).max(300),
              url: z.httpUrl().max(2000),
            })
            .partial(),
        )
        .max(20),
      license: z
        .object({
          name: z.string().max(200).nullable(),
          url: z.url().max(2000).nullable(),
          commercialUse: z.boolean().nullable(),
          expiresAt: z.iso.date().nullable(),
          notes: z.string().max(5000).nullable(),
        })
        .partial(),
      /** One of the model's files to show as its picture; `null` goes back to the automatic choice. */
      thumbnailFileId: z.uuid().nullable(),
    })
    .partial(),
  response: modelSchema,
  audited: true,
})

export const deleteModel = defineContract({
  id: 'deleteModel',
  method: 'DELETE',
  path: '/models/{publicId}',
  tag: 'Models',
  summary: 'Remove a model',
  description:
    'By default the model is forgotten and its files are left where they are; later scans ' +
    'skip it. With `deleteFiles=true` its files are deleted from storage too, which a ' +
    'read-only library refuses. If any file cannot be deleted the model is kept and the ' +
    'answer is 409.',
  access: { scope: 'model:delete', action: 'model:delete' },
  params: publicIdParam,
  query: z.object({ deleteFiles: queryBoolean.optional() }),
  audited: true,
})

const membershipParams = publicIdParam.extend({ id: z.uuid() })

export const addModelToCollection = defineContract({
  id: 'addModelToCollection',
  method: 'PUT',
  path: '/models/{publicId}/collections/{id}',
  tag: 'Collections',
  summary: 'Put a model in a collection',
  description: 'Idempotent.',
  access: { scope: 'model:write', action: 'collection:edit' },
  params: membershipParams,
})

export const removeModelFromCollection = defineContract({
  id: 'removeModelFromCollection',
  method: 'DELETE',
  path: '/models/{publicId}/collections/{id}',
  tag: 'Collections',
  summary: 'Take a model out of a collection',
  description: 'Idempotent.',
  access: { scope: 'model:write', action: 'collection:edit' },
  params: membershipParams,
})

export const moveModel = defineContract({
  id: 'moveModel',
  method: 'POST',
  path: '/models/{publicId}/move',
  tag: 'Models',
  summary: 'Move a model to another writable library',
  description:
    'Queues a worker job. The relative path is preserved unless destinationPath is supplied. Read the model again to confirm its libraryId changed.',
  access: { scope: 'model:write', action: 'model:edit' },
  params: publicIdParam,
  bodyExample: { destinationLibraryId: 'd0b1b7f3-0ada-4709-8a29-d8a296f6515f' },
  body: z.object({
    destinationLibraryId: z.uuid(),
    destinationPath: z.string().trim().min(1).max(1000).optional(),
  }),
  status: 202,
  response: z.object({ queued: z.boolean() }),
  idempotent: true,
  audited: true,
})
