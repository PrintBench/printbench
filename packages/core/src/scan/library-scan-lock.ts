import { setTimeout as delay } from 'node:timers/promises'
import { sql } from 'drizzle-orm'
import type { Database } from '@pb/db'

/** A live lease is issued only while this process holds the database lock. */
export interface LibraryScanLock {
  readonly libraryId: string
}
const leases = new WeakMap<LibraryScanLock, Database>()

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
  return withLibraryScanLocks(
    db,
    [libraryId],
    async () => {
      const lease = Object.freeze({ libraryId })
      leases.set(lease, db)
      try {
        return await work(lease)
      } finally {
        leases.delete(lease)
      }
    },
    signal,
  )
}

/** Hold both ends of a move so a scan queued by the preceding move cannot index half its files. */
export async function withLibraryScanLocks<T>(
  db: Database,
  libraryIds: string[],
  work: () => Promise<T>,
  signal?: AbortSignal,
): Promise<T> {
  for (;;) {
    signal?.throwIfAborted()
    const result = await tryWithLibraryScanLocks(db, libraryIds, work, signal)
    if (result.acquired) return result.value
    await delay(50, undefined, { signal })
  }
}

/** A contended move gives the worker slot back to the queue after one attempt. */
export async function tryWithLibraryScanLocks<T>(
  db: Database,
  libraryIds: string[],
  work: () => Promise<T>,
  signal?: AbortSignal,
) {
  const ids = [...new Set(libraryIds)].sort()
  return db.transaction(async (transaction) => {
    for (const libraryId of ids) {
      const locked = await transaction.execute<{ acquired: boolean }>(sql`
          SELECT pg_try_advisory_xact_lock(hashtextextended(${'printbench:library-scan:' + libraryId}, 0)) AS acquired
        `)
      if (!locked.rows[0]?.acquired) return { acquired: false as const }
    }
    signal?.throwIfAborted()
    return { acquired: true as const, value: await work() }
  })
}
