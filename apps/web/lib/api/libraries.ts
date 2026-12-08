import { ApiError, type RouteContract } from '@pb/api'
import {
  DEMO_UNAVAILABLE,
  listLibraryOverview,
  listUploadTargets,
  requestLibraryScan,
  type LibraryScanRequest,
} from '@pb/core'
import { can } from '@pb/core/policy'
import type { Database } from '@pb/db'
import { getStartedQueue, JOB } from '@pb/jobs'
import type { ApiContext } from './handler'
import { libraryView } from './serialise'

type Caller = NonNullable<ApiContext<RouteContract>['user']>
type Token = NonNullable<ApiContext<RouteContract>['token']>

/**
 * Where a library lives and how it is scanned is configuration, not content.
 * It is shown to an admin, and only through a token that may also change
 * libraries: a read-only token handed to a dashboard should not reveal
 * filesystem paths or bucket names, whoever made it.
 */
export function canSeeLibraryConfig(user: Caller, token: Token): boolean {
  return (
    token.scopes.includes('library:write') &&
    can({ id: user.id, role: user.role, banned: user.banned }, 'library:manage')
  )
}

/** One library as the API shows it to this caller. */
export async function libraryResponse(db: Database, user: Caller, token: Token, id: string) {
  // A handful of libraries at most: the overview is one query per kind of figure, not per library.
  const [libraries, targets] = await Promise.all([listLibraryOverview(db), listUploadTargets(db)])
  const library = libraries.find((entry) => entry.id === id)
  if (!library) throw new ApiError('not_found')
  return libraryView(library, {
    acceptsUploads: targets.some((target) => target.id === library.id),
    showConfig: canSeeLibraryConfig(user, token),
  })
}

/** The scan job, enqueued through the worker's queue as the admin page does. */
export async function enqueueScan(db: Database, libraryId: string, options: LibraryScanRequest) {
  const queue = await getStartedQueue()
  return requestLibraryScan(
    db,
    (payload, singletonKey) => queue.send(JOB.libraryScan, payload, { singletonKey }),
    libraryId,
    options,
  )
}

/** A refusal from a library service, which speaks in sentences meant for the admin. */
export function refused(error: string): never {
  if (error === DEMO_UNAVAILABLE) throw new ApiError('demo_unavailable', error)
  if (/no longer exists/i.test(error)) throw new ApiError('not_found', error)
  throw new ApiError('validation_failed', error)
}
