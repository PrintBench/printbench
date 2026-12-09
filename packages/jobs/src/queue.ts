import { randomUUID } from 'node:crypto'
import { PgBoss, type Db } from 'pg-boss'
import { JOB, MOVE_PATH_LIMIT, JOB_OPTIONS, payloads, type JobName, type JobPayload } from './names'

/**
 * Job queue, backed by Postgres via pg-boss.
 *
 * Wrapped so nothing else imports pg-boss directly: a breaking change upstream
 * stays contained here, and swapping to another Postgres-backed queue would be
 * a day's work rather than a rewrite.
 *
 * Postgres rather than Redis is the whole point — one piece of infrastructure
 * to run and back up, not two.
 */

export interface QueueOptions {
  connectionString?: string
  schema?: string
}

export type JobHandler<N extends JobName> = (
  payload: JobPayload<N>,
) => Promise<void | Record<string, unknown>>

export class JobQueue {
  private boss: PgBoss
  private started = false
  /** In-flight start, so concurrent callers await one bootstrap, not several. */
  private starting: Promise<void> | undefined

  constructor(private readonly options: QueueOptions = {}) {
    this.boss = this.createBoss()
  }

  private createBoss(): PgBoss {
    const connectionString = this.options.connectionString ?? process.env.DATABASE_URL
    if (!connectionString) throw new Error('DATABASE_URL is not set')

    const boss = new PgBoss({
      connectionString,
      schema: this.options.schema ?? 'pgboss',
      // Warn before the job table becomes a problem nobody is watching for.
      warningQueueSize: 10_000,
    })

    boss.on('error', (error: unknown) => {
      console.error('[queue] pg-boss error:', error)
    })
    return boss
  }

  async start(): Promise<void> {
    if (this.started) return
    /*
     * Two server actions arriving together would otherwise both bootstrap
     * pg-boss and both run createQueue for every job name. Harmless but slow,
     * and it makes the logs look like something is wrong.
     */
    if (this.starting) return this.starting

    this.starting = this.bootstrap()
    try {
      await this.starting
    } finally {
      this.starting = undefined
    }
  }

  private async bootstrap(): Promise<void> {
    await this.boss.start()
    /*
     * Queues must exist before work can be sent to them.
     *
     * Retention is set explicitly per queue rather than left to defaults: a
     * self-hosted instance runs for years and nobody performs maintenance on
     * it, so an unbounded job table is a real failure mode.
     */
    for (const name of Object.values(JOB)) {
      await this.boss.createQueue(name, {
        // Dedupe behaviour. A singletonKey alone does nothing on a standard
        // queue; see the note in names.ts.
        policy: JOB_OPTIONS[name].policy,
        deleteAfterSeconds: 60 * 60 * 12, // completed jobs kept half a day
        retentionSeconds: 60 * 60 * 24 * 3, // unstarted jobs expire after 3 days
        expireInSeconds: 60 * 60 * 2, // a job stuck active for 2h is retried
        retryLimit: 3,
        retryDelay: 30,
        retryBackoff: true,
      })
    }
    this.started = true
  }

  async stop(): Promise<void> {
    if (!this.started) return
    // Let in-flight jobs finish: a scan killed mid-write leaves a partial index.
    await this.boss.stop({ graceful: true, timeout: 30_000 })
    this.started = false
    /*
     * A fresh instance, so the queue can be started again. Restoring a backup
     * pauses work and resumes it in the same process; handlers registered with
     * work() do not survive this and have to be registered again.
     */
    this.boss = this.createBoss()
  }

  /**
   * Discards every job that has not finished.
   *
   * After a restore they name files and libraries from the database that was
   * just replaced. Best effort: the schedules and the reconcile sweep queue
   * whatever the restored data actually needs.
   */
  async discardPending(): Promise<void> {
    this.assertStarted('discard pending jobs')
    for (const name of Object.values(JOB)) {
      await this.boss.deleteQueuedJobs(name).catch((error: unknown) => {
        console.warn(`[queue] could not clear ${name}: ${String(error)}`)
      })
    }
  }

