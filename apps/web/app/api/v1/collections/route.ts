import { listCollections, namePage } from '@pb/api'
import { listCollections as readCollections } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { collectionView } from '@/lib/api/serialise'

export const GET = apiRoute(listCollections, async ({ db, query }) =>
  namePage((await readCollections(db)).map(collectionView), query),
)
