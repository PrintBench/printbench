import { positionOf, positionPage, searchModels } from '@pb/api'
import { searchModels as runSearch } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { modelSummaryView } from '@/lib/api/serialise'

export const GET = apiRoute(searchModels, async ({ db, query }) => {
  const offset = positionOf(query)
  const { hits } = await runSearch(db, {
    query: query.q,
    sort: query.sort,
    libraryIds: query.libraryId ? [query.libraryId] : undefined,
    creatorIds: query.creatorId ? [query.creatorId] : undefined,
    tagIds: query.tagId ? [query.tagId] : undefined,
    neverPrinted: query.neverPrinted,
    // One extra row says whether another page follows.
    limit: query.limit + 1,
    offset,
  })
  const page = positionPage(hits, offset, query.limit)
  return {
    data: page.data.map((hit) => ({ ...modelSummaryView(hit), rank: hit.rank })),
    nextCursor: page.nextCursor,
  }
})
