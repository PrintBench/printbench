// @covers API-001 API-002 API-005
import { randomUUID } from 'node:crypto'
import { and, eq, inArray } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { z } from 'zod'
import { defineContract } from '@pb/api'
import { ApiTokenError, CLIPPER_TOKEN_PREFIX, createApiToken } from '@pb/auth/api-tokens'
import { getDb, schema } from '@pb/db'
import { GET as me } from '@/app/api/v1/me/route'
import { DELETE as revoke } from '@/app/api/v1/me/tokens/[id]/route'
import { GET as library } from '@/app/api/v1/libraries/[id]/route'
import { GET as libraries, POST as addLibrary } from '@/app/api/v1/libraries/route'
import { POST as upload } from '@/app/api/v1/uploads/route'
import { apiRoute } from './handler'

/*
 * Through the real route handlers and Postgres: what a script holding a token
 * sees from the moment the token is made until it stops working.
 */

const day = 24 * 60 * 60 * 1000

function call(
  route: ReturnType<typeof apiRoute>,
  token?: string,
  params: Record<string, string> = {},
  method = 'GET',
) {
  const headers = new Headers({ 'X-Forwarded-For': '203.0.113.7' })
  if (token) headers.set('Authorization', 'Bearer ' + token)
  return route(new Request('http://localhost/api/v1/test', { method, headers }), {
    params: Promise.resolve(params),
  })
}

async function problem(response: Response) {
  expect(response.headers.get('Content-Type')).toBe('application/problem+json')
  return (await response.json()) as { code: string; status: number }
}

