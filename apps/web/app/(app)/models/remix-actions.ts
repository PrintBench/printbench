'use server'

import { ne } from 'drizzle-orm'
import { z } from 'zod'
import { assertCan, listModelChoices, type ModelChoice } from '@pb/core'
import { requireUser } from '@pb/auth'
import { getDb, schema } from '@pb/db'

/** Models that something could be a remix of. `exclude` is the model being edited. */
export async function findRemixOriginals(query: string, exclude?: string): Promise<ModelChoice[]> {
  const user = await requireUser()
  assertCan({ id: user.id, role: user.role ?? null, banned: user.banned ?? false }, 'model:view')
  const publicId = z.string().max(128).optional().parse(exclude)
  return listModelChoices(
    getDb(),
    z.string().max(2000).parse(query),
    publicId ? ne(schema.models.publicId, publicId) : undefined,
  )
}
