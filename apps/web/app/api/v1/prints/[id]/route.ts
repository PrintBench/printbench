import { deletePrint, getPrint, updatePrint } from '@pb/api'
import { deletePrint as removePrint, updatePrint as changePrint, type PrintRun } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { findPrint, assertFileOfModel, printEntryFromBody } from '@/lib/api/prints'
import { printView } from '@/lib/api/serialise'

const modelTarget = (print: PrintRun) => ({
  type: 'model',
  id: print.modelPublicId,
  label: print.modelName,
})

export const GET = apiRoute(getPrint, async ({ db, params }) => {
  return printView(await findPrint(db, params.id))
})

export const PATCH = apiRoute(updatePrint, async ({ db, params, body, user, audit }) => {
  const before = await findPrint(db, params.id)
  await assertFileOfModel(db, before.modelId, body.fileId)

  // The actor is passed so spool stock moved by the edit is attributed.
  await changePrint(db, before.id, printEntryFromBody(body), user!.id)
  const after = await findPrint(db, before.id)

  const finished = before.status === 'in_progress' && after.status !== 'in_progress'
  await audit(finished ? 'print.completed' : 'print.updated', modelTarget(after), {
    status: after.status,
  })
  return printView(after)
})

export const DELETE = apiRoute(deletePrint, async ({ db, params, user, audit }) => {
  const print = await findPrint(db, params.id)
  // Gives any filament it used back to its spools, as deleting from the model page does.
  await removePrint(db, print.id, user!.id)
  await audit('print.deleted', modelTarget(print))
})
