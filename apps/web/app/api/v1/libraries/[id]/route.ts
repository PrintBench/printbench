import { ApiError, getLibrary } from '@pb/api'
import { listLibraryOverview, listUploadTargets } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { canSeeLibraryConfig } from '@/lib/api/libraries'
import { libraryView } from '@/lib/api/serialise'

export const GET = apiRoute(getLibrary, async ({ db, user, token, params }) => {
  // A handful of libraries at most: the overview is one query per kind of figure, not per library.
  const [libraries, targets] = await Promise.all([listLibraryOverview(db), listUploadTargets(db)])
  const library = libraries.find((entry) => entry.id === params.id)
  if (!library) throw new ApiError('not_found')
  return libraryView(library, {
    acceptsUploads: targets.some((target) => target.id === library.id),
    showConfig: canSeeLibraryConfig(user!, token!),
  })
})
