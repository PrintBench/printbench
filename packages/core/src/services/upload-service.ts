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
import { and, eq, isNull, or, sql } from 'drizzle-orm'
import { schema, type Database } from '@pb/db'
import { uploadMetadataSchema, type UploadMetadata } from './upload-metadata'
import { emitEvent } from '../webhooks/emit'
import { isIndexable } from '../library/media-types'
import { isIgnoredName, isSafeRelativePath, normalizePath } from '../library/paths'

/** Long enough for a multi-gigabyte upload on a slow connection. */
export const UPLOAD_TTL_MS = 6 * 60 * 60 * 1000

/**
 * A ticket from the API also names its upload record (`apiUploadId`), so the
 * worker files the upload where the record says, attributes it to the record's
 * user, and reports how it went. The record id is part of what is signed, so
 * it cannot be swapped for another.
 *
 * A ticket for adding files to a model names the model (`modelId`), signed for
 * the same reason.
 */
export function signUploadToken(
  libraryId: string,
  expiresAt: number,
  secret: string,
  apiUploadId?: string,
  modelId?: string,
): string {
  // Labelled, so a model's id can never pass for an upload record's.
  const parts = ['upload', libraryId, apiUploadId, modelId && `model:${modelId}`, expiresAt]
  const subject = parts.filter((part) => part !== undefined).join(':')
  return createHmac('sha256', secret).update(subject).digest('hex')
}

export function verifyUploadToken(
  libraryId: string,
  expiresAt: number,
  token: string,
  secret: string,
  apiUploadId?: string,
  modelId?: string,
): boolean {
  if (!Number.isFinite(expiresAt) || expiresAt < Date.now()) return false
  const expected = signUploadToken(libraryId, expiresAt, secret, apiUploadId, modelId)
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
  const refusal = await uploadRefusal(db, libraryId)
  if (refusal) return { ok: false, reason: refusal }

  const expiresAt = now + UPLOAD_TTL_MS
  const token = signUploadToken(libraryId, expiresAt, secret)
  return {
    ok: true,
    libraryId,
    expiresAt,
    token,
    // Relative: nginx routes /api/upload to the worker in production, and the
    // dev server proxies it, so a browser never needs to know the port.
    endpoint: `/api/upload?library=${libraryId}&expires=${expiresAt}&token=${token}`,
  }
}

/** Mints a ticket for adding files to a model that already exists. Same authority rule as above. */
export async function issueModelUploadTicket(
  db: Database,
  publicId: string,
  secret: string,
  now = Date.now(),
): Promise<
  | { ok: true; endpoint: string }
  | { ok: false; reason: 'model_not_found' | 'library_not_found' | 'read_only' }
> {
  const [model] = await db
    .select({ id: schema.models.id, libraryId: schema.models.libraryId })
    .from(schema.models)
    .where(eq(schema.models.publicId, publicId))
    .limit(1)
  if (!model) return { ok: false, reason: 'model_not_found' }
  const refusal = await uploadRefusal(db, model.libraryId)
  if (refusal) return { ok: false, reason: refusal }

  const expiresAt = now + UPLOAD_TTL_MS
  const token = signUploadToken(model.libraryId, expiresAt, secret, undefined, model.id)
  return {
    ok: true,
    endpoint:
      `/api/upload?library=${model.libraryId}&model=${model.id}` +
      `&expires=${expiresAt}&token=${token}`,
  }
}

/**
 * Where an uploaded file is allowed to land.
 *
 * The relative path comes from the browser — from a folder drag-and-drop, so it
 * genuinely carries directory structure worth preserving — and is therefore
 * fully untrusted. Every segment is checked, and the storage adapter checks
 * again when it actually writes.
 */
export function sanitizeUploadPath(relativePath: string): string | null {
  /*
   * Validate the RAW input before normalising it.
   *
   * normalizePath strips leading slashes, so checking afterwards would see
   * "/etc/passwd.stl" as the perfectly ordinary relative path "etc/passwd.stl"
   * and accept it. Silently reinterpreting an absolute path as a relative one
   * is the wrong answer even when the result stays inside the library.
   */
  if (!isSafeRelativePath(relativePath)) return null

  const normalized = normalizePath(relativePath)
  if (!normalized || !isSafeRelativePath(normalized)) return null
  if (normalized.length > 1000) return null

  const segments = normalized.split('/')
  if (segments.length > 12) return null
  // Rubbish the scanner would ignore anyway, and dotfiles that could shadow our
  // own sidecar.
  if (segments.some((segment) => isIgnoredName(segment))) return null
  // Only formats the library is willing to index. Anything else is a mystery
  // file taking up space with no way to view or search it.
  if (!isIndexable(normalized)) return null

  return normalized
}

/** Why a library cannot take an upload, or null when it can. */
async function uploadRefusal(
  db: Database,
  libraryId: string,
): Promise<'library_not_found' | 'read_only' | null> {
  const { libraries } = schema
  const [library] = await db
    .select({ kind: libraries.kind, allowWrites: libraries.allowWrites })
    .from(libraries)
    .where(eq(libraries.id, libraryId))
    .limit(1)
  if (!library) return 'library_not_found'
  // The read-only promise holds for uploads too.
  if (library.kind !== 'managed' && !library.allowWrites) return 'read_only'
  return null
}

