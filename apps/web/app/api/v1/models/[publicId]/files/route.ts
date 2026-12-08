import { ApiError, listModelFiles } from '@pb/api'
import { getModelDetail } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { modelFileView } from '@/lib/api/serialise'

export const GET = apiRoute(listModelFiles, async ({ db, params }) => {
  const detail = await getModelDetail(db, params.publicId)
  if (!detail) throw new ApiError('not_found')
  // A model's files fit in one page; the envelope matches every other list.
  return { data: detail.files.map(modelFileView), nextCursor: null }
})
