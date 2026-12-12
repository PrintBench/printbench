// Exploratory PB-06 regression; register the bug after witnessing failure.
import { afterAll, afterEach, beforeEach, describe, expect, it } from 'vitest'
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

    const recoveryStarted = new Date()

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
