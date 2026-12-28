// @covers SLICER-002
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { sql } from 'drizzle-orm'
import { createDb } from '@pb/db'
import { buildSlicerLinks } from './slicer-file-service'
import { setPreferredSlicers } from './slicer-preference-service'
import { SLICERS } from './slicers'

const LIB = '7f510000-0000-4000-8000-000000000001'
const MODEL = '7f510000-0000-4000-8000-00000000000a'
const FILE = '7f510000-0000-4000-8000-00000000000f'
const USER = 'slicer-pref-user'
const OTHER = 'slicer-pref-other'
const EVERY = SLICERS.map((slicer) => slicer.id)

describe('choosing which slicers are offered', { tags: ['integration'] }, () => {
  let pool: ReturnType<typeof createDb>['pool']
  let db: ReturnType<typeof createDb>['db']

  beforeAll(async () => {
    ;({ pool, db } = createDb(process.env.DATABASE_URL))
    await cleanup()
    for (const id of [USER, OTHER]) {
      await db.execute(sql`
        INSERT INTO "user" (id, name, email, email_verified)
        VALUES (${id}, 'Slicer Tester', ${id + '@example.test'}, true)`)
    }
    await db.execute(sql`
      INSERT INTO libraries (id, name, kind, backend, path)
      VALUES (${LIB}, 'Slicer Fixture', 'in_place', 'local', '/fixtures/slicers')`)
    await db.execute(sql`
      INSERT INTO models (id, library_id, path, name, slug, public_id, file_count, total_size)
      VALUES (${MODEL}, ${LIB}, 's/a', 'Sliced Model', 's-a', 'slp00000000a', 1, 1000)`)
    await db.execute(sql`
      INSERT INTO model_files (id, model_id, filename, extension, size, mtime_ms)
      VALUES (${FILE}, ${MODEL}, 'part.stl', 'stl', 1000, 1)`)
  })

  afterAll(async () => {
    await cleanup()
    await pool.end()
  })

  async function cleanup() {
    await db.execute(sql`DELETE FROM libraries WHERE id = ${LIB}`)
    await db.execute(sql`DELETE FROM "user" WHERE id IN (${USER}, ${OTHER})`)
  }

  async function offered(userId: string) {
    const result = await buildSlicerLinks(db, FILE, {
      userId,
      secret: 'test-secret',
      resolveOrigin: async () => 'https://prints.example.com',
    })
    return result.ok ? result.links.map((link) => link.id) : result.error
  }

  it('offers all until some are chosen, then only those, to that person alone', async () => {
    expect(await offered(USER)).toEqual(EVERY)

    await setPreferredSlicers(db, USER, ['cura', 'bambustudio'])
    expect(await offered(USER)).toEqual(['bambustudio', 'cura'])
    expect(await offered(OTHER)).toEqual(EVERY)

    await setPreferredSlicers(db, USER, [])
    expect(await offered(USER)).toEqual(EVERY)
  })

  it('offers all again when the only chosen slicer is no longer supported', async () => {
    await db.execute(sql`
      INSERT INTO user_preferences (user_id, slicers) VALUES (${USER}, ARRAY['retired-slicer'])
      ON CONFLICT (user_id) DO UPDATE SET slicers = EXCLUDED.slicers`)
    expect(await offered(USER)).toEqual(EVERY)
  })
})
