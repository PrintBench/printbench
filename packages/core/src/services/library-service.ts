/**
 * Managing libraries: listing, previewing, creating, scheduling, scanning and
 * removing them.
 *
 * These rules used to live in the admin server actions. They are here so the
 * admin UI and the public API apply exactly the same checks; the callers keep
 * only authorisation, audit and cache revalidation.
 *
 * Nothing here sends jobs directly. core does not depend on the queue package,
 * so callers pass the one enqueue function a step needs.
 */

import { mkdir } from 'node:fs/promises'
import { join } from 'node:path'
import { desc, eq, sql } from 'drizzle-orm'
import { alias } from 'drizzle-orm/pg-core'
import { schema, type Database } from '@pb/db'
import { emitEvent, libraryHref } from '../webhooks/emit'
import { DEMO_UNAVAILABLE, isDemoMode } from '../config/demo'
import { isDemoSeededLibrary } from '../config/demo-server'
import { groupModels, type GroupingMode } from '../library/grouping'
import { managedRoot, validateLibraryPath } from '../library/roots'
import { walkLibrary } from '../library/walker'
import { cronProblem } from '../scan/schedule-presets'
import { createStorageAdapter } from '../storage/factory'
import { LocalAdapter } from '../storage/local-adapter'
import type { LibraryLocation } from '../storage/types'
import { slugify } from '../library/paths'
import { createS3Library, resolveS3LibraryLocation } from './library-settings-service'
import { requestLibraryRemoval, type LibraryRemovalRequest } from './library-removal-service'
import type { ServiceResult } from './s3-connection-service'

/**
 * Where an S3 library's files are: a shared connection (bucket and
 * credentials, managed under Storage) and a prefix within that bucket.
 */
export interface S3Config {
  connectionId: string
  prefix?: string
}

/** Every library with its model totals and latest scan, newest first. */
export async function listLibraryOverview(db: Database) {
  // The library a `move` removal is sending models into, by name.
  const removalDestination = alias(schema.libraries, 'removal_destination')

  const libraries = await db
    .select({
      id: schema.libraries.id,
      name: schema.libraries.name,
      path: schema.libraries.path,
      kind: schema.libraries.kind,
      backend: schema.libraries.backend,
      groupingMode: schema.libraries.groupingMode,
      scanEnabled: schema.libraries.scanEnabled,
      scanCron: schema.libraries.scanCron,
      watchEnabled: schema.libraries.watchEnabled,
      writeSidecar: schema.libraries.writeSidecar,
      s3Prefix: schema.libraries.s3Prefix,
      s3ConnectionName: schema.s3Connections.name,
      s3Bucket: schema.s3Connections.bucket,
      s3Endpoint: schema.s3Connections.endpoint,
      removalMode: schema.libraries.removalMode,
      removalError: schema.libraries.removalError,
      removalDestinationName: removalDestination.name,
      createdAt: schema.libraries.createdAt,
    })
    .from(schema.libraries)
    .leftJoin(schema.s3Connections, eq(schema.s3Connections.id, schema.libraries.s3ConnectionId))
    .leftJoin(removalDestination, eq(removalDestination.id, schema.libraries.removalDestinationId))
    .orderBy(desc(schema.libraries.createdAt))

  // One aggregate for all libraries rather than a query per row.
  const stats = await db.execute<{
    library_id: string
    models: number
    files: number
    total_size: string
  }>(sql`
    SELECT library_id,
           count(*)::int AS models,
           coalesce(sum(file_count), 0)::int AS files,
           coalesce(sum(total_size), 0)::bigint AS total_size
    FROM models WHERE missing_at IS NULL
    GROUP BY library_id
  `)
  const statsById = new Map(stats.rows.map((row) => [row.library_id, row]))

  const runs = await db.execute<{
    library_id: string
    status: string
    mode: string
    abort_reason: string | null
    finished_at: string | null
    models_created: number
    models_missing: number
  }>(sql`
    SELECT DISTINCT ON (library_id)
      library_id, status, mode, abort_reason, finished_at, models_created, models_missing
    FROM scan_runs ORDER BY library_id, created_at DESC
  `)
  const runById = new Map(runs.rows.map((row) => [row.library_id, row]))

  return libraries.map((library) => {
    const stat = statsById.get(library.id)
    const run = runById.get(library.id)
    return {
      ...library,
      modelCount: stat?.models ?? 0,
      fileCount: stat?.files ?? 0,
      // bigint arrives as a string; libraries are far below 2^53 bytes.
      totalSize: Number(stat?.total_size ?? 0),
      lastScan: run
        ? {
            status: run.status,
            mode: run.mode,
            abortReason: run.abort_reason,
            finishedAt: run.finished_at ? new Date(run.finished_at) : null,
            modelsCreated: run.models_created,
            modelsMissing: run.models_missing,
          }
        : null,
    }
  })
}

