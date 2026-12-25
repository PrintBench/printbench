'use server'

import { randomUUID } from 'node:crypto'
import { inArray } from 'drizzle-orm'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import {
  CombineError,
  PolicyError,
  assertCan,
  assertMergeAllowed,
  listMergeCandidates,
  type MergeCandidate,
} from '@pb/core'
import { requireUser } from '@pb/auth'
import { getDb, schema } from '@pb/db'
import { JOB, getStartedQueue } from '@pb/jobs'
import { audit } from '@/lib/audit'
import { MODELS_PER_PAGE } from './pagination'

const publicId = z.string().min(1).max(128)

async function requireEditor() {
  const user = await requireUser()
  assertCan({ id: user.id, role: user.role ?? null, banned: user.banned ?? false }, 'model:edit')
  return user
}

async function rowIds(publicIds: string[]): Promise<Map<string, string>> {
  const rows = await getDb()
    .select({ id: schema.models.id, publicId: schema.models.publicId })
    .from(schema.models)
    .where(inArray(schema.models.publicId, publicIds))
  return new Map(rows.map((row) => [row.publicId, row.id]))
}

/** Models that could be merged into this one, newest first until something is typed. */
export async function findMergeCandidates(
  target: string,
  query: string,
): Promise<MergeCandidate[]> {
  await requireEditor()
  const id = (await rowIds([publicId.parse(target)])).get(target)
  return id ? listMergeCandidates(getDb(), id, z.string().max(200).parse(query)) : []
}

/**
 * Queues the merge. The worker does it, because it moves files and has to wait
 * for any scan; what can be refused now is refused now.
 */
export async function mergeInto(
  target: string,
  others: string[],
): Promise<{ ok: true } | { ok: false; error: string }> {
  try {
    const user = await requireEditor()
    const parsed = z.array(publicId).min(1).max(MODELS_PER_PAGE).safeParse(others)
    if (!parsed.success || !publicId.safeParse(target).success) {
      return { ok: false, error: 'Choose the models to merge.' }
    }

    const ids = await rowIds([target, ...parsed.data])
    const targetId = ids.get(target)
    const sourceIds = parsed.data.map((other) => ids.get(other))
    if (!targetId || sourceIds.some((id) => id === undefined)) {
      return { ok: false, error: 'One of those models no longer exists.' }
    }
    const merge = await assertMergeAllowed(getDb(), targetId, sourceIds as string[])

    const queued = await (
      await getStartedQueue()
    ).send(
      JOB.modelMerge,
      {
        modelId: targetId,
        sourceModelIds: merge.sources.map((source) => source.id),
        moveId: randomUUID(),
        requestedBy: user.id,
        modelName: merge.target.name,
      },
      { singletonKey: `merge:${targetId}` },
    )
    if (!queued) return { ok: false, error: 'A merge into this model is already queued.' }

    await audit(
      user,
      'model.merged',
      { type: 'model', id: merge.target.publicId, label: merge.target.name },
      { merged: merge.sources.map((source) => source.name) },
    )
    revalidatePath('/models')
    return { ok: true }
  } catch (error) {
    if (error instanceof CombineError) return { ok: false, error: error.message }
    if (error instanceof PolicyError) return { ok: false, error: 'Not permitted.' }
    console.error('[merge]', error)
    return { ok: false, error: 'Could not start that merge.' }
  }
}
