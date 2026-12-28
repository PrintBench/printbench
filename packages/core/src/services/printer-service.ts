/**
 * The printers people own.
 *
 * A printer needs only a name. Being able to send it files is an extra, so a
 * farm can list every machine and say which one a job is on or came off,
 * whether or not PrintBench can reach it.
 */

import { and, eq, sql } from 'drizzle-orm'
import { schema, type Database } from '@pb/db'
import { findMaintenanceSchedule } from '@pb/printer-catalog/maintenance'
import { DEMO_UNAVAILABLE, isDemoMode } from '../config/demo'
import { encryptSecret } from '../security/secret-box'
import { isValidEndpoint, type PrintHostProtocol } from './print-hosts'
import {
  BAMBU_MANUFACTURER,
  MAX_PRINTER_NAME,
  MAX_PRINTERS_AT_ONCE,
  byPrinterName,
  findCatalogPrinter,
  freeName,
  numberedNames,
  type PrinterKind,
} from './printer-fields'

export type { PrinterKind } from './printer-fields'

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]
type Reader = Pick<Database, 'execute'>

const PROTOCOLS: readonly PrintHostProtocol[] = ['octoprint', 'moonraker', 'prusalink']

export class PrinterValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'PrinterValidationError'
  }
}

export interface PrinterInput {
  name: string
  manufacturer?: string | null
  model?: string | null
  /** Blank or absent for a printer PrintBench only refers to. */
  endpoint?: string | null
  /** Needed with an endpoint, ignored without one. */
  protocol?: PrintHostProtocol | null
  /** Undefined leaves the stored key alone; an empty string clears it. */
  apiKey?: string
}

/** What anyone who can browse may see: never the address, the key or the serial number. */
export interface PrinterSummary {
  id: string
  name: string
  manufacturer: string | null
  model: string | null
  kind: PrinterKind
  protocol: PrintHostProtocol | null
  lastSeenOk: Date | null
}

export interface ManagedPrinter extends PrinterSummary {
  endpoint: string | null
  hasApiKey: boolean
  /** Followed through Bambu Cloud, whether or not it also has an address. */
  monitored: boolean
  openRequests: number
  prints: number
}

/** `h` is the printer; `b` is there when an admin has chosen to follow it through Bambu Cloud. */
const FROM_PRINTERS = sql.raw(`print_hosts h
  LEFT JOIN bambu_cloud_printers b ON b.serial = h.bambu_serial AND b.selected`)
const KIND = sql.raw(`CASE WHEN h.endpoint IS NOT NULL THEN 'network'
  WHEN b.id IS NOT NULL THEN 'bambu' ELSE 'reference' END`)

/* ------------------------------------------------------------------ *
 * Reading
 * ------------------------------------------------------------------ */

type SummaryRow = {
  id: string
  name: string
  manufacturer: string | null
  model: string | null
  kind: PrinterKind
  protocol: PrintHostProtocol | null
  last_seen_ok: string | null
}

const SUMMARY = sql`h.id, h.name, h.manufacturer, h.model, ${KIND} AS kind, h.protocol, h.last_seen_ok`

function toSummary(row: SummaryRow): PrinterSummary {
  return {
    id: row.id,
    name: row.name,
    manufacturer: row.manufacturer,
    model: row.model,
    kind: row.kind,
    protocol: row.protocol,
    lastSeenOk: row.last_seen_ok ? new Date(row.last_seen_ok) : null,
  }
}

/** By name. */
export async function listPrinterSummaries(db: Reader): Promise<PrinterSummary[]> {
  const rows = await db.execute<SummaryRow>(sql`
    SELECT ${SUMMARY} FROM ${FROM_PRINTERS} ORDER BY h.id`)
  return rows.rows.map(toSummary).sort(byPrinterName)
}

export async function getPrinterSummary(db: Reader, id: string): Promise<PrinterSummary | null> {
  const rows = await db.execute<SummaryRow>(sql`
    SELECT ${SUMMARY} FROM ${FROM_PRINTERS} WHERE h.id = ${id}`)
  return rows.rows[0] ? toSummary(rows.rows[0]) : null
}

