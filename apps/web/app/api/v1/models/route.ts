import { z } from 'zod'
import { decodeCursor, keysetPage, listModels } from '@pb/api'
import { listModelPage } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { modelRowView } from '@/lib/api/serialise'

const nameKey = z.tuple([z.string(), z.uuid()])

export const GET = apiRoute(listModels, async ({ db, query }) => {
  const after = query.cursor ? decodeCursor(query.cursor, nameKey) : undefined
  const { rows } = await listModelPage(db, {
    after: after && { name: after[0], id: after[1] },
    // One extra row says whether another page follows.
    limit: query.limit + 1,
    filter: {
      libraryId: query.libraryId,
      creatorId: query.creatorId,
      tagId: query.tagId,
      collectionId: query.collectionId,
    },
  })
  const page = keysetPage(rows, query.limit, (row) => [row.name, row.id])
  return { data: page.data.map(modelRowView), nextCursor: page.nextCursor }
})
