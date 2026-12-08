/**
 * Cursor pagination.
 *
 * Cursors, not offsets: an offset moves under a client's feet when a scan adds
 * models mid-walk, and costs Postgres more on every later page. A cursor is an
 * opaque string to the client; inside it is whatever keyset the endpoint
 * sorts by.
 */

import { z } from 'zod'
import { ApiError } from './errors'

export const DEFAULT_PAGE_SIZE = 50
/** Kept below the 200-row caps in core's list queries, which each page asks one row past. */
export const MAX_PAGE_SIZE = 100

export const pageQuerySchema = z.object({
  limit: z.coerce.number().int().min(1).max(MAX_PAGE_SIZE).default(DEFAULT_PAGE_SIZE),
  cursor: z.string().max(512).optional(),
})

export type PageQuery = z.infer<typeof pageQuerySchema>

/** The envelope every list endpoint returns. */
export function pageSchema<T extends z.ZodType>(item: T) {
  return z.object({
    data: z.array(item),
    /** Pass as `cursor` to get the next page; null on the last one. */
    nextCursor: z.string().nullable(),
  })
}

export function encodeCursor(value: unknown): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
}

/** Decodes and validates a cursor, answering 400 for anything not minted by encodeCursor. */
export function decodeCursor<T extends z.ZodType>(cursor: string, shape: T): z.infer<T> {
  try {
    const parsed = shape.safeParse(JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8')))
    if (parsed.success) return parsed.data
  } catch {
    // Fall through to the same answer as a well-formed but wrong cursor.
  }
  throw new ApiError('bad_request', 'That cursor is not valid. Start again without one.')
}

/**
 * A page from rows fetched with `limit + 1`: the extra row only says another
 * page follows, and the cursor is the key of the last row returned.
 */
export function keysetPage<T, K>(rows: readonly T[], limit: number, keyOf: (row: T) => K) {
  const data = rows.slice(0, limit)
  const last = data.at(-1)
  return {
    data,
    nextCursor: rows.length > limit && last !== undefined ? encodeCursor(keyOf(last)) : null,
  }
}

const nameKey = z.tuple([z.string(), z.string()])

/**
 * Pages a list already held in memory, ordered by name then id.
 *
 * For small lists the services return whole (creators, tags, collections,
 * filaments). Keyed by (name, id) rather than position, so a cursor still
 * lands in the right place after something is added.
 */
export function namePage<T extends { name: string; id: string }>(
  items: readonly T[],
  query: PageQuery,
) {
  const sorted = [...items].sort((a, b) => compareText(a.name, b.name) || compareText(a.id, b.id))
  const after = query.cursor ? decodeCursor(query.cursor, nameKey) : null
  const start = after
    ? sorted.findIndex(
        (item) => (compareText(item.name, after[0]) || compareText(item.id, after[1])) > 0,
      )
    : 0
  const rest = start < 0 ? [] : sorted.slice(start)
  return keysetPage(rest, query.limit, (item) => [item.name, item.id])
}

function compareText(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0
}

const positionKey = z.object({ at: z.number().int().min(0).max(100_000) })

/**
 * The offset a position cursor names, for lists whose order is not stable
 * enough for a keyset: search results by rank, and the queue, whose order
 * changes as work is done. Still opaque, so such an endpoint can move to a
 * keyset later without breaking clients.
 */
export function positionOf(query: PageQuery): number {
  return query.cursor ? decodeCursor(query.cursor, positionKey).at : 0
}

/** The page at `offset` from rows fetched with `limit + 1`. */
export function positionPage<T>(rows: readonly T[], offset: number, limit: number) {
  return {
    data: rows.slice(0, limit),
    nextCursor: rows.length > limit ? encodeCursor({ at: offset + limit }) : null,
  }
}
