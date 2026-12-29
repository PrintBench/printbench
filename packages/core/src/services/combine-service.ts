import { and, desc, eq, inArray, isNull, ne, or, sql } from 'drizzle-orm'
import type { Database } from '@pb/db'
import { schema } from '@pb/db'
import { COMMON_SUBFOLDERS } from '../library/grouping'
import { extensionOf, isImage } from '../library/media-types'
import { basename, dirname, isIgnoredName, joinPath, segments, stemOf } from '../library/paths'
import { quickSearch } from '../search/search-service'
import { refreshModelSearchVectors } from '../search/refresh'
import { moveFile } from '../storage/move'
import type { StorageAdapter } from '../storage/types'
import { emitEvent, modelHref } from '../webhooks/emit'
import { syncSidecar } from './model-service'
import { clearSourceFolder } from './move-service'

/**
 * Making several files one model.
 *
 * A model is a folder, and a file dropped loose at the top of a library is a
 * model by itself. So a case that arrives as two 3MFs, outer and inner, arrives
 * as two listings. There are two ways to make it one: upload the second file
 * into the first listing, or merge two listings that are already here.
 *
 * Both have to change the files on disk, not only the database. The scan works
 * out what the models are from the folders, so a grouping that existed only in
 * the database would be undone by the next one.
 *
 * Callers must hold the scan lock of every library involved. A scan running
 * half-way through would index the half-finished folder as a new model.
 */

/** A considered "no", worded for the person who asked. */
export class CombineError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CombineError'
  }
}

type Model = typeof schema.models.$inferSelect
type Library = typeof schema.libraries.$inferSelect

/** The same ceilings the editor and the sidecar format apply. */
const MAX_NOTES = 20_000
const MAX_TAGS = 200
const MAX_LINKS = 50

/** The editor allows each of these once per model, so a merged-in one needs another title. */
const SINGLE_USE_LINK_TITLES = [
  'Original model page',
  'Assembly video',
  'Printing instructions',
  'Designer page',
]

function assertCombinable(model: Model, library: Library): void {
  if (model.isPackage) {
    throw new CombineError(
      `"${model.name}" is a package. Packages keep their models separate, so it cannot be combined.`,
    )
  }
  if (model.missingAt) {
    throw new CombineError(
      `"${model.name}" was not found on disk at the last scan. Scan its library first.`,
    )
  }
  if (library.removalMode) throw new CombineError(`${library.name} is being removed.`)
  if (library.kind !== 'managed' && !library.allowWrites) {
    throw new CombineError(
      `${library.name} is read-only, so the files of "${model.name}" cannot be changed.`,
    )
  }
  if (!(library.backend === 's3' ? library.s3ConnectionId : library.path)) {
    throw new CombineError(`${library.name} has no storage configured.`)
  }
}

async function loadModels(
  db: Database,
  ids: string[],
): Promise<Map<string, { model: Model; library: Library }>> {
  const rows = await db
    .select({ model: schema.models, library: schema.libraries })
    .from(schema.models)
    .innerJoin(schema.libraries, eq(schema.libraries.id, schema.models.libraryId))
    .where(inArray(schema.models.id, ids))
  return new Map(rows.map((row) => [row.model.id, row]))
}

/** Is anything on disk here? An S3 "folder" has no entry of its own, only the keys below it. */
async function isOccupied(storage: StorageAdapter, path: string): Promise<boolean> {
  if (await storage.stat(path)) return true
  return storage.library.backend === 's3' && (await storage.list(path)).length > 0
}

/**
 * Gives a loose-file model a folder of its own, and returns the model's folder.
 *
 * The row survives, so the model keeps its id, tags, history and share link;
 * only its path changes. The file keeps its name and its row too, because
 * filenames are stored relative to the model.
 */
