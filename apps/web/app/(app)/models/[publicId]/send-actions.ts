'use server'

import { PolicyError, assertCan, listPrinterChoices, sendModelFileToPrinter } from '@pb/core'
import { requireUser } from '@pb/auth'
import { getDb } from '@pb/db'
import { audit } from '@/lib/audit'

type SendResult = { ok: true; message: string } | { ok: false; error: string }

/** Printers reachable from this instance, for the send menu. */
export async function listPrintHosts(): Promise<{ id: string; name: string }[]> {
  try {
    const user = await requireUser()
    assertCan(
      { id: user.id, role: user.role ?? null, banned: user.banned ?? false },
      'printhost:send',
    )
  } catch {
    return []
  }
  return listPrinterChoices(getDb())
}

/**
 * Uploads one sliced file to a configured printer, optionally starting it.
 * See sendModelFileToPrinter in core for why this is not queued.
 */
export async function sendFileToPrinter(
  fileId: string,
  hostId: string,
  startPrint: boolean,
): Promise<SendResult> {
  try {
    const user = await requireUser()
    assertCan(
      { id: user.id, role: user.role ?? null, banned: user.banned ?? false },
      'printhost:send',
    )

    const result = await sendModelFileToPrinter(getDb(), { fileId, hostId, startPrint })
    if (!result.attempted) return { ok: false, error: result.error }

    await audit(
      user,
      'model.sent_to_printer',
      { type: 'model', id: result.model.publicId, label: result.model.name },
      {
        printer: result.printerName,
        file: result.filename,
        startPrint,
        error: result.error,
      },
    )
    if (!result.ok) return { ok: false, error: result.error ?? 'The printer refused the file.' }

    return {
      ok: true,
      message: startPrint
        ? `Sent to ${result.printerName} and started.`
        : `Sent to ${result.printerName}. Start it from the printer.`,
    }
  } catch (error) {
    if (error instanceof PolicyError) return { ok: false, error: 'Not permitted.' }
    return { ok: false, error: 'Could not send the file.' }
  }
}
