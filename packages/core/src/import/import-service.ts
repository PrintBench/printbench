import { and, asc, eq, isNull, or, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import type { Readable } from 'node:stream'
import type { Database } from '@pb/db'
import { emitEvent, modelHref } from '../webhooks/emit'
import { schema } from '@pb/db'
import { assertCan } from '../policy/policy'
import { decryptSecret, encryptSecret } from '../security/secret-box'
import { createStorageAdapter } from '../storage/factory'
import { resolveLibraryLocation } from '../services/s3-connection-service'
import { scanLibraryUnderLock } from '../scan/scan-service'
import { withLibraryScanLock } from '../scan/library-scan-lock'
import {
  applyUploadMetadata,
  uploadMetadataSchema,
  type UploadMetadata,
} from '../services/upload-metadata'
import { updateModel, syncSidecar } from '../services/model-service'
import type { StorageAdapter } from '../storage/types'
import {
  ImportProviderError,
  normalizeMakerWorldCookie,
  parseMakerWorldUrl,
  type MakerWorldModel,
} from './makerworld'
import { normalizeThingiverseToken } from './thingiverse'
import {
  sourceFilename,
  type ExternalSourceModel,
  type SourceFileFormat,
} from './source-provider-types'
import { parseModelSourceUrl, type ModelSourceProvider } from './source-router'

/** Only deliberately safe, user-facing messages cross the server-action boundary. */
export class MakerWorldImportError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MakerWorldImportError'
  }
}

const validId = (value: string) =>
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)

async function authorize(db: Database, userId: string): Promise<void> {
  const [user] = await db.select().from(schema.user).where(eq(schema.user.id, userId)).limit(1)
  assertCan(user ?? null, 'file:upload')
}

export async function getMakerWorldCookieStatus(db: Database, userId: string): Promise<boolean> {
  await authorize(db, userId)
  const [row] = await db
    .select()
    .from(schema.providerCredentials)
    .where(eq(schema.providerCredentials.userId, userId))
    .limit(1)
  return Boolean(decryptSecret(row?.makerWorldCookieEncrypted))
}

export async function saveMakerWorldCookie(
  db: Database,
  userId: string,
  cookie: string,
): Promise<void> {
  await authorize(db, userId)
  if (!cookie.trim()) {
    await db
      .update(schema.providerCredentials)
      .set({ makerWorldCookieEncrypted: null })
      .where(eq(schema.providerCredentials.userId, userId))
    await removeEmptyCredentials(db, userId)
    return
  }
  let token: string
  try {
    token = normalizeMakerWorldCookie(cookie)
  } catch {
    throw new MakerWorldImportError('Paste the MakerWorld token cookie or its value.')
  }
  const encrypted = encryptSecret(token)
  await db
    .insert(schema.providerCredentials)
    .values({ userId, makerWorldCookieEncrypted: encrypted })
    .onConflictDoUpdate({
      target: schema.providerCredentials.userId,
      set: { makerWorldCookieEncrypted: encrypted, updatedAt: new Date() },
    })
}

async function removeEmptyCredentials(db: Database, userId: string) {
  await db
    .delete(schema.providerCredentials)
    .where(
      and(
        eq(schema.providerCredentials.userId, userId),
        isNull(schema.providerCredentials.makerWorldCookieEncrypted),
        isNull(schema.providerCredentials.thingiverseTokenEncrypted),
      ),
    )
}

export async function getThingiverseTokenStatus(db: Database, userId: string): Promise<boolean> {
  await authorize(db, userId)
  const [row] = await db
    .select()
    .from(schema.providerCredentials)
    .where(eq(schema.providerCredentials.userId, userId))
    .limit(1)
  return Boolean(decryptSecret(row?.thingiverseTokenEncrypted))
}

export async function saveThingiverseToken(
  db: Database,
  userId: string,
  input: string,
): Promise<void> {
  await authorize(db, userId)
  if (!input.trim()) {
    await db
      .update(schema.providerCredentials)
      .set({ thingiverseTokenEncrypted: null })
      .where(eq(schema.providerCredentials.userId, userId))
    await removeEmptyCredentials(db, userId)
    return
  }
  let token: string
  try {
    token = normalizeThingiverseToken(input)
  } catch {
    throw new MakerWorldImportError('Enter your Thingiverse API token.')
  }
  const encrypted = encryptSecret(token)
  await db
    .insert(schema.providerCredentials)
    .values({ userId, thingiverseTokenEncrypted: encrypted })
    .onConflictDoUpdate({
      target: schema.providerCredentials.userId,
      set: { thingiverseTokenEncrypted: encrypted, updatedAt: new Date() },
    })
}

