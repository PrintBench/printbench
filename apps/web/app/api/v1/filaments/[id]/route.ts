import { ApiError, getFilament } from '@pb/api'
import { listFilaments, listSpools } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { filamentView } from '@/lib/api/serialise'

export const GET = apiRoute(getFilament, async ({ db, params }) => {
  const [filaments, spools] = await Promise.all([listFilaments(db), listSpools(db)])
  const filament = filaments.find((entry) => entry.id === params.id)
  if (!filament) throw new ApiError('not_found')
  return filamentView(filament, spools)
})
