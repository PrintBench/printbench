/**
 * Connection tokens for the browser clipper.
 *
 * Clipper tokens are ordinary API tokens (see api-tokens.ts) with the two
 * scopes the clipper needs, a fixed 90-day life and their own `pb_clip_`
 * prefix, which the released extension checks for. These functions keep the
 * shape the clipper settings and endpoints were written against.
 */

import { eq } from 'drizzle-orm'
import { presetScopes } from '@pb/api/scopes'
import { schema, type Database } from '@pb/db'
import {
  CLIPPER_TOKEN_PREFIX,
  createApiToken,
  listApiTokens,
  resolveApiToken,
  revokeApiToken,
  touchApiToken,
} from './api-tokens'

const maxAgeMs = 90 * 24 * 60 * 60 * 1000
/** Tokens the clipper pairing made, before and after the move to api_tokens. */
const CLIPPER_ORIGINS = ['clipper', 'migration:clipper'] as const

export async function createClipperToken(db: Database, userId: string, label: string) {
  const [owner] = await db
    .select({ role: schema.user.role })
    .from(schema.user)
    .where(eq(schema.user.id, userId))
    .limit(1)
  const { token, entry } = await createApiToken(db, {
    userId,
    role: owner?.role,
    name: label,
    scopes: presetScopes('clipper', owner?.role),
    expiresAt: new Date(Date.now() + maxAgeMs),
    prefix: CLIPPER_TOKEN_PREFIX,
    createdVia: 'clipper',
  })
  return {
    token,
    entry: {
      id: entry.id,
      label: entry.name,
      createdAt: entry.createdAt,
      expiresAt: entry.expiresAt!,
    },
  }
}

export async function listClipperTokens(db: Database, userId: string) {
  const tokens = await listApiTokens(db, userId, { createdVia: CLIPPER_ORIGINS })
  return tokens.map((token) => ({
    id: token.id,
    label: token.name,
    createdAt: token.createdAt,
    expiresAt: token.expiresAt!,
  }))
}

export async function revokeClipperToken(db: Database, userId: string, id: string) {
  return Boolean(await revokeApiToken(db, userId, id))
}

/**
 * The owner of a token allowed to use the clipper endpoints, or null.
 *
 * Any token with the upload scope will do, so an API token made with the
 * Clipper preset works in the extension once it accepts that prefix. A
 * suspended owner is still returned: the clipper endpoints refuse them with
 * can(), as they always have, and the extension says "upload access is
 * required" rather than asking for a new token.
 */
export async function readClipperTokenUser(db: Database, authorization: string | null) {
  const resolved = await resolveApiToken(db, authorization)
  if (resolved.status === 'banned') return resolved.user
  if (resolved.status !== 'ok' || !resolved.token.scopes.includes('model:upload')) return null
  await touchApiToken(db, resolved.token.id, null)
  return resolved.user
}