function importTargetHasStorage(
  library: Pick<typeof schema.libraries.$inferSelect, 'backend' | 'path' | 's3ConnectionId'>,
): boolean {
  return Boolean(library.backend === 'local' ? library.path : library.s3ConnectionId)
}

export async function listModelSourceImportTargets(db: Database) {
  const { libraries } = schema
  const rows = await db
    .select({
      id: libraries.id,
      name: libraries.name,
      backend: libraries.backend,
      path: libraries.path,
      s3ConnectionId: libraries.s3ConnectionId,
    })
    .from(libraries)
    .where(
      and(
        eq(libraries.scanEnabled, true),
        or(eq(libraries.kind, 'managed'), eq(libraries.allowWrites, true)),
        isNull(libraries.removalMode),
      ),
    )
    .orderBy(asc(libraries.name), asc(libraries.id))
  return rows.filter(importTargetHasStorage).map(({ id, name, backend }) => ({ id, name, backend }))
}

export async function createMakerWorldImport(
  db: Database,
  input: { userId: string; libraryId: string; url: string },
): Promise<{ id: string }> {
  // Preserve the original API's provider constraint for existing callers.
  await authorize(db, input.userId)
  try {
    parseMakerWorldUrl(input.url)
  } catch {
    throw new MakerWorldImportError('Enter an https://makerworld.com model-page URL.')
  }
  return createModelSourceImport(db, input)
}

export async function createModelSourceImport(
  db: Database,
  input: {
    metadata?: UploadMetadata
    userId: string
    libraryId: string
    url: string
  },
): Promise<{ id: string }> {
  await authorize(db, input.userId)
  if (!validId(input.libraryId)) throw new MakerWorldImportError('Choose a writable library.')
  let parsed: ReturnType<typeof parseModelSourceUrl>
  try {
    parsed = parseModelSourceUrl(input.url)
  } catch {
    throw new MakerWorldImportError(
      'Enter a MakerWorld, Printables, or Thingiverse model-page URL.',
    )
  }
  const [library] = await db
    .select()
    .from(schema.libraries)
    .where(eq(schema.libraries.id, input.libraryId))
    .limit(1)
  if (!library || (library.kind !== 'managed' && !library.allowWrites)) {
    throw new MakerWorldImportError('That library is read-only or no longer exists.')
  }
  if (!library.scanEnabled || !importTargetHasStorage(library)) {
    throw new MakerWorldImportError('That library needs working storage and scanning enabled.')
  }
  if (parsed.provider === 'makerworld' && !(await getMakerWorldCookieStatus(db, input.userId))) {
    throw new MakerWorldImportError('Save your MakerWorld cookie before importing.')
  }
  if (parsed.provider === 'thingiverse' && !(await getThingiverseTokenStatus(db, input.userId))) {
    throw new MakerWorldImportError(
      'Save your Thingiverse API token in Account settings before importing.',
    )
  }
  const uploadMetadata = input.metadata ? uploadMetadataSchema.parse(input.metadata) : null
  const sourceUrl = parsed.sourceUrl
  const [created] = await db
    .insert(schema.modelImports)
    .values({
      userId: input.userId,
      libraryId: input.libraryId,
      sourceUrl,
      uploadMetadata,
    })
    .onConflictDoNothing()
    .returning({ id: schema.modelImports.id })
  if (created) return created
  const [existing] = await db
    .select()
    .from(schema.modelImports)
    .where(
      and(
        eq(schema.modelImports.libraryId, input.libraryId),
        eq(schema.modelImports.sourceUrl, sourceUrl),
      ),
    )
    .limit(1)
  if (!existing || existing.userId !== input.userId) {
    throw new MakerWorldImportError('This link is already being imported into that library.')
  }
  if (existing.state === 'failed' || (existing.state === 'complete' && !existing.modelId)) {
    await db
      .update(schema.modelImports)
      .set({ state: 'queued', uploadMetadata, error: null, updatedAt: new Date() })
      .where(eq(schema.modelImports.id, existing.id))
  } else if (uploadMetadata) {
    throw new MakerWorldImportError(
      'This link was already submitted. Edit metadata on the model after it finishes importing.',
    )
  }
  return { id: existing.id }
}