  /**
   * Enqueues a job.
   *
   * `singletonKey` collapses duplicates, so pressing "Scan" three times while a
   * scan is queued does not run three scans.
   */
  /**
   * Fails loudly when the queue has not been started.
   *
   * pg-boss otherwise throws something generic from deep inside, which surfaces
   * as an unexplained job failure. The usual cause is a process holding its own
   * JobQueue while a handler reaches for the getQueue() singleton.
   */
  private assertStarted(operation: string): void {
    if (!this.started) {
      throw new Error(
        `Cannot ${operation}: the job queue has not been started. ` +
          `Call start() first, and make sure the process shares one instance — ` +
          `handlers reach the queue through getQueue().`,
      )
    }
  }

  async send<N extends JobName>(
    name: N,
    payload: JobPayload<N>,
    options: { singletonKey?: string; startAfterSeconds?: number } = {},
  ): Promise<string | null> {
    this.assertStarted(`send ${name}`)
    const parsed = payloads[name].parse(payload)
    return this.sendParsed(name, parsed, options)
  }

  private sendParsed(
    name: JobName,
    data: object,
    options: { singletonKey?: string; startAfterSeconds?: number; db?: Db },
  ) {
    return this.boss.send(name, data, {
      db: options.db,
      priority: JOB_OPTIONS[name].priority ?? 0,
      ...(options.singletonKey ? { singletonKey: options.singletonKey } : {}),
      ...(options.startAfterSeconds ? { startAfter: options.startAfterSeconds } : {}),
      retryLimit: 3,
      retryDelay: 30,
      retryBackoff: true,
      expireInSeconds: 60 * 60 * 6,
    })
  }

  /** Reserve the model and destination path across simultaneous web requests. */
  async sendModelMove(
    input: JobPayload<typeof JOB.modelMove> &
      ({ destinationPath: string } | { indexedPath: string }),
    checkIndexedPath: () => Promise<void>,
  ) {
    this.assertStarted('send a model move')
    const move = payloads[JOB.modelMove].parse({ ...input, moveId: randomUUID() })
    const path = move.destinationPath ?? move.indexedPath
    const schema = this.options.schema ?? 'pgboss'
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(schema)) throw new Error('Invalid queue schema')
    const tx = await this.boss.getDb().beginTransaction!()
    try {
      // All submissions take the model lock first and then the path lock. Workers
      // keep the reservation visible while handing an active move to a delayed job.
      const key = `move:${move.modelId}`
      for (const lock of [key, `move-path:${move.destinationLibraryId}:${path}`]) {
        await tx.db.executeSql('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [lock])
      }
      const { rows } = await tx.db.executeSql(
        `SELECT singleton_key FROM "${schema}".job
         WHERE name = $1 AND state IN ('created', 'retry', 'active')
           AND (singleton_key = $2 OR (data->>'destinationLibraryId' = $3 AND coalesce(data->>'destinationPath', data->>'indexedPath') = $4))
         LIMIT 1`,
        [JOB.modelMove, key, move.destinationLibraryId, path],
      )
      let result: 'queued' | 'model_busy' | 'path_busy'
      if (rows.length) {
        result = rows[0].singleton_key === key ? 'model_busy' : 'path_busy'
      } else {
        // A prior move can finish between the original selection and admission.
        // Check its committed model row after looking for its outstanding job.
        await checkIndexedPath()
        const job = await this.sendParsed(JOB.modelMove, move, { singletonKey: key, db: tx.db })
        result = job ? 'queued' : 'model_busy'
      }
      await tx.commit()
      return result
    } catch (error) {
      await tx.rollback()
      throw error
    }
  }

