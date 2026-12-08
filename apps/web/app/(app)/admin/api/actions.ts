'use server'

import { revalidatePath } from 'next/cache'
import { requireUser } from '@pb/auth'
import { revokeAnyApiToken } from '@pb/auth/api-tokens'
import { PolicyError, assertCan } from '@pb/core'
import { getDb } from '@pb/db'
import { z } from 'zod'
import { audit } from '@/lib/audit'

/** Cuts off anyone's token, for a leaked key or an integration nobody owns any more. */
export async function revokeTokenAsAdmin(id: string): Promise<{ ok: true } | { error: string }> {
  try {
    const user = await requireUser()
    assertCan({ id: user.id, role: user.role ?? null, banned: user.banned ?? false }, 'user:manage')
    const revoked = z.uuid().safeParse(id).success ? await revokeAnyApiToken(getDb(), id) : null
    if (!revoked) return { error: 'That token was not found. It may already be revoked.' }
    await audit(
      user,
      'token.revoked',
      { type: 'token', id, label: revoked.name },
      { owner: revoked.userId },
    )
    revalidatePath('/admin/api')
    return { ok: true }
  } catch (error) {
    if (error instanceof PolicyError) return { error: 'Not permitted.' }
    return { error: 'Could not revoke the token. Try again.' }
  }
}
