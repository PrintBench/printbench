import { ApiError, createImport } from '@pb/api'
import { MakerWorldImportError, assertDemoAllows, getMakerWorldImportStatus } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { ModelImportQueueError, submitModelSourceImport } from '@/lib/model-source-import'

export const POST = apiRoute(createImport, async ({ db, body, user, audit, setLocation }) => {
  // Importing makes the server fetch from the internet on the caller's say-so.
  assertDemoAllows('model-source-import')
  let created
  try {
    created = await submitModelSourceImport(user!, body, (target) =>
      audit('model.imported', target),
    )
  } catch (error) {
    // These two are worded for people; anything else from a provider may carry credentials.
    if (error instanceof MakerWorldImportError) {
      throw new ApiError('validation_failed', error.message)
    }
    if (error instanceof ModelImportQueueError) throw new ApiError('unavailable', error.message)
    throw error
  }
  const status = await getMakerWorldImportStatus(db, user!.id, created.id)
  setLocation(`/imports/${created.id}`)
  return {
    id: created.id,
    state: status?.state ?? 'queued',
    error: status?.error ?? null,
    modelPublicId: status?.publicId ?? null,
  }
})
