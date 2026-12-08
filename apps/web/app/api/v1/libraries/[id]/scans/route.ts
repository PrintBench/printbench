import { desc, eq } from 'drizzle-orm'
import { ApiError, listLibraryScans, startLibraryScan } from '@pb/api'
import { assertCanTriggerScan } from '@pb/core'
import { schema } from '@pb/db'
import { apiRoute } from '@/lib/api/handler'
import { enqueueScan, libraryResponse, refused } from '@/lib/api/libraries'
import { scanRunView } from '@/lib/api/serialise'

export const GET = apiRoute(listLibraryScans, async ({ db, params, query, user, token }) => {
  await libraryResponse(db, user!, token!, params.id)
  const runs = await db
    .select()
    .from(schema.scanRuns)
    .where(eq(schema.scanRuns.libraryId, params.id))
    .orderBy(desc(schema.scanRuns.createdAt), desc(schema.scanRuns.id))
    .limit(query.limit)
  return { data: runs.map(scanRunView) }
})

export const POST = apiRoute(startLibraryScan, async (context) => {
  const { db, params, body, user, token, audit, setLocation } = context
  const library = await libraryResponse(db, user!, token!, params.id)

  /*
   * A forced re-read or a sidecar restore rewrites metadata across the whole
   * library, which the admin page keeps for admins. Over the API the token
   * must also be one that may change libraries, not just start scans.
   */
  if ((body.force || body.restoreSidecars) && !token!.scopes.includes('library:write')) {
    throw new ApiError(
      'insufficient_scope',
      'force and restoreSidecars need a token holding library:write.',
    )
  }
  assertCanTriggerScan({ id: user!.id, role: user!.role, banned: user!.banned }, body)

  const requested = await enqueueScan(db, params.id, body)
  if (!requested.ok) {
    if (/already queued/i.test(requested.error)) throw new ApiError('conflict', requested.error)
    refused(requested.error)
  }
  // A call that joined a scan already waiting did not request one.
  if (requested.data.queued) {
    const { mode, force, restoreSidecars } = requested.data.payload
    await audit(
      'library.scan_requested',
      { type: 'library', id: params.id, label: library.name },
      { mode, force, restoreSidecars },
    )
  }
  setLocation(`/libraries/${params.id}/scans`)
  return { queued: requested.data.queued }
})
