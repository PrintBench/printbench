import { ApiError, getUpload } from '@pb/api'
import { apiUploadStatus } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { uploadView } from '@/lib/api/uploads'

export const GET = apiRoute(getUpload, async ({ db, params, user }) => {
  // Someone else's upload is not found, rather than forbidden.
  const upload = await apiUploadStatus(db, user!.id, params.id)
  if (!upload) throw new ApiError('not_found')
  return uploadView(upload)
})
