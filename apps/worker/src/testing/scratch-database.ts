import type pg from 'pg'

/**
 * Drops a scratch database that a test created, without killing a client that is still saying
 * goodbye.
 *
 * pool.end() resolves once the pool has *asked* each client to close, not once the sockets are
 * gone, and by then the pool has already detached its error listener. A DROP DATABASE ... WITH
 * (FORCE) landing in that gap terminates a client mid-goodbye; pg reports that as an uncaught
 * 57P01 and Vitest fails the whole run even though every test passed. So wait, briefly, for the
 * database's sessions to leave on their own first.
 *
 * FORCE stays as the backstop. A plain DROP waits forever for a connected backend, and a restore
 * opens connections of its own that no test-owned pool tracks, so a straggler must not hang the
 * suite.
 *
 * Pass the admin pool, not one connected to the database being dropped.
 */
export async function dropScratchDatabase(
  admin: pg.Pool,
  name: string,
  { waitMs = 10_000 }: { waitMs?: number } = {},
): Promise<void> {
  const deadline = Date.now() + waitMs
  while (Date.now() < deadline) {
    const { rows } = await admin.query('SELECT 1 FROM pg_stat_activity WHERE datname = $1', [name])
    if (rows.length === 0) break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`)
}
