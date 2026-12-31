// @covers PRINTER-003
import { randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { closeDb, getDb, schema } from '@pb/db'
import {
  cleanAgentJobs,
  readAgentResult,
  agentBlinkProvider,
  agentStatus,
  inviteAgent,
  revokeAgent,
} from '@pb/core/agent'
import { assignment, agentRequest } from '@pb/core/agent-protocol'
import { disconnectBlink, readBlinkWorkerConfig } from '@pb/core/blink-monitor'
import { startBlinkSignIn, verifyBlinkSignIn } from '@pb/core/blink-monitor-sign-in'
import { POST } from './route'

describe('PrintBench Agent pairing and Blink delivery', { tags: ['integration'] }, () => {
  const admin = randomUUID()
  const member = randomUUID()
  const token = randomBytes(32).toString('base64url')
  let created = false
  const send = (action: string, data?: unknown, bearer = token) =>
    POST(
      new Request('https://example.test/api/agent', {
        method: 'POST',
        headers: {
          authorization: 'Bearer ' + bearer,
          'x-printbench-agent': action,
          'x-printbench-version': '1.2.3',
        },
        body: JSON.stringify(data),
      }),
    )
  beforeAll(async () => {
    const db = getDb()
    if (
      (await db.select().from(schema.printbenchAgents)).length ||
      (await db.select().from(schema.blinkConnection)).length
    )
      throw Error('Use an empty test database.')
    vi.stubEnv('BETTER_AUTH_SECRET', 'test-only-agent-secret')
    await db.insert(schema.user).values(
      [admin, member].map((id) => ({
        id,
        email: id + '@example.test',
        name: 'Fixture',
        role: id === admin ? 'admin' : 'member',
      })),
    )
    created = true
  })
  afterAll(async () => {
    if (created) {
      const db = getDb()
      await disconnectBlink(db, admin)
      await db.delete(schema.printbenchAgents)
      await db
        .delete(schema.verification)
        .where(eq(schema.verification.identifier, 'printbench:blink:attempts:' + admin))
      for (const id of [member, admin]) await db.delete(schema.user).where(eq(schema.user.id, id))
    }
    await closeDb()
    vi.unstubAllEnvs()
  })
  it('requires an admin and accepts a private invitation only once before expiry', async () => {
    const db = getDb()
    await expect(inviteAgent(db, member)).rejects.toThrow()
    const old = await inviteAgent(db, admin)
    await db.update(schema.printbenchAgents).set({ expiresAt: new Date(0) })
    expect((await send('pair', old.secret)).status).toBe(401)
    const invite = await inviteAgent(db, admin)
    try {
      const attempts = await Promise.all([send('pair', invite.secret), send('pair', invite.secret)])
      expect(attempts.map((r) => r.status).sort()).toEqual([204, 401])
      expect((await send('poll', undefined, invite.secret)).status).toBe(401)
      expect((await send('poll')).status).toBe(204)
      await expect(revokeAgent(db, member, invite.id)).rejects.toThrow()
      expect(await agentStatus(db)).toEqual({ id: invite.id, online: true, version: null })
      const saved = JSON.stringify(await db.select().from(schema.printbenchAgents))
      expect(saved).not.toContain(invite.secret)
      expect(saved).not.toContain(token)
    } finally {
      await revokeAgent(db, admin, invite.id)
    }
    expect((await send('poll')).status).toBe(401)
  })

  async function answer(op: string, value: unknown) {
    for (let n = 0; n < 150; n++) {
      const response = await send('poll')
      if (response.status === 204) {
        await delay(20)
        continue
      }
      const { id, request } = assignment.parse(await response.json())
      expect(request.op).toBe(op)
      expect((await send('poll')).status).toBe(204)
      const reply = { id, result: { ok: true, value } }
      expect((await send('complete', reply, 'a'.repeat(43))).status).toBe(401)
      expect((await send('complete', reply)).status).toBe(204)
      expect((await send('complete', reply)).status).toBe(409)
      return request
    }
    throw Error('Missing agent request: ' + op)
  }

  it('routes verification, camera discovery, refresh and pictures through the paired device and fails closed after removal', async () => {
    const db = getDb()
    const invite = await inviteAgent(db, admin)
    const camera = {
      blinkId: 12,
      networkId: 4,
      name: 'Printer',
      kind: 'default' as const,
      productType: 'owl',
      battery: null,
      thumbnail: null,
    }
    const tokens = { accessToken: 'old', refreshToken: 'renew', expiresAt: Date.now() + 60000 }
    const session = { accountId: 18, tier: 'e011', accessToken: 'old' }
    try {
      expect((await send('pair', invite.secret)).status).toBe(204)
      const login = startBlinkSignIn(
        db,
        admin,
        'test@example.test',
        'very-private-password',
        undefined,
        invite.id,
      )
      await vi.waitFor(async () => {
        const [row] = await db.select().from(schema.agentJobs)
        expect(row?.request).toBeTruthy()
        expect(row?.request).not.toContain('very-private-password')
      })
      // A stale long poll behind a reverse proxy cannot steal the login.
      expect((await send('wait')).status).toBe(200)
      expect((await send('wait')).status).toBe(200)
      expect((await agentStatus(db))?.version).toBe('1.2.3')
      await answer('login', {
        state: 'verification',
        channel: 'sms',
        destination: null,
        pending: { hardwareId: randomUUID(), cookies: {}, csrf: 'csrf', verifier: 'test' },
      })
      const state = await login
      if (state.state !== 'verification') throw Error('Expected a challenge')
      const verified = verifyBlinkSignIn(db, admin, state.challengeId, '123456')
      await answer('verify', tokens)
      await answer('account', session)
      await answer('list', [camera])
      await answer('power', false)
      await expect(verified).resolves.toEqual({ state: 'connected' })
      expect((await readBlinkWorkerConfig(db))?.agentId).toBe(invite.id)
      const provider = agentBlinkProvider(db, invite.id)
      const refresh = provider.refreshBlinkTokens('renew', randomUUID())
      await answer('refresh', { ...tokens, accessToken: 'new' })
      expect((await refresh).accessToken).toBe('new')
      const shutdown = new AbortController()
      let failed = false
      const draining = agentBlinkProvider(db, invite.id, shutdown.signal, async (database, id) => {
        if (!failed) {
          failed = true
          throw Error('transient database error')
        }
        return readAgentResult(database, id)
      })
      const rotation = draining.refreshBlinkTokens('renew', randomUUID())
      await vi.waitFor(async () => expect(await db.select().from(schema.agentJobs)).toHaveLength(1))
      const claimed = assignment.parse(await (await send('poll')).json())
      expect(claimed.remainingMs).toBeGreaterThan(55000)
      shutdown.abort()
      await vi.waitFor(() => expect(failed).toBe(true))
      const rotated = { ...tokens, refreshToken: 'rotated-on-shutdown' }
      expect(
        (await send('complete', { id: claimed.id, result: { ok: true, value: rotated } })).status,
      ).toBe(204)
      await expect(rotation).resolves.toEqual(rotated)
      const refused = provider.beginBlinkSignIn('agent@example.test', 'test', randomUUID())
      await vi.waitFor(async () => expect(await db.select().from(schema.agentJobs)).toHaveLength(1))
      const signIn = assignment.parse(await (await send('poll')).json())
      await send('complete', {
        id: signIn.id,
        result: {
          ok: false,
          error: 'unsupported',
          http: { status: 406, step: 'starting sign-in' },
        },
      })
      await expect(refused).rejects.toThrow(
        /406.*starting sign-in.*not received your email or password/,
      )
      const picture = provider.takeBlinkSnapshot(session, camera)
      await answer('snapshot', { camera, jpeg: Buffer.from('test-image').toString('base64') })
      expect((await picture).jpeg.toString()).toBe('test-image')
      expect(await db.select().from(schema.agentJobs)).toHaveLength(0)
      const stale = provider.takeBlinkSnapshot(session, camera)
      const failure = expect(stale).rejects.toMatchObject({ code: 'unavailable' })
      await vi.waitFor(async () => expect(await db.select().from(schema.agentJobs)).toHaveLength(1))
      const claim = assignment.parse(await (await send('poll')).json())
      expect((await send('heartbeat', claim.id)).status).toBe(204)
      await db.update(schema.agentJobs).set({ activeAt: new Date(0) })
      await failure
      expect((await send('heartbeat', claim.id)).status).toBe(409)
      await db
        .insert(schema.agentJobs)
        .values({ agentId: invite.id, request: 'expired', expiresAt: new Date(0) })
      await cleanAgentJobs(db)
      expect(await db.select().from(schema.agentJobs)).toHaveLength(0)
      await db.update(schema.printbenchAgents).set({ lastSeen: new Date(0) })
      await expect(provider.takeBlinkSnapshot(session, camera)).rejects.toMatchObject({
        code: 'unavailable',
      })
      await revokeAgent(db, admin, invite.id)
      expect((await readBlinkWorkerConfig(db))?.tokens).toBeNull()
      await expect(provider.takeBlinkSnapshot(session, camera)).rejects.toMatchObject({
        code: 'unavailable',
      })
    } finally {
      await revokeAgent(db, admin, invite.id)
    }
  })
})

it('only accepts Blink operations and validated regional hosts', () => {
  expect(agentRequest.safeParse({ op: 'fetch', url: 'https://example.com' }).success).toBe(false)
  expect(
    agentRequest.safeParse({
      op: 'list',
      session: { tier: 'other.test/', accountId: 1, accessToken: 't' },
    }).success,
  ).toBe(false)
})
