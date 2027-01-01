import { agentBlinkProvider } from './agent'
import { randomUUID } from 'node:crypto'
import { and, count, eq, gt, lte, sql } from 'drizzle-orm'
import { z } from 'zod'
import { schema, type Database } from '@pb/db'
import { decryptSecret, encryptSecret } from '../security/secret-box'
import {
  beginBlinkSignIn,
  BlinkCloudError,
  finishBlinkSignIn,
  listBlinkCameras,
  newBlinkHardwareId,
  readBlinkAccount,
  readBlinkCameraOnBattery,
  type BlinkCodeChannel,
  type BlinkTokens,
} from './blink-cloud'
import {
  authorizeCameraAdmin,
  BLINK_SIGN_IN_ID,
  CameraSettingsError,
  lockCameraSettings,
  readBlinkHardwareId,
  storeBlinkAccount,
} from './blink-monitor'

/*
 * Connecting a Blink account from Admin → Printers.
 *
 * Blink nearly always asks for a code, sent by text or email. Between the two
 * steps the half-finished sign-in (cookies, a CSRF token and a PKCE verifier,
 * never the password) waits encrypted in the verification table, as the Bambu
 * sign-in does, and is good for ten minutes.
 */

const verification = schema.verification
const SIGN_IN_MINUTES = 10
const ATTEMPTS_PER_WINDOW = 8
const ATTEMPT_WINDOW_MS = 5 * 60_000

const pendingSchema = z.object({
  userId: z.string(),
  requestId: z.uuid(),
  agentId: z.uuid().nullish(),
  pending: z.object({
    hardwareId: z.string(),
    cookies: z.record(z.string(), z.string()),
    csrf: z.string(),
    verifier: z.string(),
  }),
})

export type BlinkMonitorSignIn =
  | { state: 'connected' }
  | {
      state: 'verification'
      channel: BlinkCodeChannel
      destination: string | null
      challengeId: string
    }

export const blinkProvider = {
  beginBlinkSignIn,
  finishBlinkSignIn,
  readBlinkAccount,
  listBlinkCameras,
  readBlinkCameraOnBattery,
}

function expired() {
  return new CameraSettingsError('This Blink sign-in expired or was cancelled. Start again.')
}

function attemptIdentifier(userId: string) {
  return `printbench:blink:attempts:${userId}`
}

