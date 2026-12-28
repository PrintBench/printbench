/**
 * Printers a request can be assigned to: every one on the list. Assigning only
 * records where a job is going, so it does not matter which can be sent files.
 */

import type { Database } from '@pb/db'
import { getPrinterSummary, listPrinterSummaries, type PrinterKind } from './printer-service'

export interface QueuePrinter {
  id: string
  name: string
  kind: PrinterKind
}

/** By name. */
export async function listQueuePrinters(db: Database): Promise<QueuePrinter[]> {
  return (await listPrinterSummaries(db)).map(({ id, name, kind }) => ({ id, name, kind }))
}

export async function resolveQueuePrinter(db: Database, id: string): Promise<QueuePrinter | null> {
  const printer = await getPrinterSummary(db, id)
  return printer && { id: printer.id, name: printer.name, kind: printer.kind }
}