async function ensureFolder(
  db: Database,
  storage: StorageAdapter,
  model: Pick<Model, 'id' | 'path' | 'libraryId' | 'isFileModel'>,
): Promise<string> {
  if (!model.isFileModel) return model.path

  const folder = await freeFolder(db, storage, model)
  const inside = joinPath(folder, basename(model.path))
  await moveFile(storage, storage, model.path, inside)
  try {
    await db
      .update(schema.models)
      .set({ path: folder, isFileModel: false, updatedAt: new Date() })
      .where(eq(schema.models.id, model.id))
  } catch (error) {
    await moveFile(storage, storage, inside, model.path)
    await clearSourceFolder(storage, folder)
    throw error
  }
  return folder
}

/**
 * A folder name nothing else has a claim to.
 *
 * Not simply the file's own name: a file called "parts.3mf" would get a folder
 * the scan treats as a piece of whatever is above it, and a folder the user
 * once removed a model from is skipped by every scan.
 */
async function freeFolder(
  db: Database,
  storage: StorageAdapter,
  model: Pick<Model, 'path' | 'libraryId'>,
): Promise<string> {
  const parent = dirname(model.path)
  const stem = stemOf(model.path)
  for (let n = 1; n < 1000; n++) {
    const name = n === 1 ? stem : `${stem} (${n})`
    if (COMMON_SUBFOLDERS.has(name.toLowerCase()) || isIgnoredName(name)) continue
    const candidate = joinPath(parent, name)
    const claimed = await db.execute(sql`
      SELECT 1 FROM models
      WHERE library_id = ${model.libraryId} AND lower(path) = lower(${candidate})
      UNION ALL
      SELECT 1 FROM model_exclusions
      WHERE library_id = ${model.libraryId} AND lower(path) = lower(${candidate})
      LIMIT 1`)
    if (claimed.rows.length > 0 || (await isOccupied(storage, candidate))) continue
    return candidate
  }
  throw new CombineError(`There is no free folder name for "${stem}".`)
}

/**
 * Where a file joining a model goes inside its folder.
 *
 * Only subfolders the scan always counts as part of a model ("stl", "images")
 * are kept. Any other folder would be read as a separate model at the next
 * scan, which is the very thing being undone. A name already taken gets where
 * it came from in front of it, and nothing is ever overwritten.
 */
