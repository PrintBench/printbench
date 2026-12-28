import { ApiError, recordMaintenance } from '@pb/api'
import {
  getPrinterSummary,
  listPrinterMaintenance,
  recordMaintenance as saveRecord,
} from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { maintenanceView } from '@/lib/api/serialise'

export const POST = apiRoute(recordMaintenance, async ({ db, body, user, audit }) => {
  const { printerId, taskIds, doneAt } = body
  if (!(await getPrinterSummary(db, printerId))) {
    throw new ApiError('validation_failed', 'No printer has that id.')
  }
  const { printer, tasks } = await saveRecord(db, {
    printerId,
    taskIds,
    userId: user!.id,
    ...(doneAt && { doneAt: new Date(doneAt) }),
  })
  await audit(
    'printer.maintenance_done',
    { type: 'printer', id: printerId, label: printer },
    { tasks },
  )
  const after = (await listPrinterMaintenance(db)).find(({ id }) => id === printerId)
  if (!after) throw new ApiError('not_found')
  return maintenanceView(after, user!)
})
