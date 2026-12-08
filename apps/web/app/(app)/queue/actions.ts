'use server'

import { revalidatePath } from 'next/cache'
import {
  PolicyError,
  RequestValidationError,
  assertCan,
  assertCanChangeRequest,
  createRequest,
  createRequestsFromText,
  deleteRequest,
  getRequest,
  linkRequest,
  quickSearch,
  requestNeedForStatus,
  requestedByUserIdFor,
  setRequestStatus,
  updateRequest,
  type PrintRequest,
  type PrintRequestStatus,
  type RequestNeed,
  type RequestPatch,
  type RequestTextInput,
} from '@pb/core'
import { requireUser } from '@pb/auth'
import { getDb } from '@pb/db'
import { audit } from '@/lib/audit'

type Result = { ok: true } | { ok: false; error: string }

type AddResult =
  | { ok: true; created: number; autoLinked: number; skipped: string[] }
  | { ok: false; error: string }

/** `edit` is the author's own request; `run` is working the queue. See request-access in core. */
type Need = RequestNeed

type Authorized =
  | { ok: false; error: string }
  | { ok: true; user: { id: string; name?: string | null }; request: PrintRequest }

async function authorize(requestId: string, need: Need): Promise<Authorized> {
  const user = await requireUser()
  const policyUser = { id: user.id, role: user.role ?? null, banned: user.banned ?? false }

  const request = await getRequest(getDb(), requestId)
  if (!request) return { ok: false, error: 'That request is no longer in the queue.' }

  assertCanChangeRequest(policyUser, request, need)

  return { ok: true, user, request }
}

/**
 * Adds a whole message at once.
 *
 * The bulk box is the reason this feature exists: requests arrive as "the
 * dragon, two cable clips and a phone stand", and retyping that into six
 * separate forms is exactly the friction that keeps the list on a sticky note.
 */
export async function addRequests(input: RequestTextInput): Promise<AddResult> {
  try {
    const user = await requireUser()
    assertCan(
      { id: user.id, role: user.role ?? null, banned: user.banned ?? false },
      'request:create',
    )

    const result = await createRequestsFromText(getDb(), user, input)
    if (!result.ok) return result

    if (result.created > 0) {
      await audit(
        user,
        'request.created',
        { type: 'request', label: result.firstTitle },
        {
          requests: result.created,
          requestedFor: result.requestedBy ?? undefined,
        },
      )
    }

    revalidatePath('/queue')
    revalidatePath('/')

    return {
      ok: true,
      created: result.created,
      autoLinked: result.autoLinked,
      skipped: result.skipped,
    }
  } catch (error) {
    return { ok: false, error: describe(error, 'Could not add those to the queue.') }
  }
}

/** Queues one model straight from its own page. */
export async function addModelToQueue(input: {
  modelId: string
  modelPublicId: string
  title: string
  quantity?: number
  requestedBy?: string | null
}): Promise<Result> {
  try {
    const user = await requireUser()
    assertCan(
      { id: user.id, role: user.role ?? null, banned: user.banned ?? false },
      'request:create',
    )

    const requestedBy = input.requestedBy?.trim() || null

    await createRequest(
      getDb(),
      {
        title: input.title,
        modelId: input.modelId,
        quantity: input.quantity ?? 1,
        requestedBy,
        requestedByUserId: requestedByUserIdFor(user, requestedBy),
      },
      user.id,
    )
    await audit(
      user,
      'request.created',
      { type: 'request', label: input.title },
      {
        quantity: input.quantity ?? 1,
        requestedFor: requestedBy ?? undefined,
      },
    )

    revalidatePath('/queue')
    revalidatePath('/')
    revalidatePath(`/models/${input.modelPublicId}`)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: describe(error, 'Could not add that to the queue.') }
  }
}

export async function setStatus(requestId: string, status: PrintRequestStatus): Promise<Result> {
  try {
    const need = requestNeedForStatus(status)

    const authorized = await authorize(requestId, need)
    if (!authorized.ok) return authorized

    /*
     * The user is passed through so a print logged from here is attributed to
     * whoever marked it printed, exactly as it would be from the model page.
     */
    await setRequestStatus(getDb(), requestId, status, { userId: authorized.user.id })
    await audit(
      authorized.user,
      status === 'done' ? 'request.completed' : 'request.status_changed',
      { type: 'request', id: requestId, label: authorized.request.title },
      { from: authorized.request.status, to: status },
    )
    revalidateFor(authorized.request)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: describe(error, 'Could not update that request.') }
  }
}

export async function editRequest(requestId: string, patch: RequestPatch): Promise<Result> {
  try {
    const authorized = await authorize(requestId, 'edit')
    if (!authorized.ok) return authorized

    await updateRequest(getDb(), requestId, patch)
    await audit(
      authorized.user,
      'request.updated',
      {
        type: 'request',
        id: requestId,
        label: authorized.request.title,
      },
      { changed: Object.keys(patch).join(', ') },
    )
    revalidateFor(authorized.request)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: describe(error, 'Could not save that change.') }
  }
}

/** Points a request at a model in the library, or clears the link. */
export async function setRequestModel(
  requestId: string,
  modelId: string | null,
  modelFileId: string | null = null,
): Promise<Result> {
  try {
    const authorized = await authorize(requestId, 'edit')
    if (!authorized.ok) return authorized

    await linkRequest(getDb(), requestId, modelId, modelFileId)

    /*
     * Both ends of the link move: the model page shows what is queued against
     * it, so the model it just left and the one it just joined are each stale.
     */
    revalidateFor(authorized.request)
    if (modelId) revalidateFor((await getRequest(getDb(), requestId)) ?? authorized.request)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: describe(error, 'Could not link that request.') }
  }
}

export async function removeRequest(requestId: string): Promise<Result> {
  try {
    const authorized = await authorize(requestId, 'edit')
    if (!authorized.ok) return authorized

    await deleteRequest(getDb(), requestId)
    await audit(authorized.user, 'request.deleted', {
      type: 'request',
      id: requestId,
      label: authorized.request.title,
    })
    revalidateFor(authorized.request)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: describe(error, 'Could not remove that request.') }
  }
}

export interface ModelChoice {
  id: string
  publicId: string | null
  name: string
  libraryName: string | null
}

/**
 * Models matching what someone typed into the link picker.
 *
 * Reuses the command palette's search rather than adding a second one: it is
 * already tuned for a few characters typed quickly, and a private search that
 * ranked differently from the visible one would be its own small bug.
 */
export async function findModels(query: string): Promise<ModelChoice[]> {
  const user = await requireUser()
  assertCan({ id: user.id, role: user.role ?? null, banned: user.banned ?? false }, 'model:view')

  if (query.trim().length === 0) return []

  const hits = await quickSearch(getDb(), query, 20)

  return hits
    .filter((hit) => hit.kind === 'model')
    .slice(0, 8)
    .map((hit) => ({
      id: hit.id,
      publicId: hit.publicId,
      name: hit.label,
      libraryName: hit.detail,
    }))
}

function revalidateFor(request: PrintRequest) {
  revalidatePath('/queue')
  revalidatePath('/')
  // Marking a linked request printed writes to the print history, so the log
  // and the model's own print list are both stale afterwards.
  revalidatePath('/prints')
  if (request.modelPublicId) revalidatePath(`/models/${request.modelPublicId}`)
}

function describe(error: unknown, fallback: string): string {
  if (error instanceof RequestValidationError) return error.message
  if (error instanceof PolicyError) return 'Not permitted.'
  console.error('[queue]', error)
  return fallback
}
