import { ApiError, getModelArchive } from '@pb/api'
import { modelArchiveLink, modelIdByPublicId } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { downloadSecret, redirectTo } from '@/lib/api/downloads'

/** The worker builds the ZIP; the web tier only signs the way there. */
export const GET = apiRoute(getModelArchive, async ({ db, params }) => {
  const modelId = await modelIdByPublicId(db, params.publicId)
  if (!modelId) throw new ApiError('not_found')
  return redirectTo(modelArchiveLink(downloadSecret(), modelId))
})
