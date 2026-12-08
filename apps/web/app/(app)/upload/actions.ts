'use server'

import {
  PolicyError,
  assertCan,
  issueUploadTicket,
  listUploadTargets as listTargets,
  type UploadTarget,
} from '@pb/core'
import { requireUser } from '@pb/auth'
import { getDb } from '@pb/db'

export type { UploadTarget }

/** Libraries the signed-in user may upload into; empty when they may not upload. */
export async function listUploadTargets(): Promise<UploadTarget[]> {
  try {
    const user = await requireUser()
    assertCan({ id: user.id, role: user.role ?? null, banned: user.banned ?? false }, 'file:upload')
  } catch {
    return []
  }
  return listTargets(getDb())
}

type TicketResult = { ok: true; endpoint: string; libraryId: string } | { ok: false; error: string }

/**
 * Mints a signed ticket for the worker's upload endpoint.
 *
 * The worker has no session, so authorisation happens here; see
 * packages/core/src/services/upload-service.ts for the ticket itself.
 */
export async function createUploadTicket(libraryId: string): Promise<TicketResult> {
  try {
    const user = await requireUser()
    assertCan({ id: user.id, role: user.role ?? null, banned: user.banned ?? false }, 'file:upload')

    const secret = process.env.BETTER_AUTH_SECRET
    if (!secret) return { ok: false, error: 'Uploads are not configured on this server.' }

    const ticket = await issueUploadTicket(getDb(), libraryId, secret)
    if (!ticket.ok) {
      return {
        ok: false,
        error:
          ticket.reason === 'read_only'
            ? 'That library is read-only.'
            : 'That library no longer exists.',
      }
    }
    return { ok: true, libraryId: ticket.libraryId, endpoint: ticket.endpoint }
  } catch (error) {
    if (error instanceof PolicyError) return { ok: false, error: 'Not permitted.' }
    return { ok: false, error: 'Could not start the upload.' }
  }
}
