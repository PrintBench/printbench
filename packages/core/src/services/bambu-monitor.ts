import { randomUUID } from 'node:crypto'
import { and, asc, eq, gt, inArray, notInArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import { schema, type Database } from '@pb/db'
import { decryptSecret, encryptSecret } from '../security/secret-box'
import { assertCan } from '../policy/policy'
import { emitEvent } from '../webhooks/emit'
import type { BambuPrintEvent } from './bambu-print-events'
import { ensureBambuPrinter } from './printer-service'
import {
  BAMBU_MQTT_HOST,
  BAMBU_MQTT_PORT,
  BambuCloudError,
  type listBambuCloudPrinters,
} from './bambu-cloud'

export const BAMBU_SIGN_IN_ID = 'printbench:bambu-cloud:sign-in'
const CONNECTION_ID = 'instance'
/** Both the worker and its monitor report every 30 seconds, so this is three missed. */
const WORKER_MISSED_MS = 90_000
const {
  bambuCloudConnection: connection,
  bambuCloudPrinters: printers,
  bambuCloudStatus: statuses,
} = schema
/** The name given to it on the Printers screen, or Bambu's own until it is on that list. */
export const bambuPrinterName = sql<string>`coalesce(
  (select h.name from print_hosts h where h.bambu_serial = ${printers.serial}), ${printers.name})`
const publicPrinter = { id: printers.id, name: bambuPrinterName, model: printers.model }

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]
export type BambuAvailability = (typeof statuses.$inferSelect)['availability']
export type BambuSnapshot = NonNullable<(typeof statuses.$inferSelect)['snapshot']>
export type BambuTemperatures = NonNullable<(typeof statuses.$inferSelect)['temperatures']>
export type BambuDashboardPrinter = {
  id: string
  name: string
  model: string | null
  availability: Exclude<BambuAvailability, 'broker-unreachable' | 'broker-disconnected'>
  snapshot: BambuSnapshot | null
  /** Null unless the printer is online and has reported them. */
  temperatures: BambuTemperatures | null
  reportAt: string | null
}

export async function authorizeBambuAdmin(db: Pick<Database, 'select'>, userId: string) {
  const [user] = await db.select().from(schema.user).where(eq(schema.user.id, userId)).limit(1)
  assertCan(user ?? null, 'printhost:manage')
}