export type LibraryOverview = Awaited<ReturnType<typeof listLibraryOverview>>[number]

/**
 * True for the libraries a demo reset creates. Visitors can make and remove
 * their own libraries; these are the shop window, and losing one would break
 * the demo for everyone until the next reset.
 */
export async function isDemoProtectedLibrary(db: Database, libraryId: string): Promise<boolean> {
  if (!isDemoMode()) return false
  const [row] = await db
    .select({ path: schema.libraries.path })
    .from(schema.libraries)
    .where(eq(schema.libraries.id, libraryId))
    .limit(1)
  return isDemoSeededLibrary(row?.path)
}

export interface PreviewSample {
  path: string
  name: string
  fileCount: number
  isFileModel: boolean
}

export interface PreviewResult {
  ok: boolean
  error?: string
  modelCount: number
  containerCount: number
  fileCount: number
  samples: PreviewSample[]
  warnings: string[]
}

export interface LibraryPreviewInput {
  /** Local backend. Either this or `s3` is required. */
  path?: string
  /** S3 backend. */
  s3?: S3Config
  groupingMode?: GroupingMode
  groupingDepth?: number
  /** A managed library is allowed to start empty. */
  allowEmpty?: boolean
}

/**
 * Dry run: shows what a scan WOULD find, without writing anything.
 *
 * This exists because the folder-to-model heuristic is the riskiest logic in
 * the app. Seeing "we found 412 models, here are 20 of them" before the first
 * real scan is what stops a mis-detection turning a library into thousands of
 * junk rows.
 */
export async function previewLibraryLocation(
  db: Database,
  input: LibraryPreviewInput,
): Promise<PreviewResult> {
  const empty: PreviewResult = {
    ok: false,
    modelCount: 0,
    containerCount: 0,
    fileCount: 0,
    samples: [],
    warnings: [],
  }

  let location: LibraryLocation

  if (input.s3) {
    // Checks the bucket answers at this prefix and nothing indexes it yet.
    const resolved = await resolveS3LibraryLocation(db, {
      connectionId: input.s3.connectionId,
      prefix: input.s3.prefix,
      kind: 'in_place',
    })
    if (!resolved.ok) return { ...empty, error: resolved.error }
    location = { ...resolved.data.location, id: 'preview' }
  } else {
    /*
     * Validated against the roots for the same reason createLibrary is: this
     * walks a directory and reports its contents, so an unchecked path here
     * would be a way to enumerate the host.
     */
    const validated = await validateLibraryPath(input.path ?? '')
    if (!validated.ok) return { ...empty, error: validated.error }
    location = {
      id: 'preview',
      kind: 'in_place',
      backend: 'local',
      allowWrites: false,
      path: validated.path,
    }
  }

  try {
    const storage = createStorageAdapter(location)

    const health = await storage.healthCheck()
    if (!health.ok) return { ...empty, error: health.reason ?? 'That location is not readable.' }
    if ((health.entryCount ?? 0) === 0 && !input.allowEmpty) {
      return { ...empty, error: 'That location is empty.' }
    }

    // Bounded: a preview must stay responsive even on a huge library.
    const walk = await walkLibrary(storage, { mode: 'deep', maxEntries: 20_000 })
    const grouped = groupModels(walk.tree, {
      mode: input.groupingMode ?? 'deepest',
      depth: input.groupingDepth,
    })

    const warnings: string[] = []
    if (walk.stats.truncated) {
      warnings.push('Only the first 20,000 files were sampled, so the real count will be higher.')
    }
    if (walk.stats.errors.length > 0) {
      warnings.push(`${walk.stats.errors.length} folders could not be read and were skipped.`)
    }
    const nested = grouped.models.filter((m) => m.nestedModelPaths.length > 0)
    if (nested.length > 0) {
      warnings.push(
        `${nested.length} folders contain both their own files and sub-models. ` +
          `They were split; try "Top level" grouping if they should be single models.`,
      )
    }
    if (grouped.models.length === 0) {
      warnings.push('No models were found. Check the path, or try a different grouping mode.')
    }

    return {
      ok: true,
      modelCount: grouped.models.length,
      containerCount: grouped.containers.length,
      fileCount: walk.stats.filesSeen,
      warnings,
      samples: grouped.models.slice(0, 20).map((model) => ({
        path: model.path,
        name: model.name,
        fileCount: model.files.length,
        isFileModel: model.isFileModel,
      })),
    }
  } catch (error) {
    return {
      ...empty,
      error: error instanceof Error ? error.message : 'Could not read that folder.',
    }
  }
}

