import { z } from 'zod'
import { decodeCursor, keysetPage, listMyLikes } from '@pb/api'
import { listLiked } from '@pb/core'
import { apiRoute, iso } from '@/lib/api/handler'
import { modelSummaryView } from '@/lib/api/serialise'

const likedKey = z.tuple([z.iso.datetime(), z.uuid()])

export const GET = apiRoute(listMyLikes, async ({ db, user, query }) => {
  const after = query.cursor ? decodeCursor(query.cursor, likedKey) : undefined
  const rows = await listLiked(db, user!.id, {
    after: after && { addedAt: new Date(after[0]), modelId: after[1] },
    // One extra row says whether another page follows.
    limit: query.limit + 1,
  })
  const page = keysetPage(rows, query.limit, (row) => [iso(row.addedAt), row.id])
  return {
    data: page.data.map((row) => ({ ...modelSummaryView(row), likedAt: iso(row.addedAt)! })),
    nextCursor: page.nextCursor,
  }
})
