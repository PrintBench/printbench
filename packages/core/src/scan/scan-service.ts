/**
 * The scan pipeline.
 *
 * Walks a library, works out which directories are models, and reconciles that
 * against the database. Everything here is idempotent: rescanning an unchanged
 * library must produce no writes and no duplicates.
 *
 * The safety guards are the most important part of this file. A scan is the one
 * operation that can destroy metadata the user spent hours creating, and the
 * usual cause is not a bug in the diff — it is a NAS that quietly unmounted, so
 * the library looks empty and every model appears deleted.
 */

import { and, eq, inArray, isNull, lt, sql } from 'drizzle-orm'
import { nanoid } from 'nanoid'
import { excludedPaths } from '../services/delete-service'
import { SYSTEM_ACTOR, recordAudit } from '../diagnostics/audit-service'
import type { Database } from '@pb/db'
import { emitEvent, modelHref } from '../webhooks/emit'
import { schema } from '@pb/db'
import {
  groupModels,
  looksPresupported,
  pickPreviewFile,
  type GroupedModel,
} from '../library/grouping'
import { walkLibrary, type DirFingerprint } from '../library/walker'
import { lookup } from '../library/media-types'
import { basename, slugify } from '../library/paths'
import { planUnicodeCorrections, resolveUnicodeExclusions } from './unicode-reconciliation'
import { refreshModelSearchVectors } from '../search/refresh'
import { readPackageSidecar, readSidecar } from '../sidecar/sidecar'
import { linkPendingRemixSources, restoreRemixSources } from '../services/remix-service'
import type { LibraryLocation, StorageAdapter } from '../storage/types'
import {
  assertLibraryScanLock,
  withLibraryScanLock,
  type LibraryScanLock,
  type ScanDb,
} from './library-scan-lock'

/**
 * Refuse to proceed if a scan would mark more than this share of a library's
 * models missing. An unmounted volume is far more likely than a user deleting
 * a third of their collection between two scans.
 */
export const MASS_DISAPPEARANCE_THRESHOLD = 0.2

/** Below this, proportional checks are meaningless. */
const MIN_MODELS_FOR_THRESHOLD = 5

export type AbortReason = 'storage_unavailable' | 'empty_root' | 'mass_disappearance'

export interface ScanOptions {
  mode?: 'fast' | 'deep'
  /**
   * Explicit maintenance operation for databases created by
   * releases that normalised physical paths to NFC.
   * Never enabled by routine scans or imports.
   */
  repairLegacyUnicode?: boolean
  /** Set by an admin to confirm a genuine mass deletion. */
  force?: boolean
  /** Explicitly make on-disk sidecar metadata authoritative for this scan. */
  restoreSidecars?: boolean
  signal?: AbortSignal
  onProgress?: (progress: ScanProgress) => void
  /**
   * Called with the ids of files needing analysis, a thumbnail or a digest.
   *
   * A callback rather than a direct enqueue so this package stays free of any
   * dependency on the job queue — it can then be tested without one, and the
   * worker decides how the work is dispatched.
   */
  onDerivedWork?: (fileIds: string[]) => Promise<void> | void
}

export interface ScanProgress {
  phase: 'walking' | 'grouping' | 'reconciling' | 'pruning' | 'done'
  dirsWalked?: number
  filesSeen?: number
  modelsSeen?: number
}

export interface ScanOutcome {
  scanRunId: string
  status: 'succeeded' | 'aborted' | 'failed'
  abortReason?: AbortReason
  abortDetail?: string
  dirsWalked: number
  filesSeen: number
  modelsCreated: number
  /** Folders skipped because the user removed the model. */
  modelsExcluded: number
  modelsUpdated: number
  modelsMissing: number
  /** A model whose folder moved or was renamed, recognised by its files rather than re-created. */
  modelsRenamed: number
  filesCreated: number
  filesMissing: number
  /** Files handed to the derived-work queue. */
  filesQueued: number
  /** Models whose metadata was restored from an on-disk sidecar. */
  sidecarsRestored: number
  errors: { path: string; reason: string }[]
}

export interface ScanDeps {
  db: Database
  storage: StorageAdapter
  library: LibraryLocation
}

export async function scanLibrary(deps: ScanDeps, options: ScanOptions = {}): Promise<ScanOutcome> {
  return withLibraryScanLock(
    deps.db,
    deps.library.id,
    (lease) => scanLibraryUnderLock(deps, options, lease),
    options.signal,
  )
}

