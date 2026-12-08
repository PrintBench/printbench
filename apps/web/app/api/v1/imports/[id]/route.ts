import { ApiError, getImport } from '@pb/api'
import { getMakerWorldImportStatus } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'

export const GET = apiRoute(getImport, async ({ db, params, user }) => {
  // Someone else's import is not found, rather than forbidden.
  const status = await getMakerWorldImportStatus(db, user!.id, params.id)
  if (!status) throw new ApiError('not_found')
  return {
    id: params.id,
    state: status.state,
    error: status.error,
    modelPublicId: status.publicId,
  }
})
