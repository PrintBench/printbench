// @bug be319aa #164
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { LocalAdapter, scanLibrary, type LibraryLocation } from '@pb/core'
import { randomUUID } from 'node:crypto'
import { eq, inArray, sql } from 'drizzle-orm'
import { closeDb, createDb, getDb, schema } from '@pb/db'
import { handleMaintReconcile } from './maintenance'

describe('interrupted scan recovery', { tags: ['integration'] }, () => {
  const libraryId = randomUUID()
  const otherLibraryId = randomUUID()
  const db = getDb()
  const second = createDb()

  const startedAt = new Date('2026-01-01T00:00:00Z')

  beforeEach(async () => {
    await db.insert(schema.libraries).values(
      [libraryId, otherLibraryId].map((id) => ({
        id,
        name: `Interrupted Scan Fixture ${id}`,
        kind: 'in_place' as const,
        backend: 'local' as const,
        path: `/unused-test-library/${id}`,
        scanEnabled: false,
        watchEnabled: false,
      })),
    )
  })

  afterEach(async () => {
    await db
      .delete(schema.libraries)
      .where(inArray(schema.libraries.id, [libraryId, otherLibraryId]))
  })

  afterAll(async () => {
    await second.pool.end()
    await closeDb()
  })

  async function addRunningScan(id: string = libraryId) {
    const [run] = await db
      .insert(schema.scanRuns)
      .values({
        libraryId: id,
        mode: 'fast',
        status: 'running',
        startedAt,
      })
      .returning()

    return run!
  }

  async function getRun(id: string) {
    const [run] = await db.select().from(schema.scanRuns).where(eq(schema.scanRuns.id, id))

    return run!
  }

  it('recovers an abandoned scan without starting another library scan', async () => {
    const originalId = randomUUID()

    await db.insert(schema.scanRuns).values({
      id: originalId,
      libraryId,
      mode: 'fast',
      status: 'running',
      startedAt,
      dirsWalked: 42,
      filesSeen: 100,
      errors: [{ reason: 'Existing diagnostic information' }],
    })

    const [model] = await db
      .insert(schema.models)
      .values({
        libraryId,
        path: 'existing-model',
        name: 'Existing Model',
        slug: 'existing-model',
        publicId: randomUUID(),
        notes: 'Preserve these notes',
      })
      .returning()

    const [file] = await db
      .insert(schema.modelFiles)
      .values({
        modelId: model!.id,
        filename: 'existing.stl',
        extension: 'stl',
        size: 1234,
        previewable: false,
      })
      .returning()

    const [libraryBefore] = await db
      .select()
      .from(schema.libraries)
      .where(eq(schema.libraries.id, libraryId))

    // Postgres stamps finishedAt, so Postgres says when this began: its clock can trail this machine's.
    const clock = await db.execute<{ now: string }>(sql`SELECT clock_timestamp()::text AS now`)
    const recoveryStarted = new Date(clock.rows[0]!.now)

    await handleMaintReconcile()

    const recovered = await getRun(originalId)

    expect(recovered.status).toBe('failed')
    expect(recovered.id).toBe(originalId)
    expect(recovered.startedAt).toEqual(startedAt)
    expect(recovered.finishedAt).not.toBeNull()
    expect(recovered.finishedAt!.getTime()).toBeGreaterThanOrEqual(recoveryStarted.getTime())
    expect(recovered.dirsWalked).toBe(42)
    expect(recovered.filesSeen).toBe(100)

    expect(recovered.errors).toEqual([
      { reason: 'Existing diagnostic information' },
      { reason: expect.stringContaining('Scan interrupted') },
    ])

    const runs = await db
      .select()
      .from(schema.scanRuns)
      .where(eq(schema.scanRuns.libraryId, libraryId))

    expect(runs).toHaveLength(1)

    const models = await db
      .select()
      .from(schema.models)
      .where(eq(schema.models.libraryId, libraryId))

    expect(models).toEqual([model])

    const files = await db
      .select()
      .from(schema.modelFiles)
      .where(eq(schema.modelFiles.modelId, model!.id))

    expect(files).toEqual([file])

    const [libraryAfter] = await db
      .select()
      .from(schema.libraries)
      .where(eq(schema.libraries.id, libraryId))

    expect(libraryAfter).toEqual(libraryBefore)

    await handleMaintReconcile()

    expect(await getRun(originalId)).toEqual(recovered)
  })

  it('fences a live scanner after only its lock session disconnects', async () => {
    const root = await mkdtemp(join(tmpdir(), 'pb-lock-loss-'))
    const library: LibraryLocation = {
      id: libraryId,
      kind: 'in_place',
      backend: 'local',
      allowWrites: false,
      path: root,
    }
    let pause!: () => void
    const paused = new Promise<void>((resolve) => {
      pause = resolve
    })
    let resume!: () => void
    const resumed = new Promise<void>((resolve) => {
      resume = resolve
    })
    class PausedStorage extends LocalAdapter {
      override async healthCheck() {
        const health = await super.healthCheck()
        pause()
        await resumed
        return health
      }
    }

    await writeFile(join(root, 'replacement.stl'), 'new')
    const storage = new PausedStorage(library)
    const original = scanLibrary({ db: second.db, library, storage })
    const settled = original.catch(() => undefined)
    try {
      await Promise.race([paused, original])
      const [run] = await db
        .select()
        .from(schema.scanRuns)
        .where(eq(schema.scanRuns.libraryId, libraryId))
      const killed = await db.execute<{ terminated: boolean }>(sql`
        WITH key AS (SELECT hashtextextended(${'printbench:library-scan:' + libraryId}, 0) AS id)
        SELECT pg_terminate_backend(pid, 5000) AS terminated FROM pg_locks, key
        WHERE locktype = 'advisory' AND granted AND objsubid = 1
          AND database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND classid = ((id >> 32) & 4294967295)::oid AND objid = (id & 4294967295)::oid
      `)
      expect(killed.rows).toEqual([{ terminated: true }])
      await handleMaintReconcile()
      const recovered = await getRun(run!.id)
      expect(recovered.status).toBe('failed')
      expect(recovered.errors).toEqual([{ reason: expect.stringContaining('Scan interrupted') }])

      const replacement = await scanLibrary({ db, library, storage: new LocalAdapter(library) })
      expect(replacement.status).toBe('succeeded')

      // Only the stale scanner sees this file.
      await writeFile(join(root, 'stale.stl'), 'old')
      resume()
      await expect(original).rejects.toThrow()
      await handleMaintReconcile()
      expect(await getRun(run!.id)).toEqual(recovered)
      const models = await db
        .select({ path: schema.models.path })
        .from(schema.models)
        .where(eq(schema.models.libraryId, libraryId))
      expect(models).toEqual([{ path: 'replacement.stl' }])
      const [current] = await db
        .select()
        .from(schema.libraries)
        .where(eq(schema.libraries.id, libraryId))
      expect(current!.lastScanId).toBe(replacement.scanRunId)
    } finally {
      resume()
      await settled
      await rm(root, { recursive: true, force: true })
    }
  })

  it('leaves a locked library untouched while recovering an idle library', async () => {
    const active = await addRunningScan()
    const abandoned = await addRunningScan(otherLibraryId)

    await second.db.transaction(async (transaction) => {
      await transaction.execute(sql`
        SELECT pg_advisory_xact_lock(
          hashtextextended(${'printbench:library-scan:' + libraryId}, 0)
        )
      `)

      await handleMaintReconcile()

      expect(await getRun(active.id)).toEqual(active)

      const recovered = await getRun(abandoned.id)

      expect(recovered.status).toBe('failed')
      expect(recovered.finishedAt).not.toBeNull()
      expect(recovered.errors).toEqual([{ reason: expect.stringContaining('Scan interrupted') }])
    })

    // The other database connection no longer holds the library lock.
    await handleMaintReconcile()

    expect((await getRun(active.id)).status).toBe('failed')
  })

  it('preserves terminal scan history during concurrent recovery sweeps', async () => {
    const abandoned = await addRunningScan()

    const existing = await db
      .insert(schema.scanRuns)
      .values(
        (['queued', 'succeeded', 'aborted', 'failed'] as const).map((status) => ({
          libraryId,
          mode: 'deep' as const,
          status,
          startedAt: status === 'queued' ? null : startedAt,
          finishedAt: status === 'queued' ? null : startedAt,
          errors: [{ reason: `Existing ${status} record` }],
        })),
      )
      .returning()

    await Promise.all([handleMaintReconcile(), handleMaintReconcile()])

    const recovered = await getRun(abandoned.id)

    expect(recovered.status).toBe('failed')
    expect(recovered.errors).toEqual([{ reason: expect.stringContaining('Scan interrupted') }])

    for (const run of existing) {
      expect(await getRun(run.id)).toEqual(run)
    }

    await handleMaintReconcile()

    expect(await getRun(abandoned.id)).toEqual(recovered)
  })
})
