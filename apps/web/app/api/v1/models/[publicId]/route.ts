import { ApiError, getModel } from '@pb/api'
import { collectionsForModel, getModelDetail, isLiked, printStats } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { modelDetailView } from '@/lib/api/serialise'

export const GET = apiRoute(getModel, async ({ db, user, params }) => {
  const detail = await getModelDetail(db, params.publicId)
  if (!detail) throw new ApiError('not_found')
  const [collections, liked, stats] = await Promise.all([
    collectionsForModel(db, detail.model.id),
    isLiked(db, user!.id, detail.model.id),
    printStats(db, detail.model.id),
  ])
  return modelDetailView(detail, { collections, liked, printCount: stats.total })
})
