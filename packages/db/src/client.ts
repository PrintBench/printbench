import { drizzle } from 'drizzle-orm/node-postgres'
import pg from 'pg'
import * as schema from './schema/index'

export type Database = ReturnType<typeof createDb>['db']

/**
 * Postgres returns bigint as a string to avoid precision loss. Our bigint
 * columns hold file sizes and epoch milliseconds, both far inside JS safe
 * integer range, so parse them to numbers and spare every call site a
 * BigInt conversion.
 */
pg.types.setTypeParser(pg.types.builtins.INT8, (v) => Number(v))

/**
 * Trigram threshold for the `<%` typo-tolerant match used by search.
 *
 * 0.5 catches dropped, doubled and wrong letters. It does NOT catch
 * transpositions ("dargon" for "dragon"), which share too few trigrams —
 * measured at 0.286. Lowering the threshold to catch those admits noise, so
 * search handles transpositions another way.
 */
export const WORD_SIMILARITY_THRESHOLD = 0.5

/**
 * Settings every pooled connection starts with.
 *
 * These must be set per connection, not per query: a plain `SET` before a
 * query only reaches whichever pooled connection that statement happened to
 * run on, so the next query — a facet count, say — can land on a connection
 * still at Postgres's default and quietly match nothing.
 *
 * Values are interpolated because SET does not accept bind parameters; they
 * are module constants, and the guard makes that explicit.
 */
function sessionSettingsSql(): string {
  const value = WORD_SIMILARITY_THRESHOLD
  if (!Number.isFinite(value) || value < 0 || value > 1) {
    throw new Error(`Invalid trigram threshold: ${value}`)
  }
  return `SET pg_trgm.word_similarity_threshold = ${value}`
}

let cached: { pool: pg.Pool; db: ReturnType<typeof drizzle<typeof schema>> } | undefined

export function createDb(connectionString = process.env.DATABASE_URL) {
  if (!connectionString) {
    throw new Error('DATABASE_URL is not set. Copy .env.example to .env and fill it in.')
  }

  const settings = sessionSettingsSql()
  const pool = new pg.Pool({
    connectionString,
    max: Number(process.env.DATABASE_POOL_MAX ?? 10),
    idleTimeoutMillis: 30_000,
    /*
     * The pool waits for this before handing a new connection out, so the
     * settings are in place before the first real query and nothing queues
     * behind them. Firing the SET from the `connect` event instead left it
     * running when that first query arrived: pg logs a deprecation warning for
     * that at every startup, and pg 9 stops queueing such queries at all.
     * If the SET fails, the connection is closed and the error goes to
     * whoever asked for it, rather than a connection serving search without
     * its threshold.
     */
    onConnect: async (client) => {
      await client.query(settings)
    },
  })

  return { pool, db: drizzle(pool, { schema }) }
}

/**
 * Process-wide singleton. Both the web and worker processes are long-lived, so
 * a single pool per process is what we want.
 */
export function getDb() {
  cached ??= createDb()
  return cached.db
}

export function getPool() {
  cached ??= createDb()
  return cached.pool
}

export async function closeDb() {
  await cached?.pool.end()
  cached = undefined
}
