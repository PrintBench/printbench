'use server'

import { requireUser } from '@pb/auth'
import {
  ApiTokenError,
  TOKEN_EXPIRY_CHOICES,
  createApiToken,
  expiryFor,
  revokeApiToken,
} from '@pb/auth/api-tokens'
import { DEMO_UNAVAILABLE, getSettings, isDemoMode } from '@pb/core'
import { getDb } from '@pb/db'
import { z } from 'zod'
import { audit } from '@/lib/audit'

const newTokenSchema = z.object({
  name: z.string().trim().min(1).max(80),
  expiry: z.enum(TOKEN_EXPIRY_CHOICES),
  scopes: z.array(z.string()).min(1),
})

/**
 * Makes an API token for the signed-in user. The plaintext is in the result
 * once and nowhere else.
 */
export async function createApiTokenAction(input: z.input<typeof newTokenSchema>) {
  // A bearer token outlives the visitor who made it; the demo account is everyone's.
  if (isDemoMode()) return { error: DEMO_UNAVAILABLE }
  const parsed = newTokenSchema.safeParse(input)
  if (!parsed.success) return { error: 'Name the token, choose when it expires and pick a scope.' }
  try {
    const user = await requireUser()
    const db = getDb()
    const { token, entry } = await createApiToken(db, {
      userId: user.id,
      role: user.role,
      name: parsed.data.name,
      scopes: parsed.data.scopes,
      expiresAt: expiryFor(parsed.data.expiry, await getSettings(db)),
    })
    await audit(
      user,
      'token.created',
      { type: 'token', id: entry.id, label: entry.name },
      { scopes: entry.scopes, expiresAt: entry.expiresAt?.toISOString() ?? null },
    )
    return { token, entry }
  } catch (error) {
    if (error instanceof ApiTokenError) return { error: error.message }
    return { error: 'Could not make the token. Try again.' }
  }
}

export async function revokeApiTokenAction(id: string) {
  try {
    const user = await requireUser()
    const revoked = z.uuid().safeParse(id).success
      ? await revokeApiToken(getDb(), user.id, id)
      : null
    if (!revoked) return { error: 'That token was not found.' }
    await audit(user, 'token.revoked', { type: 'token', id, label: revoked.name })
    return { ok: true as const }
  } catch {
    return { error: 'Could not revoke the token. Try again.' }
  }
}