/** The importer reuses its publication lock instead of waiting on itself. */
export async function scanLibraryUnderLock(
  { db: poolDb, storage, library }: ScanDeps,
  options: ScanOptions,
  lease: LibraryScanLock,
  sourceImport?: { id: string; modelPath: string },
): Promise<ScanOutcome> {
  const db = assertLibraryScanLock(lease, poolDb, library.id)
  const mode = options.mode ?? 'deep'
  const startedAt = new Date()

  const [run] = await db
    .insert(schema.scanRuns)
    .values({ libraryId: library.id, status: 'running', mode, startedAt })
    .returning({ id: schema.scanRuns.id })

  const scanRunId = run!.id
  const outcome: ScanOutcome = {
    scanRunId,
    status: 'succeeded',
    dirsWalked: 0,
    filesSeen: 0,
    modelsCreated: 0,
    modelsExcluded: 0,
    modelsUpdated: 0,
    modelsMissing: 0,
    modelsRenamed: 0,
    filesCreated: 0,
    filesMissing: 0,
    filesQueued: 0,
    sidecarsRestored: 0,
    errors: [],
  }

  const abort = async (reason: AbortReason, detail: string): Promise<ScanOutcome> => {
    outcome.status = 'aborted'
    outcome.abortReason = reason
    outcome.abortDetail = detail
    await db
      .update(schema.scanRuns)
      .set({
        status: 'aborted',
        abortReason: reason,
        finishedAt: new Date(),
        dirsWalked: outcome.dirsWalked,
        filesSeen: outcome.filesSeen,
        errors: [{ reason: detail }, ...outcome.errors],
      })
      .where(eq(schema.scanRuns.id, scanRunId))
    await emitEvent(db, 'scan.failed', {
      ...scanEvent(scanRunId, library.id),
      status: 'aborted',
      reason,
      detail,
    })
    return outcome
  }

  try {
    // ---- Guard 1: is the storage even there? ------------------------------
    const health = await storage.healthCheck()
    if (!health.ok) {
      return await abort('storage_unavailable', health.reason ?? 'Storage is unreachable')
    }

    const knownModelCount = await countLiveModels(db, library.id)

    // ---- Guard 2: empty root with models on record ------------------------
    // The classic unmounted-NAS signature.
    if ((health.entryCount ?? 0) === 0 && knownModelCount > 0 && !options.force) {
      return await abort(
        'empty_root',
        `The library folder is empty but ${knownModelCount} models are on record. ` +
          `This usually means the drive or network share is not mounted.`,
      )
    }

    // ---- Walk --------------------------------------------------------------
    options.onProgress?.({ phase: 'walking' })
    const known = await loadFingerprints(db, library.id)
    const walk = await walkLibrary(storage, { mode, known, signal: options.signal })

    outcome.dirsWalked = walk.stats.dirsWalked
    outcome.filesSeen = walk.stats.filesSeen
    outcome.errors = walk.stats.errors

    /*
     * An incomplete enumeration cannot establish which paths
     * genuinely disappeared. Do not reconcile identities or
     * prune database records using a partial filesystem view.
     */
    if (walk.stats.truncated || walk.stats.errors.length > 0) {
      const detail = walk.stats.truncated
        ? 'Library traversal was truncated; refusing to reconcile an incomplete inventory.'
        : `Library traversal encountered ${walk.stats.errors.length} unreadable paths; refusing to reconcile an incomplete inventory.`

      return await abort('storage_unavailable', detail)
    }

    options.onProgress?.({
      phase: 'grouping',
      dirsWalked: walk.stats.dirsWalked,
      filesSeen: walk.stats.filesSeen,
    })

    const grouped = groupModels(walk.tree, {
      mode:
        (library as { groupingMode?: 'deepest' | 'top_level' | 'flat' }).groupingMode ?? 'deepest',
    })

    // Legacy repair is an explicit maintenance operation.
    // Ordinary scans preserve exact physical identities.
    const repairLegacyUnicode =
      options.repairLegacyUnicode === true &&
      mode === 'deep' &&
      !sourceImport &&
      !walk.stats.truncated &&
      walk.stats.errors.length === 0

    // Plan Unicode corrections without modifying database identities.
    const storedExclusions = await excludedPaths(db, library.id)

    const excluded = repairLegacyUnicode
      ? resolveUnicodeExclusions(
          storedExclusions,
          grouped.models.map((model) => model.path),
          true,
        )
      : new Set(storedExclusions)

    const legacyExclusionCorrections = [...excluded]
      .filter((physicalPath) => !storedExclusions.has(physicalPath))
      .map((physicalPath) => ({
        previousPath: physicalPath.normalize('NFC'),
        physicalPath,
      }))

    // Do not reinterpret a legacy exclusion in a way that would
    // unexpectedly remove an existing active model.
    const additionalExclusions = [...excluded].filter((value) => !storedExclusions.has(value))

    if (additionalExclusions.length > 0) {
      const conflictingModels = await db
        .select({ path: schema.models.path })
        .from(schema.models)
        .where(
          and(
            eq(schema.models.libraryId, library.id),
            isNull(schema.models.missingAt),
            inArray(schema.models.path, additionalExclusions),
          ),
        )

      if (conflictingModels.length > 0) {
        throw new Error(
          'Legacy Unicode exclusion conflicts with an active model: ' +
            conflictingModels.map((model) => model.path).join(', '),
        )
      }
    }

    const unicodeCorrections = await planLegacyModelCorrections(
      db,
      library.id,
      grouped.models,
      excluded,
      repairLegacyUnicode,
    )

    const deferred = await planDeferredLegacyUnicode(
      db,
      library.id,
      grouped.models,
      storedExclusions,
      repairLegacyUnicode,
    )

    for (const physicalPath of deferred.exclusions) {
      excluded.add(physicalPath)
    }

    if (sourceImport && deferred.paths.has(sourceImport.modelPath)) {
      throw new Error('Source import conflicts with a potential legacy Unicode identity')
    }

    // ---- Guard 3: mass disappearance --------------------------------------
    const seenPaths = new Set(grouped.models.map((m) => m.path))

    // Validated Unicode corrections are not genuine disappearances.
    for (const correction of unicodeCorrections) {
      seenPaths.add(correction.previousPath)
    }

    for (const previousPath of deferred.previousPaths) {
      seenPaths.add(previousPath)
    }

    const wouldGoMissing = await countModelsNotIn(db, library.id, seenPaths)

    if (
      !options.force &&
      knownModelCount >= MIN_MODELS_FOR_THRESHOLD &&
      wouldGoMissing / knownModelCount > MASS_DISAPPEARANCE_THRESHOLD
    ) {
      const percent = Math.round((wouldGoMissing / knownModelCount) * 100)
      return await abort(
        'mass_disappearance',
        `This scan would mark ${wouldGoMissing} of ${knownModelCount} models (${percent}%) as missing. ` +
          `Refusing to proceed in case the storage is only partly available. ` +
          `An admin can confirm this was a genuine deletion.`,
      )
    }

    // ---- Reconcile ---------------------------------------------------------
    options.onProgress?.({ phase: 'reconciling', modelsSeen: grouped.models.length })

    for (const deferredPath of deferred.paths) {
      outcome.errors.push({
        path: deferredPath,
        reason: 'Potential legacy Unicode identity deferred until explicit repair',
      })
    }

    // Persist approved exclusions only after all scan safety guards pass.
    if (legacyExclusionCorrections.length > 0) {
      await db.transaction(async (tx) => {
        for (const correction of legacyExclusionCorrections) {
          const updated = await tx
            .update(schema.modelExclusions)
            .set({ path: correction.physicalPath })
            .where(
              and(
                eq(schema.modelExclusions.libraryId, library.id),
                eq(schema.modelExclusions.path, correction.previousPath),
              ),
            )
            .returning({ path: schema.modelExclusions.path })

          if (updated.length !== 1) {
            throw new Error('Legacy Unicode exclusion changed during reconciliation')
          }
        }
      })

      // The legacy aliases no longer exist in the database. Subsequent
      // reconciliation must use the corrected physical exclusions only.
      for (const correction of legacyExclusionCorrections) {
        excluded.delete(correction.previousPath)
      }
    }

    /*
     * Models the user has removed. Their folders are still on disk, so without
     * this the scan finds them and recreates them — which looks exactly like
     * the delete button not having worked.
     */
    if (excluded.size > 0) {
      outcome.modelsExcluded = grouped.models.filter((model) => excluded.has(model.path)).length
    }

    /*
     * Folder renames and moves, resolved before a single model gets created or
     * marked missing. Unlike a file rename, this needs no digest and no second
     * pass: a model's files carry paths relative to the model's OWN directory,
     * so renaming or moving that directory changes nothing about them. The
     * model row's `path` column is the only thing that goes stale, and a full
     * set of (filename, size) pairs is already a much stronger signal than any
     * single file — matching wrongly would need a coincidental byte-for-byte
     * duplicate of an entire model under a different name, not just one file.
     */
    outcome.modelsRenamed = await applyLegacyModelCorrections(db, library.id, unicodeCorrections)

    outcome.modelsRenamed += await foldRenamedModels(
      db,
      library.id,
      grouped.models,
      new Set([...excluded, ...deferred.paths]),
    )

    const touchedModelIds: string[] = []
    for (const model of grouped.models) {
      if (excluded.has(model.path) || deferred.paths.has(model.path)) continue

      const result = await upsertModel(
        db,
        library.id,
        model,
        startedAt,
        sourceImport?.modelPath === model.path ? sourceImport.id : undefined,
        repairLegacyUnicode,
      )
      touchedModelIds.push(result.modelId)
      if (result.created) {
        outcome.modelsCreated++
      } else {
        outcome.modelsUpdated++
      }

      /*
       * New models always restore metadata from their sidecar so the database
       * remains rebuildable.
       *
       * Existing models restore sidecars only when explicitly requested. Ordinary
       * scans keep the database authoritative so a stale sidecar cannot overwrite
       * a newer edit made in the app.
       */
      if ((result.created || options.restoreSidecars) && !model.isFileModel) {
        const restored = await restoreFromSidecar(
          db,
          storage,
          result.modelId,
          model.path,
          model.isPackage,
          !result.created && options.restoreSidecars === true,
        )
        if (restored) outcome.sidecarsRestored++
      }
      outcome.filesCreated += result.filesCreated
    }

    // ---- Prune -------------------------------------------------------------
    options.onProgress?.({ phase: 'pruning' })
    const pruned = await markMissing(db, library.id, startedAt, deferred.modelIds)
    outcome.modelsMissing = pruned.models
    outcome.filesMissing = pruned.files

    await saveFingerprints(db, library.id, walk.fingerprints, startedAt)

    /*
     * Hand off files whose derived data is missing or stale. Queried rather
     * than tracked during the walk, so a file left pending by an earlier
     * interrupted scan is picked up too.
     */
    if (options.onDerivedWork) {
      const pending = await db.execute<{ id: string }>(sql`
        SELECT f.id FROM model_files f
        JOIN models m ON m.id = f.model_id
        WHERE m.library_id = ${library.id}
          AND f.missing_at IS NULL
          AND f.previewable = true
          AND m.id NOT IN (
            SELECT value::uuid
            FROM jsonb_array_elements_text(
              ${JSON.stringify([...deferred.modelIds])}::jsonb
            )
          )
          AND (f.analysis_state = 'pending' OR f.thumb_state = 'pending' OR f.digest IS NULL)
        LIMIT 50000
      `)
      const ids = pending.rows.map((row) => row.id)
      outcome.filesQueued = ids.length
      if (ids.length > 0) await options.onDerivedWork(ids)
    }

    // Search vectors last, in batches, so the models are immediately findable.
    for (let i = 0; i < touchedModelIds.length; i += 500) {
      await refreshModelSearchVectors(db, touchedModelIds.slice(i, i + 500))
    }
    await linkPendingRemixSources(db as Database)

    await db.transaction(async (tx) => {
      await tx
        .update(schema.scanRuns)
        .set({
          status: 'succeeded',
          finishedAt: new Date(),
          dirsWalked: outcome.dirsWalked,
          filesSeen: outcome.filesSeen,
          modelsCreated: outcome.modelsCreated,
          modelsUpdated: outcome.modelsUpdated,
          modelsMissing: outcome.modelsMissing,
          filesQueued: outcome.filesQueued,
          errors: outcome.errors.length > 0 ? outcome.errors : null,
        })
        .where(eq(schema.scanRuns.id, scanRunId))

      await tx
        .update(schema.libraries)
        .set({ lastScanId: scanRunId, updatedAt: new Date() })
        .where(eq(schema.libraries.id, library.id))
    })
    await emitEvent(db, 'scan.completed', {
      ...scanEvent(scanRunId, library.id),
      modelsCreated: outcome.modelsCreated,
      modelsUpdated: outcome.modelsUpdated,
      modelsMissing: outcome.modelsMissing,
    })

    options.onProgress?.({ phase: 'done' })
    return outcome
  } catch (error) {
    outcome.status = 'failed'
    const message = error instanceof Error ? error.message : String(error)
    await db
      .update(schema.scanRuns)
      .set({ status: 'failed', finishedAt: new Date(), errors: [{ reason: message }] })
      .where(eq(schema.scanRuns.id, scanRunId))
    await emitEvent(db, 'scan.failed', {
      ...scanEvent(scanRunId, library.id),
      status: 'failed',
      detail: message,
    })
    throw error
  }
}

