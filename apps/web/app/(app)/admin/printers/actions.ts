'use server'

import { revalidatePath } from 'next/cache'
import {
  PolicyError,
  PrinterValidationError,
  assertCan,
  createPrinters,
  deletePrinter,
  mergeMonitoredPrinter,
  probePrinter,
  updatePrinter,
  type PrinterInput,
} from '@pb/core'
import { requireUser } from '@pb/auth'
import { getDb } from '@pb/db'
import { audit } from '@/lib/audit'

type Result = { ok: true } | { ok: false; error: string }

export type PrinterFormInput = PrinterInput

const GONE = { ok: false, error: 'That printer no longer exists.' } as const

/** 'printer:manage' is the list itself; anything that uses a connection is 'printhost:manage'. */
async function requireAdmin(action: 'printer:manage' | 'printhost:manage') {
  const user = await requireUser()
  assertCan({ id: user.id, role: user.role ?? null, banned: user.banned ?? false }, action)
  return user
}

function failure(error: unknown, fallback: string): { ok: false; error: string } {
  if (error instanceof PolicyError) return { ok: false, error: 'Not permitted.' }
  if (error instanceof PrinterValidationError) return { ok: false, error: error.message }
  return { ok: false, error: fallback }
}

/** What the audit log says about a printer: never its key. */
function described(input: PrinterInput) {
  return {
    manufacturer: input.manufacturer ?? undefined,
    model: input.model ?? undefined,
    protocol: input.protocol ?? undefined,
  }
}

export async function addPrinters(input: PrinterFormInput, quantity: number): Promise<Result> {
  try {
    const actor = await requireAdmin('printer:manage')
    const created = await createPrinters(getDb(), input, quantity)
    for (const { id, name } of created) {
      await audit(actor, 'printer.created', { type: 'printer', id, label: name }, described(input))
    }
    revalidatePath('/admin/printers')
    return { ok: true }
  } catch (error) {
    return failure(error, 'Could not add the printer.')
  }
}

export async function savePrinter(id: string, input: PrinterFormInput): Promise<Result> {
  try {
    const actor = await requireAdmin('printer:manage')
    if (!(await updatePrinter(getDb(), id, input))) return GONE
    await audit(
      actor,
      'printer.updated',
      { type: 'printer', id, label: input.name.trim() },
      {
        ...described(input),
        // Whether the key changed, never the key.
        apiKeyChanged: input.apiKey !== undefined,
      },
    )
    revalidatePath('/admin/printers')
    return { ok: true }
  } catch (error) {
    return failure(error, 'Could not save the printer.')
  }
}

export async function removePrinter(id: string): Promise<Result> {
  try {
    const actor = await requireAdmin('printer:manage')
    const removed = await deletePrinter(getDb(), id)
    if (!removed) return GONE
    await audit(actor, 'printer.deleted', { type: 'printer', id, label: removed.name })
    revalidatePath('/admin/printers')
    return { ok: true }
  } catch (error) {
    return failure(error, 'Could not remove the printer.')
  }
}

/** Two entries for one machine: one added by hand, one that came from Bambu Cloud. */
export async function mergePrinter(keepId: string, monitoredId: string): Promise<Result> {
  try {
    const actor = await requireAdmin('printhost:manage')
    const { name, merged } = await mergeMonitoredPrinter(getDb(), keepId, monitoredId)
    await audit(actor, 'printer.updated', { type: 'printer', id: keepId, label: name }, { merged })
    revalidatePath('/admin/printers')
    return { ok: true }
  } catch (error) {
    return failure(error, 'Could not combine the printers.')
  }
}

type ProbeResult = { ok: true; version?: string; state?: string } | { ok: false; error: string }

/**
 * Asks the printer whether it is there.
 *
 * Worth its own button: an endpoint typo or a key pasted with trailing
 * whitespace otherwise only shows up when someone tries to send a real print,
 * at which point the failure looks like our fault.
 */
export async function testPrinter(id: string): Promise<ProbeResult> {
  try {
    await requireAdmin('printhost:manage')

    // Also records when it last answered, so the list can show it without probing each one.
    const status = await probePrinter(getDb(), id)
    if (!status) return GONE
    if (status === 'no-connection') return { ok: false, error: 'It has no address to test.' }

    revalidatePath('/admin/printers')

    return status.ok
      ? { ok: true, version: status.version, state: status.state }
      : { ok: false, error: status.error ?? 'The printer did not answer.' }
  } catch (error) {
    return failure(error, 'Could not reach the printer.')
  }
}