export async function lockBambuSettings(tx: Transaction) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('printbench:bambu-cloud-settings'))`)
}

export async function storeBambuAccount(
  tx: Transaction,
  mqttUsername: string,
  token: string,
  devices: Awaited<ReturnType<typeof listBambuCloudPrinters>>,
) {
  const [previous] = await tx
    .select({ username: connection.mqttUsername })
    .from(connection)
    .where(eq(connection.id, CONNECTION_ID))
  if (previous?.username !== mqttUsername) await tx.delete(printers)
  else {
    // A printer can drop off the list through a fault at Bambu or an entry that
    // cannot be read, so a selected one is only marked. The admin removes it.
    const unlisted = devices.length
      ? notInArray(
          printers.serial,
          devices.map(({ serial }) => serial),
        )
      : undefined
    await tx.delete(printers).where(and(eq(printers.selected, false), unlisted))
    await tx.update(printers).set({ missing: true }).where(unlisted)
  }
  const watchedSince = new Date()
  await tx.update(printers).set({ watchedSince })

  if (devices.length) {
    await tx
      .insert(printers)
      .values(
        devices.map(({ serial, model, name }) => ({
          serial,
          model,
          name: name?.trim() || model || 'Bambu printer',
          watchedSince,
        })),
      )
      .onConflictDoUpdate({
        target: printers.serial,
        set: { name: sql`excluded.name`, model: sql`excluded.model`, missing: false },
      })
  }
  const values = { mqttUsername, credentials: encryptSecret(token), generation: randomUUID() }
  await tx
    .insert(connection)
    .values({ id: CONNECTION_ID, ...values })
    .onConflictDoUpdate({ target: connection.id, set: values })
  await tx.delete(statuses)
}

export async function disconnectBambuMonitor(db: Database, userId: string) {
  await db.transaction(async (tx) => {
    await lockBambuSettings(tx)
    await authorizeBambuAdmin(tx, userId)
    await tx.delete(schema.verification).where(eq(schema.verification.id, BAMBU_SIGN_IN_ID))
    await tx.delete(printers)
    await tx.delete(connection).where(eq(connection.id, CONNECTION_ID))
  })
}

export async function setBambuPrinterSelection(
  db: Database,
  userId: string,
  id: string,
  selected: boolean,
) {
  if (!z.uuid().safeParse(id).success || typeof selected !== 'boolean') {
    throw new BambuCloudError('Choose a printer from this Bambu account.')
  }
  await db.transaction(async (tx) => {
    await lockBambuSettings(tx)
    await authorizeBambuAdmin(tx, userId)
    const [printer] = await tx.select().from(printers).where(eq(printers.id, id))
    if (!printer) throw new BambuCloudError('This printer is no longer available.')
    if (selected) {
      if (!printer.selected)
        await tx
          .update(printers)
          .set({ selected, watchedSince: new Date() })
          .where(eq(printers.id, id))
      await ensureBambuPrinter(tx, printer)
      return
    }
    // Its status goes with it. One Bambu no longer lists has nothing left to offer.
    if (printer.missing) await tx.delete(printers).where(eq(printers.id, id))
    else {
      await tx.update(printers).set({ selected }).where(eq(printers.id, id))
      await tx.delete(statuses).where(eq(statuses.printerId, id))
    }
  })
}

export async function workerSeenRecently(db: Database) {
  // Compared on the database's clock, which also stamped the heartbeat.
  const alive = sql`now() - make_interval(secs => ${WORKER_MISSED_MS / 1_000})`
  const { processStatus } = schema
  const rows = await db
    .select({ source: processStatus.source })
    .from(processStatus)
    .where(
      and(
        eq(processStatus.source, 'worker'),
        gt(processStatus.seenAt, alive),
        // Set on the way out by a worker that shut down cleanly.
        sql`${processStatus.info} ->> 'stopped' is null`,
      ),
    )
  return rows.length > 0
}

export async function readBambuMonitorSettings(db: Database, now = new Date()) {
  const [account] = await db
    .select({ credentials: connection.credentials })
    .from(connection)
    .where(eq(connection.id, CONNECTION_ID))
  const devices = await readBambuPrinterStatus(db, now, true)
  const selected = devices.filter((device) => device.selected)
  // What the monitor records says whether it is working. Where it has recorded
  // nothing, only the worker process's own heartbeat can say if it ever will.
  const recorded = selected.flatMap((device) => device.workerMissed ?? [])
  const overdue = selected.some((device) => device.overdue)
  const workerStopped =
    recorded.includes(true) || ((overdue || !recorded.length) && !(await workerSeenRecently(db)))
  const any = (...states: BambuAvailability[]) =>
    selected.some((device) => states.includes(device.availability))
  const brokerStatus:
    | 'inactive'
    | 'waiting'
    | 'connected'
    | 'unreachable'
    | 'reconnecting'
    | 'worker-stopped'
    | 'not-reporting' = workerStopped
    ? 'worker-stopped'
    : overdue
      ? 'not-reporting'
      : !selected.length
        ? 'inactive'
        : any('broker-unreachable')
          ? 'unreachable'
          : any('broker-disconnected')
            ? 'reconnecting'
            : any('online', 'offline')
              ? 'connected'
              : 'waiting'
  return {
    connected: Boolean(account),
    brokerStatus,
    brokerAddress: `${BAMBU_MQTT_HOST}:${BAMBU_MQTT_PORT}`,
    signInRequired: Boolean(
      account && (!decryptSecret(account.credentials) || any('sign-in-required')),
    ),
    devices: devices.map(({ id, name, model, selected, missing, availability }) => ({
      id,
      name,
      model,
      selected,
      missing,
      availability,
    })),
  }
}

async function readBambuPrinterStatus(db: Database, now: Date, includeUnselected: boolean) {
  const rows = await db
    .select({
      ...publicPrinter,
      selected: printers.selected,
      missing: printers.missing,
      watchedSince: printers.watchedSince,
      hasCredentials: sql<boolean>`${connection.credentials} is not null`,
      availability: statuses.availability,
      snapshot: statuses.snapshot,
      temperatures: statuses.temperatures,
      reportAt: statuses.reportAt,
      heartbeat: statuses.updatedAt,
    })
    .from(printers)
    .innerJoin(connection, eq(connection.id, CONNECTION_ID))
    .leftJoin(
      statuses,
      and(
        eq(statuses.printerId, printers.id),
        eq(statuses.connectionGeneration, connection.generation),
      ),
    )
    .where(includeUnselected ? undefined : eq(printers.selected, true))
    .orderBy(asc(bambuPrinterName), asc(printers.id))

  // Whether Bambu is accepting this account's sign-in for any printer it lists.
  const accountWorks = rows.some(
    (row) => row.selected && !row.missing && row.availability !== 'sign-in-required',
  )

  return rows.map(
    ({
      id,
      name,
      model,
      selected,
      missing,
      watchedSince,
      hasCredentials,
      availability,
      snapshot,
      temperatures,
      reportAt,
      heartbeat,
    }) => {
      const active =
        snapshot?.state === 'preparing' ||
        snapshot?.state === 'printing' ||
        snapshot?.state === 'paused'
      // Null when the monitor has recorded nothing for this printer yet.
      const workerMissed = heartbeat ? now.getTime() - heartbeat.getTime() > WORKER_MISSED_MS : null
      const overdue =
        selected && !heartbeat && now.getTime() - watchedSince.getTime() > WORKER_MISSED_MS
      const stalePrint = active && now.getTime() - (reportAt?.getTime() ?? 0) > 120_000
      let current = availability ?? 'waiting'
      if (!hasCredentials) current = 'sign-in-required'
      // Bambu refuses reports for a printer that has left the account, which
      // signing in again would not change. With no other printer to show that
      // the sign-in still works, it is left to say sign-in is required.
      else if (missing && current === 'sign-in-required' && accountWorks) current = 'waiting'
      else if (
        current !== 'sign-in-required' &&
        (workerMissed || (current === 'online' && stalePrint))
      )
        current = 'stale'
      return {
        id,
        name,
        model,
        selected,
        missing,
        overdue,
        availability: current,
        snapshot: current === 'online' ? snapshot : null,
        temperatures: current === 'online' ? temperatures : null,
        reportAt: reportAt?.toISOString() ?? null,
        workerMissed,
      }
    },
  )
}

export async function readBambuDashboard(db: Database, now = new Date()) {
  const devices = await readBambuPrinterStatus(db, now, false)
  return devices.map(
    ({
      availability,
      workerMissed: _workerMissed,
      overdue: _overdue,
      missing: _missing,
      ...device
    }): BambuDashboardPrinter & { selected: boolean } => ({
      ...device,
      availability:
        availability === 'broker-unreachable' || availability === 'broker-disconnected'
          ? device.reportAt
            ? 'stale'
            : 'waiting'
          : availability,
    }),
  )
}

/** The latest report for one printer on the Printers screen. Null unless it is being followed. */
export async function readBambuPrinterReport(
  db: Database,
  printerId: string,
): Promise<BambuDashboardPrinter | null> {
  const [device] = await db
    .select({ id: printers.id })
    .from(printers)
    .innerJoin(schema.printHosts, eq(schema.printHosts.bambuSerial, printers.serial))
    .where(eq(schema.printHosts.id, printerId))
  if (!device) return null
  return (await readBambuDashboard(db)).find(({ id }) => id === device.id) ?? null
}

export async function readBambuWorkerConfig(db: Database) {
  const rows = await db
    .select({
      generation: connection.generation,
      credentials: connection.credentials,
      username: connection.mqttUsername,
      id: printers.id,
      serial: printers.serial,
      offline: statuses.offline,
      job: statuses.snapshot,
    })
    .from(connection)
    .innerJoin(printers, eq(printers.selected, true))
    .leftJoin(
      statuses,
      and(
        eq(statuses.printerId, printers.id),
        eq(statuses.connectionGeneration, connection.generation),
      ),
    )
    .where(eq(connection.id, CONNECTION_ID))
    .orderBy(asc(printers.id))
  const account = rows[0]
  return (
    account && {
      generation: account.generation,
      token: decryptSecret(account.credentials),
      username: account.username,
      printers: rows.map(({ id, serial, offline, job }) => ({
        id,
        serial,
        offline: Boolean(offline),
        /** What it was last known to be doing, so a restart notices a print that ended meanwhile. */
        job,
      })),
    }
  )
}

/**
 * Records what the monitor heard, and the print events that follow from it. They
 * commit together, so a restart neither repeats an event nor forgets one.
 */
export async function writeBambuWorkerStatus(
  db: Database,
  generation: string,
  updates: (typeof statuses.$inferInsert)[],
  events: { printerId: string; event: BambuPrintEvent }[] = [],
) {
  if (updates.length === 0) return
  await db.transaction(async (tx) => {
    await lockBambuSettings(tx)
    const [account] = await tx
      .select({ generation: connection.generation })
      .from(connection)
      .where(eq(connection.id, CONNECTION_ID))
    if (account?.generation !== generation) return
    const rows = await tx
      .select({ id: printers.id, hostId: schema.printHosts.id, name: bambuPrinterName })
      .from(printers)
      .leftJoin(schema.printHosts, eq(schema.printHosts.bambuSerial, printers.serial))
      .where(
        and(
          eq(printers.selected, true),
          inArray(
            printers.id,
            updates.map(({ printerId }) => printerId),
          ),
        ),
      )
    const active = new Map(rows.map((row) => [row.id, row]))
    const values = updates.filter(({ printerId }) => active.has(printerId))
    if (values.length)
      await tx
        .insert(statuses)
        .values(values)
        .onConflictDoUpdate({
          target: statuses.printerId,
          set: {
            connectionGeneration: sql`excluded.connection_generation`,
            availability: sql`excluded.availability`,
            snapshot: sql`excluded.snapshot`,
            temperatures: sql`excluded.temperatures`,
            reportAt: sql`excluded.report_at`,
            offline: sql`excluded.offline`,
            updatedAt: sql`excluded.updated_at`,
          },
        })
    for (const { printerId, event } of events) {
      const printer = active.get(printerId)
      // The API knows a printer by its entry on the Printers screen.
      if (!printer?.hostId) continue
      await emitEvent(tx, event.type, {
        id: printer.hostId,
        href: `/api/v1/printers/${printer.hostId}`,
        printerName: printer.name,
        jobId: event.job.jobId ?? null,
        jobName: event.job.jobName,
      })
    }
  })
}