function scanEvent(scanRunId: string, libraryId: string) {
  return { id: scanRunId, href: `/api/v1/scans/${scanRunId}`, libraryId }
}

// ---------------------------------------------------------------------------
// Reconciliation
// ---------------------------------------------------------------------------

interface UpsertResult {
  modelId: string
  created: boolean
  filesCreated: number
}

async function upsertModel(
  db: ScanDb,
  libraryId: string,
  model: GroupedModel,
  seenAt: Date,
  sourceImportId?: string,
  completeTraversal = false,
): Promise<UpsertResult> {
  if (sourceImportId) {
    // Files and their source reservation become visible together. A cancelled
    // import cannot expose an unreserved model to an already delivered analyzer.
    return db.transaction((transaction) =>
      upsertModelRows(transaction, libraryId, model, seenAt, sourceImportId, completeTraversal),
    )
  }
  return upsertModelRows(db, libraryId, model, seenAt, undefined, completeTraversal)
}

async function upsertModelRows(
  db: ScanDb,
  libraryId: string,
  model: GroupedModel,
  seenAt: Date,
  sourceImportId?: string,
  completeTraversal = false,
): Promise<UpsertResult> {
  const existing = await db
    .select({ id: schema.models.id, name: schema.models.name })
    .from(schema.models)
    .where(and(eq(schema.models.libraryId, libraryId), eq(schema.models.path, model.path)))
    .limit(1)

  let modelId: string
  let created = false

  if (existing[0]) {
    modelId = existing[0].id
    if (sourceImportId)
      await db.execute(sql`SELECT id FROM models WHERE id = ${modelId} FOR UPDATE`)
    // Only touch bookkeeping columns: the user may have renamed this model or
    // written notes, and a rescan must never overwrite their edits.
    await db
      .update(schema.models)
      .set({
        lastSeenAt: seenAt,
        missingAt: null,
        isFileModel: model.isFileModel,
        isPackage: model.isPackage,
      })
      .where(eq(schema.models.id, modelId))
  } else {
    const publicId = nanoid(12)
    const inserted = await db
      .insert(schema.models)
      .values({
        libraryId,
        path: model.path,
        name: model.name,
        embeddedMetadataState: 'pending',
        slug: slugify(model.name) || 'model',
        publicId,
        isFileModel: model.isFileModel,
        isPackage: model.isPackage,
        lastSeenAt: seenAt,
      })
      .returning({ id: schema.models.id })
    modelId = inserted[0]!.id
    created = true
    await emitEvent(db, 'model.created', {
      id: modelId,
      publicId,
      href: modelHref(publicId),
      name: model.name,
      libraryId,
    })
  }

  if (sourceImportId) {
    const reserved = await db
      .update(schema.modelImports)
      .set({ modelId })
      .where(
        and(
          eq(schema.modelImports.id, sourceImportId),
          eq(schema.modelImports.libraryId, libraryId),
          eq(schema.modelImports.state, 'importing'),
        ),
      )
      .returning({ id: schema.modelImports.id })
    if (!reserved.length) throw new Error('The source import no longer owns its model reservation')
  }

  const { filesCreated } = await upsertFiles(db, modelId, model, seenAt, completeTraversal)
  await updateModelRollups(db, modelId, model)

  return { modelId, created, filesCreated }
}

