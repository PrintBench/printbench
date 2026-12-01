import { randomUUID } from 'node:crypto'
import { and, asc, eq, gt, inArray, notInArray, sql } from 'drizzle-orm'
import { z } from 'zod'
import { schema, type Database } from '@pb/db'
import { ALIVE_WITHIN_MS } from '../diagnostics/log-capture'
import { decryptSecret, encryptSecret } from '../security/secret-box'
import { assertCan } from '../policy/policy'
import {
  BAMBU_MQTT_HOST,
  BAMBU_MQTT_PORT,
  BambuCloudError,
  type listBambuCloudPrinters,
} from './bambu-cloud'

export const BAMBU_SIGN_IN_ID = 'printbench:bambu-cloud:sign-in'
const CONNECTION_ID = 'instance'
const {
  bambuCloudConnection: connection,
  bambuCloudPrinters: printers,
  bambuCloudStatus: statuses,
} = schema
const publicPrinter = { id: printers.id, name: printers.name, model: printers.model }

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]
export type BambuAvailability = (typeof statuses.$inferSelect)['availability']
export type BambuSnapshot = NonNullable<(typeof statuses.$inferSelect)['snapshot']>
export type BambuDashboardPrinter = {
  id: string
  name: string
  model: string | null
  availability: Exclude<BambuAvailability, 'broker-unreachable' | 'broker-disconnected'>
  snapshot: BambuSnapshot | null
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
  // An empty list is more likely a fault at Bambu than every printer being unbound,
  // and deleting on it would lose the admin's selections.
  else if (devices.length)
    await tx.delete(printers).where(
      notInArray(
        printers.serial,
        devices.map(({ serial }) => serial),
      ),
    )

  if (devices.length) {
    await tx
      .insert(printers)
      .values(
        devices.map(({ serial, model, name }) => ({
          serial,
          model,
          name: name?.trim() || model || 'Bambu printer',
        })),
      )
      .onConflictDoUpdate({
        target: printers.serial,
        set: { name: sql`excluded.name`, model: sql`excluded.model` },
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
    const result = await tx.update(printers).set({ selected }).where(eq(printers.id, id))
    if (result.rowCount === 0) throw new BambuCloudError('This printer is no longer available.')
    if (!selected) await tx.delete(statuses).where(eq(statuses.printerId, id))
  })
}

async function workerSeenRecently(db: Database) {
  // Compared on the database's clock, which also stamped the heartbeat.
  const alive = sql`now() - make_interval(secs => ${ALIVE_WITHIN_MS / 1_000})`
  const { processStatus } = schema
  const rows = await db
    .select({ source: processStatus.source })
    .from(processStatus)
    .where(and(eq(processStatus.source, 'worker'), gt(processStatus.seenAt, alive)))
  return rows.length > 0
}

export async function readBambuMonitorSettings(db: Database) {
  const [account] = await db
    .select({ credentials: connection.credentials })
    .from(connection)
    .where(eq(connection.id, CONNECTION_ID))
  const devices = await readBambuPrinterStatus(db, new Date(), true)
  const selected = devices.filter((device) => device.selected)
  // What the monitor records says whether it is working. Until it has recorded
  // anything, only the worker process's own heartbeat can say if it ever will.
  const recorded = selected.flatMap((device) => device.workerMissed ?? [])
  const workerStopped = recorded.length ? recorded.includes(true) : !(await workerSeenRecently(db))
  const any = (...states: BambuAvailability[]) =>
    selected.some((device) => states.includes(device.availability))
  const brokerStatus:
    'inactive' | 'waiting' | 'connected' | 'unreachable' | 'reconnecting' | 'worker-stopped' =
    workerStopped
      ? 'worker-stopped'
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
      account &&
      (!decryptSecret(account.credentials) ||
        selected.some((device) => device.availability === 'sign-in-required')),
    ),
    devices: devices.map(({ id, name, model, selected, availability }) => ({
      id,
      name,
      model,
      selected,
      availability,
    })),
  }
}

async function readBambuPrinterStatus(db: Database, now: Date, includeUnselected: boolean) {
  const rows = await db
    .select({
      ...publicPrinter,
      selected: printers.selected,
      hasCredentials: sql<boolean>`${connection.credentials} is not null`,
      availability: statuses.availability,
      snapshot: statuses.snapshot,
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
    .orderBy(asc(printers.name), asc(printers.id))

  return rows.map(
    ({
      id,
      name,
      model,
      selected,
      hasCredentials,
      availability,
      snapshot,
      reportAt,
      heartbeat,
    }) => {
      const active =
        snapshot?.state === 'preparing' ||
        snapshot?.state === 'printing' ||
        snapshot?.state === 'paused'
      // Null when the monitor has recorded nothing for this printer yet.
      const workerMissed = heartbeat ? now.getTime() - heartbeat.getTime() > 90_000 : null
      const stalePrint = active && now.getTime() - (reportAt?.getTime() ?? 0) > 120_000
      let current = availability ?? 'waiting'
      if (!hasCredentials) current = 'sign-in-required'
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
        availability: current,
        snapshot: current === 'online' ? snapshot : null,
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

export async function readBambuWorkerConfig(db: Database) {
  const rows = await db
    .select({
      generation: connection.generation,
      credentials: connection.credentials,
      username: connection.mqttUsername,
      id: printers.id,
      serial: printers.serial,
    })
    .from(connection)
    .innerJoin(printers, eq(printers.selected, true))
    .where(eq(connection.id, CONNECTION_ID))
    .orderBy(asc(printers.id))
  const account = rows[0]
  return (
    account && {
      generation: account.generation,
      token: decryptSecret(account.credentials),
      username: account.username,
      printers: rows.map(({ id, serial }) => ({ id, serial })),
    }
  )
}

export async function writeBambuWorkerStatus(
  db: Database,
  generation: string,
  updates: (typeof statuses.$inferInsert)[],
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
      .select({ id: printers.id })
      .from(printers)
      .where(
        and(
          eq(printers.selected, true),
          inArray(
            printers.id,
            updates.map(({ printerId }) => printerId),
          ),
        ),
      )
    const active = new Set(rows.map(({ id }) => id))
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
            reportAt: sql`excluded.report_at`,
            updatedAt: sql`excluded.updated_at`,
          },
        })
  })
}
