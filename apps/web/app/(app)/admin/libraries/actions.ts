'use server'

import { revalidatePath } from 'next/cache'
import {
  RemovalQueueError,
  RootError,
  browseDirectories,
  createLibrary as createLibraryRecord,
  isDemoProtectedLibrary,
  libraryRoots,
  managedRoot,
  slugify,
  libraryRemovalOptions,
  previewLibraryDeletion,
  previewLibraryLocation,
  requestLibraryScan,
  setLibrarySchedule,
  setLibraryWatch,
  startLibraryRemoval,
  updateLibrarySettings,
  type BrowseResult,
  type LibraryDeletionPreview,
  type LibraryPreviewInput,
  type LibraryRemovalRequest,
  type NewLibrary,
  type PreviewResult,
} from '@pb/core'
import { assertCan, assertCanTriggerScan, PolicyError } from '@pb/core'
import { DEMO_UNAVAILABLE } from '@pb/core'
import { requireUser } from '@pb/auth'
import { getDb } from '@pb/db'
import { getStartedQueue, JOB } from '@pb/jobs'
import { audit } from '@/lib/audit'

export type { PreviewResult, PreviewSample, S3Config } from '@pb/core'

type Result<T = undefined> = { ok: true; data?: T } | { ok: false; error: string }

async function assertAdmin() {
  const user = await requireUser()
  assertCan(
    { id: user.id, role: user.role ?? null, banned: user.banned ?? false },
    'library:manage',
  )
  return user
}

/** Refusal for changing one of the libraries a demo reset creates, else null. */
async function demoProtected(libraryId: string): Promise<{ ok: false; error: string } | null> {
  return (await isDemoProtectedLibrary(getDb(), libraryId))
    ? { ok: false, error: DEMO_UNAVAILABLE }
    : null
}

type BrowseResponse = { ok: true; result: BrowseResult } | { ok: false; error: string }

/**
 * Lists the folders an admin may choose from.
 *
 * The whole point of the picker: nobody should have to know what path their
 * files have inside a container. The server knows what is mounted, so it
 * offers that instead of asking.
 */
export async function browseFolders(target?: string | null): Promise<BrowseResponse> {
  try {
    await assertAdmin()
    return { ok: true, result: await browseDirectories(target) }
  } catch (error) {
    if (error instanceof RootError) return { ok: false, error: error.message }
    if (error instanceof PolicyError) return { ok: false, error: 'Not permitted.' }
    console.error('[libraries] browse failed:', error)
    return { ok: false, error: 'Could not read that folder.' }
  }
}

/** Where managed libraries are created, so the form can say so plainly. */
export async function uploadLocation(): Promise<{ root: string; browsable: string[] }> {
  try {
    await assertAdmin()
    return { root: managedRoot(), browsable: libraryRoots() }
  } catch {
    return { root: '', browsable: [] }
  }
}

/**
 * Dry run: shows what a scan WOULD find, without writing anything. See
 * previewLibraryLocation in core for why this exists.
 */
export async function previewLibrary(input: LibraryPreviewInput): Promise<PreviewResult> {
  try {
    await assertAdmin()
  } catch {
    return {
      ok: false,
      error: 'Not permitted.',
      modelCount: 0,
      containerCount: 0,
      fileCount: 0,
      samples: [],
      warnings: [],
    }
  }
  return previewLibraryLocation(getDb(), input)
}

export async function createLibrary(input: NewLibrary): Promise<Result<{ id: string }>> {
  try {
    const actor = await assertAdmin()

    const created = await createLibraryRecord(getDb(), input)
    if (!created.ok) return created
    const { id, name, backend } = created.data

    await audit(
      actor,
      'library.created',
      { type: 'library', id, label: name },
      {
        backend,
        kind: input.kind,
        grouping: input.groupingMode,
      },
    )
    revalidatePath('/admin/libraries')
    if (backend === 's3') revalidatePath('/admin/storage')
    return { ok: true, data: { id } }
  } catch (error) {
    if (error instanceof PolicyError) return { ok: false, error: 'Not permitted.' }
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Could not create the library.',
    }
  }
}