export async function getMakerWorldImportStatus(db: Database, userId: string, id: string) {
  await authorize(db, userId)
  if (!validId(id)) return null
  const [row] = await db
    .select({
      state: schema.modelImports.state,
      error: schema.modelImports.error,
      publicId: schema.models.publicId,
    })
    .from(schema.modelImports)
    .leftJoin(schema.models, eq(schema.models.id, schema.modelImports.modelId))
    .where(and(eq(schema.modelImports.id, id), eq(schema.modelImports.userId, userId)))
    .limit(1)
  return row ?? null
}

export async function markMakerWorldImportQueueFailed(
  db: Database,
  userId: string,
  id: string,
): Promise<void> {
  await db
    .update(schema.modelImports)
    .set({
      state: 'failed',
      error: 'Could not queue the import. Try again.',
      updatedAt: new Date(),
    })
    .where(
      and(
        eq(schema.modelImports.id, id),
        eq(schema.modelImports.userId, userId),
        eq(schema.modelImports.state, 'queued'),
      ),
    )
}

export interface MakerWorldImportDependencies {
  fetchModel: (url: string, token: string) => Promise<MakerWorldModel | ExternalSourceModel>
  /** Worker owns temporary download files and format validation. */
  download: (
    url: string,
    kind: SourceFileFormat | 'image',
    context?: { provider: ModelSourceProvider; token: string },
  ) => Promise<Readable>
  onDerivedWork?: (fileIds: string[]) => Promise<void>
}

/** Heavy work belongs in the worker; queue data contains only the request id. */
export async function processMakerWorldImport(
  db: Database,
  id: string,
  deps: MakerWorldImportDependencies,
): Promise<void> {
  // Hold only an advisory lock in this transaction: progress remains visible
  // through the ordinary connection and duplicate workers cannot race retries.
  await db.transaction(async (lock) => {
    const result = await lock.execute(
      sql`select pg_try_advisory_xact_lock(hashtextextended(${id}, 0)) as acquired`,
    )
    if (result.rows[0]?.acquired) await runMakerWorldImport(db, id, deps)
  })
}