/** Everything the Printers screen shows. For admins: it includes addresses. */
export async function listManagedPrinters(db: Database): Promise<ManagedPrinter[]> {
  const rows = await db.execute<
    SummaryRow & {
      endpoint: string | null
      has_api_key: boolean
      monitored: boolean
      open_requests: number
      prints: number
    }
  >(sql`
    SELECT ${SUMMARY}, h.endpoint, h.credentials IS NOT NULL AS has_api_key,
           b.id IS NOT NULL AS monitored,
           (SELECT count(*) FROM print_requests r
             WHERE r.print_host_id = h.id AND r.status NOT IN ('done', 'cancelled'))::int
             AS open_requests,
           (SELECT count(*) FROM print_runs p WHERE p.print_host_id = h.id)::int AS prints
    FROM ${FROM_PRINTERS} ORDER BY h.id`)
  const printers = rows.rows.map((row) => ({
    ...toSummary(row),
    endpoint: row.endpoint,
    hasApiKey: row.has_api_key,
    monitored: row.monitored,
    openRequests: row.open_requests,
    prints: row.prints,
  }))
  return printers.sort(byPrinterName)
}

/**
 * The one printer a typed name can only mean, or null.
 *
 * Names are kept unique as printers are added, but a list from before that may
 * hold two the same, and then the name does not say which.
 */
export async function findPrinterByName(
  db: Reader,
  name: string,
): Promise<Pick<PrinterSummary, 'id' | 'name' | 'manufacturer' | 'model'> | null> {
  const rows = await db.execute<{
    id: string
    name: string
    manufacturer: string | null
    model: string | null
  }>(sql`
    SELECT id, name, manufacturer, model FROM print_hosts WHERE lower(btrim(name)) = lower(btrim(${name})) LIMIT 2`)
  return rows.rows.length === 1 ? rows.rows[0]! : null
}

/* ------------------------------------------------------------------ *
 * Writing
 * ------------------------------------------------------------------ */

/** One change to the list at a time, so two people cannot both take a name. */
async function lockPrinters(tx: Transaction) {
  await tx.execute(sql`SELECT pg_advisory_xact_lock(hashtext('printbench:printers'))`)
}

function clean(input: PrinterInput) {
  const name = input.name.trim()
  if (!name) throw new PrinterValidationError('Give the printer a name.')
  if (name.length > MAX_PRINTER_NAME) {
    throw new PrinterValidationError(`Keep the name to ${MAX_PRINTER_NAME} characters.`)
  }
  const manufacturer = input.manufacturer?.trim().slice(0, MAX_PRINTER_NAME) || null
  const model = input.model?.trim().slice(0, MAX_PRINTER_NAME) || null

  const endpoint = input.endpoint?.trim().replace(/\/+$/, '') || null
  if (!endpoint) {
    if (input.apiKey) {
      throw new PrinterValidationError('An API key needs an address to go with it.')
    }
    return { name, manufacturer, model, endpoint: null, protocol: null }
  }
  // Visitors may keep a list of printers, but never say where the server connects.
  if (isDemoMode()) throw new PrinterValidationError(DEMO_UNAVAILABLE)
  if (!isValidEndpoint(endpoint)) {
    throw new PrinterValidationError(
      'The address must be a full http or https URL, such as http://octopi.local.',
    )
  }
  if (!input.protocol || !PROTOCOLS.includes(input.protocol)) {
    throw new PrinterValidationError('Choose the software the printer runs.')
  }
  return { name, manufacturer, model, endpoint, protocol: input.protocol }
}

async function namesInUse(tx: Transaction): Promise<string[]> {
  return (await tx.select({ name: schema.printHosts.name }).from(schema.printHosts)).map(
    ({ name }) => name,
  )
}

async function assertNameFree(tx: Transaction, name: string, exceptId?: string) {
  const rows = await tx.execute(sql`
    SELECT 1 FROM print_hosts WHERE lower(btrim(name)) = lower(btrim(${name}))
      ${exceptId ? sql`AND id <> ${exceptId}` : sql``} LIMIT 1`)
  if (rows.rows.length > 0) {
    throw new PrinterValidationError(`You already have a printer called ${name}.`)
  }
}

/** Prints logged under this name before the printer was on the list came off it. */
async function adoptPrints(tx: Transaction, id: string, name: string) {
  await tx.execute(sql`
    UPDATE print_runs SET print_host_id = ${id}
    WHERE print_host_id IS NULL AND lower(btrim(printer_name)) = lower(btrim(${name}))`)
}

