import { ApiError, getCollection } from '@pb/api'
import { collectionById } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { collectionView } from '@/lib/api/serialise'

export const GET = apiRoute(getCollection, async ({ db, params }) => {
  const collection = await collectionById(db, params.id)
  if (!collection) throw new ApiError('not_found')
  return collectionView(collection)
})