async function runMakerWorldImport(
  db: Database,
  id: string,
  deps: MakerWorldImportDependencies,
): Promise<void> {
  const [job] = await db
    .select()
    .from(schema.modelImports)
    .where(eq(schema.modelImports.id, id))
    .limit(1)
  if (!job || job.state === 'complete' || job.state === 'failed') return
  let importStorage: StorageAdapter | undefined
  const temporaryPaths: string[] = []
  await db
    .update(schema.modelImports)
    .set({ state: 'importing', error: null, updatedAt: new Date() })
    .where(eq(schema.modelImports.id, id))
  try {
    // A role change or disconnected credential takes effect even on queued jobs.
    await authorize(db, job.userId)
    const [library] = await db
      .select()
      .from(schema.libraries)
      .where(eq(schema.libraries.id, job.libraryId))
      .limit(1)
    if (!library || (library.kind !== 'managed' && !library.allowWrites) || !library.scanEnabled) {
      throw new MakerWorldImportError(
        'The destination library is no longer writable or scanning is disabled.',
      )
    }
    const [credential] = await db
      .select()
      .from(schema.providerCredentials)
      .where(eq(schema.providerCredentials.userId, job.userId))
      .limit(1)
    const parsed = parseModelSourceUrl(job.sourceUrl)
    const token =
      parsed.provider === 'makerworld'
        ? decryptSecret(credential?.makerWorldCookieEncrypted)
        : parsed.provider === 'thingiverse'
          ? decryptSecret(credential?.thingiverseTokenEncrypted)
          : ''
    if (!token && parsed.provider !== 'printables')
      throw new MakerWorldImportError(
        `Your ${parsed.provider === 'makerworld' ? 'MakerWorld cookie' : 'Thingiverse API token'} is unavailable. Save it again.`,
      )
    const model = await deps.fetchModel(job.sourceUrl, token ?? '')
    const identity = parseModelSourceUrl(model.sourceUrl)
    if (
      identity.provider !== parsed.provider ||
      identity.externalId !== parsed.externalId ||
      model.externalId !== parsed.externalId
    )
      throw new MakerWorldImportError('The source returned a different model. Try again.')
    if (!model.files.length || model.files.length > 20) {
      throw new MakerWorldImportError(
        'This model has no supported printable files, or too many files to import.',
      )
    }
    const storage = createStorageAdapter(await resolveLibraryLocation(db, library))
    importStorage = storage
    // The request's UUID reserves its own folder. A retry never overwrites an
    // existing library model or treats someone else's folder as staging space.
    const folder = `${parsed.provider}-${parsed.externalId}-${job.id}`
    const download = (url: string, kind: SourceFileFormat | 'image') =>
      deps.download(url, kind, { provider: parsed.provider, token: token ?? '' })
    const staged: { from: string; to: string }[] = []
    for (const file of model.files) {
      const fileId = 'profileId' in file ? file.profileId : file.id
      const format = 'format' in file ? file.format : '3mf'
      if (!/^[1-9]\d{0,15}$/.test(fileId) || !['stl', '3mf', 'obj', 'ply'].includes(format))
        throw new MakerWorldImportError('Invalid source model file.')
      const named = sourceFilename(file.filename, fileId)
      if (!named || named.format !== format)
        throw new MakerWorldImportError('Invalid source model filename.')
      const leaf = 'profileId' in file ? `profile-${fileId}.3mf` : `${fileId}-${named.filename}`
      const to = `${folder}/${leaf}`
      if (await storage.stat(to)) continue
      const from = `.imports/${job.id}/file-${fileId}-${nanoid(8)}.${format}`
      temporaryPaths.push(from)
      try {
        await storage.write(from, await download(file.url, format))
      } catch (error) {
        await storage.remove(from).catch(() => undefined)
        throw error
      }
      staged.push({ from, to })
    }
    if (model.thumbnailUrl && !(await storage.stat(`${folder}/cover.webp`))) {
      const from = `.imports/${job.id}/cover-${nanoid(8)}.webp`
      temporaryPaths.push(from)
      try {
        await storage.write(from, await download(model.thumbnailUrl, 'image'))
        staged.push({ from, to: `${folder}/cover.webp` })
      } catch {
        await storage.remove(from).catch(() => undefined)
        // Optional remote artwork never blocks a usable 3MF import.
      }
    }
    await withLibraryScanLock(db, library.id, async (lease) => {
      const published: string[] = []
      try {
        for (const file of staged) {
          await storage.move(file.from, file.to)
          published.push(file.to)
        }
        const derived: string[] = []
        const location = { ...storage.library, groupingMode: library.groupingMode }
        const outcome = await scanLibraryUnderLock(
          { db, storage, library: location },
          {
            mode: 'deep',
            onDerivedWork: (ids) => {
              derived.push(...ids)
            },
          },
          lease,
          { id: job.id, modelPath: folder },
        )
        if (outcome.status !== 'succeeded')
          throw new MakerWorldImportError(
            'Files were downloaded, but the library scan could not finish. Try again.',
          )
        const [imported] = await db
          .select()
          .from(schema.models)
          .where(and(eq(schema.models.libraryId, library.id), eq(schema.models.path, folder)))
          .limit(1)
        if (!imported)
          throw new MakerWorldImportError('The library could not index the downloaded model.')
        // Metadata and its provenance marker commit together. A row lock also
        // preserves an edit made after an interrupted attempt, even without a link.
        await db.transaction(async (transaction) => {
          const tx = transaction as unknown as Database
          const locked = await tx.execute<{
            embedded_metadata_state: string
            creator: string | null
          }>(sql`
            SELECT m.embedded_metadata_state, c.name AS creator
            FROM models m LEFT JOIN creators c ON c.id = m.creator_id
            WHERE m.id = ${imported.id} FOR UPDATE OF m
          `)
          if (!locked.rows[0])
            throw new MakerWorldImportError('The downloaded model no longer exists.')
          const [previousSource] = await tx
            .select({ id: schema.modelLinks.id })
            .from(schema.modelLinks)
            .where(
              and(
                eq(schema.modelLinks.modelId, imported.id),
                eq(schema.modelLinks.url, model.sourceUrl),
              ),
            )
            .limit(1)
          const metadata = job.uploadMetadata
            ? uploadMetadataSchema.parse(job.uploadMetadata)
            : null
          if (!previousSource && locked.rows[0].embedded_metadata_state === 'pending') {
            const saved = await updateModel(
              tx,
              imported.id,
              {
                name: model.title,
                notes: model.description,
                license: model.license?.slice(0, 120) ?? null,
                creator: metadata?.creator ?? model.creator?.name ?? null,
                tags: model.tags,
              },
              { deferSidecar: true },
            )
            if (!saved.ok)
              throw new MakerWorldImportError('The downloaded model metadata could not be saved.')
          } else if (
            metadata?.creator &&
            metadata.creator.toLowerCase() !== locked.rows[0].creator?.toLowerCase()
          ) {
            throw new MakerWorldImportError(
              'This model already has saved details. Clear the Creator field and retry, then change the creator on the model page.',
            )
          }
          if (metadata) {
            // The source link guards provider defaults. Explicit retry selections
            // are additive, and committing them consumes them even if queueing fails.
            await applyUploadMetadata(tx, [imported.id], {
              tags: metadata.tags,
              collections: metadata.collections,
            })
            await tx
              .update(schema.modelImports)
              .set({ uploadMetadata: null })
              .where(eq(schema.modelImports.id, id))
          }
          await tx
            .insert(schema.modelLinks)
            .values({
              modelId: imported.id,
              url: model.sourceUrl,
              host: new URL(model.sourceUrl).hostname,
              title:
                parsed.provider === 'makerworld'
                  ? 'MakerWorld'
                  : parsed.provider === 'printables'
                    ? 'Printables'
                    : 'Thingiverse',
            })
            .onConflictDoNothing()
        })
        await syncSidecar(db, imported.id)
        // A retry may find already-indexed files after queueing failed. Include the
        // imported model's live files so that those jobs are not lost on replay.
        const liveFiles = await db
          .select({ id: schema.modelFiles.id })
          .from(schema.modelFiles)
          .where(
            and(
              eq(schema.modelFiles.modelId, imported.id),
              sql`${schema.modelFiles.missingAt} is null`,
            ),
          )
        await deps.onDerivedWork?.([...new Set([...derived, ...liveFiles.map((file) => file.id)])])
        await db
          .update(schema.modelImports)
          .set({ state: 'complete', modelId: imported.id, error: null, updatedAt: new Date() })
          .where(eq(schema.modelImports.id, id))
        await emitEvent(db, 'import.completed', {
          id,
          href: `/api/v1/imports/${id}`,
          // The API names models by public id; the row id would lead nowhere.
          modelPublicId: imported.publicId,
          modelHref: modelHref(imported.publicId),
        })
      } catch (error) {
        const [reservation] = await db
          .select({ modelId: schema.modelImports.modelId })
          .from(schema.modelImports)
          .where(eq(schema.modelImports.id, id))
          .limit(1)
        if (!reservation?.modelId) {
          // A scan can abort before indexing the folder. Roll back only files
          // published by this attempt, while scans still cannot see them. Files
          // of a reserved model stay available for a deliberate metadata retry.
          for (const file of published) await storage.remove(file)
        }
        throw error
      }
    })
  } catch (error) {
    // Never persist arbitrary network errors or signed URLs, let alone a token.
    const message =
      error instanceof MakerWorldImportError || error instanceof ImportProviderError
        ? error.message
        : 'Import failed. Check the connection, storage, and source access, then try again.'
    await db
      .update(schema.modelImports)
      .set({ state: 'failed', error: message, updatedAt: new Date() })
      .where(eq(schema.modelImports.id, id))
    await emitEvent(db, 'import.failed', { id, href: `/api/v1/imports/${id}`, error: message })
  } finally {
    for (const temporary of temporaryPaths)
      await importStorage?.remove(temporary).catch(() => undefined)
  }
}
