import { randomUUID } from 'node:crypto'
import { and, eq, gt } from 'drizzle-orm'
import { z } from 'zod'
import { schema, type Database } from '@pb/db'
import { decryptSecret, encryptSecret } from '../security/secret-box'
import { validateBambuCredentials } from '../import/makerworld-auth'
import { consumeBambuSignInAttempt, noteBambuSignInBlock } from '../import/makerworld-auth-service'
import {
  BambuCloudError,
  BambuSignInError,
  bambuMqttUsername,
  beginBambuSignIn,
  finishBambuSignIn,
  listBambuCloudPrinters,
} from './bambu-cloud'
import {
  BAMBU_SIGN_IN_ID,
  authorizeBambuAdmin,
  lockBambuSettings,
  storeBambuAccount,
} from './bambu-monitor'

const verification = schema.verification
const challengeSchema = z.object({
  userId: z.string(),
  requestId: z.uuid(),
  challenge: z.discriminatedUnion('method', [
    z.object({ method: z.literal('email'), email: z.email().max(254) }),
    z.object({ method: z.literal('authenticator'), tfaKey: z.string().min(1).max(1024) }),
  ]),
})

const bambu = { beginBambuSignIn, finishBambuSignIn, bambuMqttUsername, listBambuCloudPrinters }

export type BambuMonitorSignIn =
  | { state: 'connected' }
  | { state: 'verification'; method: 'email' | 'authenticator'; challengeId: string }

function expired() {
  return new BambuCloudError('This Bambu sign-in expired or was cancelled. Start again.')
}

function activeChallenge(value: string) {
  return and(
    eq(verification.id, BAMBU_SIGN_IN_ID),
    eq(verification.value, value),
    gt(verification.expiresAt, new Date()),
  )
}

async function readChallenge(db: Database, userId: string, challengeId: string) {
  const [row] = await db.select().from(verification).where(eq(verification.id, BAMBU_SIGN_IN_ID))
  if (!row || row.expiresAt.getTime() <= Date.now()) return
  try {
    const data = challengeSchema.parse(JSON.parse(decryptSecret(row.value) ?? 'null'))
    if (data.userId === userId && data.requestId === challengeId) return { row, data }
  } catch {
    return
  }
}

export async function cancelBambuMonitorSignIn(db: Database, userId: string, challengeId: string) {
  await authorizeBambuAdmin(db, userId)
  const challenge = await readChallenge(db, userId, challengeId)
  if (challenge) await db.delete(verification).where(activeChallenge(challenge.row.value))
}

async function saveConnection(
  db: Database,
  userId: string,
  reservation: string,
  token: string,
  provider: typeof bambu,
) {
  const [username, devices] = await Promise.all([
    provider.bambuMqttUsername(token),
    provider.listBambuCloudPrinters(token),
  ])
  await db.transaction(async (tx) => {
    await lockBambuSettings(tx)
    await authorizeBambuAdmin(tx, userId)
    const [claimed] = await tx
      .delete(verification)
      .where(activeChallenge(reservation))
      .returning({ id: verification.id })
    if (!claimed) throw expired()
    await storeBambuAccount(tx, username, token, devices)
  })
  return { state: 'connected' } as const
}

export async function startBambuMonitorSignIn(
  db: Database,
  userId: string,
  email: string,
  password: string,
  provider = bambu,
): Promise<BambuMonitorSignIn> {
  await authorizeBambuAdmin(db, userId)
  const credentials = validateBambuCredentials(email, password)
  const reservation = encryptSecret(randomUUID())
  await consumeBambuSignInAttempt(db, userId)
  const expiresAt = new Date(Date.now() + 10 * 60_000)
  await db
    .insert(verification)
    .values({ id: BAMBU_SIGN_IN_ID, identifier: BAMBU_SIGN_IN_ID, value: reservation, expiresAt })
    .onConflictDoUpdate({
      target: verification.id,
      set: { value: reservation, expiresAt, updatedAt: new Date() },
    })
  try {
    const result = await provider.beginBambuSignIn(credentials.email, credentials.password)
    if (result.state === 'authenticated')
      return await saveConnection(db, userId, reservation, result.token, provider)
    const requestId = randomUUID()
    const value = encryptSecret(
      JSON.stringify({ userId, requestId, challenge: result.verification }),
    )
    const [updated] = await db
      .update(verification)
      .set({ value })
      .where(activeChallenge(reservation))
      .returning({ id: verification.id })
    if (!updated) throw expired()
    return { state: 'verification', method: result.verification.method, challengeId: requestId }
  } catch (error) {
    await noteBambuSignInBlock(db, error)
    await db.delete(verification).where(activeChallenge(reservation))
    throw error
  }
}

export async function verifyBambuMonitorSignIn(
  db: Database,
  userId: string,
  challengeId: string,
  code: string,
  provider = bambu,
): Promise<BambuMonitorSignIn> {
  await authorizeBambuAdmin(db, userId)
  if (
    !z.uuid().safeParse(challengeId).success ||
    typeof code !== 'string' ||
    !/^\d{6}$/.test(code)
  ) {
    throw new BambuSignInError('invalid', 'Enter the six-digit verification code.')
  }
  await consumeBambuSignInAttempt(db, userId)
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
  let token: string
  try {
    token = await provider.finishBambuSignIn(data.challenge, code)
  } catch (error) {
    await noteBambuSignInBlock(db, error)
    // A newer sign-in or a disconnect wins over an in-flight verification.
    await db.update(verification).set({ value: row.value }).where(activeChallenge(reservation))
    throw error
  }
  try {
    return await saveConnection(db, userId, reservation, token, provider)
  } catch (error) {
    await db.delete(verification).where(activeChallenge(reservation))
    throw error
  }
}
