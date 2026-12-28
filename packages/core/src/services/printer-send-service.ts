/**
 * Sending a model's sliced file to a configured printer.
 *
 * Lifted from the model page's server action so the public API can send
 * exactly as the "Send to printer" button does. The caller checks
 * 'printhost:send' and records the audit event.
 */

import { eq, isNotNull } from 'drizzle-orm'
import { schema, type Database } from '@pb/db'
import { emitEvent } from '../webhooks/emit'
import { decryptSecret } from '../security/secret-box'
import { createStorageAdapter } from '../storage/factory'
import type { StorageAdapter } from '../storage/types'
import { canSendToPrinter, probeHost, sendToPrinter, type HostStatus } from './print-hosts'
import { byPrinterName } from './printer-fields'
import { resolveLibraryLocation } from './s3-connection-service'

/**
 * A sliced file is tens of megabytes at worst. Anything larger is not gcode,
 * and buffering it to push at a Raspberry Pi would be a mistake in both places.
 */
export const MAX_SEND_BYTES = 256 * 1024 * 1024

/** Printers that can be sent a file, by name. Never their endpoints or credentials. */
export async function listPrinterChoices(db: Database): Promise<{ id: string; name: string }[]> {
  const printers = await db
    .select({ id: schema.printHosts.id, name: schema.printHosts.name })
    .from(schema.printHosts)
    .where(isNotNull(schema.printHosts.endpoint))
    .orderBy(schema.printHosts.id)
  return printers.sort(byPrinterName)
}

export type PrinterSendResult =
  /** Refused before anything was sent: nothing reached the printer. */
  | { attempted: false; error: string }
  /** The printer was contacted; `ok` is whether it accepted the file. */
  | {
      attempted: true
      ok: boolean
      error?: string
      printerName: string
      filename: string
      model: { publicId: string; name: string }
    }

/**
 * Uploads one sliced file to a printer, optionally starting it.
 *
 * Synchronous rather than queued, deliberately. The transfer is small and
 * quick, and the answers that matter (wrong API key, printer already printing,
 * host switched off) are only useful if whoever asked sees them. Queued, they
 * would land in a log nobody reads.
 */
export async function sendModelFileToPrinter(
  db: Database,
  input: { fileId: string; hostId: string; startPrint: boolean },
): Promise<PrinterSendResult> {
  const [host] = await db
    .select()
    .from(schema.printHosts)
    .where(eq(schema.printHosts.id, input.hostId))
    .limit(1)
  if (!host) return { attempted: false, error: 'That printer is no longer configured.' }
  if (!host.endpoint || !host.protocol) {
    return {
      attempted: false,
      error: `${host.name} has no network address, so nothing can be sent.`,
    }
  }

  const [row] = await db
    .select({ file: schema.modelFiles, model: schema.models, library: schema.libraries })
    .from(schema.modelFiles)
    .innerJoin(schema.models, eq(schema.models.id, schema.modelFiles.modelId))
    .innerJoin(schema.libraries, eq(schema.libraries.id, schema.models.libraryId))
    .where(eq(schema.modelFiles.id, input.fileId))
    .limit(1)

  if (!row || row.file.missingAt) {
    return { attempted: false, error: 'That file is no longer on disk.' }
  }
  if (!canSendToPrinter(row.file.extension)) {
    return {
      attempted: false,
      error: 'Only sliced files can be sent. Open the mesh in a slicer first.',
    }
  }

  const storage = createStorageAdapter(await resolveLibraryLocation(db, row.library))

  // A model that is a single loose file has no folder of its own.
  const relativePath = row.model.isFileModel
    ? row.model.path
    : `${row.model.path}/${row.file.filename}`

  const info = await storage.stat(relativePath).catch(() => null)
  if (!info) return { attempted: false, error: 'That file is no longer on disk.' }
  if (info.size > MAX_SEND_BYTES) {
    return { attempted: false, error: 'That file is too large to send to a printer.' }
  }

  const data = await readAll(storage, relativePath)
  const filename = row.file.filename.split('/').pop() ?? 'print.gcode'

  const result = await sendToPrinter(
    {
      id: host.id,
      name: host.name,
      protocol: host.protocol,
      endpoint: host.endpoint,
      apiKey: decryptSecret(host.credentials),
    },
    { filename, data },
    { startPrint: input.startPrint },
  )
  if (result.ok) {
    await emitEvent(db, 'printer.job_sent', {
      id: host.id,
      href: `/api/v1/printers/${host.id}`,
      printerName: host.name,
      fileId: input.fileId,
      modelPublicId: row.model.publicId,
      filename,
      started: input.startPrint,
    })
  }

  return {
    attempted: true,
    ok: result.ok,
    error: result.ok ? undefined : result.error,
    printerName: host.name,
    filename,
    model: { publicId: row.model.publicId, name: row.model.name },
  }
}

async function readAll(
  storage: StorageAdapter,
  relativePath: string,
): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Buffer[] = []
  for await (const chunk of await storage.createReadStream(relativePath)) {
    chunks.push(chunk as Buffer)
  }

  /*
   * Copied into a plain ArrayBuffer rather than handed over as-is. A Buffer is
   * a view onto Node's shared allocation pool, so its bytes are not necessarily
   * the whole buffer, and its type admits SharedArrayBuffer, which fetch will
   * not take as a body.
   */
  const joined = Buffer.concat(chunks)
  const copy = new Uint8Array(new ArrayBuffer(joined.byteLength))
  copy.set(joined)
  return copy
}

/**
 * Asks a printer whether it is there, and records when it last answered so
 * lists can show it without probing every printer on each view.
 *
 * Null when no printer has that id, and 'no-connection' when it has no
 * address. For a Bambu printer, `readBambuPrinterReport` can still answer.
 */
export async function probePrinter(
  db: Database,
  id: string,
  probe: typeof probeHost = probeHost,
): Promise<HostStatus | 'no-connection' | null> {
  const [host] = await db
    .select()
    .from(schema.printHosts)
    .where(eq(schema.printHosts.id, id))
    .limit(1)
  if (!host) return null
  if (!host.endpoint || !host.protocol) return 'no-connection'

  const status = await probe({
    id: host.id,
    name: host.name,
    protocol: host.protocol,
    endpoint: host.endpoint,
    apiKey: decryptSecret(host.credentials),
  })
  await db
    .update(schema.printHosts)
    .set({ lastSeenOk: status.ok ? new Date() : host.lastSeenOk, updatedAt: new Date() })
    .where(eq(schema.printHosts.id, id))
  return status
}
