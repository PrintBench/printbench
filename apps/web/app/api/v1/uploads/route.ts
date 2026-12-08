import { ApiError, createUpload } from '@pb/api'
import { createApiUpload } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { downloadSecret } from '@/lib/api/downloads'
import { publicOrigin, uploadView } from '@/lib/api/uploads'

const REFUSALS = {
  library_not_found: ['validation_failed', 'No library has that id.'],
  read_only: ['read_only_library', 'That library is read-only.'],
  bad_path: [
    'validation_failed',
    'That path cannot be stored: use a model, slicer, image or ZIP file name, with no ' +
      'leading slash, `..`, or hidden folders.',
  ],
} as const

export const POST = apiRoute(createUpload, async (context) => {
  const { db, body, user, token, request, audit, setLocation } = context
  // The bytes go straight to the worker; this only records the upload and signs its ticket.
  const created = await createApiUpload(
    db,
    { userId: user!.id, tokenId: token!.id, ...body },
    downloadSecret(),
  )
  if (!created.ok) {
    const [code, detail] = REFUSALS[created.reason]
    throw new ApiError(code, detail)
  }
  await audit(
    'model.uploaded',
    { type: 'upload', id: created.upload.id, label: created.upload.path },
    { libraryId: body.libraryId, size: body.size },
  )
  setLocation(`/uploads/${created.upload.id}`)
  return {
    ...uploadView(created.upload),
    uploadUrl: new URL(created.endpoint, publicOrigin(request)).toString(),
  }
})