/** Several at once are numbered, and cannot have an address: it would be the same one. */
export async function createPrinters(
  db: Database,
  input: PrinterInput,
  quantity = 1,
): Promise<{ id: string; name: string }[]> {
  if (!Number.isInteger(quantity) || quantity < 1 || quantity > MAX_PRINTERS_AT_ONCE) {
    throw new PrinterValidationError(
      `Add between 1 and ${MAX_PRINTERS_AT_ONCE} printers at a time.`,
    )
  }
  const printer = clean(input)
  if (quantity > 1 && printer.endpoint) {
    throw new PrinterValidationError('Add printers with an address one at a time.')
  }

  return db.transaction(async (tx) => {
    await lockPrinters(tx)
    const names = numberedNames(printer.name, quantity, await namesInUse(tx))
    if (quantity === 1) await assertNameFree(tx, printer.name)
    const created = await tx
      .insert(schema.printHosts)
      .values(
        names.map((name) => ({
          ...printer,
          name,
          // Encrypted at rest: a database dump should not hand over every printer.
          credentials: input.apiKey ? encryptSecret(input.apiKey) : null,
        })),
      )
      .returning({ id: schema.printHosts.id, name: schema.printHosts.name })
    for (const { id, name } of created) await adoptPrints(tx, id, name)
    return created
  })
}

/**
 * A printer whose model has just been filled in, or put right, has a different
 * schedule. Counting it from when the printer was listed could make all of it
 * due at once. Null when the change makes no difference.
 */
function restartedMaintenance(
  before: { manufacturer: string | null; model: string | null },
  after: { manufacturer: string | null; model: string | null },
): { maintenanceSince: Date } | null {
  const schedule = findMaintenanceSchedule(after.manufacturer, after.model)
  return schedule && schedule !== findMaintenanceSchedule(before.manufacturer, before.model)
    ? { maintenanceSince: new Date() }
    : null
}

/** False when there is no such printer. */
export async function updatePrinter(
  db: Database,
  id: string,
  input: PrinterInput,
): Promise<boolean> {
  const printer = clean(input)
  return db.transaction(async (tx) => {
    await lockPrinters(tx)
    const [current] = await tx.select().from(schema.printHosts).where(eq(schema.printHosts.id, id))
    if (!current) return false

    const renamed = current.name !== printer.name
    if (renamed) await assertNameFree(tx, printer.name, id)

    /*
     * The form never receives the stored key, so it cannot send it back. An
     * undefined apiKey means "leave it"; an empty string means "remove it". A
     * key with no address left to use it on goes too.
     */
    const credentials = !printer.endpoint
      ? null
      : input.apiKey === undefined
        ? current.credentials
        : input.apiKey
          ? encryptSecret(input.apiKey)
          : null
    const moved = printer.endpoint !== current.endpoint || printer.protocol !== current.protocol
    await tx
      .update(schema.printHosts)
      .set({
        ...printer,
        ...restartedMaintenance(current, printer),
        credentials,
        // When something else last answered says nothing about this address.
        lastSeenOk: moved ? null : current.lastSeenOk,
        updatedAt: new Date(),
      })
      .where(eq(schema.printHosts.id, id))

    if (renamed) {
      await tx
        .update(schema.printRuns)
        .set({ printerName: printer.name })
        .where(eq(schema.printRuns.printHostId, id))
      await tx
        .update(schema.printRequests)
        .set({ printerName: printer.name })
        .where(eq(schema.printRequests.printHostId, id))
      await adoptPrints(tx, id, printer.name)
    }
    return true
  })
}

/** Queue requests and print history keep its name. Null when there is no such printer. */
export async function deletePrinter(db: Database, id: string): Promise<{ name: string } | null> {
  return db.transaction(async (tx) => {
    await lockPrinters(tx)
    const printer = await getPrinterRow(tx, id)
    if (!printer) return null
    if (printer.monitored) {
      throw new PrinterValidationError(
        'This printer is followed through Bambu Cloud. Untick it under Show on Dashboard first.',
      )
    }
    await tx.delete(schema.printHosts).where(eq(schema.printHosts.id, id))
    return { name: printer.name }
  })
}