export async function triggerScan(
  libraryId: string,
  options: {
    mode?: 'fast' | 'deep'
    force?: boolean
    restoreSidecars?: boolean
  } = {},
): Promise<Result> {
  try {
    const user = await requireUser()
    assertCanTriggerScan(
      { id: user.id, role: user.role ?? null, banned: user.banned ?? false },
      options,
    )

    /*
     * getStartedQueue, not getQueue. The web process never boots the queue
     * itself (it only sends), so an unstarted singleton threw here and the
     * catch below reported it as "could not queue the scan".
     *
     * `stately` policy plus the singleton key means repeated presses collapse
     * instead of queueing a scan each time.
     */
    const queue = await getStartedQueue()
    const requested = await requestLibraryScan(
      getDb(),
      (payload, singletonKey) => queue.send(JOB.libraryScan, payload, { singletonKey }),
      libraryId,
      options,
    )
    if (!requested.ok) return requested

    // A press that collapsed into a scan already queued did not request one.
    if (requested.data.queued) {
      const { mode, force, restoreSidecars } = requested.data.payload
      await audit(
        user,
        'library.scan_requested',
        { type: 'library', id: libraryId, label: requested.data.name },
        { mode, force, restoreSidecars },
      )
    }

    revalidatePath('/admin/libraries')
    return { ok: true }
  } catch (error) {
    if (error instanceof PolicyError) return { ok: false, error: 'Not permitted.' }
    // Logged, because swallowing this is how the queue never being started
    // stayed invisible.
    console.error('[scan] could not enqueue:', error)
    return { ok: false, error: 'Could not queue the scan. Check the worker logs.' }
  }
}

/**
 * Changes how and when a library is scanned.
 *
 * The schedule is stored as cron and evaluated by a sweep in the worker, so a
 * change here takes effect at the next sweep with nothing to re-register.
 */
export async function updateLibrarySchedule(
  libraryId: string,
  input: { scanCron: string; scanEnabled: boolean },
): Promise<Result> {
  try {
    const actor = await assertAdmin()
    const refused = await demoProtected(libraryId)
    if (refused) return refused

    const updated = await setLibrarySchedule(getDb(), libraryId, input)
    if (!updated.ok) return updated
    const { name, scanCron } = updated.data

    await audit(
      actor,
      'library.updated',
      { type: 'library', id: libraryId, label: name },
      {
        schedule: scanCron ?? 'none',
        scanEnabled: input.scanEnabled,
      },
    )

    revalidatePath('/admin/libraries')
    return { ok: true }
  } catch (error) {
    if (error instanceof PolicyError) return { ok: false, error: 'Not permitted.' }
    return { ok: false, error: 'Could not save the schedule.' }
  }
}

/**
 * Turns live filesystem watching on or off for one library.
 *
 * Takes effect within a minute: the worker reconciles its active watchers
 * against the database on a sweep (apps/worker/src/watch/watcher.ts) rather
 * than this action reaching into the worker process directly — the two
 * processes share nothing but the database, on purpose.
 */
export async function updateLibraryWatch(
  libraryId: string,
  watchEnabled: boolean,
): Promise<Result> {
  try {
    const actor = await assertAdmin()
    const refused = await demoProtected(libraryId)
    if (refused) return refused

    const updated = await setLibraryWatch(getDb(), libraryId, watchEnabled)
    if (!updated.ok) return updated

    await audit(
      actor,
      'library.updated',
      { type: 'library', id: libraryId, label: updated.data.name },
      {
        watching: watchEnabled ? 'on' : 'off',
      },
    )

    revalidatePath('/admin/libraries')
    return { ok: true }
  } catch (error) {
    if (error instanceof PolicyError) return { ok: false, error: 'Not permitted.' }
    return { ok: false, error: 'Could not change watching for that library.' }
  }
}

/**
 * Changes what can safely change about a library after it exists: its name,
 * whether sidecars are written, and — for S3 — which connection reaches its
 * bucket. Where the files are is fixed; see library-settings-service.
 */
