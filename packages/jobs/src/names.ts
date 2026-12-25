import { z } from 'zod'

/**
 * Job names and payload shapes.
 *
 * Payloads carry ids only, never data. Handlers re-read current state from the
 * database, which is what makes a replayed or duplicated job harmless — and
 * pg-boss, like every at-least-once queue, will occasionally deliver twice.
 */

export const JOB = {
  libraryScan: 'library.scan',
  libraryRemove: 'library.remove',
  makerWorldImport: 'model.import-makerworld',
  modelIndex: 'model.index',
  modelMove: 'model.move',
  modelMerge: 'model.merge',
  fileDigest: 'file.digest',
  fileAnalyze: 'file.analyze',
  fileThumbnail: 'file.thumbnail',
  searchRefresh: 'search.refresh',
  healthDetect: 'health.detect',
  scheduleSweep: 'library.schedule',
  maintReconcile: 'maint.reconcile',
  maintArchive: 'maint.archive',
  filamentCatalogSync: 'filament-catalog.sync',
  backupRun: 'backup.run',
} as const

export type JobName = (typeof JOB)[keyof typeof JOB]

export const MOVE_PATH_LIMIT = 1000

export const payloads = {
  [JOB.makerWorldImport]: z.object({ importId: z.string().uuid() }),
  [JOB.libraryScan]: z.object({
    libraryId: z.string().uuid(),
    mode: z.enum(['fast', 'deep']).default('fast'),
    /** Set only when an admin has confirmed a genuine mass deletion. */
    force: z.boolean().default(false),
    /**
     * Explicitly restore metadata from on-disk sidecars for existing models.
     * Omitted for ordinary scans so stale sidecars cannot overwrite newer DB edits.
     */
    restoreSidecars: z.boolean().optional(),
  }),
  /** What to do is recorded on the library row, so the payload only names it. */
  [JOB.libraryRemove]: z.object({ libraryId: z.string().uuid() }),
  [JOB.modelIndex]: z.object({ modelId: z.string().uuid() }),
  [JOB.modelMove]: z.object({
    sourceLibraryId: z.string().uuid().optional(),
    modelId: z.string().uuid(),
    destinationLibraryId: z.string().uuid(),
    /** Absent means keep the path it already had. */
    destinationPath: z.string().max(MOVE_PATH_LIMIT).optional(),
    /** Reservation for an inherited path. The worker verifies it against the model. */
    indexedPath: z.string().optional(),
    moveId: z.uuid().optional(),
    requestedBy: z.string().optional(),
    modelName: z.string().optional(),
    waitingSince: z.number().int().nonnegative().optional(),
  }),
  [JOB.modelMerge]: z.object({
    /** The listing that stays. */
    modelId: z.string().uuid(),
    /** The listings folded into it. */
    sourceModelIds: z.array(z.string().uuid()).min(1).max(100),
    /** Names the merge across its delayed retries, as a move's does. */
    moveId: z.uuid(),
    requestedBy: z.string().optional(),
    modelName: z.string().optional(),
    waitingSince: z.number().int().nonnegative().optional(),
  }),
  [JOB.fileDigest]: z.object({ fileId: z.string().uuid() }),
  [JOB.fileAnalyze]: z.object({ fileId: z.string().uuid() }),
  [JOB.fileThumbnail]: z.object({ fileId: z.string().uuid() }),
  [JOB.searchRefresh]: z.object({ modelIds: z.array(z.string().uuid()).max(1000) }),
  [JOB.healthDetect]: z
    .object({
      /** Absent means every library. */
      libraryId: z.string().uuid().optional(),
      skipCosmetic: z.boolean().default(false),
    })
    .default({ skipCosmetic: false }),
  [JOB.scheduleSweep]: z.object({}).default({}),
  [JOB.maintReconcile]: z.object({}).default({}),
  [JOB.maintArchive]: z.object({}).default({}),
  [JOB.filamentCatalogSync]: z.object({}).default({}),
  [JOB.backupRun]: z.object({
    trigger: z.enum(['schedule', 'manual']),
    /** The admin who pressed "Back up now", for the run history and audit trail. */
    requestedBy: z.object({ id: z.string().max(200), name: z.string().max(300) }).optional(),
  }),
} as const

export type JobPayload<N extends JobName> = z.infer<(typeof payloads)[N]>

