'use server'

import { revalidatePath } from 'next/cache'
import {
  MaintenanceError,
  PolicyError,
  assertCan,
  can,
  recordMaintenance,
  setMaintenanceSkipped,
  undoMaintenance,
} from '@pb/core'
import { requireUser } from '@pb/auth'
import { getDb } from '@pb/db'
import { audit } from '@/lib/audit'

type Result = { ok: true } | { ok: false; error: string }

async function requirePermission(action: 'maintenance:log' | 'printer:manage') {
  const user = await requireUser()
  const policyUser = { id: user.id, role: user.role ?? null, banned: user.banned ?? false }
  assertCan(policyUser, action)
  return { user, policyUser }
}

function failure(error: unknown): { ok: false; error: string } {
  if (error instanceof PolicyError) return { ok: false, error: 'Not permitted.' }
  if (error instanceof MaintenanceError) return { ok: false, error: error.message }
  return { ok: false, error: 'Could not save that.' }
}

/** The navigation counts what is due, and it is on every page. */
function refresh() {
  revalidatePath('/', 'layout')
}

/** `doneAt` is an ISO time, or absent for now. */
export async function markDone(
  printerId: string,
  taskIds: string[],
  doneAt?: string,
): Promise<Result> {
  try {
    const { user } = await requirePermission('maintenance:log')
    const { printer, tasks } = await recordMaintenance(getDb(), {
      printerId,
      taskIds,
      userId: user.id,
      ...(doneAt && { doneAt: new Date(doneAt) }),
    })
    await audit(
      user,
      'printer.maintenance_done',
      { type: 'printer', id: printerId, label: printer },
      { tasks },
    )
    refresh()
    return { ok: true }
  } catch (error) {
    return failure(error)
  }
}

export async function undoDone(recordId: string): Promise<Result> {
  try {
    const { user, policyUser } = await requirePermission('maintenance:log')
    const onlyBy = can(policyUser, 'printer:manage') ? null : user.id
    const removed = await undoMaintenance(getDb(), recordId, onlyBy)
    if (!removed) return { ok: false, error: 'That record is not there to remove.' }
    await audit(
      user,
      'printer.maintenance_undone',
      { type: 'printer', id: removed.printerId },
      { task: removed.task },
    )
    refresh()
    return { ok: true }
  } catch (error) {
    return failure(error)
  }
}

export async function setSkipped(
  printerId: string,
  taskId: string,
  skipped: boolean,
): Promise<Result> {
  try {
    const { user } = await requirePermission('printer:manage')
    const { printer, task } = await setMaintenanceSkipped(getDb(), printerId, taskId, skipped)
    await audit(
      user,
      'printer.maintenance_changed',
      { type: 'printer', id: printerId, label: printer },
      { task, needed: !skipped },
    )
    refresh()
    return { ok: true }
  } catch (error) {
    return failure(error)
  }
}