export async function updateLibrary(
  libraryId: string,
  input: { name: string; writeSidecar: boolean; s3ConnectionId?: string | null },
): Promise<Result> {
  try {
    const actor = await assertAdmin()
    const refused = await demoProtected(libraryId)
    if (refused) return refused

    const updated = await updateLibrarySettings(getDb(), libraryId, input)
    if (!updated.ok) return updated

    if (updated.data.changed.length > 0) {
      await audit(
        actor,
        'library.updated',
        { type: 'library', id: libraryId, label: updated.data.name },
        {
          changed: updated.data.changed.join(', '),
          ...(updated.data.changed.includes('name') && { previousName: updated.data.previousName }),
        },
      )
    }

    revalidatePath('/admin/libraries')
    revalidatePath('/admin/storage')
    return { ok: true }
  } catch (error) {
    if (error instanceof PolicyError) return { ok: false, error: 'Not permitted.' }
    console.error('[libraries] update failed:', error)
    return { ok: false, error: 'Could not save the library.' }
  }
}

export interface RemovalChoices {
  canDeleteFiles: boolean
  canMove: boolean
  reason: string | null
  destinations: { id: string; name: string }[]
}

/** What the remove dialog may offer for this library. */
export async function libraryRemovalChoices(libraryId: string): Promise<RemovalChoices> {
  try {
    await assertAdmin()
    return await libraryRemovalOptions(getDb(), libraryId)
  } catch {
    return { canDeleteFiles: false, canMove: false, reason: 'Not permitted.', destinations: [] }
  }
}

type PreviewResponse = { ok: true; data: LibraryDeletionPreview } | { ok: false; error: string }

/**
 * What "delete the files too" would delete, counted before anything is.
 *
 * A listing, not a read of any file's bytes, and bounded, so it is fine here
 * rather than in the worker; the deletion itself is not.
 */
export async function previewLibraryFileDeletion(libraryId: string): Promise<PreviewResponse> {
  try {
    await assertAdmin()
    return await previewLibraryDeletion(getDb(), libraryId)
  } catch (error) {
    if (error instanceof PolicyError) return { ok: false, error: 'Not permitted.' }
    console.error('[libraries] deletion preview failed:', error)
    return {
      ok: false,
      error: (error instanceof Error && error.message.trim()) || 'Could not list the files.',
    }
  }
}

/**
 * Removes a library: forgets it straight away, or queues the worker to delete
 * its files or move its models first.
 */
export async function removeLibrary(
  libraryId: string,
  request: LibraryRemovalRequest,
): Promise<Result<{ queued: boolean }>> {
  try {
    const actor = await assertAdmin()
    const refused = await demoProtected(libraryId)
    if (refused) return refused
    let removed
    try {
      removed = await startLibraryRemoval(
        getDb(),
        async (id, singletonKey) => {
          const queue = await getStartedQueue()
          await queue.send(JOB.libraryRemove, { libraryId: id }, { singletonKey })
        },
        libraryId,
        request,
      )
    } catch (error) {
      if (!(error instanceof RemovalQueueError)) throw error
      console.error('[libraries] could not queue removal:', error.cause)
      return { ok: false, error: error.message }
    }
    if (!removed.ok) return removed
    const { name, backend, queued, destinationName } = removed.data

    if (!queued) {
      await audit(
        actor,
        'library.deleted',
        { type: 'library', id: libraryId, label: name },
        {
          backend,
          files: 'kept',
        },
      )
      revalidatePath('/admin/libraries')
      revalidatePath('/admin/storage')
      return { ok: true, data: { queued: false } }
    }

    await audit(
      actor,
      'library.removal_requested',
      { type: 'library', id: libraryId, label: name },
      { backend, mode: request.mode, ...(destinationName && { destination: destinationName }) },
    )

    revalidatePath('/admin/libraries')
    return { ok: true, data: { queued: true } }
  } catch (error) {
    if (error instanceof PolicyError) return { ok: false, error: 'Not permitted.' }
    console.error('[libraries] remove failed:', error)
    return { ok: false, error: 'Could not remove the library.' }
  }
}

export { slugify }
