import { getProblemSummary } from '@pb/api'
import { problemSummary } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'

export const GET = apiRoute(getProblemSummary, async ({ db, query }) => ({
  data: await problemSummary(db, query.libraryId),
}))
