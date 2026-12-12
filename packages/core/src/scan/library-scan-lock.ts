import { setTimeout as delay } from 'node:timers/promises'
import { eq, sql } from 'drizzle-orm'
import { schema } from '@pb/db'
import type { Database } from '@pb/db'

/** A live lease is issued only while this process holds the database lock. */
export interface LibraryScanLock {
  readonly libraryId: string
}
const leases = new WeakMap<LibraryScanLock, Database>()

function libraryScanLockKey(libraryId: string): string {
  return 'printbench:library-scan:' + libraryId
}

export function assertLibraryScanLock(lease: LibraryScanLock, db: Database, libraryId: string) {
  if (lease.libraryId !== libraryId || leases.get(lease) !== db) {
    throw new Error('A live library scan lock is required')
  }
}

/**
 * A scan and publication of imported files share one library-wide mutex across
 * worker processes. The lock connection holds no row changes: normal queries
 * still expose scan/import progress. Try-lock retries release their connection
 * while waiting, so competing scans cannot consume the entire database pool.
 */
export async function withLibraryScanLock<T>(
  db: Database,
  libraryId: string,
  work: (lease: LibraryScanLock) => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  for (;;) {
    signal?.throwIfAborted()
    const result = await db.transaction(async (transaction) => {
      const locked = await transaction.execute<{ acquired: boolean }>(sql`
        SELECT pg_try_advisory_xact_lock(hashtextextended(${libraryScanLockKey(libraryId)}, 0)) AS acquired
      `)
      if (!locked.rows[0]?.acquired) return { acquired: false as const }
      signal?.throwIfAborted()
      const lease = Object.freeze({ libraryId })
      leases.set(lease, db)
      try {
        return { acquired: true as const, value: await work(lease) }
      } finally {
        leases.delete(lease)
      }
    })
    if (result.acquired) return result.value
    await delay(50, undefined, { signal })
  }
}

/**
 * Recover scan history left running after an interrupted process.
 *
 * A running scan must hold the library lock. Only recover its records
 * while holding that same lock, and skip busy libraries without waiting.
 * The lock and history update share one database transaction.
 *
 * No filesystem access or inventory reconciliation is performed here.
 */
export async function recoverInterruptedScans(db: Database): Promise<number> {
  const candidates = await db
    .selectDistinct({ libraryId: schema.scanRuns.libraryId })
    .from(schema.scanRuns)
    .where(eq(schema.scanRuns.status, 'running'))

  let recovered = 0

  for (const { libraryId } of candidates) {
    recovered += await db.transaction(async (transaction) => {
      const locked = await transaction.execute<{ acquired: boolean }>(sql`
        SELECT pg_try_advisory_xact_lock(
          hashtextextended(${libraryScanLockKey(libraryId)}, 0)
        ) AS acquired
      `)

      if (!locked.rows[0]?.acquired) return 0

      const reason =
        'Scan interrupted before completion; recovered after its library lock was released.'

      const result = await transaction.execute(sql`
        UPDATE scan_runs
        SET status = 'failed',
            finished_at = clock_timestamp(),
            errors = (
              CASE
                WHEN errors IS NULL OR errors = 'null'::jsonb
                  THEN '[]'::jsonb
                WHEN jsonb_typeof(errors) = 'array'
                  THEN errors
                ELSE jsonb_build_array(errors)
              END
            ) || jsonb_build_array(jsonb_build_object('reason', ${reason}::text))
        WHERE library_id = ${libraryId}
          AND status = 'running'
      `)

      return result.rowCount ?? 0
    })
  }

  return recovered
}
