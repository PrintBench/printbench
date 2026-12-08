import { createFilament, listFilaments, namePage } from '@pb/api'
import { createFilament as addFilament, listFilaments as readFilaments, listSpools } from '@pb/core'
import { filamentResponse, filamentTarget } from '@/lib/api/filaments'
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

export const POST = apiRoute(createFilament, async ({ db, body, audit, setLocation }) => {
  const id = await addFilament(db, body)
  await audit('filament.created', filamentTarget({ id, name: body.name }))
  setLocation(`/filaments/${id}`)
  return filamentResponse(db, id)
})