/**
 * Per-queue policy and priority.
 *
 * `policy` matters more than it looks. A `singletonKey` on its own does NOT
 * deduplicate — verified against pg-boss 12 — so a `standard` queue happily
 * accepts five identical scan requests. The policies:
 *
 *   standard  no dedupe
 *   short     at most one QUEUED job per key
 *   singleton at most one ACTIVE job per key
 *   stately   at most one per state: one queued AND one active
 *
 * Library scans use `stately`, which gives the behaviour a user expects from
 * pressing a Scan button repeatedly: the running scan finishes, exactly one
 * more is queued behind it, and the rest collapse.
 *
 * Per-file jobs stay `standard`. Their handlers are idempotent and re-read
 * state, so a duplicate wastes a little work but cannot corrupt anything, and
 * the reconcile sweep depends on being able to re-enqueue freely.
 */
export type QueuePolicy = 'standard' | 'short' | 'singleton' | 'stately'

export const JOB_OPTIONS: Record<
  JobName,
  { concurrency: number; priority?: number; policy: QueuePolicy }
> = {
  [JOB.makerWorldImport]: { concurrency: 1, priority: 9, policy: 'stately' },
  [JOB.libraryScan]: { concurrency: 1, priority: 10, policy: 'stately' },
  /*
   * One at a time and `stately`, like a move, and for the same reason: a
   * replayed removal is not harmless. Deleting a bucket's contents or moving
   * hundreds of models is also not something to run two of side by side.
   */
  [JOB.libraryRemove]: { concurrency: 1, priority: 11, policy: 'stately' },
  [JOB.modelIndex]: { concurrency: 4, priority: 8, policy: 'standard' },
  /*
   * One move at a time, and the highest priority of anything here.
   *
   * Serial because two concurrent moves into the same library can each check
   * a free destination path and then both take it. Highest because a move is
   * the only job in this list a person is sitting and waiting for — everything
   * else fills in behind a page that already renders.
   *
   * `stately` rather than `standard`: a replayed move is not harmless the way
   * a replayed render is. The second run finds the files gone from the source
   * and fails, which is safe but reports a failure for a move that worked.
   */
  [JOB.modelMove]: { concurrency: 1, priority: 12, policy: 'stately' },
  // Moves files and waits on the same library locks as a move, so it runs like one.
  [JOB.modelMerge]: { concurrency: 1, priority: 12, policy: 'stately' },
  // Analysis is cheap and drives visible badges, so it outranks thumbnails.
  [JOB.fileAnalyze]: { concurrency: 2, priority: 6, policy: 'standard' },
  [JOB.fileThumbnail]: { concurrency: 2, priority: 4, policy: 'standard' },
  // Digests only feed dedupe and rename detection; they can wait.
  [JOB.fileDigest]: { concurrency: 4, priority: 2, policy: 'standard' },
  [JOB.searchRefresh]: { concurrency: 2, priority: 7, policy: 'standard' },
  /*
   * Lowest priority and one at a time. Health detection runs nine full-table
   * statements, so two concurrent passes would contend for the same rows to
   * produce the same answer — and nothing user-facing is waiting on it.
   */
  [JOB.healthDetect]: { concurrency: 1, priority: 1, policy: 'stately' },
  /*
   * One sweep at a time. Two concurrent sweeps would both see the same library
   * as due and enqueue it twice — harmless, because library.scan is `stately`
   * and collapses them, but pointless work.
   */
  [JOB.scheduleSweep]: { concurrency: 1, policy: 'stately' },
  // Only ever one maintenance sweep in flight.
  [JOB.maintReconcile]: { concurrency: 1, policy: 'stately' },
  [JOB.maintArchive]: { concurrency: 1, policy: 'stately' },
  /*
   * Enqueued on every boot and after a restore; usually a no-op that reads one
   * row. `short` collapses a second request while one is still queued, and the
   * import itself takes an advisory lock, so overlapping runs are harmless.
   */
  [JOB.filamentCatalogSync]: { concurrency: 1, priority: 3, policy: 'short' },
  /*
   * One at a time: two backups at once would read every table twice and race
   * each other's pruning. `short` rather than `stately`, because a second
   * backup queued behind a running one would be a copy taken a minute later.
   */
  [JOB.backupRun]: { concurrency: 1, priority: 5, policy: 'short' },
}
