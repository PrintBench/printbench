import { ApiError, deleteQueueItem, getQueueItem, updateQueueItem } from '@pb/api'
import {
  assertCanChangeRequest,
  deleteRequest,
  getRequest,
  linkRequest,
  modelIdByPublicId,
  requestNeedForStatus,
  setRequestStatus,
  updateRequest,
  type PrintRequest,
  type RequestPatch,
} from '@pb/core'
import { apiRoute, type ApiContext } from '@/lib/api/handler'
import { queueItemView } from '@/lib/api/serialise'

export const GET = apiRoute(getQueueItem, async ({ db, params }) => {
  const request = await getRequest(db, params.id)
  if (!request) throw new ApiError('not_found')
  return queueItemView(request)
})

/** The request, if the caller may change it in this way; the same rule the queue page applies. */
async function changeable(
  { db, params, user }: Pick<ApiContext<typeof updateQueueItem>, 'db' | 'params' | 'user'>,
  need: 'edit' | 'run',
): Promise<PrintRequest> {
  const request = await getRequest(db, params.id)
  if (!request) throw new ApiError('not_found')
  assertCanChangeRequest({ id: user!.id, role: user!.role, banned: user!.banned }, request, need)
  return request
}

const target = (request: PrintRequest) => ({
  type: 'request',
  id: request.id,
  label: request.title,
})

export const PATCH = apiRoute(updateQueueItem, async (context) => {
  const { db, body, user, audit } = context
  const need =
    body.printerId !== undefined ? 'run' : body.status ? requestNeedForStatus(body.status) : 'edit'
  const request = await changeable(context, need)

  // Each field goes to the service that owns it, in an order where a failure leaves no half-edit.
  let link: { modelId: string | null; fileId: string | null } | null = null
  if (body.modelPublicId !== undefined || body.fileId !== undefined) {
    let modelId = request.modelId
    if (body.modelPublicId !== undefined) {
      modelId = body.modelPublicId ? await modelIdByPublicId(db, body.modelPublicId) : null
      if (body.modelPublicId && !modelId) {
        throw new ApiError('validation_failed', 'No model has that publicId.')
      }
    }
    const fileId =
      body.fileId !== undefined
        ? body.fileId
        : modelId === request.modelId
          ? request.modelFileId
          : null
    if (fileId && !modelId) {
      throw new ApiError('validation_failed', 'A fileId needs a linked model.')
    }
    link = { modelId, fileId }
  }

  const patch: RequestPatch = {
    title: body.title,
    notes: body.notes,
    requestedBy: body.requestedBy,
    quantity: body.quantity,
    priority: body.priority,
    material: body.material,
    colorHex: body.colorHex,
    dueAt: body.dueAt === undefined ? undefined : body.dueAt ? new Date(body.dueAt) : null,
    printerId: body.printerId,
  }
  const changed = Object.entries(patch)
    .filter(([, value]) => value !== undefined)
    .map(([name]) => name)

  if (link) await linkRequest(db, request.id, link.modelId, link.fileId)
  if (changed.length > 0) {
    await updateRequest(db, request.id, patch)
    await audit('request.updated', target(request), { changed: changed.join(', ') })
  }
  if (body.status && body.status !== request.status) {
    // The user is passed so a print logged by marking it done is theirs, as in the UI.
    await setRequestStatus(db, request.id, body.status, { userId: user!.id })
    await audit(
      body.status === 'done' ? 'request.completed' : 'request.status_changed',
      target(request),
      { from: request.status, to: body.status },
    )
  }

  const updated = await getRequest(db, request.id)
  if (!updated) throw new ApiError('not_found')
  return queueItemView(updated)
})

export const DELETE = apiRoute(deleteQueueItem, async (context) => {
  const request = await changeable(context, 'edit')
  await deleteRequest(context.db, request.id)
  await context.audit('request.deleted', target(request))
})