async function getPrinterRow(tx: Transaction, id: string) {
  const rows = await tx.execute<{
    name: string
    endpoint: string | null
    bambu_serial: string | null
    monitored: boolean
  }>(sql`
    SELECT h.name, h.endpoint, h.bambu_serial, b.id IS NOT NULL AS monitored
    FROM ${FROM_PRINTERS} WHERE h.id = ${id}`)
  return rows.rows[0] ?? null
}

/* ------------------------------------------------------------------ *
 * Bambu Cloud
 * ------------------------------------------------------------------ */

/**
 * Puts a Bambu Cloud printer on the list, when an admin chooses to follow it.
 *
 * One added by hand under the same name is taken to be the same machine. Any
 * looser match, on the model alone say, could pair up the wrong two of ten
 * identical printers; `mergeMonitoredPrinter` is for those.
 */
export async function ensureBambuPrinter(
  tx: Transaction,
  device: { serial: string; name: string; model: string | null },
) {
  await lockPrinters(tx)
  const [known] = await tx
    .select({ id: schema.printHosts.id })
    .from(schema.printHosts)
    .where(eq(schema.printHosts.bambuSerial, device.serial))
  if (known) return

  // Bambu calls it a "Bambu Lab A1 mini".
  const model = device.model?.replace(/^bambu lab\s+/i, '') || null
  const details = {
    manufacturer: BAMBU_MANUFACTURER,
    model: findCatalogPrinter(BAMBU_MANUFACTURER, model)?.model ?? model,
    bambuSerial: device.serial,
  }
  const same = await findPrinterByName(tx, device.name)
  if (same) {
    const adopted = await tx
      .update(schema.printHosts)
      .set({ ...details, ...restartedMaintenance(same, details), updatedAt: new Date() })
      .where(and(eq(schema.printHosts.id, same.id), sql`${schema.printHosts.bambuSerial} IS NULL`))
      .returning({ id: schema.printHosts.id })
    if (adopted.length > 0) return
  }

  const name = freeName(device.name, await namesInUse(tx))
  const [created] = await tx
    .insert(schema.printHosts)
    .values({ ...details, name })
    .returning({ id: schema.printHosts.id })
  await adoptPrints(tx, created!.id, name)
}

/**
 * Says that a printer added by hand and one followed through Bambu Cloud are the
 * same machine. The one added by hand stays, with its own name, and takes over
 * the other's requests, prints and maintenance.
 */
export async function mergeMonitoredPrinter(
  db: Database,
  keepId: string,
  monitoredId: string,
): Promise<{ name: string; merged: string }> {
  return db.transaction(async (tx) => {
    await lockPrinters(tx)
    const keep = await getPrinterRow(tx, keepId)
    const other = await getPrinterRow(tx, monitoredId)
    if (!keep || !other) throw new PrinterValidationError('That printer no longer exists.')
    if (keepId === monitoredId || !other.monitored || !other.bambu_serial || other.endpoint) {
      throw new PrinterValidationError('Choose a printer that is followed through Bambu Cloud.')
    }
    if (keep.monitored) {
      throw new PrinterValidationError(`${keep.name} is already followed through Bambu Cloud.`)
    }

    const taken = { printHostId: keepId, printerName: keep.name }
    await tx
      .update(schema.printRuns)
      .set(taken)
      .where(eq(schema.printRuns.printHostId, monitoredId))
    await tx
      .update(schema.printRequests)
      .set(taken)
      .where(eq(schema.printRequests.printHostId, monitoredId))
    await tx
      .update(schema.printerMaintenanceLog)
      .set({ printHostId: keepId })
      .where(eq(schema.printerMaintenanceLog.printHostId, monitoredId))
    await tx.execute(sql`
      INSERT INTO printer_maintenance_skips (print_host_id, task_id)
      SELECT ${keepId}, task_id FROM printer_maintenance_skips WHERE print_host_id = ${monitoredId}
      ON CONFLICT DO NOTHING`)
    await tx.delete(schema.printHosts).where(eq(schema.printHosts.id, monitoredId))
    await tx
      .update(schema.printHosts)
      .set({ bambuSerial: other.bambu_serial, updatedAt: new Date() })
      .where(eq(schema.printHosts.id, keepId))
    return { name: keep.name, merged: other.name }
  })
}
