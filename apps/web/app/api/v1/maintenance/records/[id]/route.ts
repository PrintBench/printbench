import { ApiError, undoMaintenance } from '@pb/api'
import { can, undoMaintenance as removeRecord } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'

export const DELETE = apiRoute(undoMaintenance, async ({ db, params, user, audit }) => {
  const onlyBy = can(user!, 'printer:manage') ? null : user!.id
  const removed = await removeRecord(db, params.id, onlyBy)
  if (!removed) throw new ApiError('not_found', 'That record is not there to remove.')
  await audit(
    'printer.maintenance_undone',
    { type: 'printer', id: removed.printerId },
    { task: removed.task },
  )
})
