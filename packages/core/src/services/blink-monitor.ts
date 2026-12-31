import { randomUUID } from 'node:crypto'
import { and, asc, eq, isNotNull, notInArray, or, sql } from 'drizzle-orm'
import { z } from 'zod'
import { schema, type Database } from '@pb/db'
import { assertCan, type PolicyUser } from '../policy/policy'
import { decryptSecret, encryptSecret } from '../security/secret-box'
import { bambuPrinterName, workerSeenRecently } from './bambu-monitor'
import type { BlinkCamera, BlinkTokens } from './blink-cloud'
import { MIN_ATTEMPT_GAP_MS } from './blink-schedule'

/*
 * The Blink account, its cameras, and which Bambu printer each one watches.
 *
 * Shaped like the Bambu Cloud monitor next door: the web signs in and changes
 * settings, the worker does every Blink call after that, and a generation id
 * stops a worker holding an old sign-in from writing over a new one.
 */

export const BLINK_SIGN_IN_ID = 'printbench:blink:sign-in'
const CONNECTION_ID = 'instance'
/** Choices offered for the gap between pictures, in minutes. */
export const CAMERA_INTERVALS = [5, 10, 15, 30, 60] as const

const { blinkConnection: connection, blinkCameras: cameras, bambuCloudPrinters: printers } = schema

/** A message meant for the person who caused it. */
export class CameraSettingsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CameraSettingsError'
  }
}

type Transaction = Parameters<Parameters<Database['transaction']>[0]>[0]

export async function authorizeCameraAdmin(db: Pick<Database, 'select'>, userId: string) {
  const [user] = await db.select().from(schema.user).where(eq(schema.user.id, userId)).limit(1)
  assertCan(user ?? null, 'printhost:manage')
}

