'use server'

import { revalidatePath } from 'next/cache'
import {
  PolicyError,
  RequestValidationError,
  assertCan,
  assertCanChangeRequest,
  createIndividualRequests,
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
  type PrintRequestPriority,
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
 * Requests sometimes arrive as "the dragon, two cable clips and a phone stand",
 * and retyping that into the form three times is exactly the friction that
 * keeps the list on a sticky note.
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

/** Everything one request can say, as the form sends it. */
export interface RequestFields {
  title: string
  /** Null for something that is not in the library yet. */
  modelId: string | null
  notes: string
  requestedBy: string
  quantity: number
  priority: PrintRequestPriority
  material: string
  colorHex: string | null
  /** ISO timestamp; the browser decides when the day it is due ends. */
  dueAt: string | null
  /** Left out by anyone who may not choose the printer. */
  printerId?: string | null
  /** Left out by anyone who may not edit projects. */
  projectId?: string | null
}

/** Adds something to print, from the queue or a model's own page: one request for each copy. */
export async function addRequest(
  input: Partial<RequestFields> & { title: string },
): Promise<
  { ok: true; references: string[]; linkedTo: string | null } | { ok: false; error: string }
> {
  try {
    const user = await requireUser()
    const policyUser = { id: user.id, role: user.role ?? null, banned: user.banned ?? false }
    assertCan(policyUser, 'request:create')
    if (input.printerId) assertCan(policyUser, 'request:manage')
    if (input.projectId) assertCan(policyUser, 'project:edit')

    const requestedBy = input.requestedBy?.trim() || null
    const { requests, autoLinked } = await createIndividualRequests(
      getDb(),
      {
        ...input,
        requestedBy,
        requestedByUserId: requestedByUserIdFor(user, requestedBy),
        dueAt: input.dueAt ? new Date(input.dueAt) : null,
      },
      user.id,
    )
    const references = requests.map(({ reference }) => reference)
    await audit(
      user,
      'request.created',
      { type: 'request', id: requests[0]!.id, label: input.title },
      {
        reference:
          references.length > 1 ? `${references[0]} to ${references.at(-1)}` : references[0],
        requests: requests.length,
        requestedFor: requestedBy ?? undefined,
      },
    )

    const request = await getRequest(getDb(), requests[0]!.id)
    if (request) revalidateFor(request)
    return {
      ok: true,
      references,
      linkedTo: autoLinked ? (request?.modelName ?? null) : null,
    }
  } catch (error) {
    return { ok: false, error: describe(error, 'Could not add that to the queue.') }
  }
}

/** `printerId` assigns the printer in the same step, which is how Start asks for one. */
export async function setStatus(
  requestId: string,
  status: PrintRequestStatus,
  printerId?: string | null,
): Promise<Result> {
  try {
    const need = printerId === undefined ? requestNeedForStatus(status) : 'run'

    const authorized = await authorize(requestId, need)
    if (!authorized.ok) return authorized

    /*
     * The user is passed through so a print logged from here is attributed to
     * whoever marked it printed, exactly as it would be from the model page.
     */
    await setRequestStatus(getDb(), requestId, status, {
      userId: authorized.user.id,
      printerId,
    })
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

/** Moves a request to another printer, or takes it off the one it had. */
export async function assignPrinter(requestId: string, printerId: string | null): Promise<Result> {
  return change(requestId, 'run', { printerId })
}

export async function editRequest(requestId: string, fields: RequestFields): Promise<Result> {
  const { modelId, dueAt, ...rest } = fields
  return change(
    requestId,
    // Filing it under a project is a member's job, like choosing its printer.
    fields.printerId === undefined && fields.projectId === undefined ? 'edit' : 'run',
    { ...rest, dueAt: dueAt ? new Date(dueAt) : null },
    modelId,
  )
}

/** `modelId` left out keeps the link; null clears it. */
async function change(
  requestId: string,
  need: Need,
  patch: RequestPatch,
  modelId?: string | null,
): Promise<Result> {
  try {
    const authorized = await authorize(requestId, need)
    if (!authorized.ok) return authorized
    const db = getDb()

    await updateRequest(db, requestId, patch)
    // Only when it moved: linking again would forget which of the model's files was asked for.
    if (modelId !== undefined && modelId !== authorized.request.modelId) {
      await linkRequest(db, requestId, modelId)
    }
    await audit(
      authorized.user,
      'request.updated',
      { type: 'request', id: requestId, label: authorized.request.title },
      { reference: authorized.request.reference, changed: Object.keys(patch).join(', ') },
    )

    /*
     * Both ends of the link move: the model page shows what is queued against
     * it, so the model it just left and the one it just joined are each stale.
     */
    revalidateFor(authorized.request)
    if (modelId) revalidateFor((await getRequest(db, requestId)) ?? authorized.request)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: describe(error, 'Could not save that change.') }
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