/* ------------------------------------------------------------------ *
 * Uploads made through the public API
 * ------------------------------------------------------------------ */

export type ApiUploadState = 'pending' | 'uploading' | 'processing' | 'done' | 'failed'

export interface ApiUploadStatus {
  id: string
  libraryId: string
  path: string
  size: number
  state: ApiUploadState
  error: string | null
  /** Set once a scan has indexed what was uploaded. */
  modelPublicId: string | null
  expiresAt: Date
  createdAt: Date
}

export type ApiUploadResult =
  | { ok: true; upload: ApiUploadStatus; endpoint: string }
  | { ok: false; reason: 'library_not_found' | 'read_only' | 'bad_path' }

/**
 * Records an upload an API client is about to make and mints its ticket.
 *
 * The path is checked now, with the same rules the worker applies, so a
 * client learns before sending gigabytes that the name would be refused.
 */
export async function createApiUpload(
  db: Database,
  input: {
    userId: string
    tokenId: string | null
    libraryId: string
    path: string
    size: number
    metadata?: UploadMetadata
  },
  secret: string,
  now = Date.now(),
): Promise<ApiUploadResult> {
  const relativePath = sanitizeUploadPath(input.path)
  if (!relativePath) return { ok: false, reason: 'bad_path' }
  const refusal = await uploadRefusal(db, input.libraryId)
  if (refusal) return { ok: false, reason: refusal }

  const expiresAt = now + UPLOAD_TTL_MS
  const [row] = await db
    .insert(schema.apiUploads)
    .values({
      userId: input.userId,
      tokenId: input.tokenId,
      libraryId: input.libraryId,
      relativePath,
      size: input.size,
      uploadMetadata: input.metadata && uploadMetadataSchema.parse(input.metadata),
      expiresAt: new Date(expiresAt),
    })
    .returning()
  const token = signUploadToken(input.libraryId, expiresAt, secret, row!.id)
  return {
    ok: true,
    upload: (await apiUploadStatus(db, input.userId, row!.id))!,
    endpoint:
      `/api/upload?library=${input.libraryId}&upload=${row!.id}` +
      `&expires=${expiresAt}&token=${token}`,
  }
}

/**
 * Where an API upload has got to, for the user who made it. "Done" is not
 * stored: it is the moment a scan has indexed a model holding the stored file
 * (or, for a ZIP, a model inside the folder it was unpacked into).
 */
export async function apiUploadStatus(
  db: Database,
  userId: string,
  id: string,
): Promise<ApiUploadStatus | null> {
  const [row] = await db
    .select()
    .from(schema.apiUploads)
    .where(and(eq(schema.apiUploads.id, id), eq(schema.apiUploads.userId, userId)))
    .limit(1)
  if (!row) return null

  let modelPublicId: string | null = null
  if (row.state === 'processing' && row.storedPath) {
    const found = await db.execute<{ public_id: string }>(sql`
      SELECT m.public_id
      FROM model_files f
      JOIN models m ON m.id = f.model_id
      WHERE m.library_id = ${row.libraryId} AND m.missing_at IS NULL
        AND (
          (CASE WHEN m.path = '' THEN f.filename ELSE m.path || '/' || f.filename END)
            = ${row.storedPath}
          OR m.path = ${row.storedPath}
          OR m.path LIKE ${likePrefix(row.storedPath)}
        )
      ORDER BY m.path
      LIMIT 1`)
    modelPublicId = found.rows[0]?.public_id ?? null
  }

  return {
    id: row.id,
    libraryId: row.libraryId,
    path: row.relativePath,
    size: row.size,
    state: modelPublicId ? 'done' : row.state,
    error: row.error,
    modelPublicId,
    expiresAt: row.expiresAt,
    createdAt: row.createdAt,
  }
}

function likePrefix(folder: string): string {
  return folder.replace(/[\\%_]/g, (match) => '\\' + match) + '/%'
}

/** The worker's side: an API upload's record, if the ticket named one that can still be used. */
export async function openApiUpload(db: Database, id: string, libraryId: string) {
  const [row] = await db
    .select()
    .from(schema.apiUploads)
    .where(and(eq(schema.apiUploads.id, id), eq(schema.apiUploads.libraryId, libraryId)))
    .limit(1)
  if (!row || (row.state !== 'pending' && row.state !== 'uploading')) return null
  return row
}

/** The worker moves an API upload along as the transfer and the ingest go. */
export async function markApiUpload(
  db: Database,
  id: string,
  change:
    | { state: 'uploading' }
    | { state: 'processing'; storedPath: string }
    | { state: 'failed'; error: string },
): Promise<void> {
  await db
    .update(schema.apiUploads)
    .set({
      state: change.state,
      storedPath: change.state === 'processing' ? change.storedPath : undefined,
      error: change.state === 'failed' ? change.error : null,
      updatedAt: new Date(),
    })
    .where(eq(schema.apiUploads.id, id))
  const href = `/api/v1/uploads/${id}`
  if (change.state === 'processing') {
    // Stored and handed to the scan that indexes it; `model.created` follows.
    await emitEvent(db, 'upload.completed', { id, href, path: change.storedPath })
  } else if (change.state === 'failed') {
    await emitEvent(db, 'upload.failed', { id, href, error: change.error })
  }
}
