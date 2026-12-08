import { createLibrary, listLibraries, namePage } from '@pb/api'
import { createLibrary as addLibrary, listLibraryOverview, listUploadTargets } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { canSeeLibraryConfig, enqueueScan, libraryResponse, refused } from '@/lib/api/libraries'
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

export const POST = apiRoute(createLibrary, async (context) => {
  const { db, body, user, token, audit, setLocation } = context
  const created = await addLibrary(db, {
    name: body.name,
    kind: body.kind,
    // A managed library derives its own folder, as the admin form does.
    path: body.kind === 'in_place' && !body.s3 ? body.path : undefined,
    s3: body.s3,
    groupingMode: body.groupingMode,
    groupingDepth: body.groupingMode === 'flat' ? body.groupingDepth : undefined,
    writeSidecar: body.writeSidecar,
  })
  if (!created.ok) refused(created.error)
  const { id, name, backend } = created.data

  await audit(
    'library.created',
    { type: 'library', id, label: name },
    { backend, kind: body.kind, grouping: body.groupingMode },
  )
  const scan = await enqueueScan(db, id, { mode: 'fast' })
  if (scan.ok && scan.data.queued) {
    await audit('library.scan_requested', { type: 'library', id, label: name }, { mode: 'fast' })
  }
  setLocation(`/libraries/${id}`)
  return libraryResponse(db, user!, token!, id)
})
