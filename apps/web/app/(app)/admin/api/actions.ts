'use server'

import { revalidatePath } from 'next/cache'
import { requireUser } from '@pb/auth'
import {
  ApiTokenError,
  TOKEN_EXPIRY_CHOICES,
  createApiToken,
  expiryFor,
  revokeAnyApiToken,
  revokeApiToken,
} from '@pb/auth/api-tokens'
import { DEMO_UNAVAILABLE, can, getSettings, isDemoMode } from '@pb/core'
import { getDb } from '@pb/db'
import { z } from 'zod'
import { audit } from '@/lib/audit'

const newTokenSchema = z.object({
  name: z.string().trim().min(1).max(80),
  expiry: z.enum(TOKEN_EXPIRY_CHOICES),
  scopes: z.array(z.string()).min(1),
})

/**
 * Makes an API token for the signed-in user, whatever their role: nobody can
 * make one for someone else. The plaintext is in the result once and nowhere
 * else.
 */
export async function createToken(
  input: z.input<typeof newTokenSchema>,
): Promise<{ ok: true; id: string; token: string } | { ok: false; error: string }> {
  // A bearer token outlives the visitor who made it; the demo account is everyone's.
  if (isDemoMode()) return { ok: false, error: DEMO_UNAVAILABLE }
  const parsed = newTokenSchema.safeParse(input)
  if (!parsed.success) {
    return { ok: false, error: 'Name the token, choose when it expires and pick a scope.' }
  }
  try {
    const user = await requireUser()
    if (!can(user, 'token:manage')) return { ok: false, error: 'Not permitted.' }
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
    revalidatePath('/admin/api')
    return { ok: true, id: entry.id, token }
  } catch (error) {
    if (error instanceof ApiTokenError) return { ok: false, error: error.message }
    return { ok: false, error: 'Could not make the token. Try again.' }
  }
}

/**
 * Revokes one of the caller's own tokens or, for an admin, anyone's: a leaked
 * key, or an integration nobody owns any more. Someone else's token is
 * reported as not found, so an id cannot be used to learn that it exists.
 */
export async function revokeToken(
  id: string,
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const user = await requireUser()
    if (!can(user, 'token:manage')) return { ok: false, error: 'Not permitted.' }
    const db = getDb()
    let revoked: { name: string; userId: string } | null = null
    if (z.uuid().safeParse(id).success) {
      if (can(user, 'user:manage')) {
        revoked = await revokeAnyApiToken(db, id)
      } else {
        const own = await revokeApiToken(db, user.id, id)
        revoked = own && { name: own.name, userId: user.id }
      }
    }
    if (!revoked) {
      return { ok: false, error: 'That token was not found. It may already be revoked.' }
    }
    const target = { type: 'token', id, label: revoked.name }
    // The trail names the owner only when it is not the person who revoked it.
    if (revoked.userId === user.id) await audit(user, 'token.revoked', target)
    else await audit(user, 'token.revoked', target, { owner: revoked.userId })
    revalidatePath('/admin/api')
    return { ok: true }
  } catch {
    return { ok: false, error: 'Could not revoke the token. Try again.' }
  }
}
