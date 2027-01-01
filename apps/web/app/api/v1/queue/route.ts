import { ApiError, createQueueItem, listQueue, positionOf, positionPage } from '@pb/api'
import {
  assertCan,
  createIndividualRequests,
  getRequest,
  listRequests,
  modelIdByPublicId,
  requestedByUserIdFor,
} from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { queueItemView } from '@/lib/api/serialise'

type Added = { id: string; reference: string }

export const GET = apiRoute(listQueue, async ({ db, query }) => {
  const modelId = query.modelPublicId ? await modelIdByPublicId(db, query.modelPublicId) : undefined
  if (modelId === null) throw new ApiError('not_found', 'No model has that publicId.')
  const offset = positionOf(query)
  const rows = await listRequests(db, {
    status: query.status,
    modelId,
    requesterId: query.requesterId,
    printerId: query.printerId,
    due: query.due,
    query: query.q,
    // One extra row says whether another page follows.
    limit: query.limit + 1,
    offset,
  })
  const page = positionPage(rows, offset, query.limit)
  return { data: page.data.map(queueItemView), nextCursor: page.nextCursor }
})

export const POST = apiRoute(createQueueItem, async ({ db, body, user, audit, setLocation }) => {
  let modelId: string | null = null
  if (body.modelPublicId) {
    modelId = await modelIdByPublicId(db, body.modelPublicId)
    if (!modelId) throw new ApiError('validation_failed', 'No model has that publicId.')
  }
  if (body.fileId && !modelId) {
    throw new ApiError('validation_failed', 'A fileId needs the modelPublicId it belongs to.')
  }

  // Choosing a printer is working the queue, which asking for a print is not.
  if (body.printerId) assertCan(user, 'request:manage')

  const requestedBy = body.requestedBy?.trim() || null
  const { requests } = await createIndividualRequests(
    db,
    {
      title: body.title,
      notes: body.notes,
      requestedBy,
      // Asking for yourself links the request to your account, as the UI does.
      requestedByUserId: requestedByUserIdFor(user!, requestedBy),
      modelId,
      modelFileId: body.fileId ?? null,
      quantity: body.quantity,
      priority: body.priority,
      material: body.material,
      colorHex: body.colorHex,
      dueAt: body.dueAt ? new Date(body.dueAt) : null,
      printerId: body.printerId,
    },
    user!.id,
  )
  const [{ id }, ...alsoAdded] = requests as [Added, ...Added[]]
  const created = await getRequest(db, id)
  if (!created) throw new ApiError('not_found')

  await audit(
    'request.created',
    { type: 'request', id, label: created.title },
    { requests: requests.length, requestedFor: requestedBy ?? undefined },
  )
  setLocation(`/queue/${id}`)
  return { ...queueItemView(created), alsoAdded }
})
