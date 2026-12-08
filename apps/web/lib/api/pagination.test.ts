// @contract api/pagination
import { randomUUID } from 'node:crypto'
import { eq, inArray, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApiToken } from '@pb/auth/api-tokens'
import { ensureLikedList } from '@pb/core'
import { getDb, schema } from '@pb/db'
import { GET as auditEvents } from '@/app/api/v1/audit-events/route'
import { GET as likes } from '@/app/api/v1/me/likes/route'
import { GET as models } from '@/app/api/v1/models/route'
import { GET as prints } from '@/app/api/v1/prints/route'
import type { apiRoute } from './handler'

/*
 * The promise every list makes: walking it page by page returns each item
 * exactly once, in the same order as one big page, even when rows tie on the
 * sort key or differ only in microseconds (Postgres keeps them; a cursor
 * carries JavaScript's milliseconds), and even when something is added
 * mid-walk.
 */

type Route = ReturnType<typeof apiRoute>

const user = randomUUID()
const library = randomUUID()
const modelIds = [0, 1, 2, 3, 4].map(() => randomUUID())
const publicIds = modelIds.map((_, index) => `pgtest${randomUUID().slice(0, 8)}${index}`)
let token: string

async function get(route: Route, query: Record<string, string>) {
  const url = new URL('http://localhost/api/v1/test')
  for (const [key, value] of Object.entries(query)) url.searchParams.set(key, value)
  const response = await route(
    new Request(url, { headers: { Authorization: 'Bearer ' + token } }),
    { params: Promise.resolve({}) },
  )
  return { status: response.status, body: await response.json() }
}

/** Every item, one page of `limit` at a time, with a hook to run between pages. */
async function walk(
  route: Route,
  query: Record<string, string>,
  limit: number,
  between?: (page: number) => Promise<void>,
) {
  const seen: string[] = []
  let cursor: string | null = null
  for (let page = 0; page < 50; page++) {
    const { status, body } = await get(route, {
      ...query,
      limit: String(limit),
      ...(cursor && { cursor }),
    })
    expect(status).toBe(200)
    seen.push(
      ...body.data.map((item: { id?: string; publicId?: string }) => item.id ?? item.publicId),
    )
    cursor = body.nextCursor
    if (!cursor) return seen
    await between?.(page)
  }
  throw new Error('The walk never ended')
}

describe('list pagination', { tags: ['integration'] }, () => {
  beforeAll(async () => {
    const db = getDb()
    await db.insert(schema.user).values({
      id: user,
      name: 'Pager',
      email: user + '@example.test',
      // Admin only so the audit trail can be read; nothing else here depends on the role.
      role: 'admin',
    })
    await db
      .insert(schema.libraries)
      .values({ id: library, name: 'Pages ' + library, path: '/pages' })
    // Three share a name, so the id has to break the tie.
    const names = ['Page A', 'Page A', 'Page A', 'Page B', 'Page C']
    for (const [index, id] of modelIds.entries()) {
      await db.execute(sql`
        INSERT INTO models (id, library_id, path, name, slug, public_id, file_count, total_size)
        VALUES (${id}, ${library}, ${'pages/' + index}, ${names[index]}, ${'pg-' + id},
                ${publicIds[index]}, 1, 10)`)
    }

    // Prints a microsecond apart within one millisecond, and two at the very same instant.
    for (const at of ['000100', '000200', '000300', '000300', '000900']) {
      await db.execute(sql`
        INSERT INTO print_runs (model_id, status, started_at, created_at)
        VALUES (${modelIds[0]}, 'success', ${'2026-01-01T10:00:00.' + at + 'Z'}::timestamptz,
                '2026-01-01T09:00:00Z')`)
    }

    const listId = await ensureLikedList(db, user)
    const likedAt = ['000100', '000200', '000300', '000300', '001900']
    for (const [index, id] of modelIds.entries()) {
      await db.execute(sql`
        INSERT INTO list_items (list_id, model_id, created_at)
        VALUES (${listId}, ${id}, ${'2026-01-01T10:00:00.' + likedAt[index] + 'Z'}::timestamptz)`)
    }

    // Events at the same instants, recorded as this user so the walk sees only these.
    for (const at of ['000100', '000200', '000300', '000300', '000900']) {
      await db.insert(schema.auditEvents).values({
        occurredAt: sql`${'2026-01-01T10:00:00.' + at + 'Z'}::timestamptz`,
        action: 'model.updated',
        actorType: 'user',
        actorId: user,
        source: 'web',
      })
    }

    ;({ token } = await createApiToken(db, {
      userId: user,
      role: 'admin',
      name: 'Pager',
      scopes: ['model:read', 'print:read', 'diagnostics:read'],
      expiresAt: null,
    }))
  })

  afterAll(async () => {
    const db = getDb()
    await db.delete(schema.printRuns).where(inArray(schema.printRuns.modelId, modelIds))
    await db.delete(schema.models).where(eq(schema.models.libraryId, library))
    await db.delete(schema.libraries).where(eq(schema.libraries.id, library))
    await db.delete(schema.auditEvents).where(eq(schema.auditEvents.actorId, user))
    await db.delete(schema.user).where(eq(schema.user.id, user))
  })

  it.each([
    ['models', models, { libraryId: library }],
    ['prints', prints, { modelPublicId: publicIds[0]! }],
    ['likes', likes, {}],
    ['audit events', auditEvents, { actorId: user }],
  ] as const)(
    'walks %s one item at a time without skipping or repeating',
    async (_, route, query) => {
      const { body: whole } = await get(route, { ...query, limit: '100' })
      const expected = whole.data.map(
        (item: { id?: string; publicId?: string }) => item.id ?? item.publicId,
      )
      expect(expected).toHaveLength(5)
      expect(await walk(route, query, 1)).toEqual(expected)
      expect(await walk(route, query, 2)).toEqual(expected)
    },
  )

  it('keeps its place when a model is added before the cursor mid-walk', async () => {
    const before = await walk(models, { libraryId: library }, 2)
    const added = randomUUID()
    const during = await walk(models, { libraryId: library }, 2, async (page) => {
      if (page !== 0) return
      // Sorts first, so an offset would shift every later page by one.
      await getDb().execute(sql`
        INSERT INTO models (id, library_id, path, name, slug, public_id, file_count, total_size)
        VALUES (${added}, ${library}, 'pages/added', 'Page 0', ${'pg-' + added},
                ${'pgadd' + added.slice(0, 8)}, 1, 10)`)
    })
    expect(during).toEqual(before)
    await getDb().delete(schema.models).where(eq(schema.models.id, added))
  })

  it('refuses a cursor it did not mint', async () => {
    const { status, body } = await get(models, { cursor: 'not-a-cursor' })
    expect(status).toBe(400)
    expect(body.code).toBe('bad_request')
  })
})
