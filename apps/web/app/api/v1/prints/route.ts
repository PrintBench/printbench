import { z } from 'zod'
import { ApiError, decodeCursor, keysetPage, listPrints } from '@pb/api'
import { listPrints as readPrints, modelIdByPublicId } from '@pb/core'
import { apiRoute, iso } from '@/lib/api/handler'
import { printView } from '@/lib/api/serialise'

const printKey = z.tuple([z.iso.datetime(), z.iso.datetime(), z.uuid()])

export const GET = apiRoute(listPrints, async ({ db, query }) => {
  const modelId = query.modelPublicId ? await modelIdByPublicId(db, query.modelPublicId) : undefined
  if (modelId === null) throw new ApiError('not_found', 'No model has that publicId.')
  const after = query.cursor ? decodeCursor(query.cursor, printKey) : undefined
  const rows = await readPrints(db, {
    modelId,
    status: query.status,
    after: after && {
      sortAt: new Date(after[0]),
      createdAt: new Date(after[1]),
      id: after[2],
    },
    // One extra row says whether another page follows.
    limit: query.limit + 1,
  })
  const page = keysetPage(rows, query.limit, (row) => [
    iso(row.startedAt ?? row.createdAt),
    iso(row.createdAt),
    row.id,
  ])
  return { data: page.data.map(printView), nextCursor: page.nextCursor }
})