async function upsertFiles(
  db: ScanDb,
  modelId: string,
  model: GroupedModel,
  seenAt: Date,
  completeTraversal = false,
): Promise<{ filesCreated: number }> {
  const prefix = model.isFileModel ? '' : `${model.path}/`
  let filesCreated = 0

  const existing = await db
    .select({
      id: schema.modelFiles.id,
      filename: schema.modelFiles.filename,
      size: schema.modelFiles.size,
      digest: schema.modelFiles.digest,
      mtimeMs: schema.modelFiles.mtimeMs,
      missingAt: schema.modelFiles.missingAt,
    })
    .from(schema.modelFiles)
    .where(eq(schema.modelFiles.modelId, modelId))

  const byFilename = new Map(existing.map((row) => [row.filename, row]))

  const relativeFilename = (file: GroupedModel['files'][number]) =>
    model.isFileModel
      ? basename(file.path)
      : file.path.startsWith(prefix)
        ? file.path.slice(prefix.length)
        : basename(file.path)

  /*
   * Older releases normalised physical filenames to NFC. Reconcile
   * a unique legacy identity before inserting replacement file rows.
   *
   * This is deliberately narrower than ordinary rename detection:
   * canonical equivalence, size and mtime must all agree.
   * Historical missing rows remain collision candidates but must
   * never serve as legacy repair sources.
   */
  const corrections = planUnicodeCorrections(
    existing.map((row) => ({ ...row, path: row.filename })),
    model.files.map((file) => ({
      path: relativeFilename(file),
      size: file.size,
      mtimeMs: file.mtimeMs,
    })),
    (previous, physical) =>
      previous.missingAt === null &&
      previous.mtimeMs !== null &&
      previous.mtimeMs > 0 &&
      previous.size === physical.size &&
      previous.mtimeMs === physical.mtimeMs,
    completeTraversal,
  )

  for (const correction of corrections) {
    const previous = byFilename.get(correction.previousPath)
    if (!previous) continue

    const updated = await db
      .update(schema.modelFiles)
      .set({
        filename: correction.physicalPath,
        digest: null,
        thumbKey: null,
        thumbState: 'pending',
        thumbError: null,
        analysisState: 'pending',
        analysisError: null,
        triangleCount: null,
        bboxX: null,
        bboxY: null,
        bboxZ: null,
        manifold: null,
        updatedAt: new Date(),
      })
      .where(
        and(
          eq(schema.modelFiles.id, correction.id),
          eq(schema.modelFiles.modelId, modelId),
          eq(schema.modelFiles.filename, correction.previousPath),
        ),
      )
      .returning({ id: schema.modelFiles.id })

    if (updated.length !== 1) {
      throw new Error('Legacy Unicode file identity changed during reconciliation')
    }

    byFilename.delete(correction.previousPath)
    byFilename.set(correction.physicalPath, {
      ...previous,
      filename: correction.physicalPath,
      digest: null,
    })
  }

  for (const file of model.files) {
    const filename = relativeFilename(file)

    const info = lookup(filename)
    const row = byFilename.get(filename)

    if (row) {
      /*
       * Refresh size and mtime as well as the seen marker. A changed
       * (size, mtime) pair is what tells the digest and analysis steps that a
       * file's contents actually need re-examining, so it must stay current.
       */
      const changed = row.size !== file.size || row.mtimeMs !== file.mtimeMs
      await db
        .update(schema.modelFiles)
        .set({
          lastSeenAt: seenAt,
          missingAt: null,
          size: file.size,
          mtimeMs: file.mtimeMs,
          // Contents changed, so anything derived from them is now stale.
          ...(changed
            ? { digest: null, analysisState: 'pending' as const, thumbState: 'pending' as const }
            : {}),
        })
        .where(eq(schema.modelFiles.id, row.id))
      byFilename.delete(filename)
      continue
    }

    await db.insert(schema.modelFiles).values({
      modelId,
      filename,
      extension: extensionFrom(filename),
      mediaType: info.mediaType,
      category: info.category,
      previewable: info.previewable ?? false,
      presupported: looksPresupported(file.path),
      size: file.size,
      mtimeMs: file.mtimeMs,
      lastSeenAt: seenAt,
    })
    filesCreated++
  }

  /*
   * Rename detection is deliberately NOT done here.
   *
   * Matching a vanished file against a newly-appeared one needs a content
   * digest, and at scan time a freshly-appeared file has none yet — only size
   * and mtime, which are exactly what collides across the many identically-
   * sized files a print library contains. Doing it here on that alone would
   * mis-pair them, silently transplanting one file's thumbnail onto another —
   * worse than not doing it at all.
   *
   * So for one scan cycle a rename shows up as one file missing and one
   * added, same as ever. handleFileDigest in the worker (apps/worker/src/jobs
   * /analyze.ts) folds the two back into one row once it has a real digest to
   * match on — see resolveRename there.
   */
  return { filesCreated }
}

function extensionFrom(filename: string): string {
  const dot = filename.lastIndexOf('.')
  return dot > 0 ? filename.slice(dot + 1).toLowerCase() : ''
}

