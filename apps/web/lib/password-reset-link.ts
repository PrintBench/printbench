import { requireUser, issuePasswordReset, PasswordRecoveryError } from '@pb/auth'
import { assertCan, PolicyError } from '@pb/core'
import { getDb } from '@pb/db'
import { audit } from '@/lib/audit'

export type PasswordResetLinkResult =
  { ok: true; url: string; expiresAt: string } | { ok: false; error: string }

/**
 * Issues a one-use reset link for an admin to hand to someone.
 *
 * The link uses the configured address when there is one, and otherwise the
 * address the admin is using, like invite and slicer links. Refusing outright
 * left source installs, whose Compose file leaves APP_URL empty, able to invite
 * people but not to let them back in. The admin copies the link themselves, so
 * taking it from the request does not open the emailed-reset-link poisoning a
 * Host header usually allows.
 *
 * Not in the server action's file on purpose: everything exported there can be
 * called from the browser, and this takes the origin as an argument.
 */
export async function createResetLink(
  userId: string,
  resolveOrigin: () => Promise<string | null>,
): Promise<PasswordResetLinkResult> {
  try {
    const actor = await requireUser()
    assertCan({ id: actor.id, role: actor.role ?? null, banned: actor.banned }, 'user:manage')
    const baseURL =
      process.env.BETTER_AUTH_URL?.trim() || process.env.APP_URL?.trim() || (await resolveOrigin())
    if (!baseURL) {
      return { ok: false, error: "Could not tell this server's address. Set APP_URL." }
    }
    const url = new URL('/reset-password', baseURL)
    if (!['http:', 'https:'].includes(url.protocol) || url.username || url.password) {
      return { ok: false, error: 'Configure a valid APP_URL before creating reset links.' }
    }
    const reset = await issuePasswordReset(getDb(), userId)
    url.searchParams.set('token', reset.token)
    await audit(actor, 'auth.password_reset_issued', {
      type: 'user',
      id: userId,
      label: reset.userName,
    })
    return { ok: true, url: url.toString(), expiresAt: reset.expiresAt.toISOString() }
  } catch (error) {
    return {
      ok: false,
      error:
        error instanceof PolicyError
          ? 'Not permitted.'
          : error instanceof PasswordRecoveryError
            ? error.message
            : 'Could not create a password reset link.',
    }
  }
}
