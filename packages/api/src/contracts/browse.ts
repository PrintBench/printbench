/**
 * Creators, collections and tags: the ways a library is browsed.
 *
 * Addressed by id; `slug` is shown but changes when one is renamed. Counts
 * leave out models missing from disk. To list what is in one, use `/models`
 * with `creatorId`, `collectionId` or `tagId`.
 */

import { z } from 'zod'
import { defineContract } from '../contract'
import { pageQuerySchema, pageSchema } from '../pagination'
import { uuidParam } from './common'

export const creatorSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    slug: z.string(),
    notes: z.string().nullable(),
    modelCount: z.number().int(),
    packageCount: z.number().int(),
  })
  .meta({ id: 'Creator' })

export const collectionSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    slug: z.string(),
    caption: z.string().nullable(),
    /** Collections nest; null at the top level. */
    parentId: z.uuid().nullable(),
    /** Models directly in this collection, not in its children. */
    modelCount: z.number().int(),
  })
  .meta({ id: 'Collection' })

export const tagSchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    slug: z.string(),
    /** `#rrggbb`, or null for the default. */
    color: z.string().nullable(),
    modelCount: z.number().int(),
  })
  .meta({ id: 'Tag' })

const read = { scope: 'model:read', action: 'model:view' } as const

export const listCreators = defineContract({
  id: 'listCreators',
  method: 'GET',
  path: '/creators',
  tag: 'Browse',
  summary: 'List creators',
  description: 'Ordered by name.',
  access: read,
  query: pageQuerySchema,
  response: pageSchema(creatorSchema),
})

export const getCreator = defineContract({
  id: 'getCreator',
  method: 'GET',
  path: '/creators/{id}',
  tag: 'Browse',
  summary: 'Get a creator',
  access: read,
  params: uuidParam,
  response: creatorSchema,
})

export const listCollections = defineContract({
  id: 'listCollections',
  method: 'GET',
  path: '/collections',
  tag: 'Browse',
  summary: 'List collections',
  description: 'Ordered by name, all levels together; use `parentId` to build the tree.',
  access: read,
  query: pageQuerySchema,
  response: pageSchema(collectionSchema),
})

export const getCollection = defineContract({
  id: 'getCollection',
  method: 'GET',
  path: '/collections/{id}',
  tag: 'Browse',
  summary: 'Get a collection',
  access: read,
  params: uuidParam,
  response: collectionSchema,
})

export const listTags = defineContract({
  id: 'listTags',
  method: 'GET',
  path: '/tags',
  tag: 'Browse',
  summary: 'List tags',
  description: 'Ordered by name.',
  access: read,
  query: pageQuerySchema,
  response: pageSchema(tagSchema),
})
