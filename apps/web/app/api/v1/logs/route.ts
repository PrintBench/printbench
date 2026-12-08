import { decodeCursor, keysetPage, listLogs } from '@pb/api'
import { listLogs as findLogs } from '@pb/core'
import { z } from 'zod'
import { logEntryView } from '@/lib/api/admin'
import { apiRoute } from '@/lib/api/handler'

const logKey = z.number().int().positive()

// Log ids only grow, so the last id seen is a cursor no new line can disturb.
export const GET = apiRoute(listLogs, async ({ db, query }) => {
  const rows = await findLogs(db, {
    minLevel: query.level,
    source: query.process,
    query: query.q,
    beforeId: query.cursor ? decodeCursor(query.cursor, logKey) : undefined,
    limit: query.limit + 1,
  })
  return keysetPage(rows.map(logEntryView), query.limit, (entry) => entry.id)
})
