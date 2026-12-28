import { inArray } from 'drizzle-orm'
import { getDb, schema } from '@pb/db'
import {
  CombineError,
  createStorageAdapter,
  mergeModels,
  resolveLibraryLocation,
  tryWithLibraryScanLocks,
} from '@pb/core'
import type { JobPayload } from '@pb/jobs'
import { JOB, getQueue } from '@pb/jobs'

/**
 * Merges models into one.
 *
 * In the worker for the same reason a move is: between two backends it copies
 * every byte, and it needs the libraries' scan locks. A busy library sends the
 * job back to the queue instead of holding the only merge slot.
 */
export async function handleModelMerge(
  payload: JobPayload<typeof JOB.modelMerge>,
): Promise<{ refusal: string } | undefined> {
  const db = getDb()
  const models = await db
    .select({ libraryId: schema.models.libraryId })
    .from(schema.models)
    .where(inArray(schema.models.id, [payload.modelId, ...payload.sourceModelIds]))
  // A move can finish between this read and the lock, so check again once it is held.
  const libraryIds = [...new Set(models.map((model) => model.libraryId))]

  let attempt
  try {
    attempt = await tryWithLibraryScanLocks(db, libraryIds, () =>
      mergeModels(
        db,
        async (library) => {
          if (!libraryIds.includes(library.id)) {
            throw new CombineError('One of those models has just moved. Try the merge again.')
          }
          return createStorageAdapter(await resolveLibraryLocation(db, library))
        },
        payload.modelId,
        payload.sourceModelIds,
      ),
    )
  } catch (error) {
    // A refusal is a decision, not a fault: retrying would only hear it again.
    if (error instanceof CombineError) return { refusal: error.message }
    throw error
  }

  if (!attempt.acquired) {
    const waitingSince = payload.waitingSince ?? Date.now()
    if (Date.now() - waitingSince >= 2 * 60 * 60 * 1000) {
      return { refusal: 'The libraries stayed busy for two hours. Try again once they are free.' }
    }
    await getQueue().send(
      JOB.modelMerge,
      { ...payload, waitingSince },
      { singletonKey: `merge:${payload.modelId}`, startAfterSeconds: 10 },
    )
    return
  }

  const result = attempt.value
  console.log(
    `[merge] ${result.modelsMerged} model(s) into "${result.name}", ${result.filesMoved} file(s)`,
  )
  // The rows are already right; the scans refresh each library's folder bookkeeping.
  for (const libraryId of result.libraryIds) {
    await getQueue().send(
      JOB.libraryScan,
      { libraryId, mode: 'fast', force: false },
      { singletonKey: `scan:${libraryId}` },
    )
  }
}
