/**
 * `Idempotency-Key` for the public API's create calls.
 *
 * A client that times out waiting for `POST /prints` cannot tell whether the
 * print was logged. With a key it can simply send the same call again: the
 * first answer is stored and the repeat gets it back, so nothing is logged,
 * queued or sent to a printer twice.
 *
 * The key is claimed before the work starts, not stored after it, so two
 * copies of one call racing each other cannot both run: the loser is told the
 * first is still in progress. A call that fails releases its key, because a
 * failure (a validation error, a printer that was offline) is something the
 * client should be able to retry for real.
 */

import { createHash } from 'node:crypto'
import { and, eq, lt, sql } from 'drizzle-orm'
import { schema, type Database } from '@pb/db'

/** How long a key is remembered. Long enough for any sensible retry loop. */
export const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000

/** Keys are opaque to us; this only stops someone storing a novel in one. */
export const IDEMPOTENCY_KEY_PATTERN = /^[\x21-\x7e]{1,255}$/

export interface IdempotencyRequest {
  tokenId: string
  key: string
  /** The route contract's id. */
  operation: string
  /** The request target and body, hashed so a key reused for another request is caught. */
  fingerprint: string
}

export interface StoredAnswer {
  status: number
  body: unknown
  location: string | null
}

export type IdempotencyClaim =
  | { state: 'claimed' }
  | { state: 'replay'; answer: StoredAnswer }
  | { state: 'in_progress' }
  /** The key was used before for a different request. */
  | { state: 'mismatch' }

export function requestFingerprint(target: string, body: string): string {
  return createHash('sha256').update(target).update('\0').update(body).digest('hex')
}

/** Claims a key for a call about to run, or says what the earlier call with it got. */
export async function claimIdempotencyKey(
  db: Database,
  request: IdempotencyRequest,
  now = new Date(),
): Promise<IdempotencyClaim> {
  const keys = schema.apiIdempotencyKeys
  const requestHash = requestFingerprint(request.operation, request.fingerprint)

  // An expired row the worker has not pruned yet must not answer for a new call.
  await db
    .delete(keys)
    .where(
      and(
        eq(keys.tokenId, request.tokenId),
        eq(keys.key, request.key),
        lt(keys.createdAt, new Date(now.getTime() - IDEMPOTENCY_TTL_MS)),
      ),
    )

  const inserted = await db
    .insert(keys)
    .values({
      tokenId: request.tokenId,
      key: request.key,
      operation: request.operation,
      requestHash,
      createdAt: now,
    })
    .onConflictDoNothing()
    .returning({ key: keys.key })
  if (inserted.length > 0) return { state: 'claimed' }

  const [existing] = await db
    .select()
    .from(keys)
    .where(and(eq(keys.tokenId, request.tokenId), eq(keys.key, request.key)))
    .limit(1)
  // Released between our insert and this read: the earlier call failed.
  if (!existing) return claimIdempotencyKey(db, request, now)
  if (existing.requestHash !== requestHash) return { state: 'mismatch' }
  if (existing.status === null) return { state: 'in_progress' }
  return {
    state: 'replay',
    answer: { status: existing.status, body: existing.responseBody, location: existing.location },
  }
}

/** Stores the answer a claimed call gave, for its repeats. */
export async function completeIdempotencyKey(
  db: Database,
  tokenId: string,
  key: string,
  answer: StoredAnswer,
): Promise<void> {
  const keys = schema.apiIdempotencyKeys
  await db
    .update(keys)
    .set({ status: answer.status, responseBody: answer.body ?? null, location: answer.location })
    .where(and(eq(keys.tokenId, tokenId), eq(keys.key, key)))
}

/** Lets a key go after its call failed, so the client can retry for real. */
export async function releaseIdempotencyKey(
  db: Database,
  tokenId: string,
  key: string,
): Promise<void> {
  const keys = schema.apiIdempotencyKeys
  await db
    .delete(keys)
    .where(and(eq(keys.tokenId, tokenId), eq(keys.key, key), sql`${keys.status} IS NULL`))
}

/** Forgets keys past their day. Run by the worker's maintenance sweep. */
export async function pruneIdempotencyKeys(db: Database, now = new Date()): Promise<number> {
  const keys = schema.apiIdempotencyKeys
  const removed = await db
    .delete(keys)
    .where(lt(keys.createdAt, new Date(now.getTime() - IDEMPOTENCY_TTL_MS)))
    .returning({ key: keys.key })
  return removed.length
}
