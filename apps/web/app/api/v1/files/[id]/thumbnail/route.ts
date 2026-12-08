import { ApiError, getFileThumbnail } from '@pb/api'
import { apiRoute } from '@/lib/api/handler'
import { serveThumbnail } from '@/lib/serve-thumbnail'

export const GET = apiRoute(getFileThumbnail, async ({ params }) => {
  const response = await serveThumbnail(params.id)
  // The shared helper answers plain text on a miss; the API answers problem+json.
  if (response.status === 404) throw new ApiError('not_found')
  /*
   * The UI's thumbnail URLs change when the image does, so it may cache them
   * forever and publicly. This URL names the file, not the image, and needs a
   * token: keep it out of shared caches and recheck within the hour.
   */
  response.headers.set('Cache-Control', 'private, max-age=3600')
  return response
})
