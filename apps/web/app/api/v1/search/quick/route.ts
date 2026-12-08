import { quickSearch } from '@pb/api'
import { quickSearch as runQuickSearch } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'

export const GET = apiRoute(quickSearch, async ({ db, query }) => ({
  data: (await runQuickSearch(db, query.q, query.limit)).map((hit) => ({
    kind: hit.kind,
    id: hit.id,
    publicId: hit.publicId,
    label: hit.label,
    detail: hit.detail,
  })),
}))
