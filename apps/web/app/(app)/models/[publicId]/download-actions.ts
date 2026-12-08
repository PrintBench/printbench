'use server'

import { eq } from 'drizzle-orm'
import { PolicyError, assertCan, modelArchiveLink } from '@pb/core'
import { requireUser } from '@pb/auth'
import { getDb, schema } from '@pb/db'

type Result = { ok: true; url: string } | { ok: false; error: string }

/**
 * Mints a signed link to the worker's ZIP endpoint.
 *
 * The worker builds archives because an 8 GB one occupies a thread for minutes,
 * but it has no session cookie and no auth stack — auth is a web-tier concern.
 * So authorisation happens here and is handed over as a short-lived HMAC naming
 * the model, which the worker verifies. Neither process needs to know how the
 * other authenticates.
 */
export async function createModelDownloadLink(publicId: string): Promise<Result> {
  try {
    const user = await requireUser()
    assertCan(
      { id: user.id, role: user.role ?? null, banned: user.banned ?? false },
      'file:download',
    )

    const secret = process.env.BETTER_AUTH_SECRET
    if (!secret) return { ok: false, error: 'Downloads are not configured on this server.' }

    const rows = await getDb()
      .select({ id: schema.models.id })
      .from(schema.models)
      .where(eq(schema.models.publicId, publicId))
      .limit(1)

    const model = rows[0]
    if (!model) return { ok: false, error: 'That model no longer exists.' }

    return { ok: true, url: modelArchiveLink(secret, model.id) }
  } catch (error) {
    if (error instanceof PolicyError) return { ok: false, error: 'Not permitted.' }
    return { ok: false, error: 'Could not prepare the download.' }
  }
}
