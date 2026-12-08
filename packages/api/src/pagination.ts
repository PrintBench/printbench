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
export const MAX_PAGE_SIZE = 200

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
