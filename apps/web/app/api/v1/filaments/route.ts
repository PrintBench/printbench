import { listFilaments, namePage } from '@pb/api'
import { listFilaments as readFilaments, listSpools } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { filamentView } from '@/lib/api/serialise'

export const GET = apiRoute(listFilaments, async ({ db, query }) => {
  const [filaments, spools] = await Promise.all([readFilaments(db), listSpools(db)])
  const shown = query.archived ? filaments : filaments.filter((filament) => !filament.archived)
  return namePage(
    shown.map((filament) => filamentView(filament, spools)),
    query,
  )
})
