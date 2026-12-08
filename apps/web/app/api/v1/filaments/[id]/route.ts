import { archiveFilament, getFilament, updateFilament } from '@pb/api'
import { archiveFilament as setFilamentArchived, editFilament } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { filamentInput, filamentResponse, filamentTarget, findFilament } from '@/lib/api/filaments'

export const GET = apiRoute(getFilament, async ({ db, params }) => filamentResponse(db, params.id))

export const PATCH = apiRoute(updateFilament, async ({ db, params, body, audit }) => {
  const current = await findFilament(db, params.id)
  const { archived, ...fields } = body
  if (Object.values(fields).some((value) => value !== undefined)) {
    const { id: _id, archived: _archived, ...stored } = current
    await editFilament(db, current.id, filamentInput(stored, fields))
    await audit('filament.updated', filamentTarget(current))
  }
  if (archived !== undefined && archived !== current.archived) {
    await setFilamentArchived(db, current.id, archived)
    await audit(archived ? 'filament.archived' : 'filament.updated', filamentTarget(current))
  }
  return filamentResponse(db, current.id)
})

export const DELETE = apiRoute(archiveFilament, async ({ db, params, audit }) => {
  const current = await findFilament(db, params.id)
  await setFilamentArchived(db, current.id, true)
  await audit('filament.archived', filamentTarget(current))
})