  /**
   * Which of these libraries a model move still waiting to run involves.
   *
   * A finished move scans both libraries for bookkeeping, but a scan holds the
   * library's lock, so scanning mid-batch makes the next move wait and retry.
   * The worker scans only libraries no queued move still needs.
   */
  async librariesWithQueuedMoves(libraryIds: string[]): Promise<Set<string>> {
    this.assertStarted('look up queued model moves')
    const schema = this.options.schema ?? 'pgboss'
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(schema)) throw new Error('Invalid queue schema')
    const { rows } = await this.boss.getDb().executeSql(
      `SELECT library.id FROM unnest($2::text[]) AS library(id)
       WHERE EXISTS (
         SELECT 1 FROM "${schema}".job
         WHERE name = $1 AND state IN ('created', 'retry')
           AND library.id IN (data->>'sourceLibraryId', data->>'destinationLibraryId'))`,
      [JOB.modelMove, libraryIds],
    )
    return new Set(rows.map((row: { id: string }) => row.id))
  }

  /**
   * Which of these libraries had files moved in or out since a scan of them
   * was last queued.
   *
   * A move that skipped its scans leaves them to whichever move finishes last.
   * If that last move is declined it changed nothing itself, so it scans only
   * libraries an earlier move left owed: scanning after every refusal would
   * hold the lock against the user's next move for no reason.
   */
  async librariesOwedMoveScans(libraryIds: string[]): Promise<Set<string>> {
    this.assertStarted('look up owed move scans')
    const schema = this.options.schema ?? 'pgboss'
    if (!/^[a-zA-Z_][a-zA-Z0-9_]*$/.test(schema)) throw new Error('Invalid queue schema')
    const { rows } = await this.boss.getDb().executeSql(
      `SELECT library.id FROM unnest($2::text[]) AS library(id)
       WHERE EXISTS (
         SELECT 1 FROM "${schema}".job moved
         WHERE moved.name = $1 AND moved.state = 'completed' AND moved.output->>'moved' = 'true'
           AND library.id IN (moved.data->>'sourceLibraryId', moved.data->>'destinationLibraryId')
           -- Started, not completed: a move that queued its own scans finishes after them.
           AND moved.started_on > coalesce(
             (SELECT max(scan.created_on) FROM "${schema}".job scan
              WHERE scan.name = $3 AND scan.data->>'libraryId' = library.id),
             '-infinity'))`,
      [JOB.modelMove, libraryIds, JOB.libraryScan],
    )
    return new Set(rows.map((row: { id: string }) => row.id))
  }

  /** Batched insert. A 50k-file library sends ~100 statements, not 50k. */
  async sendMany<N extends JobName>(name: N, items: JobPayload<N>[]): Promise<void> {
    this.assertStarted(`send ${name}`)
    const CHUNK = 500
    for (let i = 0; i < items.length; i += CHUNK) {
      const batch = items.slice(i, i + CHUNK).map((payload) => ({
        data: payloads[name].parse(payload) as object,
        priority: JOB_OPTIONS[name].priority ?? 0,
        retryLimit: 3,
        retryDelay: 30,
      }))
      await this.boss.insert(name, batch)
    }
  }

  async work<N extends JobName>(name: N, handler: JobHandler<N>): Promise<string> {
    return this.boss.work<object>(
      name,
      { batchSize: 1, pollingIntervalSeconds: 2 },
      async (jobs) => {
        const { data } = jobs[0]!
        // Older bulk jobs pinned the model's own path as destinationPath. Preserve
        // those jobs while verifying the inherited path again before moving files.
        const legacyMove =
          name === JOB.modelMove &&
          !('moveId' in data) &&
          'destinationPath' in data &&
          typeof data.destinationPath === 'string' &&
          data.destinationPath.length > MOVE_PATH_LIMIT
        const payload = payloads[name].parse(
          legacyMove
            ? { ...data, indexedPath: data.destinationPath, destinationPath: undefined }
            : data,
        ) as JobPayload<N>
        return handler(payload)
      },
    )
  }

  /** Registers a cron schedule. Safe to call repeatedly; it upserts. */
  async schedule<N extends JobName>(name: N, cron: string, payload: JobPayload<N>): Promise<void> {
    await this.boss.schedule(name, cron, payloads[name].parse(payload) as object)
  }

  /** Queue depth by state, for the admin health page. */
  async stats(name: JobName): Promise<{ queued: number; active: number; failed: number }> {
    const [snapshot] = await this.boss.getQueueStats(name)
    return {
      queued: snapshot?.queuedCount ?? 0,
      active: snapshot?.activeCount ?? 0,
      failed: snapshot?.failedCount ?? 0,
    }
  }
}

let shared: JobQueue | undefined

/** Process-wide queue. Both web (send) and worker (work) use one instance. */
export function getQueue(): JobQueue {
  shared ??= new JobQueue()
  return shared
}

/**
 * The shared queue, started.
 *
 * The worker starts the queue during boot because it also consumes. The web
 * process only ever sends, has no boot step of its own, and so had no obvious
 * place to start it — which meant every enqueue from a server action threw and
 * was reported as a generic failure. Any web-tier caller should use this.
 *
 * start() is idempotent and races safely, so the cost is paid once per process.
 */
export async function getStartedQueue(): Promise<JobQueue> {
  const queue = getQueue()
  await queue.start()
  return queue
}