async function freeFilename(
  storage: StorageAdapter,
  folder: string,
  taken: Set<string>,
  wanted: string,
  origin?: string,
): Promise<string> {
  const keep = segments(dirname(wanted)).filter((name) => COMMON_SUBFOLDERS.has(name.toLowerCase()))
  const name = basename(wanted)
  const extension = extensionOf(name)
  const label = origin
    ?.replace(/[\\/:*?"<>|\p{Cc}]+/gu, ' ')
    .replace(/^[\s.~]+/, '')
    .slice(0, 60)
    .trim()

  const candidates = [name]
  if (label) candidates.push(`${label} - ${name}`)
  for (let n = 2; n < 1000; n++) {
    candidates.push(`${stemOf(name)} (${n})${extension ? `.${extension}` : ''}`)
  }

  for (const candidate of candidates) {
    const filename = joinPath(...keep, candidate)
    // Lowercase, because many of these folders live on a disk that ignores case.
    if (taken.has(filename.toLowerCase())) continue
    if (await storage.stat(joinPath(folder, filename))) continue
    taken.add(filename.toLowerCase())
    return filename
  }
  throw new CombineError(`There is no free name for "${name}" in that model.`)
}

async function takenFilenames(db: Database, modelId: string): Promise<Set<string>> {
  const rows = await db
    .select({ filename: schema.modelFiles.filename })
    .from(schema.modelFiles)
    .where(eq(schema.modelFiles.modelId, modelId))
  return new Set(rows.map((row) => row.filename.toLowerCase()))
}

/**
 * Adds one uploaded file to an existing model.
 *
 * `store` puts the bytes at the path it is given; how is the caller's business.
 * The scan that follows indexes the file, as it does for any other upload.
 */
export async function addFileToModel(
  db: Database,
  storage: StorageAdapter,
  modelId: string,
  relativePath: string,
  store: (path: string) => Promise<void>,
): Promise<{ path: string }> {
  const found = (await loadModels(db, [modelId])).get(modelId)
  if (!found) throw new CombineError('That model no longer exists.')
  const { model, library } = found
  assertCombinable(model, library)
  if (extensionOf(relativePath) === 'zip') {
    throw new CombineError('Unpack the ZIP first, then add the files inside it.')
  }

  const folder = await ensureFolder(db, storage, model)
  const filename = await freeFilename(
    storage,
    folder,
    await takenFilenames(db, modelId),
    relativePath,
  )
  const path = joinPath(folder, filename)
  await store(path)

  /*
   * The listing stays what it was: a bigger part must not take over its cover,
   * nor a second 3MF its title. A picture is the exception. Added to a model
   * that only has a rendered cover, it is there to become the cover.
   */
  const [cover] = model.previewFileId
    ? await db
        .select({ category: schema.modelFiles.category })
        .from(schema.modelFiles)
        .where(eq(schema.modelFiles.id, model.previewFileId))
    : []
  await db
    .update(schema.models)
    .set({
      previewPinned: cover !== undefined && (!isImage(filename) || cover.category === 'image'),
      embeddedMetadataState: 'done',
      updatedAt: new Date(),
    })
    .where(eq(schema.models.id, modelId))
  await syncSidecar(db, modelId)
  return { path }
}

export interface MergeResult {
  name: string
  modelsMerged: number
  filesMoved: number
  /** Every library whose files changed, for the scans that follow. */
  libraryIds: string[]
}

/** Checks a merge without touching anything, so a refusal can be shown at once. */
export async function assertMergeAllowed(
  db: Database,
  targetId: string,
  sourceIds: string[],
): Promise<{ target: Model; sources: Model[]; libraries: Map<string, Library> }> {
  const wanted = [...new Set(sourceIds)].filter((id) => id !== targetId)
  if (wanted.length === 0) throw new CombineError('Choose at least one other model to merge.')

  const found = await loadModels(db, [targetId, ...wanted])
  const target = found.get(targetId)
  if (!target || wanted.some((id) => !found.has(id))) {
    throw new CombineError('One of those models no longer exists.')
  }
  for (const { model, library } of found.values()) assertCombinable(model, library)

  const sources = wanted.map((id) => found.get(id)!.model)
  // Cutting any of these down would lose something without saying so.
  if ((mergedNotes(target.model, sources)?.length ?? 0) > MAX_NOTES) {
    throw new CombineError('Their descriptions are too long to combine. Shorten one first.')
  }
  const counts = await db.execute<{ tags: number; links: number }>(sql`
    SELECT
      (SELECT count(DISTINCT tag_id)::int FROM model_tags
       WHERE model_id IN ${[targetId, ...wanted]}) AS tags,
      (SELECT count(DISTINCT url)::int FROM model_links
       WHERE model_id IN ${[targetId, ...wanted]}) AS links`)
  if (counts.rows[0]!.tags > MAX_TAGS || counts.rows[0]!.links > MAX_LINKS) {
    throw new CombineError(
      `A model can have at most ${MAX_TAGS} tags and ${MAX_LINKS} links. Remove some first.`,
    )
  }

  return {
    target: target.model,
    sources,
    libraries: new Map([...found.values()].map(({ library }) => [library.id, library])),
  }
}

/** The main description first, then each of the others under its own model's name. */
function mergedNotes(target: Model, sources: Model[]): string | null {
  const extra = sources
    .filter((source) => source.notes?.trim() && source.notes.trim() !== target.notes?.trim())
    .map((source) => `${source.name}\n${source.notes!.trim()}`)
  if (extra.length === 0) return target.notes
  return [target.notes?.trim(), ...extra].filter(Boolean).join('\n\n')
}

/**
 * Folds models into one.
 *
 * The target keeps its name, creator, licence, cover and links to it. What
 * people added to the others (tags, collections, notes, photos, prints, queue
 * entries) moves across, and then their rows go.
 *
 * Files first, then one transaction for the rows. If either fails the files go
 * back, so the listings are never left sharing files between them.
 */
export async function mergeModels(
  db: Database,
  openStorage: (library: Library) => Promise<StorageAdapter>,
  targetId: string,
  sourceIds: string[],
): Promise<MergeResult> {
  const { target, sources, libraries } = await assertMergeAllowed(db, targetId, sourceIds)
  const adapters = new Map<string, StorageAdapter>()
  for (const library of libraries.values()) adapters.set(library.id, await openStorage(library))
  const destination = adapters.get(target.libraryId)!

  const files = await db
    .select({
      id: schema.modelFiles.id,
      modelId: schema.modelFiles.modelId,
      filename: schema.modelFiles.filename,
    })
    .from(schema.modelFiles)
    .where(
      and(
        inArray(
          schema.modelFiles.modelId,
          sources.map((source) => source.id),
        ),
        // Rows a scan marked missing have no file to move, and go with their model.
        isNull(schema.modelFiles.missingAt),
      ),
    )
    .orderBy(schema.modelFiles.filename)

  const folder = await ensureFolder(db, destination, target)
  const taken = await takenFilenames(db, targetId)
  const moved: { id: string; filename: string; storage: StorageAdapter; from: string }[] = []

  try {
    for (const source of sources) {
      const storage = adapters.get(source.libraryId)!
      for (const file of files.filter((row) => row.modelId === source.id)) {
        const from = source.isFileModel ? source.path : joinPath(source.path, file.filename)
        const filename = await freeFilename(destination, folder, taken, file.filename, source.name)
        await moveFile(storage, destination, from, joinPath(folder, filename))
        moved.push({ id: file.id, filename, storage, from })
      }
    }
    await db.transaction(async (tx) => {
      await mergeRows(tx as unknown as Database, target, sources, moved)
    })
  } catch (error) {
    const stranded = await putBack(destination, folder, moved)
    console.error(`[merge] could not merge into "${target.name}"`, error)
    throw new CombineError(
      stranded.length > 0
        ? `The merge failed, and ${stranded.length} file(s) could not be put back. ` +
            `They are in ${folder}.`
        : 'The merge failed. Every file was put back.',
    )
  }

  for (const source of sources) {
    // Its sidecar has to go: a folder holding one still reads as a model.
    if (!source.isFileModel) {
      await clearSourceFolder(adapters.get(source.libraryId)!, source.path)
    }
    await emitEvent(db, 'model.deleted', {
      id: source.id,
      publicId: source.publicId,
      name: source.name,
      libraryId: source.libraryId,
    })
  }
  await refreshModelSearchVectors(db, [targetId])
  await syncSidecar(db, targetId)
  await emitEvent(db, 'model.updated', {
    id: targetId,
    publicId: target.publicId,
    href: modelHref(target.publicId),
    name: target.name,
    libraryId: target.libraryId,
  })

  return {
    name: target.name,
    modelsMerged: sources.length,
    filesMoved: moved.length,
    libraryIds: [...libraries.keys()],
  }
}

async function mergeRows(
  tx: Database,
  target: Model,
  sources: Model[],
  moved: { id: string; filename: string }[],
): Promise<void> {
  const from = sources.map((source) => source.id)

  for (const file of moved) {
    await tx
      .update(schema.modelFiles)
      .set({ modelId: target.id, filename: file.filename, updatedAt: new Date() })
      .where(eq(schema.modelFiles.id, file.id))
  }

  // The target keeps its own thumbnail, and a model can only have one.
  await tx
    .update(schema.modelPhotos)
    .set({ isCover: false })
    .where(inArray(schema.modelPhotos.modelId, from))

  // One row per thing that happened, so these simply change owner.
  for (const table of [
    schema.printRuns,
    schema.printRequests,
    schema.modelPhotos,
    schema.modelNotes,
    schema.modelImports,
  ]) {
    await tx.update(table).set({ modelId: target.id }).where(inArray(table.modelId, from))
  }
  await tx
    .update(schema.collections)
    .set({ previewModelId: target.id })
    .where(inArray(schema.collections.previewModelId, from))

  // Memberships, where the target may already have the same one.
  await tx.execute(sql`
    INSERT INTO model_tags (model_id, tag_id)
    SELECT DISTINCT ${target.id}::uuid, tag_id FROM model_tags WHERE model_id IN ${from}
    ON CONFLICT DO NOTHING`)
  await tx.execute(sql`
    INSERT INTO collection_models (collection_id, model_id, position)
    SELECT collection_id, ${target.id}::uuid, min(position)
    FROM collection_models WHERE model_id IN ${from} GROUP BY collection_id
    ON CONFLICT DO NOTHING`)
  await tx.execute(sql`
    INSERT INTO list_items (list_id, model_id, position, note, created_at)
    SELECT list_id, ${target.id}::uuid, min(position), string_agg(note, E'\n'), min(created_at)
    FROM list_items WHERE model_id IN ${from} GROUP BY list_id
    ON CONFLICT DO NOTHING`)
  await tx.execute(sql`
    INSERT INTO model_links (model_id, url, title, host, position)
    SELECT ${target.id}::uuid, link.url,
           CASE WHEN link.title IN ${SINGLE_USE_LINK_TITLES}
             THEN left(link.title || ' (' || source.name || ')', 300) ELSE link.title END,
           link.host,
           (SELECT coalesce(max(position), -1) + 1 FROM model_links WHERE model_id = ${target.id})
             + link.position
    FROM model_links link JOIN models source ON source.id = link.model_id
    WHERE link.model_id IN ${from}
    ORDER BY source.name, link.position
    ON CONFLICT DO NOTHING`)

  await tx
    .update(schema.models)
    .set({
      notes: mergedNotes(target, sources),
      previewPinned: target.previewFileId !== null,
      // Otherwise a 3MF that has just arrived could still rename the listing.
      embeddedMetadataState: 'done',
      fileCount: sql`(SELECT count(*) FROM model_files f
        WHERE f.model_id = ${target.id} AND f.missing_at IS NULL)`,
      totalSize: sql`(SELECT coalesce(sum(f.size), 0) FROM model_files f
        WHERE f.model_id = ${target.id} AND f.missing_at IS NULL)`,
      updatedAt: new Date(),
    })
    .where(eq(schema.models.id, target.id))

  await tx.delete(schema.models).where(inArray(schema.models.id, from))
}

/** Returns the files that could not go back. Never throws: an error is already on its way up. */
async function putBack(
  destination: StorageAdapter,
  folder: string,
  moved: { filename: string; storage: StorageAdapter; from: string }[],
): Promise<string[]> {
  const stranded: string[] = []
  for (const file of [...moved].reverse()) {
    try {
      await moveFile(destination, file.storage, joinPath(folder, file.filename), file.from)
    } catch {
      stranded.push(file.filename)
    }
  }
  return stranded
}

export interface MergeCandidate {
  publicId: string
  name: string
  libraryName: string
  path: string
}

/** Models that could be merged into this one: a search, or the newest when nothing is typed. */
export async function listMergeCandidates(
  db: Database,
  targetId: string,
  query: string,
): Promise<MergeCandidate[]> {
  const typed = query.trim() !== ''
  const hits = typed
    ? (await quickSearch(db, query, 40)).filter((hit) => hit.kind === 'model').map((hit) => hit.id)
    : []
  if (typed && hits.length === 0) return []

  const rows = await db
    .select({
      id: schema.models.id,
      publicId: schema.models.publicId,
      name: schema.models.name,
      libraryName: schema.libraries.name,
      path: schema.models.path,
    })
    .from(schema.models)
    .innerJoin(schema.libraries, eq(schema.libraries.id, schema.models.libraryId))
    .where(
      and(
        ne(schema.models.id, targetId),
        eq(schema.models.isPackage, false),
        isNull(schema.models.missingAt),
        isNull(schema.libraries.removalMode),
        or(eq(schema.libraries.kind, 'managed'), eq(schema.libraries.allowWrites, true)),
        typed ? inArray(schema.models.id, hits) : undefined,
      ),
    )
    .orderBy(desc(schema.models.createdAt), schema.models.name)
    .limit(typed ? 40 : 8)

  // The search's own ranking, which the IN above does not keep.
  if (typed) rows.sort((a, b) => hits.indexOf(a.id) - hits.indexOf(b.id))
  return rows
    .slice(0, 8)
    .map(({ publicId, name, libraryName, path }) => ({ publicId, name, libraryName, path }))
}