/**
 * A routine scan cannot distinguish a historical NFC path from a genuine
 * Unicode-only rename. Defer unindexed equivalent paths instead of creating
 * replacement identities that would prevent later legacy repair.
 */
function unindexedUnicodeCandidates(
  stored: Iterable<string>,
  discovered: readonly string[],
  occupied: ReadonlySet<string>,
): string[] {
  const exact = new Set(discovered)
  const legacy = new Set(
    [...stored].filter((value) => value === value.normalize('NFC') && !exact.has(value)),
  )

  return discovered.filter((value) => !occupied.has(value) && legacy.has(value.normalize('NFC')))
}

async function planDeferredLegacyUnicode(
  db: ScanDb,
  libraryId: string,
  models: GroupedModel[],
  storedExclusions: Set<string>,
  repairing: boolean,
) {
  const paths = new Set<string>()
  const previousPaths = new Set<string>()
  const modelIds = new Set<string>()
  const exclusions = new Set<string>()

  const result = { paths, previousPaths, modelIds, exclusions }

  if (repairing) return result

  // No decomposed physical path means there is nothing to defer.
  if (
    !models.some(
      (model) =>
        model.path !== model.path.normalize('NFC') ||
        model.files.some((file) => file.path !== file.path.normalize('NFC')),
    )
  ) {
    return result
  }

  const existing = await db
    .select({
      id: schema.models.id,
      path: schema.models.path,
      missingAt: schema.models.missingAt,
    })
    .from(schema.models)
    .where(eq(schema.models.libraryId, libraryId))

  const byPath = new Map(existing.map((model) => [model.path, model]))
  const occupied = new Set(byPath.keys())
  const physical = models.map((model) => model.path)

  for (const candidate of unindexedUnicodeCandidates(
    existing.filter((model) => model.missingAt === null).map((model) => model.path),
    physical,
    occupied,
  )) {
    const previous = byPath.get(candidate.normalize('NFC'))!
    paths.add(candidate)
    previousPaths.add(previous.path)
    modelIds.add(previous.id)
  }

  // Preserve legacy exclusions without changing their database paths.
  for (const candidate of unindexedUnicodeCandidates(storedExclusions, physical, occupied)) {
    paths.add(candidate)
    exclusions.add(candidate)
  }

  // Check files inside models that already have an exact model path.
  const candidates = models.filter(
    (model) =>
      byPath.has(model.path) &&
      !storedExclusions.has(model.path) &&
      !paths.has(model.path) &&
      model.files.some((file) => file.path !== file.path.normalize('NFC')),
  )

  if (candidates.length === 0) return result

  const files = await db
    .select({
      modelId: schema.modelFiles.modelId,
      filename: schema.modelFiles.filename,
      missingAt: schema.modelFiles.missingAt,
    })
    .from(schema.modelFiles)
    .innerJoin(schema.models, eq(schema.models.id, schema.modelFiles.modelId))
    .where(eq(schema.models.libraryId, libraryId))

  const byModel = new Map<string, { live: Set<string>; occupied: Set<string> }>()

  for (const file of files) {
    const names = byModel.get(file.modelId) ?? {
      live: new Set<string>(),
      occupied: new Set<string>(),
    }

    // Historical rows still occupy their exact names, but only live
    // rows can be legacy identities that require deferral.
    names.occupied.add(file.filename)
    if (file.missingAt === null) names.live.add(file.filename)
    byModel.set(file.modelId, names)
  }

  for (const model of candidates) {
    const previous = byPath.get(model.path)!
    const stored = byModel.get(previous.id)
    if (!stored) continue

    const prefix = `${model.path}/`

    const discovered = model.files.map((file) =>
      model.isFileModel
        ? basename(file.path)
        : file.path.startsWith(prefix)
          ? file.path.slice(prefix.length)
          : basename(file.path),
    )

    if (unindexedUnicodeCandidates(stored.live, discovered, stored.occupied).length > 0) {
      // Defer the whole affected model so rollups and existing file
      // identities are not changed using a partial view of its files.
      paths.add(model.path)
      previousPaths.add(model.path)
      modelIds.add(previous.id)
    }
  }

  return result
}

type LegacyModelCorrection = ReturnType<typeof planUnicodeCorrections>[number]

/**
 * Identify legacy NFC model paths using a complete, unambiguous set
 * of equivalent filenames, sizes and modification times.
 *
 * Include missing database identities in collision detection.
 * Do not modify any rows before the scan safety guards pass.
 */
async function planLegacyModelCorrections(
  db: ScanDb,
  libraryId: string,
  models: GroupedModel[],
  excluded: Set<string>,
  completeTraversal: boolean,
): Promise<LegacyModelCorrection[]> {
  if (!completeTraversal) return []

  const existing = await db
    .select({
      id: schema.models.id,
      path: schema.models.path,
      isFileModel: schema.models.isFileModel,
      isPackage: schema.models.isPackage,
      missingAt: schema.models.missingAt,
    })
    .from(schema.models)
    .where(eq(schema.models.libraryId, libraryId))

  const excludedNfc = new Set([...excluded].map((value) => value.normalize('NFC')))

  const candidates = planUnicodeCorrections(
    existing,
    models,
    (previous, physical) =>
      previous.missingAt === null &&
      previous.isFileModel === physical.isFileModel &&
      previous.isPackage === physical.isPackage &&
      !excludedNfc.has(physical.path.normalize('NFC')),
    completeTraversal,
  )

  if (candidates.length === 0) return []

  const modelsByPath = new Map(models.map((model) => [model.path, model]))
  const approved: LegacyModelCorrection[] = []

  for (const candidate of candidates) {
    const physical = modelsByPath.get(candidate.physicalPath)
    if (!physical) continue

    const oldFiles = await db
      .select({
        filename: schema.modelFiles.filename,
        size: schema.modelFiles.size,
        mtimeMs: schema.modelFiles.mtimeMs,
      })
      .from(schema.modelFiles)
      .where(and(eq(schema.modelFiles.modelId, candidate.id), isNull(schema.modelFiles.missingAt)))

    if (oldFiles.length === 0 || oldFiles.length !== physical.files.length) {
      continue
    }

    const prefix = `${physical.path}/`

    const newFiles = physical.files.map((file) => ({
      filename: physical.isFileModel
        ? basename(file.path)
        : file.path.startsWith(prefix)
          ? file.path.slice(prefix.length)
          : basename(file.path),
      size: file.size,
      mtimeMs: file.mtimeMs,
    }))

    const signature = (file: { filename: string; size: number; mtimeMs: number | null }) =>
      JSON.stringify([file.filename.normalize('NFC'), file.size, file.mtimeMs])

    if (
      oldFiles.some((file) => file.mtimeMs === null || file.mtimeMs <= 0) ||
      newFiles.some((file) => file.mtimeMs <= 0)
    ) {
      continue
    }

    // Distinct physical filenames must not collapse to the same identity.
    if (
      new Set(oldFiles.map((file) => file.filename.normalize('NFC'))).size !== oldFiles.length ||
      new Set(newFiles.map((file) => file.filename.normalize('NFC'))).size !== newFiles.length
    ) {
      continue
    }

    const previousSignatures = oldFiles.map(signature).sort()
    const physicalSignatures = newFiles.map(signature).sort()

    if (previousSignatures.every((value, index) => value === physicalSignatures[index])) {
      approved.push(candidate)
    }
  }

  return approved
}