describe('API tokens', { tags: ['integration'] }, () => {
  const member = randomUUID()
  const admin = randomUUID()

  beforeAll(async () => {
    await getDb()
      .insert(schema.user)
      .values([
        { id: member, name: 'API member', email: member + '@example.test', role: 'member' },
        { id: admin, name: 'API admin', email: admin + '@example.test', role: 'admin' },
      ])
  })

  afterAll(async () => {
    const db = getDb()
    await db.delete(schema.auditEvents).where(inArray(schema.auditEvents.actorId, [member, admin]))
    await db.delete(schema.user).where(inArray(schema.user.id, [member, admin]))
  })

  function mint(userId: string, role: string, scopes: string[], expiresAt: Date | null = null) {
    return createApiToken(getDb(), { userId, role, name: 'Script', scopes, expiresAt })
  }

  it('works as its owner until it is revoked, and never stores the plaintext', async () => {
    const db = getDb()
    const { token, entry } = await mint(
      member,
      'member',
      ['model:read'],
      new Date(Date.now() + day),
    )
    expect(token).toMatch(/^pb_pat_[A-Za-z0-9_-]{43}$/)
    const [stored] = await db
      .select()
      .from(schema.apiTokens)
      .where(eq(schema.apiTokens.id, entry.id))
    expect(JSON.stringify(stored)).not.toContain(token.slice(7))

    const ok = await call(me, token)
    expect(ok.status).toBe(200)
    expect(ok.headers.get('Cache-Control')).toContain('no-store')
    expect(ok.headers.get('X-Request-Id')).toBeTruthy()
    expect(Number(ok.headers.get('RateLimit-Remaining'))).toBeGreaterThan(0)
    const body = await ok.json()
    expect(body.user).toEqual({ id: member, name: 'API member', role: 'member' })
    expect(body.token).toMatchObject({ id: entry.id, name: 'Script', scopes: ['model:read'] })
    expect(body.token).not.toHaveProperty('tokenHash')

    const [used] = await db.select().from(schema.apiTokens).where(eq(schema.apiTokens.id, entry.id))
    expect(used!.lastUsedAt).not.toBeNull()
    expect(used!.lastUsedIp).toBe('203.0.113.7')

    // Someone else's token id is not found, rather than forbidden: ids are not confirmed to strangers.
    const theirs = await mint(admin, 'admin', ['model:read'])
    expect((await call(revoke, token, { id: theirs.entry.id }, 'DELETE')).status).toBe(404)
    expect((await call(me, theirs.token)).status).toBe(200)

    expect((await call(revoke, token, { id: entry.id }, 'DELETE')).status).toBe(204)
    const after = await call(me, token)
    expect(after.status).toBe(401)
    expect((await problem(after)).code).toBe('token_revoked')

    const [event] = await db
      .select()
      .from(schema.auditEvents)
      .where(
        and(eq(schema.auditEvents.actorId, member), eq(schema.auditEvents.action, 'token.revoked')),
      )
    expect(event).toMatchObject({ targetId: entry.id, ip: '203.0.113.7' })
    expect(event!.detail).toMatchObject({ via: 'api', tokenId: entry.id })
  })

  it('stops working when it expires, and refuses a missing or unknown token', async () => {
    const { token, entry } = await mint(
      member,
      'member',
      ['model:read'],
      new Date(Date.now() + day),
    )
    await getDb()
      .update(schema.apiTokens)
      .set({ expiresAt: new Date(Date.now() - 1000) })
      .where(eq(schema.apiTokens.id, entry.id))
    expect((await problem(await call(me, token))).code).toBe('token_expired')

    const missing = await call(me)
    expect(missing.status).toBe(401)
    expect(missing.headers.get('WWW-Authenticate')).toContain('Bearer')
    expect((await problem(await call(me, 'pb_pat_' + 'x'.repeat(43)))).code).toBe('unauthenticated')
  })

  describe('a route that needs a scope and a role', () => {
    const settingsRoute = apiRoute(
      defineContract({
        id: 'testReadSettings',
        method: 'GET',
        path: '/test',
        summary: 'Test',
        tag: 'Test',
        access: { scope: 'settings:read', action: 'settings:manage' },
        response: z.object({ ok: z.literal(true) }),
      }),
      async () => ({ ok: true as const }),
    )

    it('answers only when the token holds the scope and its owner holds the role, as of now', async () => {
      const scoped = await mint(admin, 'admin', ['settings:read'])
      const unscoped = await mint(admin, 'admin', ['model:read'])
      expect((await call(settingsRoute, scoped.token)).status).toBe(200)

      const narrow = await call(settingsRoute, unscoped.token)
      expect(narrow.status).toBe(403)
      expect((await problem(narrow)).code).toBe('insufficient_scope')
      expect(narrow.headers.get('WWW-Authenticate')).toContain('scope="settings:read"')

      // The role is read on each request: a demotion narrows tokens already issued.
      await getDb().update(schema.user).set({ role: 'member' }).where(eq(schema.user.id, admin))
      const demoted = await call(settingsRoute, scoped.token)
      expect(demoted.status).toBe(403)
      expect((await problem(demoted)).code).toBe('forbidden')

      await getDb()
        .update(schema.user)
        .set({ role: 'admin', banned: true })
        .where(eq(schema.user.id, admin))
      expect((await call(settingsRoute, scoped.token)).status).toBe(401)
      await getDb().update(schema.user).set({ banned: false }).where(eq(schema.user.id, admin))
      expect((await call(settingsRoute, scoped.token)).status).toBe(200)
    })

    it('cannot be granted beyond the role of the person making the token', async () => {
      await expect(mint(member, 'member', ['settings:read'])).rejects.toThrow(ApiTokenError)
      await expect(mint(member, 'member', ['no:such-scope'])).rejects.toThrow(ApiTokenError)
    })
  })
  it('shows where a library lives only to an admin whose token may change libraries', async () => {
    const libraryId = randomUUID()
    await getDb()
      .insert(schema.libraries)
      .values({ id: libraryId, name: 'Hidden path ' + libraryId, path: '/srv/private/prints' })
    try {
      const read = async (userId: string, role: string, scopes: string[]) => {
        const { token } = await mint(userId, role, scopes)
        const response = await call(library, token, { id: libraryId })
        expect(response.status).toBe(200)
        return JSON.stringify(await response.json())
      }
      // The admin role alone is not enough: a read-only token can be handed to a dashboard.
      expect(await read(member, 'member', ['library:read'])).not.toContain('/srv/private')
      expect(await read(admin, 'admin', ['library:read'])).not.toContain('/srv/private')
      expect(await read(admin, 'admin', ['library:read', 'library:write'])).toContain(
        '"path":"/srv/private/prints"',
      )
    } finally {
      await getDb().delete(schema.libraries).where(eq(schema.libraries.id, libraryId))
    }
  })
  it('keeps a clipper token made before the API working for what the clipper does', async () => {
    // Upload tickets are signed with this key; CI has no .env to supply it.
    vi.stubEnv('BETTER_AUTH_SECRET', 'clipper-token-integration-test-secret')
    // As migration 0028 copied each clipper token: same secret, these two scopes.
    const { token } = await createApiToken(getDb(), {
      userId: member,
      role: 'member',
      name: 'Firefox',
      scopes: ['library:read', 'model:upload'],
      expiresAt: new Date(Date.now() + 30 * day),
      prefix: CLIPPER_TOKEN_PREFIX,
      createdVia: 'migration:clipper',
    })
    const libraryId = randomUUID()
    await getDb()
      .insert(schema.libraries)
      .values({ id: libraryId, name: 'Clipped ' + libraryId, kind: 'managed', path: '/clipped' })
    try {
      const auth = { Authorization: 'Bearer ' + token }
      const listed = await libraries(
        new Request('http://localhost/api/v1/libraries?acceptsUploads=true&limit=100', {
          headers: auth,
        }),
        { params: Promise.resolve({}) },
      )
      expect(listed.status).toBe(200)
      expect((await listed.json()).data).toContainEqual(
        expect.objectContaining({ id: libraryId, acceptsUploads: true }),
      )

      const ticket = await upload(
        new Request('http://localhost/api/v1/uploads', {
          method: 'POST',
          headers: { ...auth, 'Content-Type': 'application/json' },
          body: JSON.stringify({ libraryId, path: 'clipped.stl', size: 84 }),
        }),
        { params: Promise.resolve({}) },
      )
      expect(ticket.status).toBe(201)
      expect((await ticket.json()).uploadUrl).toContain('/api/upload?library=' + libraryId)

      // Only what the clipper ever needed: nothing more came with the upgrade.
      const edit = await addLibrary(
        new Request('http://localhost/api/v1/libraries', {
          method: 'POST',
          headers: { ...auth, 'Content-Type': 'application/json' },
          body: JSON.stringify({ name: 'Not allowed', kind: 'managed' }),
        }),
        { params: Promise.resolve({}) },
      )
      expect((await problem(edit)).code).toBe('insufficient_scope')
    } finally {
      vi.unstubAllEnvs()
      await getDb().delete(schema.libraries).where(eq(schema.libraries.id, libraryId))
    }
  })
})