export interface NewLibrary {
  name: string
  /** Required for an existing local folder; ignored for an uploads library or S3. */
  path?: string
  /** An S3 bucket: one you already have files in, or one to upload into. */
  s3?: S3Config
  kind: 'in_place' | 'managed'
  groupingMode: GroupingMode
  groupingDepth?: number
  writeSidecar: boolean
}

export async function createLibrary(
  db: Database,
  input: NewLibrary,
): Promise<ServiceResult<{ id: string; name: string; backend: 'local' | 's3' }>> {
  const name = input.name.trim()
  if (!name) return { ok: false, error: 'Give the library a name.' }

  // An S3 library makes the server talk to whatever endpoint a visitor typed.
  if (input.s3 && isDemoMode()) return { ok: false, error: DEMO_UNAVAILABLE }

  if (input.s3) {
    const created = await createS3Library(db, {
      name,
      kind: input.kind,
      connectionId: input.s3.connectionId,
      prefix: input.s3.prefix,
      groupingMode: input.groupingMode,
      groupingDepth: input.groupingDepth,
      writeSidecar: input.writeSidecar,
    })
    if (!created.ok) return created
    await emitEvent(db, 'library.created', {
      id: created.data.id,
      href: libraryHref(created.data.id),
      name,
    })
    return { ok: true, data: { id: created.data.id, name, backend: 's3' } }
  }

  let path: string

  if (input.kind === 'managed') {
    /*
     * An uploads library owns its folder, so the admin never picks a path: one
     * is derived from the name under the writable root and created here.
     * Asking someone to choose a directory for files they have not uploaded
     * yet is a question with no useful answer.
     */
    // Uploaded files live on runtime storage, outside the server bundle.
    path = join(/* turbopackIgnore: true */ managedRoot(), slugify(name) || 'library')
    await mkdir(/* turbopackIgnore: true */ path, { recursive: true })
  } else {
    /*
     * An existing folder must already be there. Being pointed at a typo and
     * silently creating an empty directory is worse than an error, and the
     * roots check keeps this from becoming a way to index /etc.
     */
    const validated = await validateLibraryPath(input.path ?? '')
    if (!validated.ok) return { ok: false, error: validated.error }
    path = validated.path
  }

  const storage = new LocalAdapter({
    id: 'validate',
    kind: input.kind,
    backend: 'local',
    allowWrites: false,
    path,
  })
  const health = await storage.healthCheck()
  if (!health.ok) return { ok: false, error: health.reason ?? 'Folder is not readable.' }

  const existing = await db
    .select({ id: schema.libraries.id })
    .from(schema.libraries)
    .where(eq(schema.libraries.path, path))
    .limit(1)
  if (existing[0]) return { ok: false, error: 'A library already points at that folder.' }

  const [created] = await db
    .insert(schema.libraries)
    .values({
      name,
      path,
      kind: input.kind,
      backend: 'local',
      // An uploads library exists to be written to; the read-only promise
      // applies to folders the user already had.
      allowWrites: input.kind === 'managed',
      groupingMode: input.groupingMode,
      groupingDepth: input.groupingDepth ?? null,
      writeSidecar: input.writeSidecar,
    })
    .returning({ id: schema.libraries.id })

  await emitEvent(db, 'library.created', { id: created!.id, href: libraryHref(created!.id), name })
  return { ok: true, data: { id: created!.id, name, backend: 'local' } }
}

/**
 * Changes how and when a library is scanned.
 *
 * The schedule is stored as cron and evaluated by a sweep in the worker, so a
 * change here takes effect at the next sweep with nothing to re-register.
 */
export async function setLibrarySchedule(
  db: Database,
  libraryId: string,
  input: { scanCron: string; scanEnabled: boolean },
): Promise<ServiceResult<{ name: string; scanCron: string | null }>> {
  const cron = input.scanCron.trim()
  const problem = cronProblem(cron)
  if (problem) return { ok: false, error: problem }

  const [updated] = await db
    .update(schema.libraries)
    .set({
      // Empty string and NULL both mean "no schedule"; store one of them.
      scanCron: cron === '' ? null : cron,
      scanEnabled: input.scanEnabled,
      updatedAt: new Date(),
    })
    .where(eq(schema.libraries.id, libraryId))
    .returning({ name: schema.libraries.name, scanCron: schema.libraries.scanCron })

  // Matching no rows is not success; saying otherwise reports a saved
  // schedule that was not saved.
  if (!updated) return { ok: false, error: 'That library no longer exists.' }
  await emitEvent(db, 'library.updated', { id: libraryId, href: libraryHref(libraryId) })
  return { ok: true, data: updated }
}

