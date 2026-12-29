import { eq } from 'drizzle-orm'
import { ApiError, deleteModel, getModel, updateModel } from '@pb/api'
import {
  DeleteError,
  collectionsForModel,
  createStorageAdapter,
  deleteModelFiles,
  getModelDetail,
  isLiked,
  printStats,
  removeModel,
  resolveLibraryLocation,
  updateModel as saveModel,
  type ModelPatch,
} from '@pb/core'
import { schema, type Database } from '@pb/db'
import { apiRoute } from '@/lib/api/handler'
import { modelDetailView } from '@/lib/api/serialise'

async function modelResponse(db: Database, userId: string, publicId: string) {
  const detail = await getModelDetail(db, publicId)
  if (!detail) throw new ApiError('not_found')
  const [collections, liked, stats] = await Promise.all([
    collectionsForModel(db, detail.model.id),
    isLiked(db, userId, detail.model.id),
    printStats(db, detail.model.id),
  ])
  return modelDetailView(detail, { collections, liked, printCount: stats.total })
}

async function locate(db: Database, publicId: string) {
  const [found] = await db
    .select({ model: schema.models, library: schema.libraries })
    .from(schema.models)
    .innerJoin(schema.libraries, eq(schema.libraries.id, schema.models.libraryId))
    .where(eq(schema.models.publicId, publicId))
    .limit(1)
  if (!found) throw new ApiError('not_found')
  return found
}

export const GET = apiRoute(getModel, async ({ db, user, params }) =>
  modelResponse(db, user!.id, params.publicId),
)

export const PATCH = apiRoute(updateModel, async ({ db, user, params, body, audit }) => {
  const { model } = await locate(db, params.publicId)
  const license = body.license ?? {}
  const patch: ModelPatch = {
    name: body.name,
    notes: body.notes,
    // The service reads an empty name as "no creator".
    creator: body.creator === null ? '' : body.creator,
    tags: body.tags,
    links: body.links,
    remixOf: body.remixOf,
    license: license.name,
    licenseUrl: license.url,
    commercialUse: license.commercialUse,
    licenseExpiresAt: license.expiresAt,
    licenseNotes: license.notes,
    previewFileId: body.thumbnailFileId,
  }
  for (const key of Object.keys(patch) as (keyof ModelPatch)[]) {
    if (patch[key] === undefined) delete patch[key]
  }

  // Through the one service, so the row, the search index and the sidecar move together.
  const result = await saveModel(db, model.id, patch)
  if (!result.ok) throw new ApiError('validation_failed', result.error ?? 'Could not save.')

  // Which fields were sent, not their contents: notes can be long and private.
  await audit(
    'model.updated',
    { type: 'model', id: params.publicId, label: body.name ?? model.name },
    { changed: Object.keys(patch).join(', ') },
  )
  if (result.creatorCreated) {
    await audit('creator.created', {
      type: 'creator',
      id: result.creatorCreated.id,
      label: result.creatorCreated.name,
    })
  }
  return modelResponse(db, user!.id, params.publicId)
})

export const DELETE = apiRoute(deleteModel, async ({ db, user, params, query, audit }) => {
  const { model, library } = await locate(db, params.publicId)
  const target = { type: 'model', id: params.publicId, label: model.name }

  if (!query.deleteFiles) {
    // Forgets the model; the files stay, and the exclusion keeps scans from bringing it back.
    await removeModel(db, model.id, user!.id)
    await audit('model.deleted', target, { library: library.name, filesKept: true })
    return
  }

  let result
  try {
    result = await deleteModelFiles(
      db,
      createStorageAdapter(await resolveLibraryLocation(db, library)),
      model.id,
    )
  } catch (error) {
    if (error instanceof DeleteError) throw new ApiError('read_only_library', error.message)
    throw error
  }
  await audit('model.files_deleted', target, {
    library: library.name,
    filesDeleted: result.filesDeleted,
    bytesFreed: result.bytesFreed,
    failures: result.failures.length,
  })
  if (result.failures.length > 0) {
    // The model is kept when anything survived; a success here would hide files left behind.
    throw new ApiError(
      'conflict',
      `Deleted ${result.filesDeleted} file(s), but ${result.failures.length} could not be ` +
        `removed (${result.failures[0]!.reason}). The model has been kept.`,
    )
  }
})
