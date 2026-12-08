import { listCreators, namePage } from '@pb/api'
import { listCreators as readCreators } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { creatorView } from '@/lib/api/serialise'

export const GET = apiRoute(listCreators, async ({ db, query }) =>
  namePage((await readCreators(db)).map(creatorView), query),
)
