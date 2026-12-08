import { ApiError, addModelToCollection, removeModelFromCollection } from '@pb/api'
import {
  addModelToCollection as addMember,
  collectionById,
  modelIdByPublicId,
  removeModelFromCollection as removeMember,
} from '@pb/core'
import type { Database } from '@pb/db'
import { apiRoute } from '@/lib/api/handler'

/*
 * Collection membership is curation, like a like: the UI does not audit it,
 * so neither does the API.
 */

async function pair(db: Database, params: { publicId: string; id: string }) {
  const [modelId, collection] = await Promise.all([
    modelIdByPublicId(db, params.publicId),
    collectionById(db, params.id),
  ])
  if (!modelId || !collection) throw new ApiError('not_found')
  return { modelId, collectionId: params.id }
}

export const PUT = apiRoute(addModelToCollection, async ({ db, params }) => {
  const { modelId, collectionId } = await pair(db, params)
  await addMember(db, collectionId, modelId)
})

export const DELETE = apiRoute(removeModelFromCollection, async ({ db, params }) => {
  const { modelId, collectionId } = await pair(db, params)
  await removeMember(db, collectionId, modelId)
})
