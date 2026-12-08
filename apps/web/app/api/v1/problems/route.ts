import { listProblems, positionOf, positionPage } from '@pb/api'
import { listProblems as findProblems } from '@pb/core'
import { problemView } from '@/lib/api/admin'
import { apiRoute } from '@/lib/api/handler'

// Problems are resolved and raised as the health check runs, so a position
// cursor: the list has no key that stays put between pages.
export const GET = apiRoute(listProblems, async ({ db, query }) => {
  const offset = positionOf(query)
  const rows = await findProblems(db, {
    kind: query.kind,
    severity: query.severity,
    libraryId: query.libraryId,
    includeIgnored: query.ignored ?? false,
    limit: query.limit + 1,
    offset,
  })
  return positionPage(rows.map(problemView), offset, query.limit)
})
