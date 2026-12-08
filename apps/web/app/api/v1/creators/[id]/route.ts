import { ApiError, getCreator } from '@pb/api'
import { creatorById } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { creatorView } from '@/lib/api/serialise'

export const GET = apiRoute(getCreator, async ({ db, params }) => {
  const creator = await creatorById(db, params.id)
  if (!creator) throw new ApiError('not_found')
  return creatorView(creator)
})