/**
 * Turns live filesystem watching on or off for one library.
 *
 * Takes effect within a minute: the worker reconciles its active watchers
 * against the database on a sweep (apps/worker/src/watch/watcher.ts) rather
 * than anything reaching into the worker process directly. The two processes
 * share nothing but the database, on purpose.
 */
export async function setLibraryWatch(
  db: Database,
  libraryId: string,
  watchEnabled: boolean,
): Promise<ServiceResult<{ name: string }>> {
  const [updated] = await db
    .update(schema.libraries)
    .set({ watchEnabled, updatedAt: new Date() })
    .where(eq(schema.libraries.id, libraryId))
    .returning({ name: schema.libraries.name })

  if (!updated) return { ok: false, error: 'That library no longer exists.' }
  await emitEvent(db, 'library.updated', { id: libraryId, href: libraryHref(libraryId) })
  return { ok: true, data: updated }
}

export interface LibraryScanRequest {
  mode?: 'fast' | 'deep'
  force?: boolean
  restoreSidecars?: boolean
}

export interface ScanPayload {
  libraryId: string
  mode: 'fast' | 'deep'
  force: boolean
  restoreSidecars: boolean
}

/**
 * Sends a scan job. The caller passes the queue's send with a per-library
 * singleton key, so repeated presses collapse instead of queueing a scan
 * each time; a collapsed press resolves to null.
 */
export type EnqueueScan = (payload: ScanPayload, singletonKey: string) => Promise<string | null>

/**
 * Queues a scan. `queued` is false when the request collapsed into a scan
 * already waiting, which did not request anything new (so is not audited).
 * Authorisation is the caller's: see assertCanTriggerScan.
 */
export async function requestLibraryScan(
  db: Database,
  enqueue: EnqueueScan,
  libraryId: string,
  options: LibraryScanRequest = {},
): Promise<ServiceResult<{ queued: boolean; name: string | undefined; payload: ScanPayload }>> {
  const payload: ScanPayload = {
    libraryId,
    mode: options.mode ?? 'fast',
    force: options.force ?? false,
    restoreSidecars: options.restoreSidecars ?? false,
  }
  const jobId = await enqueue(payload, `scan:${libraryId}`)

  if (options.restoreSidecars && !jobId) {
    return {
      ok: false,
      error:
        'A scan is already queued for this library. Wait for it to finish, then restore sidecars again.',
    }
  }
  if (!jobId) return { ok: true, data: { queued: false, name: undefined, payload } }

  const [library] = await db
    .select({ name: schema.libraries.name })
    .from(schema.libraries)
    .where(eq(schema.libraries.id, libraryId))
    .limit(1)
  return { ok: true, data: { queued: true, name: library?.name, payload } }
}

/** Sends the removal job for one library, keyed so it cannot be queued twice. */
export type EnqueueRemoval = (libraryId: string, singletonKey: string) => Promise<unknown>

export class RemovalQueueError extends Error {
  constructor(cause: unknown) {
    super('Could not queue the removal. Check the worker logs.', { cause })
    this.name = 'RemovalQueueError'
  }
}

/**
 * Removes a library: forgets it straight away, or queues the worker to delete
 * its files or move its models first.
 *
 * Throws RemovalQueueError when the job could not be queued; the removal mark
 * has been undone by then, so the library is not left stuck as "being removed"
 * with nothing running.
 */
export async function startLibraryRemoval(
  db: Database,
  enqueue: EnqueueRemoval,
  libraryId: string,
  request: LibraryRemovalRequest,
): Promise<
  ServiceResult<{
    name: string
    backend: 'local' | 's3'
    queued: boolean
    destinationName?: string
  }>
> {
  const requested = await requestLibraryRemoval(db, libraryId, request)
  if (!requested.ok) return requested
  const { name, backend, queued } = requested.data
  if (!queued) return { ok: true, data: { name, backend, queued: false } }

  try {
    await enqueue(libraryId, `remove:${libraryId}`)
  } catch (error) {
    await db
      .update(schema.libraries)
      .set({ removalMode: null, removalDestinationId: null, removalRequestedAt: null })
      .where(eq(schema.libraries.id, libraryId))
    throw new RemovalQueueError(error)
  }

  let destinationName: string | undefined
  if (request.mode === 'move') {
    const [row] = await db
      .select({ name: schema.libraries.name })
      .from(schema.libraries)
      .where(eq(schema.libraries.id, request.destinationLibraryId))
    destinationName = row?.name
  }
  return { ok: true, data: { name, backend, queued: true, destinationName } }
}
