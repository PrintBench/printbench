import { ApiError, listQueue, positionOf, positionPage } from '@pb/api'
import { listRequests, modelIdByPublicId } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { queueItemView } from '@/lib/api/serialise'

export const GET = apiRoute(listQueue, async ({ db, query }) => {
  const modelId = query.modelPublicId ? await modelIdByPublicId(db, query.modelPublicId) : undefined
  if (modelId === null) throw new ApiError('not_found', 'No model has that publicId.')
  const offset = positionOf(query)
  const rows = await listRequests(db, {
    status: query.status,
    modelId,
    // One extra row says whether another page follows.
    limit: query.limit + 1,
    offset,
  })
  const page = positionPage(rows, offset, query.limit)
  return { data: page.data.map(queueItemView), nextCursor: page.nextCursor }
})
