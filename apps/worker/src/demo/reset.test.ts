// @covers DEMO-001
import { mkdir, mkdtemp, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { eq, sql } from 'drizzle-orm'
import pg from 'pg'
import {
  countEmptySpools,
  createStorageAdapter,
  demoUploadsPath,
  getSettings,
  listManagedPrinters,
  queueStats,
  resolveLibraryLocation,
  scanLibrary,
  type LibraryLocation,
} from '@pb/core'
import { createDb, schema } from '@pb/db'
import { resolveApiToken } from '@pb/auth/api-tokens'
import { dropScratchDatabase } from '../testing/scratch-database'
import { demoNeedsReset, ensureDemoReviewer, resetDemo, type DemoResetDeps } from './reset'

/**
 * The nightly reset, end to end, against the committed demo-library.
 *
 * In a scratch database of its own: a reset drops the whole schema, and the
 * database the rest of the suite shares is not a place to try that.
 */
const url = process.env.DATABASE_URL
const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..')

describe('demo reset', { tags: ['integration'] }, () => {
  let admin: pg.Pool
  let scratch: ReturnType<typeof createDb>
  let work = ''
  const name = `pb_demo_test_${Date.now().toString(36)}`
  const pauseWork = vi.fn(async () => {})
  const resumeWork = vi.fn(async (_options: { restored: boolean }) => {})
  let deps: DemoResetDeps

  beforeAll(async () => {
    admin = new pg.Pool({ connectionString: url, max: 1 })
    await admin.query(`CREATE DATABASE ${name}`)
    const target = new URL(url!)
    target.pathname = `/${name}`
    scratch = createDb(target.toString())

    work = await mkdtemp(path.join(tmpdir(), 'pb-demo-reset-'))
    vi.stubEnv('PRINTBENCH_DEMO', '1')
    vi.stubEnv('DATA_DIR', work)
    vi.stubEnv('MANAGED_LIBRARY_ROOT', '')
    vi.stubEnv('DEMO_LIBRARY_PATH', path.join(repoRoot, 'demo-library'))

    const { db, pool } = scratch
    deps = {
      db,
      pool,
      dataDir: work,
      pauseWork,
      resumeWork,
      // The real job reaches for the shared database and queue; this is the same scan, bound here.
      scan: async (libraryId) => {
        const [library] = await db
          .select()
          .from(schema.libraries)
          .where(eq(schema.libraries.id, libraryId))
        const location = await resolveLibraryLocation(db, library!)
        await scanLibrary(
          {
            db,
            storage: createStorageAdapter(location),
            library: { ...location, groupingMode: library!.groupingMode } as LibraryLocation,
          },
          { mode: 'deep' },
        )
      },
    }
  }, 60_000)

  afterAll(async () => {
    vi.unstubAllEnvs()
    await scratch?.pool.end()
    await dropScratchDatabase(admin, name)
    await admin.end()
    await rm(work, { recursive: true, force: true })
  }, 60_000)

  const count = (table: Parameters<typeof scratch.db.$count>[0]) => scratch.db.$count(table)

  it('treats an empty database as needing a reset', async () => {
    expect(await demoNeedsReset(scratch.db)).toBe(true)
  })

  it('builds the shop window from nothing', async () => {
    const result = await resetDemo(deps, { paused: true })

    expect(pauseWork).not.toHaveBeenCalled()
    expect(resumeWork).toHaveBeenCalledWith({ restored: true })

    const users = await scratch.db.select().from(schema.user)
    expect(users).toHaveLength(1)
    expect(users[0]).toMatchObject({
      id: result.userId,
      email: 'demo@printbench.app',
      role: 'admin',
    })

    expect(await count(schema.libraries)).toBe(2)
    expect(await count(schema.models)).toBe(22)
    // Fifteen logged prints, plus one each for the queue requests marked done and failed.
    expect(await count(schema.printRuns)).toBe(17)
    expect(await count(schema.printRequests)).toBe(16)
    // Every kind of open request is there to try, whatever day it is.
    expect(await queueStats(scratch.db)).toMatchObject({
      open: 15,
      printing: 1,
      failed: 1,
      reprint: 1,
      overdue: 1,
    })
    // Every print is on a listed printer, and none of the printers can be connected to.
    const printers = await listManagedPrinters(scratch.db)
    expect(printers.map((printer) => printer.kind)).toEqual(Array(4).fill('reference'))
    expect(printers.reduce((total, printer) => total + printer.prints, 0)).toBe(17)
    expect(printers.find((printer) => printer.name === 'Workshop printer')?.openRequests).toBe(3)
    expect(await countEmptySpools(scratch.db)).toBe(0)

    // Sidecar metadata came through the scan, not the seed.
    const tagged = await scratch.db.execute<{ n: number }>(
      sql`SELECT count(DISTINCT model_id)::int AS n FROM model_tags`,
    )
    expect(tagged.rows[0]!.n).toBe(22)

    expect(await demoNeedsReset(scratch.db)).toBe(false)
  }, 120_000)

  it('throws away everything a visitor did, and their session', async () => {
    const { db } = scratch
    const [before] = await db.select().from(schema.user)
    await db.execute(sql`INSERT INTO tags (name, slug) VALUES ('graffiti', 'graffiti')`)
    await db.execute(sql`INSERT INTO settings (key, value) VALUES ('missingGraceDays', '3'::jsonb)`)
    await db.execute(sql`
      INSERT INTO session (id, token, expires_at, user_id)
      VALUES ('visitor', 'visitor-token', now() + interval '1 day', ${before!.id})`)
    await mkdir(demoUploadsPath(), { recursive: true })
    await writeFile(path.join(demoUploadsPath(), 'upload.stl'), 'solid x\nendsolid x\n')
    await mkdir(path.join(work, 'previews'), { recursive: true })
    await writeFile(path.join(work, 'previews', 'stale.webp'), 'x')

    pauseWork.mockClear()
    await resetDemo(deps)
    expect(pauseWork).toHaveBeenCalledOnce()

    const [after] = await db.select().from(schema.user)
    expect(after!.id).not.toBe(before!.id)
    expect(await count(schema.session)).toBe(0)
    const graffiti = await db.execute(sql`SELECT 1 FROM tags WHERE slug = 'graffiti'`)
    expect(graffiti.rows).toHaveLength(0)
    expect((await getSettings(db)).missingGraceDays).toBe(30)
    expect(await readdir(demoUploadsPath())).toEqual([])
    expect(await readdir(path.join(work, 'previews'))).toEqual([])
    expect(await count(schema.models)).toBe(22)
  }, 120_000)

  it("keeps App Review's token working through resets, and visitors' tokens out", async () => {
    const { db } = scratch
    const token = `pb_pat_${'r'.repeat(43)}`
    vi.stubEnv('DEMO_REVIEW_TOKEN', token)
    const bearer = `Bearer ${token}`

    await resetDemo(deps)
    const first = await resolveApiToken(db, bearer)
    expect(first).toMatchObject({ status: 'ok', user: { role: 'member' } })

    // A visitor with the admin pages bans the reviewer and revokes the token.
    await db.execute(sql`UPDATE "user" SET banned = true WHERE role = 'member'`)
    await db.execute(sql`UPDATE api_tokens SET revoked_at = now()`)
    expect((await resolveApiToken(db, bearer)).status).not.toBe('ok')

    await resetDemo(deps)
    const second = await resolveApiToken(db, bearer)
    expect(second).toMatchObject({ status: 'ok', user: { role: 'member' } })
    expect(await count(schema.apiTokens)).toBe(1)
    // The token is the only way in: no password for the browser.
    const reviewer = second.status === 'ok' ? second.user.id : ''
    const credentials = await db.execute(sql`SELECT 1 FROM account WHERE user_id = ${reviewer}`)
    expect(credentials.rows).toHaveLength(0)

    // Rotated in the deployment: the restarted worker swaps it without a reset.
    const rotated = `pb_pat_${'n'.repeat(43)}`
    vi.stubEnv('DEMO_REVIEW_TOKEN', rotated)
    await ensureDemoReviewer(scratch.pool)
    expect((await resolveApiToken(db, `Bearer ${rotated}`)).status).toBe('ok')
    expect((await resolveApiToken(db, bearer)).status).toBe('invalid')
    vi.stubEnv('DEMO_REVIEW_TOKEN', '')
  }, 240_000)
})