export async function lockCameraSettings(tx: Pick<Transaction, 'execute'>) {
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('printbench:blink-settings'))`)
}

const tokenSchema = z.object({
  accessToken: z.string().min(1),
  refreshToken: z.string().min(1),
  expiresAt: z.number(),
})

function sealTokens(tokens: BlinkTokens): string {
  return encryptSecret(JSON.stringify(tokens))
}

function openTokens(credentials: string | null): BlinkTokens | null {
  try {
    const parsed = tokenSchema.safeParse(JSON.parse(decryptSecret(credentials) ?? 'null'))
    return parsed.success ? parsed.data : null
  } catch {
    return null
  }
}

/** Saves a finished sign-in and the cameras it found. Run inside the settings lock. */
export async function storeBlinkAccount(
  tx: Transaction,
  account: {
    agentId?: string | null
    hardwareId: string
    accountId: number
    tier: string
    tokens: BlinkTokens
    cameras: (BlinkCamera & { onBattery: boolean | null })[]
  },
) {
  const [previous] = await tx
    .select({ accountId: connection.accountId })
    .from(connection)
    .where(eq(connection.id, CONNECTION_ID))
  if (previous && previous.accountId !== account.accountId) {
    // A different Blink account: none of the old cameras or their links apply.
    await tx.delete(cameras)
  } else {
    const listed = account.cameras.map(({ blinkId }) => blinkId)
    const unlisted = listed.length ? notInArray(cameras.blinkId, listed) : undefined
    // A camera can drop off the list through a fault at Blink. One in use is only marked.
    await tx.delete(cameras).where(and(sql`${cameras.bambuPrinterId} is null`, unlisted))
    await tx.update(cameras).set({ missing: true }).where(unlisted)
  }
  for (const camera of account.cameras) {
    const values = {
      blinkId: camera.blinkId,
      networkId: camera.networkId,
      kind: camera.kind,
      productType: camera.productType,
      name: camera.name,
      onBattery: camera.onBattery,
      battery: camera.battery,
      missing: false,
    }
    await tx
      .insert(cameras)
      .values(values)
      .onConflictDoUpdate({ target: [cameras.networkId, cameras.blinkId], set: values })
  }
  const values = {
    agentId: account.agentId ?? null,
    hardwareId: account.hardwareId,
    accountId: account.accountId,
    tier: account.tier,
    credentials: sealTokens(account.tokens),
    generation: randomUUID(),
    status: 'ok' as const,
    lastError: null,
    statusAt: new Date(),
  }
  await tx
    .insert(connection)
    .values({ id: CONNECTION_ID, ...values })
    .onConflictDoUpdate({ target: connection.id, set: values })
}

/** The device id to sign in with: the saved one, so Blink does not see a new phone. */
export async function readBlinkHardwareId(db: Database): Promise<string | null> {
  const [row] = await db
    .select({ hardwareId: connection.hardwareId })
    .from(connection)
    .where(eq(connection.id, CONNECTION_ID))
  return row?.hardwareId ?? null
}

/** Pictures already taken stay: they are print history, not settings. */
export async function disconnectBlink(db: Database, userId: string) {
  await db.transaction(async (tx) => {
    await lockCameraSettings(tx)
    await authorizeCameraAdmin(tx, userId)
    await tx.delete(schema.verification).where(eq(schema.verification.id, BLINK_SIGN_IN_ID))
    await tx.delete(cameras)
    await tx.delete(connection).where(eq(connection.id, CONNECTION_ID))
  })
}

function cameraId(id: string) {
  if (!z.uuid().safeParse(id).success)
    throw new CameraSettingsError('Choose a camera from this Blink account.')
  return id
}

/** Points a camera at a Bambu printer, or at nothing. One camera per printer. */
export async function linkBlinkCamera(
  db: Database,
  userId: string,
  id: string,
  printerId: string | null,
) {
  cameraId(id)
  if (printerId !== null && !z.uuid().safeParse(printerId).success) {
    throw new CameraSettingsError('Choose one of your monitored Bambu printers.')
  }
  await db.transaction(async (tx) => {
    await lockCameraSettings(tx)
    await authorizeCameraAdmin(tx, userId)
    const [camera] = await tx.select().from(cameras).where(eq(cameras.id, id))
    if (!camera) throw new CameraSettingsError('This camera is no longer on the Blink account.')
    if (printerId === null) {
      // One Blink no longer lists has nothing left to offer once it is let go.
      if (camera.missing) await tx.delete(cameras).where(eq(cameras.id, id))
      else
        await tx
          .update(cameras)
          .set({ bambuPrinterId: null, snapRequestedAt: null })
          .where(eq(cameras.id, id))
      return
    }
    const [printer] = await tx
      .select({ selected: printers.selected })
      .from(printers)
      .where(eq(printers.id, printerId))
    if (!printer?.selected) {
      throw new CameraSettingsError('Only printers shown on the Dashboard can have a camera.')
    }
    const [taken] = await tx
      .select({ name: cameras.name })
      .from(cameras)
      .where(and(eq(cameras.bambuPrinterId, printerId), sql`${cameras.id} <> ${id}`))
    if (taken) {
      throw new CameraSettingsError(
        `“${taken.name}” already watches that printer. Each printer can have one camera.`,
      )
    }
    await tx.update(cameras).set({ bambuPrinterId: printerId }).where(eq(cameras.id, id))
  })
}

export async function setBlinkCameraInterval(
  db: Database,
  userId: string,
  id: string,
  minutes: number,
) {
  cameraId(id)
  if (!(CAMERA_INTERVALS as readonly number[]).includes(minutes)) {
    throw new CameraSettingsError(`Choose ${CAMERA_INTERVALS.join(', ')} minutes.`)
  }
  await db.transaction(async (tx) => {
    await lockCameraSettings(tx)
    await authorizeCameraAdmin(tx, userId)
    await tx.update(cameras).set({ intervalMin: minutes }).where(eq(cameras.id, id))
  })
}

/**
 * Asks the worker for a picture now. Members may ask for one of a camera that
 * watches a printer; only an admin may test a camera that watches nothing.
 * A request inside the minimum gap between pictures is refused, so a button
 * pressed repeatedly cannot keep waking a battery camera.
 */
export async function requestBlinkSnapshot(
  db: Database,
  user: PolicyUser,
  id: string,
  now = new Date(),
) {
  cameraId(id)
  assertCan(user, 'printhost:view-status')
  const [camera] = await db
    .select({
      bambuPrinterId: cameras.bambuPrinterId,
      lastAttemptAt: cameras.lastAttemptAt,
      snapRequestedAt: cameras.snapRequestedAt,
    })
    .from(cameras)
    .innerJoin(connection, eq(connection.id, CONNECTION_ID))
    .where(eq(cameras.id, id))
  if (!camera) throw new CameraSettingsError('This camera is no longer on the Blink account.')
  if (!camera.bambuPrinterId) assertCan(user, 'printhost:manage')
  if (camera.snapRequestedAt) return
  const waitMs = (camera.lastAttemptAt?.getTime() ?? 0) + MIN_ATTEMPT_GAP_MS - now.getTime()
  if (waitMs > 0) {
    throw new CameraSettingsError(
      `The camera took a picture moments ago. Try again in ${Math.ceil(waitMs / 1000)} seconds.`,
    )
  }
  await db.update(cameras).set({ snapRequestedAt: now }).where(eq(cameras.id, id))
}

export type CameraConnectionStatus = 'ok' | 'sign-in-required' | 'unreachable' | 'worker-stopped'

/** Everything Admin → Printers shows. Never a token. */
export async function readBlinkSettings(db: Database) {
  const [account] = await db
    .select({
      status: connection.status,
      agentId: connection.agentId,
      lastError: connection.lastError,
      credentials: connection.credentials,
    })
    .from(connection)
    .where(eq(connection.id, CONNECTION_ID))
  const [list, printerList] = await Promise.all([
    db
      .select({
        id: cameras.id,
        name: cameras.name,
        productType: cameras.productType,
        printerId: cameras.bambuPrinterId,
        intervalMin: cameras.intervalMin,
        onBattery: cameras.onBattery,
        battery: cameras.battery,
        missing: cameras.missing,
        lastSnapAt: cameras.lastSnapAt,
        lastError: cameras.lastError,
        snapPending: sql<boolean>`${cameras.snapRequestedAt} is not null`,
        hasPicture: sql<boolean>`${cameras.latestThumbKey} is not null`,
      })
      .from(cameras)
      .orderBy(asc(cameras.name), asc(cameras.id)),
    db
      .select({ id: printers.id, name: bambuPrinterName })
      .from(printers)
      .where(eq(printers.selected, true))
      .orderBy(asc(bambuPrinterName)),
  ])
  let status: CameraConnectionStatus | null = null
  if (account) {
    status =
      !openTokens(account.credentials) || account.status === 'sign-in-required'
        ? 'sign-in-required'
        : list.some((camera) => camera.printerId) && !(await workerSeenRecently(db))
          ? 'worker-stopped'
          : account.status
  }
  return {
    connected: Boolean(account),
    agentId: account?.agentId ?? null,
    status,
    lastError: account?.lastError ?? null,
    cameras: list.map((camera) => ({
      ...camera,
      lastSnapAt: camera.lastSnapAt?.toISOString() ?? null,
    })),
    printers: printerList,
  }
}

export type BlinkSettings = Awaited<ReturnType<typeof readBlinkSettings>>

/* ------------------------------------------------------------------ *
 * The worker's side
 * ------------------------------------------------------------------ */

export async function readBlinkWorkerConfig(db: Database) {
  const [account] = await db.select().from(connection).where(eq(connection.id, CONNECTION_ID))
  if (!account) return null
  const watched = await db
    .select({
      id: cameras.id,
      blinkId: cameras.blinkId,
      networkId: cameras.networkId,
      kind: cameras.kind,
      intervalMin: cameras.intervalMin,
      printerId: cameras.bambuPrinterId,
      // Null, not a name, for a camera with no printer.
      printerName: sql<
        string | null
      >`case when ${printers.id} is not null then ${bambuPrinterName} end`,
      snapRequestedAt: cameras.snapRequestedAt,
      lastAttemptAt: cameras.lastAttemptAt,
    })
    .from(cameras)
    .leftJoin(printers, eq(printers.id, cameras.bambuPrinterId))
    .where(
      and(
        eq(cameras.missing, false),
        or(isNotNull(cameras.bambuPrinterId), isNotNull(cameras.snapRequestedAt)),
      ),
    )
    .orderBy(asc(cameras.id))
  return {
    generation: account.generation,
    agentId: account.agentId ?? null,
    hardwareId: account.hardwareId,
    accountId: account.accountId,
    tier: account.tier,
    tokens: openTokens(account.credentials),
    signInRequired: account.status === 'sign-in-required',
    cameras: watched,
  }
}

export type BlinkWorkerConfig = NonNullable<Awaited<ReturnType<typeof readBlinkWorkerConfig>>>

/**
 * Saves refreshed tokens. Blink rotates the refresh token, so losing this
 * write would lose the sign-in: it happens before the new access token is used.
 * False when a newer sign-in has replaced the one being refreshed.
 */
export async function saveBlinkTokens(db: Database, generation: string, tokens: BlinkTokens) {
  const rows = await db
    .update(connection)
    .set({ credentials: sealTokens(tokens) })
    .where(and(eq(connection.id, CONNECTION_ID), eq(connection.generation, generation)))
    .returning({ id: connection.id })
  return rows.length > 0
}

export async function setBlinkConnectionStatus(
  db: Database,
  generation: string,
  status: 'ok' | 'sign-in-required' | 'unreachable',
  lastError: string | null,
) {
  await db
    .update(connection)
    .set({ status, lastError, statusAt: new Date() })
    .where(
      and(
        eq(connection.id, CONNECTION_ID),
        eq(connection.generation, generation),
        // Only a change is written, so the status row is not rewritten every tick.
        sql`(${connection.status} is distinct from ${status} or ${connection.lastError} is distinct from ${lastError})`,
      ),
    )
}

/** Records one attempt on a camera, successful or not, and clears any request it answered. */
export async function recordBlinkAttempt(
  db: Database,
  id: string,
  outcome: {
    at: Date
    error: string | null
    onBattery?: boolean | null
    battery?: string | null
    answeredRequest: boolean
  },
) {
  await db
    .update(cameras)
    .set({
      lastAttemptAt: outcome.at,
      lastError: outcome.error,
      ...(outcome.error ? {} : { lastSnapAt: outcome.at }),
      ...(outcome.onBattery !== undefined ? { onBattery: outcome.onBattery } : {}),
      ...(outcome.battery !== undefined ? { battery: outcome.battery } : {}),
      // Only the request that was answered: one made during the attempt waits its turn.
      ...(outcome.answeredRequest
        ? {
            snapRequestedAt: sql`case when ${cameras.snapRequestedAt} <= ${outcome.at} then null else ${cameras.snapRequestedAt} end`,
          }
        : {}),
    })
    .where(eq(cameras.id, id))
}
