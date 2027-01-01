/**
 * Who may do what to a print request, and how a new request is attributed.
 *
 * Two levels of write. `edit` is the author's own request: their wording,
 * their quantity, and their decision to call it off. `run` is working the
 * queue: starting something and marking it done, which is a claim about the
 * printer and belongs to whoever is standing at it.
 *
 * These rules sit beside can() rather than in the action table because they
 * depend on the request, not just the role.
 */

import type { Database } from '@pb/db'
import { can, PolicyError, type PolicyUser } from '../policy/policy'
import { parseRequestLines } from './request-lines'
import {
  createRequests,
  type PrintRequest,
  type PrintRequestPriority,
  type PrintRequestStatus,
} from './request-service'

export type RequestNeed = 'edit' | 'run'

/**
 * Starting, finishing or failing a print is a claim about the printer;
 * cancelling, reopening and asking for a re-print are things the person who asked may do to their own.
 */
export function requestNeedForStatus(status: PrintRequestStatus): RequestNeed {
  return status === 'printing' || status === 'done' || status === 'failed' ? 'run' : 'edit'
}

/** Throws PolicyError unless `user` may change `request` at the level `need`. */
export function assertCanChangeRequest(
  user: PolicyUser,
  request: Pick<PrintRequest, 'createdBy'>,
  need: RequestNeed,
): void {
  const manager = can(user, 'request:manage')
  if (!manager && (need === 'run' || request.createdBy !== user.id)) {
    throw new PolicyError('request:manage')
  }
}

/**
 * Links a request to the asker's account only when they are asking for
 * themselves. Typing someone else's name in the box does not make the request
 * theirs.
 */
export function requestedByUserIdFor(
  user: { id: string; name?: string | null },
  requestedBy: string | null,
): string | null {
  return requestedBy === null || requestedBy === user.name ? user.id : null
}

export interface RequestTextInput {
  text: string
  requestedBy?: string | null
  priority?: PrintRequestPriority | null
  dueAt?: string | null
  notes?: string | null
}

/**
 * Adds a whole message at once: "the dragon, two cable clips and a phone
 * stand" becomes four requests, one for each print. The caller checks
 * 'request:create'.
 */
export async function createRequestsFromText(
  db: Database,
  user: { id: string; name?: string | null },
  input: RequestTextInput,
): Promise<
  | { ok: false; error: string }
  | {
      ok: true
      created: number
      autoLinked: number
      skipped: string[]
      firstTitle: string
      requestedBy: string | null
    }
> {
  const lines = parseRequestLines(input.text)
  if (lines.length === 0) return { ok: false, error: 'Type at least one thing to print.' }

  const requestedBy = input.requestedBy?.trim() || null

  const result = await createRequests(
    db,
    lines.map((line) => ({
      title: line.title,
      quantity: line.quantity,
      requestedBy,
      requestedByUserId: requestedByUserIdFor(user, requestedBy),
      priority: input.priority ?? 'normal',
      notes: input.notes ?? null,
      dueAt: input.dueAt ? new Date(input.dueAt) : null,
    })),
    user.id,
  )

  return {
    ok: true,
    created: result.created,
    autoLinked: result.autoLinked,
    skipped: result.failed.map((failure) => failure.title),
    firstTitle: lines[0]!.title,
    requestedBy,
  }
}
