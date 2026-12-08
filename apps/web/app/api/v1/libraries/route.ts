import { listLibraries, namePage } from '@pb/api'
import { listLibraryOverview, listUploadTargets } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { canSeeLibraryConfig } from '@/lib/api/libraries'
import { libraryView } from '@/lib/api/serialise'

export const GET = apiRoute(listLibraries, async ({ db, user, token, query }) => {
  const [libraries, targets] = await Promise.all([listLibraryOverview(db), listUploadTargets(db)])
  const uploadable = new Set(targets.map((target) => target.id))
  const showConfig = canSeeLibraryConfig(user!, token!)
  const views = libraries
    .map((library) =>
      libraryView(library, { acceptsUploads: uploadable.has(library.id), showConfig }),
    )
    .filter(
      (view) => query.acceptsUploads === undefined || view.acceptsUploads === query.acceptsUploads,
    )
  return namePage(views, query)
})
