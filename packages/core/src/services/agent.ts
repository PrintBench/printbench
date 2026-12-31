import { createHash, randomBytes } from 'node:crypto'
import { setTimeout as wait } from 'node:timers/promises'
import { and, eq, gt, isNotNull, isNull, lt, sql } from 'drizzle-orm'
import { z } from 'zod'
import { schema, type Database } from '@pb/db'
import { encryptSecret, decryptSecret } from '../security/secret-box'
import {
  BlinkCloudError,
  type BlinkSession,
  type BlinkCamera,
  type BlinkPendingSignIn,
} from './blink-cloud'
import {
  authorizeCameraAdmin,
  CameraSettingsError,
  lockCameraSettings,
  BLINK_SIGN_IN_ID,
} from './blink-monitor'
import { agentRequest, agentResults, completion, type AgentRequest } from './agent-protocol'

const { printbenchAgents: agents, agentJobs: jobs, blinkConnection } = schema
const slot = eq(agents.slot, 'blink')
const digest = (s: string) => createHash('sha256').update(s).digest('hex')
const recent = () => new Date(Date.now() - 45000)

export async function agentStatus(db: Database) {
  const [row] = await db
    .select({ id: agents.id, lastSeen: agents.lastSeen })
    .from(agents)
    .where(and(slot, isNotNull(agents.tokenHash)))
  return row ? { id: row.id, online: !!row.lastSeen && row.lastSeen > recent() } : null
}

export async function inviteAgent(db: Database, userId: string) {
  const secret = randomBytes(32).toString('base64url')
  const expiresAt = new Date(Date.now() + 600000)
  return db.transaction(async (tx) => {
    await lockCameraSettings(tx)
    await authorizeCameraAdmin(tx, userId)
    await tx.delete(agents).where(and(slot, isNull(agents.tokenHash)))
    const [row] = await tx
      .insert(agents)
      .values({ slot: 'blink', pairingHash: digest(secret), expiresAt })
      .onConflictDoNothing()
      .returning({ id: agents.id })
    if (!row) throw new CameraSettingsError('Remove the existing agent before pairing another.')
    return { id: row.id, secret, expiresAt: expiresAt.toISOString() }
  })
}

export async function revokeAgent(db: Database, userId: string, id: string) {
  if (!z.uuid().safeParse(id).success) throw new CameraSettingsError('Select an agent.')
  await db.transaction(async (tx) => {
    await lockCameraSettings(tx)
    await authorizeCameraAdmin(tx, userId)
    const removed = await tx
      .delete(agents)
      .where(and(slot, eq(agents.id, id)))
      .returning({ id: agents.id })
    if (!removed.length) return
    await tx.delete(schema.verification).where(eq(schema.verification.id, BLINK_SIGN_IN_ID))
    await tx
      .update(blinkConnection)
      .set({
        credentials: null,
        generation: sql`gen_random_uuid()`,
        status: 'sign-in-required',
        lastError: 'Agent removed. Reconnect Blink to resume pictures.',
      })
      .where(eq(blinkConnection.agentId, id))
  })
}

export async function pairAgent(db: Database, secret: string, token: string) {
  const [row] = await db
    .update(agents)
    .set({ pairingHash: null, tokenHash: digest(token), lastSeen: new Date() })
    .where(
      and(
        slot,
        eq(agents.pairingHash, digest(secret)),
        gt(agents.expiresAt, new Date()),
        isNull(agents.tokenHash),
      ),
    )
    .returning({ id: agents.id })
  return !!row
}

export async function authenticateAgent(db: Database, token: string) {
  const [row] = await db
    .select({ id: agents.id })
    .from(agents)
    .where(and(slot, eq(agents.tokenHash, digest(token))))
  return row?.id
}

// Proxies can keep an old connection alive after the agent restarts.
// An idle request may signal work, but must never consume a job itself.
export async function waitForAgentWork(db: Database, agentId: string, signal: AbortSignal) {
  const [agent] = await db
    .update(agents)
    .set({ lastSeen: new Date() })
    .where(and(eq(agents.id, agentId), isNotNull(agents.tokenHash)))
    .returning({ id: agents.id })
  if (!agent) return false
  await db.delete(jobs).where(lt(jobs.expiresAt, new Date()))
  // Idle agents make one outbound request every 15 seconds. Never hold a
  // database connection while waiting for work or for the agent to reply.
  const deadline = Date.now() + 15000
  do {
    if (signal.aborted) return false
    const [found] = await db
      .select({ id: jobs.id })
      .from(jobs)
      .where(
        and(eq(jobs.agentId, agentId), isNotNull(jobs.request), gt(jobs.expiresAt, new Date())),
      )
      .limit(1)
    if (found) return true
    await wait(1500, undefined, { signal }).catch(() => {})
  } while (Date.now() < deadline)
  return false
}

