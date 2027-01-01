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
    .select({ id: agents.id, lastSeen: agents.lastSeen, version: agents.version })
    .from(agents)
    .where(and(slot, isNotNull(agents.tokenHash)))
  return row
    ? { id: row.id, version: row.version, online: !!row.lastSeen && row.lastSeen > recent() }
    : null
}

export async function inviteAgent(db: Database, userId: string) {
  const secret = randomBytes(32).toString('base64url')
  const expiresAt = new Date(Date.now() + 30 * 60000)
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
export async function waitForAgentWork(
  db: Database,
  agentId: string,
  signal: AbortSignal,
  version: string | null = null,
) {
  const [agent] = await db
    .update(agents)
    .set({ lastSeen: new Date(), version })
    .where(and(eq(agents.id, agentId), isNotNull(agents.tokenHash)))
    .returning({ id: agents.id })
  if (!agent) return false
  await cleanAgentJobs(db)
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
    await tx.update(jobs).set({ request: null, activeAt: new Date() }).where(eq(jobs.id, job.id))
    return { id: job.id, request, remainingMs: Math.max(0, job.expiresAt.getTime() - Date.now()) }
  })
}

export async function cleanAgentJobs(db: Database) {
  await db.delete(jobs).where(lt(jobs.expiresAt, new Date()))
}

export async function heartbeat(db: Database, agentId: string, id: string) {
  const [row] = await db
    .update(jobs)
    .set({ activeAt: new Date() })
    .where(
      and(
        eq(jobs.agentId, agentId),
        eq(jobs.id, id),
        isNull(jobs.request),
        isNull(jobs.response),
        gt(jobs.expiresAt, new Date()),
      ),
    )
    .returning({ id: jobs.id })
  return !!row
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
const failureText = {
  rejected: 'Blink rejected the sign-in details sent by the agent.',
  blocked: 'Blink is limiting requests from the agent.',
  unavailable: 'PrintBench Agent could not reach Blink.',
  unsupported: 'Blink sent an unexpected reply. Check for an agent update.',
  'signed-out': 'Blink no longer accepts the sign-in. Reconnect the account.',
  'camera-failed': 'Blink could not take a picture. Check the camera in the Blink app.',
}

export async function readAgentResult(db: Database, id: string) {
  const [row] = await db
    .select({ response: jobs.response, activeAt: jobs.activeAt, lastSeen: agents.lastSeen })
    .from(jobs)
    .innerJoin(agents, eq(agents.id, jobs.agentId))
    .where(eq(jobs.id, id))
  return row
}
export function agentBlinkProvider(
  db: Database,
  agentId: string,
  signal?: AbortSignal,
  readResult = readAgentResult,
) {
  async function call<T>(req: AgentRequest, validator: z.ZodType<T>): Promise<T> {
    signal?.throwIfAborted()
    const agent = await agentStatus(db)
    if (!agent?.online || agent.id !== agentId) throw unavailable()
    const expiresAt = new Date(
      Date.now() + (req.op === 'snapshot' || req.op === 'refresh' ? 210000 : 55000),
    )
    signal?.throwIfAborted()
    const [job] = await db
      .insert(jobs)
      .values({
        agentId,
        request: encryptSecret(JSON.stringify(agentRequest.parse(req))),
        expiresAt,
      })
      .returning({ id: jobs.id })
    if (!job) throw unavailable()
    let graceUntil = 0
    try {
      while (Date.now() < expiresAt.getTime()) {
        // A claimed refresh may have already rotated the credential. Give it
        // a bounded chance to finish before the worker drains the other services.
        if (signal?.aborted && req.op !== 'refresh') signal.throwIfAborted()
        await wait(300)
        let row
        if (signal?.aborted) {
          graceUntil ||= Date.now() + 20000
          if (Date.now() >= graceUntil) signal.throwIfAborted()
        }
        try {
          if (signal?.aborted && req.op === 'refresh') {
            // Compete with the claim under the same row lock. If the agent
            // won, keep listening for its rotated credential during shutdown.
            const cancelled = await db
              .delete(jobs)
              .where(and(eq(jobs.id, job.id), isNotNull(jobs.request)))
              .returning({ id: jobs.id })
            if (cancelled.length) signal.throwIfAborted()
          }
          row = await readResult(db, job.id)
        } catch (error) {
          if (req.op !== 'refresh' || (signal?.aborted && error === signal.reason)) throw error
          // A temporary database failure must not discard the pending rotation.
          await wait(500)
          continue
        }
        if (!row) throw unavailable()
        if (!row.response) {
          if (!row.activeAt && (!row.lastSeen || row.lastSeen < recent())) throw unavailable()
          if (row.activeAt && req.op === 'snapshot' && row.activeAt < recent()) throw unavailable()
          continue
        }
        const result = completion.parse(JSON.parse(decryptSecret(row.response) ?? 'null'))
        if (!result.ok)
          throw new BlinkCloudError(
            result.error,
            result.http
              ? `PrintBench Agent received HTTP ${result.http.status} from Blink while ${result.http.step}.${['starting sign-in', 'opening the sign-in page'].includes(result.http.step) ? ' Blink has not received your email or password.' : ''}`
              : failureText[result.error],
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
      // The worker also prunes expired rows. A cleanup outage should not
      // override a successfully returned replacement token.
      await db
        .delete(jobs)
        .where(eq(jobs.id, job.id))
        .catch(() => {})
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
