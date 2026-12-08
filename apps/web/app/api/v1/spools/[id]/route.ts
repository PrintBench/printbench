import { archiveSpool, updateSpool } from '@pb/api'
import { archiveSpool as setSpoolArchived, editSpool } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { findSpool, spoolInput, spoolResponse, spoolTarget } from '@/lib/api/filaments'

export const PATCH = apiRoute(updateSpool, async ({ db, params, body, audit }) => {
  const current = await findSpool(db, params.id)
  const { archived, ...fields } = body
  if (Object.values(fields).some((value) => value !== undefined)) {
    await editSpool(db, current.id, spoolInput(current, fields))
    await audit('spool.updated', spoolTarget(current))
  }
  if (archived !== undefined && archived !== current.spoolArchived) {
    await setSpoolArchived(db, current.id, archived)
    await audit(archived ? 'spool.archived' : 'spool.updated', spoolTarget(current))
  }
  return spoolResponse(db, current.id)
})

export const DELETE = apiRoute(archiveSpool, async ({ db, params, audit }) => {
  const current = await findSpool(db, params.id)
  await setSpoolArchived(db, current.id, true)
  await audit('spool.archived', spoolTarget(current))
})
