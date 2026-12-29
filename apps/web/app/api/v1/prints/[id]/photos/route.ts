import { ApiError, listPrintPhotos, uploadPrintPhoto } from '@pb/api'
import { addPhoto, listPhotos } from '@pb/core'
import { renderPhoto } from '@pb/mesh'
import { apiRoute } from '@/lib/api/handler'
import { findPrint } from '@/lib/api/prints'

export const GET = apiRoute(listPrintPhotos, async ({ db, params }) => {
  const print = await findPrint(db, params.id)
  const photos = await listPhotos(db, print.modelId, { printRunId: print.id })
  return {
    nextCursor: null,
    data: photos.map(({ id, caption, createdAt }) => ({
      id,
      caption,
      createdAt: createdAt.toISOString(),
    })),
  }
})

export const POST = apiRoute(
  uploadPrintPhoto,
  async ({ db, params, user, image, audit, setLocation }) => {
    const print = await findPrint(db, params.id)
    const rendered = await renderPhoto(image)
    if (!rendered) throw new ApiError('unsupported_media_type', 'Choose a readable photo.')
    const id = await addPhoto(db, {
      modelId: print.modelId,
      printRunId: print.id,
      userId: user!.id,
      ...rendered,
    })
    await audit(
      'photo.added',
      { type: 'model', id: print.modelPublicId },
      { printId: print.id, photoId: id },
    )
    setLocation(`/prints/${print.id}/photos/${id}`)
    return { id }
  },
)
