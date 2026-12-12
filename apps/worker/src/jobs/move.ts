import { eq, inArray } from 'drizzle-orm'
import { getDb, schema } from '@pb/db'
import {
  MoveError,
  assertMoveLibraries,
  createStorageAdapter,
  resolveLibraryLocation,
  moveModelToLibrary,
  tryWithLibraryScanLocks,
} from '@pb/core'
import type { JobPayload } from '@pb/jobs'
import { JOB, getQueue } from '@pb/jobs'

/**
 * Moves a model into another library.
 *
 * Here rather than in a server action for the same reason uploads and ZIPs
 * are: a move between two backends copies every byte through this process, and
 * a multi-gigabyte pack would occupy the process rendering pages for minutes.
 * A move between two local libraries on one volume is a handful of renames and
 * finishes before the page has finished revalidating — but the slow case is
 * the one that decides where this runs.
 *
 * Not idempotent in the way the render jobs are, and cannot be: the second run
 * of a completed move finds the files gone from the source and refuses. That
 * is the safe direction — it declines rather than moving something else — but
 * it is why the queue is `stately`, so a replay is unlikely rather than
 * routine.
 */
export async function handleModelMove(payload: JobPayload<typeof JOB.modelMove>) {
  const attempt = await attemptMove(payload)
  if (attempt === 'waiting') return
  /*
   * Every job that is done with its libraries, whether it moved or declined,
   * because an earlier move in the same batch may have left the scans to it.
   */
  await scanSettledLibraries(attempt.libraryIds, attempt.moved)
  // `moved` is read back by librariesOwedMoveScans when a later move settles.
  return attempt.moved ? { moved: true } : attempt.output
}

type MoveAttempt =
  | 'waiting'
  | {
      output: { refusal: string } | undefined
      moved: boolean
      libraryIds: (string | undefined)[]
    }

async function attemptMove(payload: JobPayload<typeof JOB.modelMove>): Promise<MoveAttempt> {
  const db = getDb()
  const settled = (output?: { refusal: string }, sourceId = payload.sourceLibraryId) => ({
    output,
    moved: false,
    libraryIds: [sourceId, payload.destinationLibraryId],
  })

  const model = await db
    .select({ id: schema.models.id, libraryId: schema.models.libraryId })
    .from(schema.models)
    .where(eq(schema.models.id, payload.modelId))
    .limit(1)

  const found = model[0]
  if (!found) {
    // Deleted between enqueue and execution. Retrying will not bring it back.
    console.warn(`[move] model ${payload.modelId} no longer exists, skipping`)
    return settled({ refusal: 'That model no longer exists.' })
  }

  if (found.libraryId === payload.destinationLibraryId) {
    /*
     * Already there. Overwhelmingly likely to be this job running twice rather
     * than a genuine mistake, and treating it as a failure would raise an
     * alarm about a move that worked.
     */
    console.log(`[move] model ${payload.modelId} is already in the destination, nothing to do`)
    return settled()
  }

  if (payload.sourceLibraryId && found.libraryId !== payload.sourceLibraryId)
    return settled({ refusal: 'The model is no longer in the original library.' })

  const attempt = await tryWithLibraryScanLocks(
    db,
    [found.libraryId, payload.destinationLibraryId],
    () => moveBetweenLibraries(payload, found.libraryId),
  )
  if (attempt.acquired) {
    // moveBetweenLibraries returns nothing once the files have moved.
    return { ...settled(attempt.value, found.libraryId), moved: !attempt.value }
  }

  const waitingSince = payload.waitingSince ?? Date.now()
  if (Date.now() - waitingSince >= 2 * 60 * 60 * 1000)
    return settled(
      { refusal: 'The libraries stayed busy for two hours. Try again once they are free.' },
      found.libraryId,
    )
  // The active job keeps its reservation until its delayed successor exists.
  await getQueue().send(
    JOB.modelMove,
    { ...payload, sourceLibraryId: found.libraryId, waitingSince },
    { singletonKey: `move:${payload.modelId}`, startAfterSeconds: 30 },
  )
  return 'waiting'
}

/*
 * Both libraries, fast mode.
 *
 * The model itself needs neither — its row and file rows are already correct,
 * which is the whole point of moving rather than re-uploading. The scans are for
 * the two libraries' own bookkeeping: the source has directory fingerprints for a
 * folder that is gone, and the destination has none for the folder that arrived,
 * so without this the next fast scan of either can skip past what changed.
 *
 * Not while another queued move still involves a library, though: the scan would
 * hold that library's lock and make the move wait 30 seconds to retry, once per
 * model in a bulk move. The last move to finish with a library scans it. A move
 * that was declined changed nothing, so it scans only what an earlier move left
 * owed; otherwise its scan would hold the lock against the user's next move.
 */
async function scanSettledLibraries(candidates: (string | undefined)[], moved: boolean) {
  const libraryIds = [...new Set(candidates.filter((id): id is string => Boolean(id)))]
  const queue = getQueue()
  const [stillNeeded, owed] = await Promise.all([
    queue.librariesWithQueuedMoves(libraryIds),
    moved ? undefined : queue.librariesOwedMoveScans(libraryIds),
  ])
  for (const libraryId of libraryIds) {
    if (stillNeeded.has(libraryId)) continue
    if (owed && !owed.has(libraryId)) continue
    await queue.send(
      JOB.libraryScan,
      { libraryId, mode: 'fast', force: false },
      { singletonKey: `scan:${libraryId}` },
    )
  }
}

async function moveBetweenLibraries(payload: JobPayload<typeof JOB.modelMove>, sourceId: string) {
  const db = getDb()
  const libraries = await db
    .select()
    .from(schema.libraries)
    .where(inArray(schema.libraries.id, [sourceId, payload.destinationLibraryId]))

  const sourceRow = libraries.find((row) => row.id === sourceId)
  const destinationRow = libraries.find((row) => row.id === payload.destinationLibraryId)

  if (!sourceRow || !destinationRow) {
    console.warn(`[move] a library involved in moving ${payload.modelId} no longer exists`)
    return { refusal: 'One of those libraries no longer exists.' }
  }

  const started = Date.now()

  let result
  try {
    assertMoveLibraries(sourceRow, destinationRow)
    const source = createStorageAdapter(await resolveLibraryLocation(db, sourceRow))
    const destination = createStorageAdapter(await resolveLibraryLocation(db, destinationRow))
    result = await moveModelToLibrary(db, source, destination, payload.modelId, {
      destinationPath: payload.destinationPath,
      indexedPath: payload.indexedPath,
    })
  } catch (error) {
    /*
     * A refusal is not a failure. Every MoveError is a considered "no" — the
     * destination is occupied, a library turned out to be read-only, a scan
     * started — and the service has already left both libraries as it found
     * them. Throwing would retry it, hit the same answer, and eventually mark
     * the job failed for a decision rather than a fault.
     */
    if (error instanceof MoveError) {
      console.warn(`[move] declined to move ${payload.modelId}: ${error.message}`)
      return { refusal: error.publicMessage }
    }
    throw error
  }

  const seconds = ((Date.now() - started) / 1000).toFixed(1)
  console.log(
    `[move] "${result.name}" from "${sourceRow.name}" to "${destinationRow.name}" ` +
      `in ${seconds}s — ${result.filesMoved} file(s), ${result.strategy}` +
      (result.sourceFolderKept ? ', source folder kept (other files in it)' : '') +
      (result.filesSkipped > 0 ? `, ${result.filesSkipped} already missing` : ''),
  )
}
