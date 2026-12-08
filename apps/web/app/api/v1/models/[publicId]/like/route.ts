import { ApiError, likeModel, unlikeModel } from '@pb/api'
import { modelIdByPublicId, setLiked } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'

/*
 * Likes are a person's own bookmarks, so they are not audited: the UI does not
 * audit them either, and the trail is for changes other people would care about.
 */

export const PUT = apiRoute(likeModel, async ({ db, params, user }) => {
  const modelId = await modelIdByPublicId(db, params.publicId)
  if (!modelId) throw new ApiError('not_found')
  await setLiked(db, user!.id, modelId, true)
})

export const DELETE = apiRoute(unlikeModel, async ({ db, params, user }) => {
  const modelId = await modelIdByPublicId(db, params.publicId)
  if (!modelId) throw new ApiError('not_found')
  await setLiked(db, user!.id, modelId, false)
})