/** Apply only the identity corrections approved by the safety checks. */
async function applyLegacyModelCorrections(
  db: ScanDb,
  libraryId: string,
  corrections: LegacyModelCorrection[],
): Promise<number> {
  if (corrections.length === 0) return 0

  return db.transaction(async (tx) => {
    for (const correction of corrections) {
      const updated = await tx
        .update(schema.models)
        .set({
          path: correction.physicalPath,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.models.id, correction.id),
            eq(schema.models.libraryId, libraryId),
            eq(schema.models.path, correction.previousPath),
            isNull(schema.models.missingAt),
          ),
        )
        .returning({ id: schema.models.id })

      if (updated.length !== 1) {
        throw new Error('Legacy Unicode model identity changed during reconciliation')
      }

      // The old physical path could not be resolved. Recompute derived
      // information without deleting file identities or associations.
      await tx
        .update(schema.modelFiles)
        .set({
          digest: null,
          thumbKey: null,
          thumbState: 'pending',
          thumbError: null,
          analysisState: 'pending',
          analysisError: null,
          triangleCount: null,
          bboxX: null,
          bboxY: null,
          bboxZ: null,
          manifold: null,
          updatedAt: new Date(),
        })
        .where(
          and(
            eq(schema.modelFiles.modelId, correction.id),
            isNull(schema.modelFiles.missingAt),
            eq(schema.modelFiles.previewable, true),
          ),
        )
    }

    return corrections.length
  })
}

/**
 * Recognises a renamed or moved model folder by its files, and updates its
 * `path` in place so the ordinary upsert below finds it and treats it as the
 * model it already is — with the same id, tags, notes, creator, licence,
 * print history and collections it had before, none of it re-created from
 * scratch under a fresh id.
 *
 * Deliberately skips `isFileModel`: a loose file's "folder" IS the file, so a
 * rename there is a rename of the one file's own name — a fingerprint that is
 * just that one file's size is exactly the low-confidence, easily-confused
 * match the file-level rename detector in the worker refuses to attempt
 * without a digest. Folder models get a much stronger signal for free (their
 * whole file set), which is what makes doing this synchronously, during the
 * scan itself, safe.
 */
async function foldRenamedModels(
  db: ScanDb,
  libraryId: string,
  models: GroupedModel[],
  excluded: Set<string>,
): Promise<number> {
  const existing = await db
    .select({
      id: schema.models.id,
      path: schema.models.path,
      isFileModel: schema.models.isFileModel,
      missingAt: schema.models.missingAt,
    })
    .from(schema.models)
    .where(eq(schema.models.libraryId, libraryId))

  const live = existing.filter((row) => row.missingAt === null)

  const seenPaths = new Set(models.map((model) => model.path))

  // Missing rows still occupy their unique database paths.
  const knownPaths = new Set(existing.map((row) => row.path))

  const discoveredNfc = new Set(models.map((model) => model.path.normalize('NFC')))

  const existingNfc = new Set(existing.map((row) => row.path.normalize('NFC')))

  // About to be marked missing this scan, unless one of them turns out to be
  // the other side of a rename found below.
  const missing = live.filter(
    (row) =>
      !row.isFileModel && !seenPaths.has(row.path) && !discoveredNfc.has(row.path.normalize('NFC')),
  )
  if (missing.length === 0) return 0

  const missingFiles = await db
    .select({
      modelId: schema.modelFiles.modelId,
      filename: schema.modelFiles.filename,
      size: schema.modelFiles.size,
    })
    .from(schema.modelFiles)
    .where(
      and(
        inArray(
          schema.modelFiles.modelId,
          missing.map((row) => row.id),
        ),
        isNull(schema.modelFiles.missingAt),
      ),
    )

  const filesByModel = new Map<string, { filename: string; size: number }[]>()
  for (const file of missingFiles) {
    const bucket = filesByModel.get(file.modelId) ?? []
    bucket.push({ filename: file.filename, size: file.size })
    filesByModel.set(file.modelId, bucket)
  }

  // Fingerprint -> the one missing model with it. A bucket that would gain a
  // second entry is deleted instead: two different models with an identical
  // file set is a coincidence too risky to guess between, so neither is
  // matched rather than picking one arbitrarily.
  const byFingerprint = new Map<string, string | null>()
  for (const row of missing) {
    const fingerprint = fingerprintOf(filesByModel.get(row.id) ?? [])
    if (!fingerprint) continue
    byFingerprint.set(fingerprint, byFingerprint.has(fingerprint) ? null : row.id)
  }

  let renamed = 0
  for (const model of models) {
    if (model.isFileModel) continue
    if (knownPaths.has(model.path)) continue // an existing model, not a new one
    if (excluded.has(model.path)) continue // the user removed whatever lands here

    // Unicode-equivalent identities belong to the stricter
    // reconciliation planner, not the ordinary rename detector.
    if (existingNfc.has(model.path.normalize('NFC'))) continue

    const prefix = `${model.path}/`
    const fingerprint = fingerprintOf(
      model.files.map((file) => ({
        filename: file.path.startsWith(prefix)
          ? file.path.slice(prefix.length)
          : basename(file.path),
        size: file.size,
      })),
    )
    if (!fingerprint) continue

    const modelId = byFingerprint.get(fingerprint)
    if (!modelId) continue // no candidate, or the match was ambiguous

    await db.update(schema.models).set({ path: model.path }).where(eq(schema.models.id, modelId))
    byFingerprint.delete(fingerprint) // claimed, so it cannot also match a second folder
    renamed++
  }

  return renamed
}

/** A stable identity for a model's contents: every (filename, size) pair, sorted. */
function fingerprintOf(files: { filename: string; size: number }[]): string {
  if (files.length === 0) return ''
  return files
    .map((file) => `${file.filename} ${file.size}`)
    .sort()
    .join('\n')
}

