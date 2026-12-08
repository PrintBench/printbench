import { ApiError, deleteLibrary, getLibrary, updateLibrary } from '@pb/api'
import {
  DEMO_UNAVAILABLE,
  RemovalQueueError,
  isDemoProtectedLibrary,
  setLibrarySchedule,
  setLibraryWatch,
  startLibraryRemoval,
  updateLibrarySettings,
} from '@pb/core'
import type { Database } from '@pb/db'
import { getStartedQueue, JOB } from '@pb/jobs'
import { apiRoute } from '@/lib/api/handler'
import { libraryResponse, refused } from '@/lib/api/libraries'

export const GET = apiRoute(getLibrary, async ({ db, user, token, params }) =>
  libraryResponse(db, user!, token!, params.id),
)

/** The demo's own libraries cannot be changed, so a visitor cannot break the demo for the next. */
async function assertNotDemoLibrary(db: Database, id: string) {
  if (await isDemoProtectedLibrary(db, id)) throw new ApiError('demo_unavailable', DEMO_UNAVAILABLE)
}

export const PATCH = apiRoute(updateLibrary, async ({ db, params, body, user, token, audit }) => {
  const current = await libraryResponse(db, user!, token!, params.id)
  await assertNotDemoLibrary(db, params.id)
  const config = current.config!
  const target = (label: string) => ({ type: 'library', id: params.id, label })

  // Each part goes through the service the admin page uses, so the same checks apply.
  if (body.name !== undefined || body.writeSidecar !== undefined || body.s3ConnectionId) {
    const updated = await updateLibrarySettings(db, params.id, {
      name: body.name ?? current.name,
      writeSidecar: body.writeSidecar ?? config.writeSidecar,
      s3ConnectionId: body.s3ConnectionId,
    })
    if (!updated.ok) refused(updated.error)
    if (updated.data.changed.length > 0) {
      await audit('library.updated', target(updated.data.name), {
        changed: updated.data.changed.join(', '),
        ...(updated.data.changed.includes('name') && { previousName: updated.data.previousName }),
      })
    }
  }
  if (body.scanCron !== undefined || body.scanEnabled !== undefined) {
    const scanEnabled = body.scanEnabled ?? config.scanEnabled
    const updated = await setLibrarySchedule(db, params.id, {
      scanCron: (body.scanCron === undefined ? config.scanCron : body.scanCron) ?? '',
      scanEnabled,
    })
    if (!updated.ok) refused(updated.error)
    await audit('library.updated', target(updated.data.name), {
      schedule: updated.data.scanCron ?? 'none',
      scanEnabled,
    })
  }
  if (body.watchEnabled !== undefined && body.watchEnabled !== config.watchEnabled) {
    const updated = await setLibraryWatch(db, params.id, body.watchEnabled)
    if (!updated.ok) refused(updated.error)
    await audit('library.updated', target(updated.data.name), {
      watching: body.watchEnabled ? 'on' : 'off',
    })
  }
  return libraryResponse(db, user!, token!, params.id)
})

export const DELETE = apiRoute(
  deleteLibrary,
  async ({ db, params, body, user, token, audit, setLocation }) => {
    const library = await libraryResponse(db, user!, token!, params.id)
    if (body.confirmName !== library.name) {
      throw new ApiError('validation_failed', 'confirmName does not match the library name.', {
        errors: [{ path: 'body.confirmName', message: 'Must be the library name exactly.' }],
      })
    }
    await assertNotDemoLibrary(db, params.id)
    if (library.removing) throw new ApiError('conflict', 'This library is already being removed.')

    let removed
    try {
      removed = await startLibraryRemoval(
        db,
        async (id, singletonKey) => {
          const queue = await getStartedQueue()
          await queue.send(JOB.libraryRemove, { libraryId: id }, { singletonKey })
        },
        params.id,
        body.mode === 'move'
          ? { mode: 'move', destinationLibraryId: body.destinationLibraryId }
          : { mode: body.mode },
      )
    } catch (error) {
      if (error instanceof RemovalQueueError) throw new ApiError('unavailable', error.message)
      throw error
    }
    if (!removed.ok) refused(removed.error)
    const { name, backend, queued, destinationName } = removed.data
    const target = { type: 'library', id: params.id, label: name }

    if (!queued) {
      await audit('library.deleted', target, { backend, files: 'kept' })
      return { queued: false }
    }
    await audit('library.removal_requested', target, {
      backend,
      mode: body.mode,
      ...(destinationName && { destination: destinationName }),
    })
    setLocation(`/libraries/${params.id}`)
    return { queued: true }
  },
)