/** Blink rate-limits sign-ins too; this stops PrintBench being the one to trip it. */
async function consumeAttempt(db: Database, userId: string) {
  await db.transaction(async (tx) => {
    const identifier = attemptIdentifier(userId)
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext(${identifier}))`)
    const now = new Date()
    await tx
      .delete(verification)
      .where(and(eq(verification.identifier, identifier), lte(verification.expiresAt, now)))
    const [attempts] = await tx
      .select({ total: count() })
      .from(verification)
      .where(eq(verification.identifier, identifier))
    if ((attempts?.total ?? 0) >= ATTEMPTS_PER_WINDOW) {
      throw new CameraSettingsError(
        'Too many Blink sign-in attempts. Wait five minutes and try again.',
      )
    }
    await tx.insert(verification).values({
      id: randomUUID(),
      identifier,
      value: 'attempt',
      expiresAt: new Date(now.getTime() + ATTEMPT_WINDOW_MS),
    })
  })
}

function activeChallenge(value: string) {
  return and(
    eq(verification.id, BLINK_SIGN_IN_ID),
    eq(verification.value, value),
    gt(verification.expiresAt, new Date()),
  )
}

async function readChallenge(db: Database, userId: string, challengeId: string) {
  const [row] = await db.select().from(verification).where(eq(verification.id, BLINK_SIGN_IN_ID))
  if (!row || row.expiresAt.getTime() <= Date.now()) return
  try {
    const data = pendingSchema.parse(JSON.parse(decryptSecret(row.value) ?? 'null'))
    if (data.userId === userId && data.requestId === challengeId) return { row, data }
  } catch {
    return
  }
}

async function saveConnection(
  db: Database,
  userId: string,
  reservation: string,
  hardwareId: string,
  tokens: BlinkTokens,
  provider: typeof blinkProvider,
  agentId?: string | null,
) {
  const account = await provider.readBlinkAccount(tokens.accessToken)
  const session = { accessToken: tokens.accessToken, ...account }
  const found = await provider.listBlinkCameras(session)
  // Power is shown beside each camera so a battery one gets a warning before it is used.
  const withPower = await Promise.all(
    found.map(async (camera) => ({
      ...camera,
      onBattery: await provider.readBlinkCameraOnBattery(session, camera).catch(() => null),
    })),
  )
  await db.transaction(async (tx) => {
    await lockCameraSettings(tx)
    await authorizeCameraAdmin(tx, userId)
    const [claimed] = await tx
      .delete(verification)
      .where(activeChallenge(reservation))
      .returning({ id: verification.id })
    if (!claimed) throw expired()
    await storeBlinkAccount(tx, { agentId, hardwareId, ...account, tokens, cameras: withPower })
  })
  return { state: 'connected' } as const
}

function readCredentials(email: unknown, password: unknown) {
  const parsed = z
    .object({ email: z.email().max(254), password: z.string().min(1).max(1024) })
    .safeParse({ email: typeof email === 'string' ? email.trim() : email, password })
  if (!parsed.success) throw new CameraSettingsError('Enter your Blink account email and password.')
  return parsed.data
}

export async function startBlinkSignIn(
  db: Database,
  userId: string,
  email: string,
  password: string,
  provider = blinkProvider,
  agentId: string | null = null,
): Promise<BlinkMonitorSignIn> {
  await authorizeCameraAdmin(db, userId)
  if (agentId !== null) {
    if (!z.uuid().safeParse(agentId).success)
      throw new CameraSettingsError('Choose a paired agent.')
    provider = agentBlinkProvider(db, agentId)
  }
  const credentials = readCredentials(email, password)
  await consumeAttempt(db, userId)
  const hardwareId = (await readBlinkHardwareId(db)) ?? newBlinkHardwareId()
  const reservation = encryptSecret(randomUUID())
  const expiresAt = new Date(Date.now() + SIGN_IN_MINUTES * 60_000)
  await db
    .insert(verification)
    .values({ id: BLINK_SIGN_IN_ID, identifier: BLINK_SIGN_IN_ID, value: reservation, expiresAt })
    .onConflictDoUpdate({
      target: verification.id,
      set: { value: reservation, expiresAt, updatedAt: new Date() },
    })
  try {
    const result = await provider.beginBlinkSignIn(
      credentials.email,
      credentials.password,
      hardwareId,
    )
    if (result.state === 'authenticated') {
      return await saveConnection(
        db,
        userId,
        reservation,
        hardwareId,
        result.tokens,
        provider,
        agentId,
      )
    }
    const requestId = randomUUID()
    const value = encryptSecret(
      JSON.stringify({ userId, requestId, agentId, pending: result.pending }),
    )
    const [updated] = await db
      .update(verification)
      .set({ value })
      .where(activeChallenge(reservation))
      .returning({ id: verification.id })
    if (!updated) throw expired()
    return {
      state: 'verification',
      channel: result.channel,
      destination: result.destination,
      challengeId: requestId,
    }
  } catch (error) {
    await db.delete(verification).where(activeChallenge(reservation))
    throw error
  }
}

export async function verifyBlinkSignIn(
  db: Database,
  userId: string,
  challengeId: string,
  code: string,
  provider = blinkProvider,
): Promise<BlinkMonitorSignIn> {
  await authorizeCameraAdmin(db, userId)
  if (
    !z.uuid().safeParse(challengeId).success ||
    typeof code !== 'string' ||
    !/^\d{4,8}$/.test(code)
  ) {
    throw new CameraSettingsError('Enter the code Blink sent you.')
  }
  await consumeAttempt(db, userId)
  const challenge = await readChallenge(db, userId, challengeId)
  if (!challenge) throw expired()
  const { row, data } = challenge
  const reservation = encryptSecret(randomUUID())
  const [claimed] = await db
    .update(verification)
    .set({ value: reservation })
    .where(activeChallenge(row.value))
    .returning({ id: verification.id })
  if (!claimed) throw expired()
  const agentId = challenge.data.agentId
  if (agentId) provider = agentBlinkProvider(db, agentId)
  let tokens: BlinkTokens
  try {
    tokens = await provider.finishBlinkSignIn(data.pending, code)
  } catch (error) {
    // A wrong code can be tried again; a newer sign-in or a disconnect wins.
    if (error instanceof BlinkCloudError && error.code === 'rejected') {
      await db.update(verification).set({ value: row.value }).where(activeChallenge(reservation))
    } else {
      await db.delete(verification).where(activeChallenge(reservation))
    }
    throw error
  }
  try {
    return await saveConnection(
      db,
      userId,
      reservation,
      data.pending.hardwareId,
      tokens,
      provider,
      agentId,
    )
  } catch (error) {
    await db.delete(verification).where(activeChallenge(reservation))
    throw error
  }
}

export async function cancelBlinkSignIn(db: Database, userId: string, challengeId: string) {
  await authorizeCameraAdmin(db, userId)
  const challenge = await readChallenge(db, userId, challengeId)
  if (challenge) await db.delete(verification).where(activeChallenge(challenge.row.value))
}