// Claim once. A duplicate poll must never wake the camera or rotate a token twice.
export async function pollAgent(db: Database, agentId: string) {
  return db.transaction(async (tx) => {
    const [job] = await tx
      .select()
      .from(jobs)
      .where(
        and(eq(jobs.agentId, agentId), isNotNull(jobs.request), gt(jobs.expiresAt, new Date())),
      )
      .orderBy(jobs.expiresAt)
      .limit(1)
      .for('update', { skipLocked: true })
    if (!job) return null
    const request = agentRequest.parse(JSON.parse(decryptSecret(job.request) ?? 'null'))
    await tx.update(jobs).set({ request: null }).where(eq(jobs.id, job.id))
    return { id: job.id, request }
  })
}

export async function completeAgentJob(
  db: Database,
  agentId: string,
  id: string,
  result: z.infer<typeof completion>,
) {
  const [row] = await db
    .update(jobs)
    .set({ response: encryptSecret(JSON.stringify(result)) })
    .where(
      and(
        eq(jobs.id, id),
        eq(jobs.agentId, agentId),
        isNull(jobs.request),
        isNull(jobs.response),
        gt(jobs.expiresAt, new Date()),
      ),
    )
    .returning({ id: jobs.id })
  return !!row
}

function unavailable() {
  return new BlinkCloudError(
    'unavailable',
    'PrintBench Agent is offline or did not respond. Check the agent container.',
  )
}
type Camera = Pick<BlinkCamera, 'blinkId' | 'networkId' | 'kind'>
export function agentBlinkProvider(db: Database, agentId: string) {
  async function call<T>(req: AgentRequest, validator: z.ZodType<T>): Promise<T> {
    const agent = await agentStatus(db)
    if (!agent?.online || agent.id !== agentId) throw unavailable()
    const expiresAt = new Date(Date.now() + (req.op === 'snapshot' ? 210000 : 55000))
    const [job] = await db
      .insert(jobs)
      .values({
        agentId,
        request: encryptSecret(JSON.stringify(agentRequest.parse(req))),
        expiresAt,
      })
      .returning({ id: jobs.id })
    if (!job) throw unavailable()
    try {
      while (Date.now() < expiresAt.getTime()) {
        await wait(300)
        const [row] = await db
          .select({ response: jobs.response })
          .from(jobs)
          .where(eq(jobs.id, job.id))
        if (!row) throw unavailable()
        if (!row.response) continue
        const result = completion.parse(JSON.parse(decryptSecret(row.response) ?? 'null'))
        if (!result.ok)
          throw new BlinkCloudError(
            result.error,
            'PrintBench Agent could not complete the Blink request.',
          )
        const data = validator.safeParse(result.value)
        if (!data.success)
          throw new BlinkCloudError(
            'unsupported',
            'Unexpected reply from PrintBench Agent. Check the agent version.',
          )
        return data.data
      }
      throw unavailable()
    } finally {
      await db.delete(jobs).where(eq(jobs.id, job.id))
    }
  }
  return {
    beginBlinkSignIn: (email: string, password: string, hardwareId: string) =>
      call({ op: 'login', email, password, hardwareId }, agentResults.login),
    finishBlinkSignIn: (pending: BlinkPendingSignIn, code: string) =>
      call({ op: 'verify', pending, code }, agentResults.verify),
    readBlinkAccount: (accessToken: string) =>
      call({ op: 'account', accessToken }, agentResults.account),
    listBlinkCameras: (session: BlinkSession) => call({ op: 'list', session }, agentResults.list),
    readBlinkCameraOnBattery: (session: BlinkSession, camera: Camera) =>
      call({ op: 'power', session, camera }, agentResults.power),
    refreshBlinkTokens: (refreshToken: string, hardwareId: string) =>
      call({ op: 'refresh', refreshToken, hardwareId }, agentResults.refresh),
    takeBlinkSnapshot: async (session: BlinkSession, camera: Camera) => {
      const result = await call({ op: 'snapshot', session, camera }, agentResults.snapshot)
      return { camera: result.camera, jpeg: Buffer.from(result.jpeg, 'base64') }
    },
  }
}
