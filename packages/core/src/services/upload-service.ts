/**
 * Upload tickets and the libraries that can take an upload.
 *
 * Uploads are received by the worker (a multi-gigabyte transfer should not
 * occupy the process rendering pages), and the worker has no session. So the
 * caller is authorised wherever the request arrives, and authority is handed to
 * the worker as a short-lived HMAC naming the library, which the worker verifies
 * before accepting a single byte.
 *
 * Both halves live here so the web UI, the public API and the worker sign and
 * verify with one implementation and cannot drift apart.
 */

import { createHmac, timingSafeEqual } from 'node:crypto'
import { and, eq, isNull, or } from 'drizzle-orm'
import { schema, type Database } from '@pb/db'

/** Long enough for a multi-gigabyte upload on a slow connection. */
export const UPLOAD_TTL_MS = 6 * 60 * 60 * 1000

export function signUploadToken(libraryId: string, expiresAt: number, secret: string): string {
  return createHmac('sha256', secret).update(`upload:${libraryId}:${expiresAt}`).digest('hex')
}

export function verifyUploadToken(
  libraryId: string,
  expiresAt: number,
  token: string,
  secret: string,
): boolean {
  if (!Number.isFinite(expiresAt) || expiresAt < Date.now()) return false
  const expected = signUploadToken(libraryId, expiresAt, secret)
  const a = Buffer.from(expected, 'utf8')
  const b = Buffer.from(token, 'utf8')
  return a.length === b.length && timingSafeEqual(a, b)
}

export interface UploadTarget {
  id: string
  name: string
  /** "local" or "s3": shown so it is obvious where a large upload is going. */
  backend: 'local' | 's3'
}

/**
 * Libraries that can actually receive an upload.
 *
 * Managed libraries always can. An in-place library only if writes were
 * explicitly enabled on it: the default promise is that we never write into
 * the user's own folders.
 *
 * A local library needs a path; an S3 one needs a bucket. Neither is
 * guaranteed by the schema (both columns are nullable, since each backend
 * uses a different one), so a library missing its own is skipped rather than
 * offered as a target that would fail at the last step.
 */
export async function listUploadTargets(db: Database): Promise<UploadTarget[]> {
  const { libraries } = schema
  const rows = await db
    .select({
      id: libraries.id,
      name: libraries.name,
      backend: libraries.backend,
      path: libraries.path,
      s3ConnectionId: libraries.s3ConnectionId,
    })
    .from(libraries)
    .where(
      and(
        or(eq(libraries.kind, 'managed'), eq(libraries.allowWrites, true)),
        // A library being removed takes nothing new.
        isNull(libraries.removalMode),
      ),
    )

  return rows
    .filter((row) => (row.backend === 's3' ? Boolean(row.s3ConnectionId) : Boolean(row.path)))
    .map((row) => ({ id: row.id, name: row.name, backend: row.backend }))
}

export type UploadTicketResult =
  | { ok: true; libraryId: string; expiresAt: number; token: string; endpoint: string }
  | { ok: false; reason: 'library_not_found' | 'read_only' }

/**
 * Mints a ticket for the worker's upload endpoint. The caller must already
 * have checked that the user may upload ('file:upload').
 */
export async function issueUploadTicket(
  db: Database,
  libraryId: string,
  secret: string,
  now = Date.now(),
): Promise<UploadTicketResult> {
  const { libraries } = schema
  const [library] = await db
    .select({ id: libraries.id, kind: libraries.kind, allowWrites: libraries.allowWrites })
    .from(libraries)
    .where(eq(libraries.id, libraryId))
    .limit(1)

  if (!library) return { ok: false, reason: 'library_not_found' }
  // The read-only promise holds for uploads too.
  if (library.kind !== 'managed' && !library.allowWrites) return { ok: false, reason: 'read_only' }

  const expiresAt = now + UPLOAD_TTL_MS
  const token = signUploadToken(library.id, expiresAt, secret)
  return {
    ok: true,
    libraryId: library.id,
    expiresAt,
    token,
    // Relative: nginx routes /api/upload to the worker in production, and the
    // dev server proxies it, so a browser never needs to know the port.
    endpoint: `/api/upload?library=${library.id}&expires=${expiresAt}&token=${token}`,
  }
}
