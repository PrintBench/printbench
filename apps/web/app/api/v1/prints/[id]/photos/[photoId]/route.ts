import { ApiError, getPrintPhoto } from '@pb/api'
import { getPhotoKeys, getPhotoStore } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'

export const GET = apiRoute(getPrintPhoto, async ({ db, params, query }) => {
  const photo = await getPhotoKeys(db, params.photoId, params.id)
  if (!photo) throw new ApiError('not_found')
  const store = getPhotoStore()
  const key = query.variant === 'thumb' ? photo.thumbKey : photo.imageKey
  const headers = new Headers({ 'Content-Type': 'image/webp' })
  if (process.env.FILE_DELIVERY === 'xaccel') {
    headers.set('X-Accel-Redirect', store.internalPath(key))
    return new Response(null, { headers })
  }
  const bytes = await store.read(key)
  if (!bytes) throw new ApiError('not_found')
  return new Response(new Uint8Array(bytes), { headers })
})