/** Denormalised counts and the preview pick, both used by the grid. */
async function updateModelRollups(db: ScanDb, modelId: string, model: GroupedModel): Promise<void> {
  const files = await db
    .select({
      id: schema.modelFiles.id,
      filename: schema.modelFiles.filename,
      size: schema.modelFiles.size,
      category: schema.modelFiles.category,
      previewable: schema.modelFiles.previewable,
    })
    .from(schema.modelFiles)
    .where(and(eq(schema.modelFiles.modelId, modelId), isNull(schema.modelFiles.missingAt)))

  const totalSize = files.reduce((sum, file) => sum + (file.size ?? 0), 0)

  const [current] = await db
    .select({ fileId: schema.models.previewFileId, pinned: schema.models.previewPinned })
    .from(schema.models)
    .where(eq(schema.models.id, modelId))
  // Only while the file is still there: a model whose cover was deleted needs a new one.
  const pinned =
    current?.pinned === true ? files.find((file) => file.id === current.fileId) : undefined

  const previewPath = pickPreviewFile(
    files.map((file) => ({
      path: file.filename,
      size: file.size ?? 0,
      category: file.category,
      previewable: file.previewable,
    })),
    model.name,
  )
  const previewFileId =
    pinned?.id ??
    (previewPath ? (files.find((file) => file.filename === previewPath)?.id ?? null) : null)

  await db
    .update(schema.models)
    .set({ fileCount: files.length, totalSize, previewFileId, updatedAt: new Date() })
    .where(eq(schema.models.id, modelId))
}

// ---------------------------------------------------------------------------
// Pruning — soft delete only
// ---------------------------------------------------------------------------

