import { ApiError, getQueueItem } from '@pb/api'
import { getRequest } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { queueItemView } from '@/lib/api/serialise'

export const GET = apiRoute(getQueueItem, async ({ db, params }) => {
  const request = await getRequest(db, params.id)
  if (!request) throw new ApiError('not_found')
  return queueItemView(request)
})
