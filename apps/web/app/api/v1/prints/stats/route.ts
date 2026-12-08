import { ApiError, getPrintStats } from '@pb/api'
import { modelIdByPublicId, printStats } from '@pb/core'
import { apiRoute, iso } from '@/lib/api/handler'

export const GET = apiRoute(getPrintStats, async ({ db, query }) => {
  const modelId = query.modelPublicId ? await modelIdByPublicId(db, query.modelPublicId) : undefined
  if (modelId === null) throw new ApiError('not_found', 'No model has that publicId.')
  const stats = await printStats(db, modelId)
  return {
    total: stats.total,
    successes: stats.successes,
    failures: stats.failures,
    successRate: stats.successRate,
    lastPrintedAt: iso(stats.lastPrintedAt),
    totalFilament: stats.totalFilamentG,
    totalDurationMinutes: stats.totalDurationMin,
  }
})