async function markMissing(
  db: ScanDb,
  libraryId: string,
  scanStartedAt: Date,
  deferredModelIds: ReadonlySet<string>,
): Promise<{ models: number; files: number }> {
  const protectedIds = JSON.stringify([...deferredModelIds])
  const files = await db.execute<{ n: number }>(sql`
    WITH updated AS (
      UPDATE model_files SET missing_at = now()
      WHERE model_id IN (SELECT id FROM models WHERE library_id = ${libraryId})
        AND model_id NOT IN (
          SELECT value::uuid
          FROM jsonb_array_elements_text(${protectedIds}::jsonb)
        )
        AND last_seen_at < ${scanStartedAt.toISOString()}
        AND missing_at IS NULL
      RETURNING 1
    )
    SELECT count(*)::int AS n FROM updated
  `)

  const models = await db.execute<{ n: number }>(sql`
    WITH updated AS (
      UPDATE models SET missing_at = now()
      WHERE library_id = ${libraryId}
        AND id NOT IN (
          SELECT value::uuid
          FROM jsonb_array_elements_text(${protectedIds}::jsonb)
        )
        AND last_seen_at < ${scanStartedAt.toISOString()}
        AND missing_at IS NULL
      RETURNING 1
    )
    SELECT count(*)::int AS n FROM updated
  `)

  return { models: models.rows[0]?.n ?? 0, files: files.rows[0]?.n ?? 0 }
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function countLiveModels(db: ScanDb, libraryId: string): Promise<number> {
  const result = await db.execute<{ n: number }>(sql`
    SELECT count(*)::int AS n FROM models
    WHERE library_id = ${libraryId} AND missing_at IS NULL
  `)
  return result.rows[0]?.n ?? 0
}

/** How many live models are NOT among the paths this scan found. */
async function countModelsNotIn(
  db: ScanDb,
  libraryId: string,
  seenPaths: Set<string>,
): Promise<number> {
  const live = await db
    .select({ path: schema.models.path })
    .from(schema.models)
    .where(and(eq(schema.models.libraryId, libraryId), isNull(schema.models.missingAt)))

  return live.filter((row) => !seenPaths.has(row.path)).length
}

async function loadFingerprints(
  db: ScanDb,
  libraryId: string,
): Promise<Map<string, DirFingerprint>> {
  const rows = await db
    .select({
      relPath: schema.libraryDirs.relPath,
      mtimeMs: schema.libraryDirs.mtimeMs,
      entryCount: schema.libraryDirs.entryCount,
    })
    .from(schema.libraryDirs)
    .where(eq(schema.libraryDirs.libraryId, libraryId))

  return new Map(
    rows.map((row) => [row.relPath, { mtimeMs: row.mtimeMs, entryCount: row.entryCount }]),
  )
}

async function saveFingerprints(
  db: ScanDb,
  libraryId: string,
  fingerprints: Map<string, DirFingerprint>,
  seenAt: Date,
): Promise<void> {
  const entries = [...fingerprints.entries()]
  if (entries.length === 0) return

  // Batched multi-row upserts: a large library has thousands of directories and
  // one statement each would dominate the scan time.
  for (let i = 0; i < entries.length; i += 500) {
    const batch = entries.slice(i, i + 500)
    await db
      .insert(schema.libraryDirs)
      .values(
        batch.map(([relPath, fingerprint]) => ({
          libraryId,
          relPath,
          mtimeMs: fingerprint.mtimeMs,
          entryCount: fingerprint.entryCount,
          lastSeenAt: seenAt,
        })),
      )
      .onConflictDoUpdate({
        target: [schema.libraryDirs.libraryId, schema.libraryDirs.relPath],
        set: {
          mtimeMs: sql`excluded.mtime_ms`,
          entryCount: sql`excluded.entry_count`,
          lastSeenAt: sql`excluded.last_seen_at`,
        },
      })
  }

  // Directories that vanished stop being tracked, so their fingerprints cannot
  // wrongly suppress a future scan if the path reappears.
  await db
    .delete(schema.libraryDirs)
    .where(
      and(eq(schema.libraryDirs.libraryId, libraryId), lt(schema.libraryDirs.lastSeenAt, seenAt)),
    )
}

export { markMissing as __markMissingForTests, countModelsNotIn as __countModelsNotInForTests }

/**
 * Applies metadata from an on-disk sidecar.
 *
 * New models use merge semantics so the database can be rebuilt from the
 * library. When overwriteExisting is true, fields explicitly present in the
 * sidecar are authoritative, including null values and empty tag lists.
 */
async function restoreFromSidecar(
  db: ScanDb,
  storage: StorageAdapter,
  modelId: string,
  modelPath: string,
  isPackage: boolean,
  overwriteExisting = false,
): Promise<boolean> {
  const { data, error } = isPackage
    ? await readPackageSidecar(storage, modelPath)
    : await readSidecar(storage, modelPath)
  if (error) {
    console.warn(`[scan] ignoring sidecar for ${modelPath}: ${error}`)
    return false
  }
  if (!data) return false

  // A sidecar records a curator's decisions, including deliberately empty fields.
  await db
    .update(schema.models)
    .set({ embeddedMetadataState: 'done' })
    .where(eq(schema.models.id, modelId))

  const updates: string[] = []
  if (data.name) updates.push('name')
  if (data.notes !== undefined) updates.push('notes')
  if (data.license !== undefined) updates.push('license')
  if (data.licenseUrl !== undefined) updates.push('licenseUrl')
  if (data.licenseExpiresAt !== undefined) updates.push('licenseExpiresAt')
  if (data.commercialUse !== undefined) updates.push('commercialUse')
  if (data.licenseNotes !== undefined) updates.push('licenseNotes')

  if (overwriteExisting) {
    await db.execute(sql`
      UPDATE models SET
        name = CASE
          WHEN ${data.name !== undefined} THEN ${data.name ?? null}
          ELSE name
        END,
        slug = CASE
          WHEN ${data.name !== undefined} THEN ${data.name ? slugify(data.name) : null}
          ELSE slug
        END,
        notes = CASE
          WHEN ${data.notes !== undefined} THEN ${data.notes ?? null}
          ELSE notes
        END,
        license = CASE
          WHEN ${data.license !== undefined} THEN ${data.license ?? null}
          ELSE license
        END,
        license_url = CASE
          WHEN ${data.licenseUrl !== undefined} THEN ${data.licenseUrl ?? null}
          ELSE license_url
        END,
        license_expires_at = CASE
          WHEN ${data.licenseExpiresAt !== undefined} THEN ${data.licenseExpiresAt ?? null}::date
          ELSE license_expires_at
        END,
        commercial_use = CASE
          WHEN ${data.commercialUse !== undefined} THEN ${data.commercialUse ?? null}
          ELSE commercial_use
        END,
        license_notes = CASE
          WHEN ${data.licenseNotes !== undefined} THEN ${data.licenseNotes ?? null}
          ELSE license_notes
        END
      WHERE id = ${modelId}
    `)
  } else {
    await db.execute(sql`
      UPDATE models SET
        name = coalesce(${data.name ?? null}, name),
        slug = coalesce(${data.name ? slugify(data.name) : null}, slug),
        notes = coalesce(${data.notes ?? null}, notes),
        license = coalesce(${data.license ?? null}, license),
        license_url = coalesce(${data.licenseUrl ?? null}, license_url),
        license_expires_at = coalesce(${data.licenseExpiresAt ?? null}::date, license_expires_at),
        commercial_use = coalesce(${data.commercialUse ?? null}, commercial_use),
        license_notes = coalesce(${data.licenseNotes ?? null}, license_notes)
      WHERE id = ${modelId}
    `)
  }

  if (data.creator) {
    const creator = await db.execute<{ id: string; created: boolean }>(sql`
      INSERT INTO creators (name, slug, public_id)
      VALUES (${data.creator}, ${slugify(data.creator) || 'creator'}, ${nanoid(12)})
      ON CONFLICT (slug) DO UPDATE SET name = creators.name
      RETURNING id, (xmax = 0) AS created
    `)
    if (creator.rows[0]!.created) {
      await recordAudit(db, {
        action: 'creator.created',
        actor: SYSTEM_ACTOR,
        target: { type: 'creator', id: creator.rows[0]!.id, label: data.creator },
        detail: { from: 'sidecar metadata' },
      })
    }
    await db.execute(sql`
      UPDATE models SET creator_id = ${creator.rows[0]!.id} WHERE id = ${modelId}
    `)
    updates.push('creator')
  } else if (overwriteExisting && data.creator === null) {
    await db.execute(sql`UPDATE models SET creator_id = NULL WHERE id = ${modelId}`)
    updates.push('creator')
  }

  if (data.tags !== undefined) {
    if (overwriteExisting) {
      await db.execute(sql`DELETE FROM model_tags WHERE model_id = ${modelId}`)
    }

    for (const name of data.tags) {
      const tag = await db.execute<{ id: string }>(sql`
        INSERT INTO tags (name, slug) VALUES (${name}, ${slugify(name) || 'tag'})
        ON CONFLICT (slug) DO UPDATE SET name = tags.name
        RETURNING id
      `)
      await db.execute(sql`
        INSERT INTO model_tags (model_id, tag_id) VALUES (${modelId}, ${tag.rows[0]!.id})
        ON CONFLICT DO NOTHING
      `)
    }

    if (data.tags.length > 0) {
      updates.push(`${data.tags.length} tags`)
    } else if (overwriteExisting) {
      updates.push('tags')
    }
  }

  if (data.links !== undefined) {
    if (overwriteExisting) {
      await db.execute(sql`DELETE FROM model_links WHERE model_id = ${modelId}`)
    }

    for (const [position, link] of data.links.entries()) {
      let host: string | null = null
      try {
        host = new URL(link.url).hostname
      } catch {
        // Sidecar validation intentionally permits non-URL strings. Preserve
        // the link and simply omit the derived host when it cannot be parsed.
      }

      await db.execute(sql`
        INSERT INTO model_links (model_id, url, title, host, position)
        VALUES (${modelId}, ${link.url}, ${link.title ?? null}, ${host}, ${position})
        ON CONFLICT (model_id, url) DO UPDATE SET
          title = EXCLUDED.title,
          host = EXCLUDED.host,
          position = EXCLUDED.position
      `)
    }

    if (data.links.length > 0) {
      updates.push(`${data.links.length} links`)
    } else if (overwriteExisting) {
      updates.push('links')
    }
  }

  // Only a new model or an explicit restore gets here, so replacing loses nothing.
  if (data.remixOf !== undefined) {
    await restoreRemixSources(db as Database, modelId, data.remixOf)
    if (data.remixOf.length > 0 || overwriteExisting) updates.push('remix sources')
  }

  if (data.previewFile !== undefined) {
    if (data.previewFile === null) {
      await db.execute(sql`UPDATE models SET preview_file_id = NULL WHERE id = ${modelId}`)
      updates.push('preview')
    } else {
      const preview = await db.execute<{ id: string }>(sql`
        SELECT id FROM model_files
        WHERE model_id = ${modelId} AND filename = ${data.previewFile} AND missing_at IS NULL
        LIMIT 1
      `)
      if (preview.rows[0]) {
        await db.execute(sql`
          UPDATE models SET preview_file_id = ${preview.rows[0].id} WHERE id = ${modelId}
        `)
        updates.push('preview')
      }
    }
  }

  return updates.length > 0
}
