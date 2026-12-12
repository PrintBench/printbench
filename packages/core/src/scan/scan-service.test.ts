// @covers SCAN-001 SCAN-003 SCAN-004
// @bug cf15ceb
// @bug 317c7ac
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { lstat, mkdtemp, mkdir, rename, rm, symlink, utimes, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { sql } from 'drizzle-orm'
import { createDb } from '@pb/db'
import { LocalAdapter } from '../storage/local-adapter'
import type { ByteRange, LibraryLocation, StorageListOptions } from '../storage/types'
import { MASS_DISAPPEARANCE_THRESHOLD, scanLibrary } from './scan-service'

const url = process.env.DATABASE_URL

const LIBRARY_ID = '0f0f0f0f-0000-4000-8000-00000000scan'.replace('scan', 'a001')

/**
 * Store Unicode fixture names as reversible ASCII names on disk.
 *
 * This keeps the scanner's storage contract deterministic on Linux,
 * macOS and Windows while retaining real filesystem metadata and
 * real PostgreSQL integration. Canonically equivalent logical paths
 * remain separate even on normalization-insensitive filesystems.
 */
const unicodeFixturePrefix = 'pb-unicode-fixture-'

function encodeFixturePath(relativePath: string): string {
  return relativePath
    .split('/')
    .map((part) =>
      [...part].some((char) => char.charCodeAt(0) > 127)
        ? `${unicodeFixturePrefix}${Buffer.from(part, 'utf8').toString('hex')}`
        : part,
    )
    .join('/')
}

function decodeFixturePath(relativePath: string): string {
  return relativePath
    .split('/')
    .map((part) =>
      part.startsWith(unicodeFixturePrefix)
        ? Buffer.from(part.slice(unicodeFixturePrefix.length), 'hex').toString('utf8')
        : part,
    )
    .join('/')
}

class UnicodeFixtureAdapter extends LocalAdapter {
  override async list(relativeDir: string, options?: StorageListOptions) {
    const entries = await super.list(encodeFixturePath(relativeDir), options)
    return entries.map((entry) => ({
      ...entry,
      path: decodeFixturePath(entry.path),
    }))
  }

  override async stat(relativePath: string) {
    const entry = await super.stat(encodeFixturePath(relativePath))
    return entry ? { ...entry, path: decodeFixturePath(entry.path) } : null
  }

  override async createReadStream(relativePath: string, range?: ByteRange) {
    return super.createReadStream(encodeFixturePath(relativePath), range)
  }
}

describe('scanLibrary', { tags: ['integration'] }, () => {
  let pool: ReturnType<typeof createDb>['pool']
  let db: ReturnType<typeof createDb>['db']
  let root: string
  let library: LibraryLocation

  let useUnicodeFixture = false

  const storage = () =>
    useUnicodeFixture ? new UnicodeFixtureAdapter(library) : new LocalAdapter(library)

  const unicodeFixturePath = (...parts: string[]) =>
    path.join(root, encodeFixturePath(parts.join('/')))
  const scan = (options = {}) =>
    scanLibrary({ db, storage: storage(), library }, { mode: 'deep', ...options })

  async function liveModels(): Promise<{ path: string; name: string; fileCount: number }[]> {
    const result = await db.execute<{ path: string; name: string; file_count: number }>(sql`
      SELECT path, name, file_count FROM models
      WHERE library_id = ${LIBRARY_ID} AND missing_at IS NULL
      ORDER BY path
    `)
    return result.rows.map((r) => ({ path: r.path, name: r.name, fileCount: r.file_count }))
  }

  async function missingModelCount(): Promise<number> {
    const result = await db.execute<{ n: number }>(sql`
      SELECT count(*)::int AS n FROM models
      WHERE library_id = ${LIBRARY_ID} AND missing_at IS NOT NULL
    `)
    return result.rows[0]?.n ?? 0
  }

  /** Builds the standard fixture library from scratch. */
  async function buildFixture(): Promise<void> {
    await rm(root, { recursive: true, force: true })
    await mkdir(path.join(root, 'Dragons', 'Red Dragon', 'stl'), { recursive: true })
    await mkdir(path.join(root, 'Dragons', 'Red Dragon', 'images'), { recursive: true })
    await mkdir(path.join(root, 'Dragons', 'Blue Dragon'), { recursive: true })
    await mkdir(path.join(root, 'Terrain', 'Bridge'), { recursive: true })
    await mkdir(path.join(root, 'Terrain', 'Tower'), { recursive: true })
    await mkdir(path.join(root, 'Boxes'), { recursive: true })

    await writeFile(path.join(root, 'Dragons', 'Red Dragon', 'stl', 'body.stl'), 'x'.repeat(120))
    await writeFile(path.join(root, 'Dragons', 'Red Dragon', 'images', 'preview.png'), 'p')
    await writeFile(path.join(root, 'Dragons', 'Blue Dragon', 'blue.stl'), 'y'.repeat(60))
    await writeFile(path.join(root, 'Terrain', 'Bridge', 'bridge.stl'), 'b')
    await writeFile(path.join(root, 'Terrain', 'Tower', 'tower.stl'), 't')
    await writeFile(path.join(root, 'Boxes', 'box.3mf'), 'z')
    await writeFile(path.join(root, 'benchy.stl'), 'w')
  }

  beforeAll(async () => {
    ;({ pool, db } = createDb(url))
  })

  beforeEach(async () => {
    useUnicodeFixture = false
    const base = await mkdtemp(path.join(tmpdir(), 'pb-scan-'))
    root = path.join(base, 'library')
    library = {
      id: LIBRARY_ID,
      kind: 'in_place',
      backend: 'local',
      allowWrites: false,
      path: root,
    }
    await buildFixture()

    await db.execute(sql`DELETE FROM libraries WHERE id = ${LIBRARY_ID}`)
    await db.execute(sql`
      INSERT INTO libraries (id, name, kind, backend, path)
      VALUES (${LIBRARY_ID}, 'Scan Fixture', 'in_place', 'local', ${root})
    `)
  })

  afterEach(async () => {
    await db.execute(sql`DELETE FROM libraries WHERE id = ${LIBRARY_ID}`)
    await rm(path.dirname(root), { recursive: true, force: true })
  })

  afterAll(async () => {
    await pool.end()
  })

  describe('ignored directory entries', () => {
    it('indexes models beside an ignored dangling symlink', async () => {
      const folder = path.join(root, 'Dragons', 'Blue Dragon')
      const ignored = path.join(folder, '.ignored')

      // General-purpose storage listings must still expose ordinary
      // hidden files when no scanner filtering is requested.
      await writeFile(path.join(folder, '.hidden'), 'hidden content')

      const entries = await storage().list('Dragons/Blue Dragon')
      expect(entries).toContainEqual(
        expect.objectContaining({
          path: 'Dragons/Blue Dragon/.hidden',
          size: Buffer.byteLength('hidden content'),
        }),
      )

      await symlink(path.join(folder, 'absent-target'), ignored, 'file')

      await writeFile(path.join(folder, 'new.stl'), 'new mesh')

      const outcome = await scan()

      expect(outcome.status).toBe('succeeded')
      expect(outcome.errors).toEqual([])

      const indexed = await db.execute<{ filename: string }>(sql`
        SELECT f.filename
        FROM model_files f
        JOIN models m ON m.id = f.model_id
        WHERE m.library_id = ${LIBRARY_ID}
          AND m.path = 'Dragons/Blue Dragon'
          AND f.missing_at IS NULL
        ORDER BY f.filename
      `)

      expect(indexed.rows.map((file) => file.filename)).toEqual(['blue.stl', 'new.stl'])

      expect((await lstat(ignored)).isSymbolicLink()).toBe(true)

      const repeated = await scan({ mode: 'fast' })
      expect(repeated.status).toBe('succeeded')
      expect(repeated.errors).toEqual([])
      expect(repeated.filesCreated).toBe(0)
      expect(repeated.filesMissing).toBe(0)
    })

    it('still aborts for unreadable PrintBench metadata sidecars', async () => {
      expect((await scan()).status).toBe('succeeded')

      const before = await liveModels()
      const folder = path.join(root, 'Dragons', 'Blue Dragon')

      for (const name of ['.printbench.json', '.printbench-package.json']) {
        const sidecar = path.join(folder, name)

        await symlink(path.join(folder, 'absent-target'), sidecar, 'file')

        const outcome = await scan()

        expect(outcome.status).toBe('aborted')
        expect(outcome.abortReason).toBe('storage_unavailable')

        expect(outcome.errors).toContainEqual({
          path: 'Dragons/Blue Dragon',
          reason: expect.stringContaining(name),
        })

        expect(outcome.modelsCreated).toBe(0)
        expect(outcome.modelsMissing).toBe(0)
        expect(outcome.filesCreated).toBe(0)
        expect(outcome.filesMissing).toBe(0)

        expect(await liveModels()).toEqual(before)

        await rm(sidecar)
      }
    })
  })

  describe('first scan', () => {
    it('indexes the models a human would expect', async () => {
      const outcome = await scan()

      expect(outcome.status).toBe('succeeded')
      expect(await liveModels()).toEqual([
        { path: 'Boxes', name: 'Boxes', fileCount: 1 },
        { path: 'Dragons/Blue Dragon', name: 'Blue Dragon', fileCount: 1 },
        { path: 'Dragons/Red Dragon', name: 'Red Dragon', fileCount: 2 },
        { path: 'Terrain/Bridge', name: 'Bridge', fileCount: 1 },
        { path: 'Terrain/Tower', name: 'Tower', fileCount: 1 },
        { path: 'benchy.stl', name: 'Benchy', fileCount: 1 },
      ])
      expect(outcome.modelsCreated).toBe(6)
      expect(outcome.modelsMissing).toBe(0)
    })

    it('records file metadata and picks a preview', async () => {
      await scan()
      const files = await db.execute<{
        filename: string
        category: string
        previewable: boolean
        presupported: boolean
      }>(sql`
        SELECT f.filename, f.category, f.previewable, f.presupported
        FROM model_files f JOIN models m ON m.id = f.model_id
        WHERE m.path = 'Dragons/Red Dragon' ORDER BY f.filename
      `)
      expect(files.rows.map((r) => r.filename)).toEqual(['images/preview.png', 'stl/body.stl'])
      expect(files.rows.find((r) => r.filename === 'stl/body.stl')?.previewable).toBe(true)

      // An image named "preview" beats the mesh as the grid thumbnail.
      const preview = await db.execute<{ filename: string }>(sql`
        SELECT f.filename FROM models m JOIN model_files f ON f.id = m.preview_file_id
        WHERE m.path = 'Dragons/Red Dragon'
      `)
      expect(preview.rows[0]?.filename).toBe('images/preview.png')
    })

    /*
     * Regression: file size and mtime were collected by the walker but dropped
     * by the grouping step, so every model reported a total size of 0 B — and
     * the digest step had no way to tell whether a file had changed.
     */
    it('records real file sizes and mtimes', async () => {
      await scan()
      const files = await db.execute<{ filename: string; size: string; mtime_ms: string }>(sql`
        SELECT f.filename, f.size, f.mtime_ms FROM model_files f
        JOIN models m ON m.id = f.model_id
        WHERE m.path = 'Dragons/Red Dragon' AND m.library_id = ${LIBRARY_ID}
        ORDER BY f.filename
      `)
      const body = files.rows.find((r) => r.filename === 'stl/body.stl')
      expect(Number(body?.size)).toBe(120)
      expect(Number(body?.mtime_ms)).toBeGreaterThan(0)

      const model = await db.execute<{ total_size: string }>(sql`
        SELECT total_size FROM models WHERE path = 'Dragons/Red Dragon' AND library_id = ${LIBRARY_ID}
      `)
      expect(Number(model.rows[0]?.total_size)).toBeGreaterThan(0)
    })

    it('creates a scan_run recording what happened', async () => {
      const outcome = await scan()
      const run = await db.execute<{
        status: string
        models_created: number
        dirs_walked: number
      }>(sql`
        SELECT status, models_created, dirs_walked FROM scan_runs WHERE id = ${outcome.scanRunId}
      `)
      expect(run.rows[0]?.status).toBe('succeeded')
      expect(run.rows[0]?.models_created).toBe(6)
      expect(run.rows[0]?.dirs_walked).toBeGreaterThan(0)
    })

    it('makes models findable by search immediately', async () => {
      await scan()
      const found = await db.execute<{ name: string }>(sql`
        SELECT name FROM models
        WHERE library_id = ${LIBRARY_ID}
          AND search_vector @@ websearch_to_tsquery('pb_search', 'dragon')
        ORDER BY name
      `)
      expect(found.rows.map((r) => r.name)).toEqual(['Blue Dragon', 'Red Dragon'])
    })
  })

  describe('idempotency', () => {
    it('a rescan of an unchanged library changes nothing', async () => {
      const first = await scan()
      const before = await liveModels()

      const second = await scan()

      expect(second.modelsCreated).toBe(0)
      expect(second.modelsMissing).toBe(0)
      expect(second.filesCreated).toBe(0)
      expect(await liveModels()).toEqual(before)
      expect(second.scanRunId).not.toBe(first.scanRunId)
    })

    it('keeps stable model ids across rescans, so metadata survives', async () => {
      await scan()
      const before = await db.execute<{ id: string }>(
        sql`SELECT id FROM models WHERE path = 'Dragons/Red Dragon' AND library_id = ${LIBRARY_ID}`,
      )
      await scan()
      const after = await db.execute<{ id: string }>(
        sql`SELECT id FROM models WHERE path = 'Dragons/Red Dragon' AND library_id = ${LIBRARY_ID}`,
      )
      expect(after.rows[0]?.id).toBe(before.rows[0]?.id)
    })

    it('never overwrites user edits to a model', async () => {
      await scan()
      await db.execute(sql`
        UPDATE models SET name = 'My Custom Name', notes = 'hand written'
        WHERE path = 'Dragons/Red Dragon' AND library_id = ${LIBRARY_ID}
      `)

      await scan()

      const row = await db.execute<{ name: string; notes: string }>(sql`
        SELECT name, notes FROM models WHERE path = 'Dragons/Red Dragon' AND library_id = ${LIBRARY_ID}
      `)
      expect(row.rows[0]?.name).toBe('My Custom Name')
      expect(row.rows[0]?.notes).toBe('hand written')
    })
  })

  describe('incremental changes', () => {
    it('picks up a newly added model', async () => {
      await scan()
      await mkdir(path.join(root, 'Dragons', 'Green Dragon'), { recursive: true })
      await writeFile(path.join(root, 'Dragons', 'Green Dragon', 'green.stl'), 'g')

      const outcome = await scan()

      expect(outcome.modelsCreated).toBe(1)
      expect((await liveModels()).map((m) => m.path)).toContain('Dragons/Green Dragon')
    })

    it('marks derived data stale when a file changes on disk', async () => {
      await scan()
      await db.execute(sql`
        UPDATE model_files SET digest = 'stale-digest', analysis_state = 'ok', thumb_state = 'ok'
        FROM models m WHERE m.id = model_files.model_id
          AND m.path = 'Dragons/Blue Dragon' AND m.library_id = ${LIBRARY_ID}
      `)

      // Rewrite the file with different contents and a different length.
      await writeFile(path.join(root, 'Dragons', 'Blue Dragon', 'blue.stl'), 'y'.repeat(999))
      await scan()

      const file = await db.execute<{
        digest: string | null
        analysis_state: string
        size: string
      }>(sql`
        SELECT f.digest, f.analysis_state, f.size FROM model_files f
        JOIN models m ON m.id = f.model_id
        WHERE m.path = 'Dragons/Blue Dragon' AND m.library_id = ${LIBRARY_ID}
      `)
      expect(Number(file.rows[0]?.size)).toBe(999)
      // Anything derived from the old bytes must be recomputed, not trusted.
      expect(file.rows[0]?.digest).toBeNull()
      expect(file.rows[0]?.analysis_state).toBe('pending')
    })

    it('picks up a file added to an existing model', async () => {
      await scan()
      await writeFile(path.join(root, 'Dragons', 'Blue Dragon', 'wings.stl'), 'w')

      const outcome = await scan()

      expect(outcome.filesCreated).toBe(1)
      const blue = (await liveModels()).find((m) => m.path === 'Dragons/Blue Dragon')
      expect(blue?.fileCount).toBe(2)
    })

    it('soft-deletes a removed model rather than destroying it', async () => {
      await scan()
      await rm(path.join(root, 'Boxes'), { recursive: true, force: true })

      const outcome = await scan()

      expect(outcome.modelsMissing).toBe(1)
      expect((await liveModels()).map((m) => m.path)).not.toContain('Boxes')
      // The row survives with its tags and history, pending the grace period.
      expect(await missingModelCount()).toBe(1)
    })

    it('revives a model that comes back', async () => {
      await scan()
      const originalId = (
        await db.execute<{ id: string }>(
          sql`SELECT id FROM models WHERE path = 'Boxes' AND library_id = ${LIBRARY_ID}`,
        )
      ).rows[0]?.id

      await rm(path.join(root, 'Boxes'), { recursive: true, force: true })
      await scan()
      expect(await missingModelCount()).toBe(1)

      await mkdir(path.join(root, 'Boxes'), { recursive: true })
      await writeFile(path.join(root, 'Boxes', 'box.3mf'), 'z')
      await scan()

      expect(await missingModelCount()).toBe(0)
      const revived = await db.execute<{ id: string }>(
        sql`SELECT id FROM models WHERE path = 'Boxes' AND library_id = ${LIBRARY_ID}`,
      )
      // Same row, so anything the user attached to it is intact.
      expect(revived.rows[0]?.id).toBe(originalId)
    })
  })

  describe('safety guards', () => {
    it('aborts when the real directory depth limit is exceeded', async () => {
      await scan()

      const before = await liveModels()

      const deep = Array.from({ length: 30 }, (_, index) => `level-${index}`).join('/')

      await mkdir(path.join(root, deep), {
        recursive: true,
      })

      await writeFile(path.join(root, deep, 'deep-part.stl'), 'deep traversal fixture')

      const outcome = await scan({
        mode: 'deep',
        force: true,
      })

      expect(outcome.status).toBe('aborted')
      expect(outcome.abortReason).toBe('storage_unavailable')

      expect(outcome.errors.some((entry) => entry.reason.includes('Exceeded max depth'))).toBe(true)

      expect(outcome.modelsCreated).toBe(0)
      expect(outcome.modelsMissing).toBe(0)
      expect(outcome.modelsRenamed).toBe(0)
      expect(outcome.filesCreated).toBe(0)
      expect(outcome.filesMissing).toBe(0)

      expect(await liveModels()).toEqual(before)
      expect(await missingModelCount()).toBe(0)
    })

    it('aborts when the library root has vanished', async () => {
      await scan()
      await rm(root, { recursive: true, force: true })

      const outcome = await scan()

      expect(outcome.status).toBe('aborted')
      expect(outcome.abortReason).toBe('storage_unavailable')
      // Crucially: nothing was marked missing.
      expect(await missingModelCount()).toBe(0)
      expect(await liveModels()).toHaveLength(6)
    })

    it('aborts when the root is empty but models are on record', async () => {
      await scan()
      // The unmounted-NAS signature: directory present, contents gone.
      for (const entry of ['Dragons', 'Terrain', 'Boxes']) {
        await rm(path.join(root, entry), { recursive: true, force: true })
      }
      await rm(path.join(root, 'benchy.stl'), { force: true })

      const outcome = await scan()

      expect(outcome.status).toBe('aborted')
      expect(outcome.abortReason).toBe('empty_root')
      expect(outcome.abortDetail).toMatch(/not mounted/i)
      expect(await missingModelCount()).toBe(0)
      expect(await liveModels()).toHaveLength(6)
    })

    it('aborts when too much of the library would disappear at once', async () => {
      await scan()
      // Remove 4 of 6 models (67%), far past the 20% threshold.
      await rm(path.join(root, 'Dragons'), { recursive: true, force: true })
      await rm(path.join(root, 'Terrain'), { recursive: true, force: true })

      const outcome = await scan()

      expect(outcome.status).toBe('aborted')
      expect(outcome.abortReason).toBe('mass_disappearance')
      expect(outcome.abortDetail).toMatch(/4 of 6/)
      expect(await missingModelCount()).toBe(0)
      expect(await liveModels()).toHaveLength(6)
    })

    it('records the abort reason on the scan run for the UI to show', async () => {
      await scan()
      await rm(path.join(root, 'Dragons'), { recursive: true, force: true })
      await rm(path.join(root, 'Terrain'), { recursive: true, force: true })
      const outcome = await scan()

      const run = await db.execute<{ status: string; abort_reason: string }>(
        sql`SELECT status, abort_reason FROM scan_runs WHERE id = ${outcome.scanRunId}`,
      )
      expect(run.rows[0]?.status).toBe('aborted')
      expect(run.rows[0]?.abort_reason).toBe('mass_disappearance')
    })

    it('proceeds when an admin confirms the deletion was genuine', async () => {
      await scan()
      await rm(path.join(root, 'Dragons'), { recursive: true, force: true })
      await rm(path.join(root, 'Terrain'), { recursive: true, force: true })

      const outcome = await scan({ force: true })

      expect(outcome.status).toBe('succeeded')
      expect(outcome.modelsMissing).toBe(4)
      expect(await liveModels()).toHaveLength(2)
    })

    it('allows a small deletion without confirmation', async () => {
      await scan()
      // 1 of 6 is under the threshold — ordinary tidying, not a mount failure.
      await rm(path.join(root, 'Boxes'), { recursive: true, force: true })

      const outcome = await scan()

      expect(outcome.status).toBe('succeeded')
      expect(outcome.modelsMissing).toBe(1)
    })

    it('does not apply the proportional guard to a tiny library', async () => {
      // Fresh, near-empty library: deleting the only model is not suspicious.
      await rm(root, { recursive: true, force: true })
      await mkdir(path.join(root, 'Only'), { recursive: true })
      await writeFile(path.join(root, 'Only', 'a.stl'), 'a')
      await scan()

      await rm(path.join(root, 'Only'), { recursive: true, force: true })
      await writeFile(path.join(root, 'placeholder.stl'), 'p')
      const outcome = await scan()

      expect(outcome.status).toBe('succeeded')
    })

    it('threshold is the documented value', () => {
      expect(MASS_DISAPPEARANCE_THRESHOLD).toBe(0.2)
    })
  })

  describe('folder renames', () => {
    async function modelId(modelPath: string): Promise<string | undefined> {
      const row = await db.execute<{ id: string }>(
        sql`SELECT id FROM models WHERE path = ${modelPath} AND library_id = ${LIBRARY_ID}`,
      )
      return row.rows[0]?.id
    }

    it('keeps the same row when a model folder is renamed', async () => {
      await scan()
      const before = await modelId('Terrain/Bridge')

      await rename(path.join(root, 'Terrain', 'Bridge'), path.join(root, 'Terrain', 'Overpass'))
      const outcome = await scan()

      expect(outcome.modelsRenamed).toBe(1)
      expect(outcome.modelsCreated).toBe(0)
      expect(outcome.modelsMissing).toBe(0)
      expect(await missingModelCount()).toBe(0)

      const after = await modelId('Terrain/Overpass')
      expect(after).toBe(before)
      expect((await liveModels()).map((m) => m.path)).not.toContain('Terrain/Bridge')
    })

    it('keeps the same row when a model folder moves to a different parent', async () => {
      await scan()
      const before = await modelId('Dragons/Blue Dragon')

      await rename(
        path.join(root, 'Dragons', 'Blue Dragon'),
        path.join(root, 'Terrain', 'Blue Dragon'),
      )
      const outcome = await scan()

      expect(outcome.modelsRenamed).toBe(1)
      const after = await modelId('Terrain/Blue Dragon')
      expect(after).toBe(before)
    })

    it('preserves tags, notes and print history across the rename', async () => {
      await scan()
      const id = await modelId('Terrain/Bridge')
      await db.execute(sql`
        INSERT INTO tags (name, slug) VALUES ('scenery', 'scenery-fx')
        ON CONFLICT (slug) DO NOTHING`)
      await db.execute(sql`
        INSERT INTO model_tags (model_id, tag_id)
        SELECT ${id}, id FROM tags WHERE slug = 'scenery-fx'`)
      await db.execute(sql`UPDATE models SET notes = 'hand written' WHERE id = ${id}`)
      await db.execute(sql`INSERT INTO print_runs (model_id, status) VALUES (${id}, 'success')`)

      await rename(path.join(root, 'Terrain', 'Bridge'), path.join(root, 'Terrain', 'Overpass'))
      await scan()

      const row = await db.execute<{ notes: string; tag_count: number; print_count: number }>(sql`
        SELECT m.notes,
          (SELECT count(*)::int FROM model_tags WHERE model_id = m.id) AS tag_count,
          (SELECT count(*)::int FROM print_runs WHERE model_id = m.id) AS print_count
        FROM models m WHERE m.id = ${id}`)
      expect(row.rows[0]?.notes).toBe('hand written')
      expect(row.rows[0]?.tag_count).toBe(1)
      expect(row.rows[0]?.print_count).toBe(1)
    })

    it('preserves thumbnail and analysis state on the unmoved files', async () => {
      await scan()
      await db.execute(sql`
        UPDATE model_files SET digest = 'known-digest', thumb_state = 'ok', thumb_key = 'ab/cd/known.webp',
          analysis_state = 'ok'
        FROM models m WHERE m.id = model_files.model_id AND m.path = 'Terrain/Bridge'`)

      await rename(path.join(root, 'Terrain', 'Bridge'), path.join(root, 'Terrain', 'Overpass'))
      await scan()

      // The file's own relative path never changed — only its model's — so
      // nothing about it should have been touched, let alone reset to pending.
      const file = await db.execute<{ thumb_state: string; digest: string | null }>(sql`
        SELECT f.thumb_state, f.digest FROM model_files f
        JOIN models m ON m.id = f.model_id WHERE m.path = 'Terrain/Overpass'`)
      expect(file.rows[0]?.thumb_state).toBe('ok')
      expect(file.rows[0]?.digest).toBe('known-digest')
    })

    it('does not fold an ambiguous rename between two identical-looking models', async () => {
      await rm(root, { recursive: true, force: true })
      await mkdir(path.join(root, 'Spares', 'Screw'), { recursive: true })
      await mkdir(path.join(root, 'Spares', 'Bolt'), { recursive: true })
      // Same filename, same size, in two different models — indistinguishable
      // by fingerprint alone.
      await writeFile(path.join(root, 'Spares', 'Screw', 'item.stl'), 'x'.repeat(50))
      await writeFile(path.join(root, 'Spares', 'Bolt', 'item.stl'), 'x'.repeat(50))
      await scan()

      // Both renamed away in the same pass, so both are "missing" candidates
      // with the identical fingerprint when the new folder is scanned.
      await rename(path.join(root, 'Spares', 'Screw'), path.join(root, 'Spares', 'Screw v2'))
      await rename(path.join(root, 'Spares', 'Bolt'), path.join(root, 'Spares', 'Washer'))
      const outcome = await scan()

      // Refused to guess: nothing folded, both old rows missing, both new
      // folders created as their own models.
      expect(outcome.modelsRenamed).toBe(0)
      expect(outcome.modelsMissing).toBe(2)
      expect(outcome.modelsCreated).toBe(2)
    })

    it('does not attempt to fold a loose file model', async () => {
      await scan()
      const before = await modelId('benchy.stl')

      await rename(path.join(root, 'benchy.stl'), path.join(root, 'boat.stl'))
      const outcome = await scan()

      // Shows up as one missing, one created — same as any other file rename
      // before the digest job has a chance to fold it, which is the existing,
      // separately-tested behaviour for loose files.
      expect(outcome.modelsRenamed).toBe(0)
      expect(outcome.modelsMissing).toBe(1)
      expect(outcome.modelsCreated).toBe(1)
      const after = await modelId('boat.stl')
      expect(after).not.toBe(before)
    })

    it('does not fold onto a model the user has removed', async () => {
      await scan()
      const bridgeId = await modelId('Terrain/Bridge')

      await db.execute(sql`
        INSERT INTO model_exclusions (library_id, path, name)
        VALUES (${LIBRARY_ID}, 'Terrain/Overpass', 'Overpass')`)

      await rename(path.join(root, 'Terrain', 'Bridge'), path.join(root, 'Terrain', 'Overpass'))
      const outcome = await scan()

      expect(outcome.modelsRenamed).toBe(0)
      // The old row is simply missing, not silently relocated onto a path the
      // user asked never to be indexed.
      expect(await missingModelCount()).toBeGreaterThanOrEqual(1)
      const stillBridge = await db.execute<{ path: string }>(
        sql`SELECT path FROM models WHERE id = ${bridgeId}`,
      )
      expect(stillBridge.rows[0]?.path).toBe('Terrain/Bridge')

      await db.execute(sql`DELETE FROM model_exclusions WHERE library_id = ${LIBRARY_ID}`)
    })
  })

  describe('legacy Unicode filename reconciliation', () => {
    beforeEach(() => {
      useUnicodeFixture = true
    })

    it('ordinary scans defer a Unicode-only rename without replacing its identity', async () => {
      const folder = 'Dragons/Blue Dragon'
      const composed = 'Osterb\u00e4r.stl'
      const decomposed = 'Osterba\u0308r.stl'

      await writeFile(unicodeFixturePath(folder, composed), 'ordinary Unicode filename fixture')
      await scan()

      const before = (await unicodeFiles())[0]!
      expect(before.filename).toBe(composed)

      await rename(unicodeFixturePath(folder, composed), unicodeFixturePath(folder, decomposed))

      for (const mode of ['deep', 'fast'] as const) {
        const outcome = await scan({ mode })

        expect(outcome.status).toBe('succeeded')
        expect(outcome.filesCreated).toBe(0)
        expect(outcome.filesMissing).toBe(0)
        expect(await unicodeFiles()).toEqual([before])
        expect(outcome.errors.some((error) => error.path === folder)).toBe(true)
      }
    })

    const nfc = 'Osterb\u00e4r.stl'
    const nfd = 'Osterba\u0308r.stl'
    const folder = 'Dragons/Blue Dragon'

    async function unicodeFiles() {
      const result = await db.execute<{
        id: string
        filename: string
        digest: string | null
        analysis_state: string
        thumb_state: string
        analysis_error: string | null
        thumb_error: string | null
        missing_at: Date | null
      }>(sql`
        SELECT f.id, f.filename, f.digest,
          f.analysis_state, f.thumb_state,
          f.analysis_error, f.thumb_error, f.missing_at
        FROM model_files f
        JOIN models m ON m.id = f.model_id
        WHERE m.library_id = ${LIBRARY_ID}
          AND m.path = ${folder}
          AND f.filename IN (${nfc}, ${nfd})
        ORDER BY f.filename
      `)
      return result.rows
    }

    it('indexes unrelated additions beside a historical Unicode filename', async () => {
      await writeFile(unicodeFixturePath(folder, nfc), 'original composed mesh')
      expect((await scan()).status).toBe('succeeded')

      const original = (await unicodeFiles())[0]!
      expect(original.filename).toBe(nfc)
      expect(original.missing_at).toBeNull()

      await rm(unicodeFixturePath(folder, nfc))

      expect((await scan()).status).toBe('succeeded')

      const historical = (await unicodeFiles())[0]!
      expect(historical.id).toBe(original.id)
      expect(historical.missing_at).not.toBeNull()

      await writeFile(unicodeFixturePath(folder, nfd), 'different decomposed mesh content')
      await writeFile(unicodeFixturePath(folder, 'unrelated.stl'), 'unrelated new mesh')

      const outcome = await scan()

      expect(outcome.status).toBe('succeeded')

      const indexed = await db.execute<{ filename: string }>(sql`
        SELECT f.filename
        FROM model_files f
        JOIN models m ON m.id = f.model_id
        WHERE m.library_id = ${LIBRARY_ID}
          AND m.path = ${folder}
          AND f.missing_at IS NULL
        ORDER BY f.filename
      `)

      expect(indexed.rows.map((file) => file.filename)).toContain('unrelated.stl')
      expect(indexed.rows.map((file) => file.filename)).toContain(nfd)
      expect(indexed.rows.map((file) => file.filename)).toContain('blue.stl')

      const after = await unicodeFiles()

      expect(after).toHaveLength(2)

      const retained = after.find((file) => file.filename === nfc)
      const added = after.find((file) => file.filename === nfd)

      expect(retained?.id).toBe(original.id)
      expect(retained?.missing_at).not.toBeNull()
      expect(added?.id).toBeDefined()
      expect(added?.id).not.toBe(original.id)
      expect(added?.missing_at).toBeNull()

      expect(outcome.filesCreated).toBe(2)
      expect(outcome.filesMissing).toBe(0)
      expect(outcome.errors).toEqual([])

      const repeated = await scan({ mode: 'fast' })

      expect(repeated.status).toBe('succeeded')
      expect(repeated.filesCreated).toBe(0)
      expect(repeated.filesMissing).toBe(0)
      expect(await unicodeFiles()).toEqual(after)
    })

    it('revives an occupied historical Unicode filename without deferring the model', async () => {
      await writeFile(unicodeFixturePath(folder, nfd), 'original decomposed mesh')
      expect((await scan()).status).toBe('succeeded')

      const original = (await unicodeFiles())[0]!
      expect(original.filename).toBe(nfd)

      await rm(unicodeFixturePath(folder, nfd))
      expect((await scan()).status).toBe('succeeded')
      expect((await unicodeFiles())[0]?.missing_at).not.toBeNull()

      await writeFile(unicodeFixturePath(folder, nfc), 'different composed mesh')
      expect((await scan()).status).toBe('succeeded')

      const composed = (await unicodeFiles()).find((file) => file.filename === nfc)!
      expect(composed.id).not.toBe(original.id)
      expect(composed.missing_at).toBeNull()

      await rm(unicodeFixturePath(folder, nfc))
      await writeFile(unicodeFixturePath(folder, nfd), 'original decomposed mesh')

      const outcome = await scan()

      expect(outcome.status).toBe('succeeded')
      expect(outcome.filesCreated).toBe(0)
      expect(outcome.errors).toEqual([])

      const after = await unicodeFiles()
      const revived = after.find((file) => file.filename === nfd)
      const historical = after.find((file) => file.filename === nfc)

      expect(after).toHaveLength(2)
      expect(revived?.id).toBe(original.id)
      expect(revived?.missing_at).toBeNull()
      expect(historical?.id).toBe(composed.id)
      expect(historical?.missing_at).not.toBeNull()
    })

    it('preserves file identity while recovering a legacy NFC filename', async () => {
      await writeFile(unicodeFixturePath(folder, nfd), 'unicode mesh')
      await scan({ repairLegacyUnicode: true })

      const before = (await unicodeFiles())[0]!
      expect(before.filename).toBe(nfd)

      // Simulate the filename persisted by an older PrintBench release.
      await db.execute(sql`
        UPDATE model_files
        SET filename = ${nfc},
          digest = NULL,
          analysis_state = 'failed',
          thumb_state = 'failed',
          analysis_error = 'ENOENT',
          thumb_error = 'ENOENT'
        WHERE id = ${before.id}
      `)

      const scheduledQueue: string[] = []

      const scheduled = await scan({
        mode: 'fast',
        onDerivedWork: (ids: string[]) => {
          scheduledQueue.push(...ids)
        },
      })

      expect(scheduled.status).toBe('succeeded')
      expect(scheduled.filesCreated).toBe(0)
      expect(scheduled.filesMissing).toBe(0)
      expect(scheduledQueue).not.toContain(before.id)

      const deferred = await unicodeFiles()
      expect(deferred).toHaveLength(1)
      expect(deferred[0]?.id).toBe(before.id)
      expect(deferred[0]?.filename).toBe(nfc)
      expect(deferred[0]?.missing_at).toBeNull()

      const queued: string[] = []

      const outcome = await scan({
        repairLegacyUnicode: true,
        onDerivedWork: (ids: string[]) => {
          queued.push(...ids)
        },
      })

      const after = await unicodeFiles()

      expect(outcome.status).toBe('succeeded')
      expect(outcome.filesCreated).toBe(0)
      expect(outcome.filesMissing).toBe(0)
      expect(after).toHaveLength(1)
      expect(after[0]?.id).toBe(before.id)
      expect(after[0]?.filename).toBe(nfd)
      expect(after[0]?.missing_at).toBeNull()
      expect(after[0]?.digest).toBeNull()
      expect(after[0]?.analysis_state).toBe('pending')
      expect(after[0]?.thumb_state).toBe('pending')
      expect(after[0]?.analysis_error).toBeNull()
      expect(after[0]?.thumb_error).toBeNull()
      expect(queued).toContain(before.id)

      const repeated = await scan({ repairLegacyUnicode: true })

      expect(repeated.filesCreated).toBe(0)
      expect(repeated.filesMissing).toBe(0)
      expect((await unicodeFiles())[0]?.id).toBe(before.id)
    })

    it('preserves distinct composed and decomposed files', async () => {
      await writeFile(unicodeFixturePath(folder, nfc), 'first mesh', {
        flag: 'wx',
      })
      await writeFile(unicodeFixturePath(folder, nfd), 'second mesh', {
        flag: 'wx',
      })

      await scan({ repairLegacyUnicode: true })

      const before = await unicodeFiles()

      expect(before).toHaveLength(2)
      expect(new Set(before.map((file) => file.id)).size).toBe(2)
      expect(new Set(before.map((file) => file.filename))).toEqual(new Set([nfc, nfd]))

      await scan({ repairLegacyUnicode: true })

      expect(await unicodeFiles()).toEqual(before)
    })

    it('keeps historical Unicode identities missing during explicit repair', async () => {
      const composed = unicodeFixturePath(folder, nfc)
      const decomposed = unicodeFixturePath(folder, nfd)
      const timestamp = 1700000000

      // Different content, but deliberately identical size and mtime.
      await writeFile(composed, 'first mesh')
      await utimes(composed, timestamp, timestamp)

      expect((await scan()).status).toBe('succeeded')

      const original = (await unicodeFiles())[0]!
      expect(original.filename).toBe(nfc)
      expect(original.missing_at).toBeNull()

      await rm(composed)

      expect((await scan()).status).toBe('succeeded')
      expect((await unicodeFiles())[0]?.missing_at).not.toBeNull()

      await writeFile(decomposed, 'other mesh')
      await utimes(decomposed, timestamp, timestamp)

      const repaired = await scan({ repairLegacyUnicode: true })

      expect(repaired.status).toBe('succeeded')

      const after = await unicodeFiles()

      expect(after).toHaveLength(2)

      const historical = after.find((file) => file.filename === nfc)
      const physical = after.find((file) => file.filename === nfd)

      expect(historical?.id).toBe(original.id)
      expect(historical?.missing_at).not.toBeNull()

      expect(physical?.id).toBeDefined()
      expect(physical?.id).not.toBe(original.id)
      expect(physical?.missing_at).toBeNull()

      expect(repaired.filesCreated).toBe(1)

      const repeated = await scan({ repairLegacyUnicode: true })

      expect(repeated.status).toBe('succeeded')
      expect(repeated.filesCreated).toBe(0)
      expect(await unicodeFiles()).toEqual(after)
    })

    it('does not reconcile when file metadata disagrees', async () => {
      await writeFile(unicodeFixturePath(folder, nfd), 'original mesh')
      await scan({ repairLegacyUnicode: true })

      const before = (await unicodeFiles())[0]!

      await db.execute(sql`
        UPDATE model_files
        SET filename = ${nfc}, size = size + 100
        WHERE id = ${before.id}
      `)

      const outcome = await scan({ repairLegacyUnicode: true })
      const after = await unicodeFiles()

      expect(outcome.filesCreated).toBe(1)
      expect(after).toHaveLength(2)

      const legacy = after.find((file) => file.id === before.id)
      const physical = after.find((file) => file.filename === nfd)

      expect(legacy?.missing_at).not.toBeNull()
      expect(physical?.id).not.toBe(before.id)
    })

    it('does not overwrite an existing physical destination record', async () => {
      await writeFile(unicodeFixturePath(folder, nfd), 'original mesh')
      await scan({ repairLegacyUnicode: true })

      const original = (await unicodeFiles())[0]!

      await db.execute(sql`
        INSERT INTO model_files (
          model_id, filename, extension, category, size,
          mtime_ms, missing_at
        )
        SELECT model_id, ${nfc}, extension, category, size,
          mtime_ms, now()
        FROM model_files
        WHERE id = ${original.id}
      `)

      await scan({ repairLegacyUnicode: true })

      const after = await unicodeFiles()

      expect(after).toHaveLength(2)
      expect(after.find((file) => file.filename === nfd)?.id).toBe(original.id)
      expect(after.find((file) => file.filename === nfc)?.missing_at).not.toBeNull()
    })
  })

  describe('legacy Unicode model reconciliation', () => {
    beforeEach(() => {
      useUnicodeFixture = true
    })

    const nfc = 'Osterb\u00e4r'
    const nfd = 'Osterba\u0308r'

    async function modelIdentity(modelPath: string) {
      const result = await db.execute<{
        id: string
        public_id: string
        path: string
        notes: string | null
        missing_at: Date | null
      }>(sql`
        SELECT id, public_id, path, notes, missing_at
        FROM models
        WHERE library_id = ${LIBRARY_ID}
          AND path = ${modelPath}
      `)

      return result.rows[0]
    }

    async function addModel(modelPath: string) {
      await mkdir(unicodeFixturePath(modelPath), { recursive: true })
      await writeFile(unicodeFixturePath(modelPath, 'body.stl'), 'unicode model content')
    }

    it('preserves model identity, public ID, notes and file identity', async () => {
      const physical = `Dragons/${nfd}`
      const legacy = `Dragons/${nfc}`

      await addModel(physical)
      await scan({ repairLegacyUnicode: true })

      const before = (await modelIdentity(physical))!

      const filesBefore = await db.execute<{ id: string }>(sql`
        SELECT id FROM model_files
        WHERE model_id = ${before.id}
      `)

      await db.execute(sql`
        UPDATE models
        SET path = ${legacy}, notes = 'Preserve this metadata'
        WHERE id = ${before.id}
      `)

      await addModel('Unicode/Unrelated')

      const scheduled = await scan({ mode: 'fast' })

      expect(scheduled.status).toBe('succeeded')
      expect(scheduled.modelsCreated).toBe(1)
      expect(scheduled.modelsMissing).toBe(0)
      expect(scheduled.modelsRenamed).toBe(0)
      expect(await modelIdentity(physical)).toBeUndefined()
      expect(await modelIdentity('Unicode/Unrelated')).toBeDefined()

      const retained = await modelIdentity(legacy)
      expect(retained?.id).toBe(before.id)
      expect(retained?.public_id).toBe(before.public_id)
      expect(retained?.notes).toBe('Preserve this metadata')
      expect(retained?.missing_at).toBeNull()

      const outcome = await scan({ repairLegacyUnicode: true })
      const after = await modelIdentity(physical)

      expect(outcome.status).toBe('succeeded')
      expect(outcome.modelsCreated).toBe(0)
      expect(outcome.modelsMissing).toBe(0)
      expect(outcome.modelsRenamed).toBe(1)
      expect(after?.id).toBe(before.id)
      expect(after?.public_id).toBe(before.public_id)
      expect(after?.notes).toBe('Preserve this metadata')
      expect(after?.missing_at).toBeNull()

      const filesAfter = await db.execute<{ id: string }>(sql`
        SELECT id FROM model_files
        WHERE model_id = ${before.id}
      `)

      expect(filesAfter.rows).toEqual(filesBefore.rows)

      const repeated = await scan({ repairLegacyUnicode: true })

      expect(repeated.modelsCreated).toBe(0)
      expect(repeated.modelsRenamed).toBe(0)
      expect((await modelIdentity(physical))?.id).toBe(before.id)
    })

    it('preserves separate composed and decomposed directories', async () => {
      const first = `Dragons/${nfc}`
      const second = `Dragons/${nfd}`

      await addModel(first)
      await addModel(second)

      await scan({ repairLegacyUnicode: true })

      const beforeFirst = (await modelIdentity(first))!
      const beforeSecond = (await modelIdentity(second))!

      expect(beforeFirst.id).not.toBe(beforeSecond.id)

      const outcome = await scan({ repairLegacyUnicode: true })

      expect(outcome.modelsCreated).toBe(0)
      expect(outcome.modelsRenamed).toBe(0)
      expect((await modelIdentity(first))?.id).toBe(beforeFirst.id)
      expect((await modelIdentity(second))?.id).toBe(beforeSecond.id)
    })

    it('recognises multiple Unicode corrections before the mass guard', async () => {
      const folders = [
        `Unicode/${nfd}-One`,
        `Unicode/${nfd}-Two`,
        `Unicode/${nfd}-Three`,
        `Unicode/${nfd}-Four`,
      ]

      for (const folder of folders) await addModel(folder)

      await scan({ repairLegacyUnicode: true })

      const ids = new Map<string, string>()

      for (const folder of folders) {
        const before = (await modelIdentity(folder))!

        ids.set(folder, before.id)

        await db.execute(sql`
          UPDATE models
          SET path = ${folder.normalize('NFC')}
          WHERE id = ${before.id}
        `)
      }

      const outcome = await scan({ repairLegacyUnicode: true })

      expect(outcome.status).toBe('succeeded')
      expect(outcome.modelsRenamed).toBe(4)
      expect(outcome.modelsCreated).toBe(0)
      expect(outcome.modelsMissing).toBe(0)

      for (const folder of folders) {
        expect((await modelIdentity(folder))?.id).toBe(ids.get(folder))
      }
    })

    it('does not apply Unicode corrections when the mass guard aborts', async () => {
      const physical = `Unicode/${nfd}`
      const legacy = physical.normalize('NFC')

      await addModel(physical)
      await scan({ repairLegacyUnicode: true })

      const before = (await modelIdentity(physical))!

      await db.execute(sql`
        UPDATE models SET path = ${legacy}
        WHERE id = ${before.id}
      `)

      await rm(unicodeFixturePath('Dragons'), {
        recursive: true,
        force: true,
      })

      await rm(unicodeFixturePath('Terrain'), {
        recursive: true,
        force: true,
      })

      const outcome = await scan({ repairLegacyUnicode: true })

      expect(outcome.status).toBe('aborted')
      expect(outcome.abortReason).toBe('mass_disappearance')
      expect((await modelIdentity(legacy))?.id).toBe(before.id)
      expect(await modelIdentity(physical)).toBeUndefined()
    })

    it('preserves a legacy loose-file model identity', async () => {
      const physical = `${nfd}.stl`
      const legacy = `${nfc}.stl`

      await writeFile(unicodeFixturePath(physical), 'unicode mesh')
      await scan({ repairLegacyUnicode: true })

      const before = (await modelIdentity(physical))!

      await db.execute(sql`
        UPDATE models SET path = ${legacy}
        WHERE id = ${before.id}
      `)

      await db.execute(sql`
        UPDATE model_files SET filename = ${legacy}
        WHERE model_id = ${before.id}
      `)

      const outcome = await scan({ repairLegacyUnicode: true })

      expect(outcome.status).toBe('succeeded')
      expect(outcome.modelsCreated).toBe(0)
      expect(outcome.filesCreated).toBe(0)
      expect(outcome.modelsMissing).toBe(0)
      expect((await modelIdentity(physical))?.id).toBe(before.id)
    })
  })

  describe('legacy Unicode exclusion protection', () => {
    beforeEach(() => {
      useUnicodeFixture = true
    })

    it('ordinary scans defer potential legacy exclusions without rewriting them', async () => {
      const composed = `Dragons/${nfc}`
      const decomposed = `Dragons/${nfd}`

      await addPhysicalModel(decomposed)
      await addExcludedPath(composed)

      try {
        const outcome = await scan()

        expect(outcome.status).toBe('succeeded')
        expect(outcome.modelsExcluded).toBe(1)

        expect((await liveModels()).map((model) => model.path)).not.toContain(decomposed)

        const stored = await db.execute<{ path: string }>(sql`
          SELECT path FROM model_exclusions
          WHERE library_id = ${LIBRARY_ID}
        `)

        expect(stored.rows.map((row) => row.path)).toEqual([composed])

        const repeated = await scan({ mode: 'fast' })

        expect(repeated.modelsExcluded).toBe(1)
        expect(repeated.modelsCreated).toBe(0)
      } finally {
        await db.execute(sql`
          DELETE FROM model_exclusions
          WHERE library_id = ${LIBRARY_ID}
        `)
      }
    })

    it('preserves exclusion metadata and the corrected physical path across ordinary scans', async () => {
      const legacy = `Dragons/${nfc}`
      const physical = `Dragons/${nfd}`

      await addPhysicalModel(physical)
      await addExcludedPath(legacy)

      try {
        await db.execute(sql`
          UPDATE model_exclusions
          SET
            name = 'Original exclusion name',
            excluded_at = '2025-01-15T12:00:00Z',
            excluded_by = 'unicode-regression-user'
          WHERE library_id = ${LIBRARY_ID}
            AND path = ${legacy}
        `)

        const before = await db.execute(sql`
          SELECT name, excluded_at, excluded_by
          FROM model_exclusions
          WHERE library_id = ${LIBRARY_ID}
            AND path = ${legacy}
        `)

        const repaired = await scan({
          repairLegacyUnicode: true,
        })

        expect(repaired.status).toBe('succeeded')
        expect(repaired.modelsExcluded).toBe(1)

        const after = await db.execute(sql`
          SELECT name, excluded_at, excluded_by
          FROM model_exclusions
          WHERE library_id = ${LIBRARY_ID}
            AND path = ${physical}
        `)

        expect(after.rows).toHaveLength(1)
        expect(after.rows).toEqual(before.rows)

        // A genuinely distinct composed path appears later.
        // It must not inherit the repaired physical exclusion.
        await addPhysicalModel(legacy)

        const repeated = await scan()

        expect(repeated.status).toBe('succeeded')
        expect(repeated.modelsExcluded).toBe(1)

        const paths = (await liveModels()).map((model) => model.path)

        expect(paths).toContain(legacy)
        expect(paths).not.toContain(physical)

        const stored = await db.execute<{ path: string }>(sql`
          SELECT path FROM model_exclusions
          WHERE library_id = ${LIBRARY_ID}
        `)

        expect(stored.rows.map((row) => row.path)).toEqual([physical])
      } finally {
        await db.execute(sql`
          DELETE FROM model_exclusions
          WHERE library_id = ${LIBRARY_ID}
        `)
      }
    })

    it('does not persist exclusion corrections when the mass disappearance guard aborts', async () => {
      const legacy = `Dragons/${nfc}`
      const physical = `Dragons/${nfd}`

      await scan()

      await addPhysicalModel(physical)
      await addExcludedPath(legacy)

      try {
        await rm(unicodeFixturePath('Terrain'), {
          recursive: true,
          force: true,
        })

        await rm(unicodeFixturePath('Boxes'), {
          recursive: true,
          force: true,
        })

        const outcome = await scan({
          repairLegacyUnicode: true,
        })

        expect(outcome.status).toBe('aborted')
        expect(outcome.abortReason).toBe('mass_disappearance')

        const stored = await db.execute<{ path: string }>(sql`
          SELECT path FROM model_exclusions
          WHERE library_id = ${LIBRARY_ID}
        `)

        expect(stored.rows.map((row) => row.path)).toEqual([legacy])
        expect(await missingModelCount()).toBe(0)
      } finally {
        await db.execute(sql`
          DELETE FROM model_exclusions
          WHERE library_id = ${LIBRARY_ID}
        `)
      }
    })

    const nfc = 'Osterb\u00e4r'
    const nfd = 'Osterba\u0308r'

    async function addExcludedPath(modelPath: string) {
      await db.execute(sql`
        INSERT INTO model_exclusions (
          library_id, path, name
        )
        VALUES (
          ${LIBRARY_ID},
          ${modelPath},
          'Excluded Unicode model'
        )
      `)
    }

    async function addPhysicalModel(modelPath: string) {
      await mkdir(unicodeFixturePath(modelPath), { recursive: true })
      await writeFile(unicodeFixturePath(modelPath, 'body.stl'), 'unicode mesh')
    }

    it('does not recreate a model excluded under its legacy NFC path', async () => {
      const legacy = `Dragons/${nfc}`
      const physical = `Dragons/${nfd}`

      await addPhysicalModel(physical)
      await addExcludedPath(legacy)

      try {
        const scheduled = await scan({ mode: 'fast' })

        expect(scheduled.status).toBe('succeeded')
        expect(scheduled.modelsExcluded).toBe(1)
        expect((await liveModels()).map((model) => model.path)).not.toContain(physical)

        const beforeRepair = await db.execute<{ path: string }>(sql`
          SELECT path FROM model_exclusions
          WHERE library_id = ${LIBRARY_ID}
        `)

        expect(beforeRepair.rows.map((row) => row.path)).toEqual([legacy])

        const outcome = await scan({ repairLegacyUnicode: true })

        expect(outcome.status).toBe('succeeded')
        expect(outcome.modelsExcluded).toBe(1)

        expect((await liveModels()).map((model) => model.path)).not.toContain(physical)

        const stored = await db.execute<{ path: string }>(sql`
          SELECT path FROM model_exclusions
          WHERE library_id = ${LIBRARY_ID}
        `)

        expect(stored.rows.map((row) => row.path)).toEqual([physical])

        const repeated = await scan()

        expect(repeated.modelsCreated).toBe(0)
        expect(repeated.modelsExcluded).toBe(1)
      } finally {
        await db.execute(sql`
          DELETE FROM model_exclusions
          WHERE library_id = ${LIBRARY_ID}
        `)
      }
    })

    it('restores an excluded model when its legacy exclusion is removed', async () => {
      const legacy = `Dragons/${nfc}`
      const physical = `Dragons/${nfd}`

      await addPhysicalModel(physical)
      await addExcludedPath(legacy)

      try {
        await scan({ repairLegacyUnicode: true })

        await db.execute(sql`
          DELETE FROM model_exclusions
          WHERE library_id = ${LIBRARY_ID}
            AND path = ${physical}
        `)

        const outcome = await scan()

        expect(outcome.modelsCreated).toBe(1)

        expect((await liveModels()).map((model) => model.path)).toContain(physical)
      } finally {
        await db.execute(sql`
          DELETE FROM model_exclusions
          WHERE library_id = ${LIBRARY_ID}
        `)
      }
    })

    it('does not exclude a distinct Unicode path when an exact match exists', async () => {
      const legacy = `Dragons/${nfc}`
      const physical = `Dragons/${nfd}`

      await addPhysicalModel(legacy)
      await addPhysicalModel(physical)
      await addExcludedPath(legacy)

      try {
        const outcome = await scan()
        const paths = (await liveModels()).map((model) => model.path)

        expect(outcome.status).toBe('succeeded')
        expect(outcome.modelsExcluded).toBe(1)
        expect(paths).not.toContain(legacy)
        expect(paths).toContain(physical)
      } finally {
        await db.execute(sql`
          DELETE FROM model_exclusions
          WHERE library_id = ${LIBRARY_ID}
        `)
      }
    })

    it('refuses to reinterpret an exclusion over an active model', async () => {
      const legacy = `Dragons/${nfc}`
      const physical = `Dragons/${nfd}`

      await addPhysicalModel(physical)
      await scan()
      await addExcludedPath(legacy)

      try {
        await expect(scan({ repairLegacyUnicode: true })).rejects.toThrow(
          'Legacy Unicode exclusion conflicts with an active model',
        )

        expect((await liveModels()).map((model) => model.path)).toContain(physical)
      } finally {
        await db.execute(sql`
          DELETE FROM model_exclusions
          WHERE library_id = ${LIBRARY_ID}
        `)
      }
    })

    it('refuses ambiguous exclusions before indexing models', async () => {
      const legacy = 'Unicode/\u00e9-\u00e9'
      const first = 'Unicode/e\u0301-\u00e9'
      const second = 'Unicode/\u00e9-e\u0301'

      await addPhysicalModel(first)
      await addPhysicalModel(second)
      await addExcludedPath(legacy)

      try {
        await expect(scan({ repairLegacyUnicode: true })).rejects.toThrow(
          'Ambiguous legacy Unicode exclusion',
        )

        expect(await liveModels()).toEqual([])
      } finally {
        await db.execute(sql`
          DELETE FROM model_exclusions
          WHERE library_id = ${LIBRARY_ID}
        `)
      }
    })
  })

  describe('Unicode reconciliation safety', () => {
    beforeEach(() => {
      useUnicodeFixture = true
    })

    const nfc = 'Osterb\u00e4r'
    const nfd = 'Osterba\u0308r'

    async function addModel(modelPath: string) {
      await mkdir(unicodeFixturePath(modelPath), {
        recursive: true,
      })

      await writeFile(unicodeFixturePath(modelPath, 'body.stl'), 'unicode safety fixture')
    }

    async function identity(modelPath: string) {
      const result = await db.execute<{
        id: string
        path: string
        missing_at: Date | null
      }>(sql`
        SELECT id, path, missing_at
        FROM models
        WHERE library_id = ${LIBRARY_ID}
          AND path = ${modelPath}
      `)

      return result.rows[0]
    }

    it('does not let ordinary rename detection bypass rejected Unicode metadata', async () => {
      const physical = `Dragons/${nfd}`
      const legacy = `Dragons/${nfc}`

      await addModel(physical)
      await scan({ repairLegacyUnicode: true })

      const before = (await identity(physical))!

      await db.execute(sql`
        UPDATE models
        SET path = ${legacy}
        WHERE id = ${before.id}
      `)

      // Size and filename still match the ordinary folder fingerprint,
      // but the Unicode planner must reject this modification time.
      await db.execute(sql`
        UPDATE model_files
        SET mtime_ms = mtime_ms + 10000
        WHERE model_id = ${before.id}
      `)

      await scan({ repairLegacyUnicode: true })

      const after = await identity(physical)

      // A rejected Unicode identity must not be reassigned by
      // a less restrictive ordinary rename detector.
      expect(after?.id).not.toBe(before.id)
      expect((await identity(legacy))?.id).toBe(before.id)
    })

    it('does not automatically reconcile a missing destination identity', async () => {
      const physical = `Dragons/${nfd}`
      const legacy = `Dragons/${nfc}`

      await addModel(physical)
      await scan({ repairLegacyUnicode: true })

      const original = (await identity(physical))!

      await db.execute(sql`
        UPDATE models
        SET missing_at = now()
        WHERE id = ${original.id}
      `)

      const inserted = await db.execute<{ id: string }>(sql`
        INSERT INTO models (
          library_id, path, name, slug, public_id
        )
        VALUES (
          ${LIBRARY_ID},
          ${legacy},
          'Legacy Unicode identity',
          'legacy-unicode-identity',
          'pb05-test-id'
        )
        RETURNING id
      `)

      const legacyId = inserted.rows[0]!.id

      await db.execute(sql`
        INSERT INTO model_files (
          model_id, filename, extension, category,
          size, mtime_ms, previewable
        )
        SELECT
          ${legacyId}, filename, extension, category,
          size, mtime_ms, previewable
        FROM model_files
        WHERE model_id = ${original.id}
      `)

      await scan({ repairLegacyUnicode: true })

      expect((await identity(physical))?.id).toBe(original.id)
      expect((await identity(legacy))?.id).toBe(legacyId)
    })

    it('preserves legacy identities and exclusions when an enumerated entry cannot be statted', async () => {
      const physical = `Dragons/${nfd}`
      const legacy = `Dragons/${nfc}`
      const excludedPhysical = `Unicode/Excluded-${nfd}`
      const excludedLegacy = `Unicode/Excluded-${nfc}`

      await addModel(physical)
      await scan()

      const before = (await identity(physical))!

      await db.execute(sql`
        UPDATE models SET path = ${legacy}
        WHERE id = ${before.id}
      `)

      await addModel(excludedPhysical)

      await db.execute(sql`
        INSERT INTO model_exclusions (library_id, path, name)
        VALUES (${LIBRARY_ID}, ${excludedLegacy}, 'Legacy exclusion')
      `)

      const filesBefore = await db.execute(sql`
        SELECT id, filename, missing_at
        FROM model_files
        WHERE model_id = ${before.id}
        ORDER BY id
      `)

      // Inject a deterministic stat failure after real directory enumeration.
      // No permission changes or platform-specific symlinks are required.
      class FailingStatAdapter extends UnicodeFixtureAdapter {
        protected override async statEntry(absolutePath: string) {
          if (
            path.basename(absolutePath) === 'tower.stl' &&
            path.basename(path.dirname(absolutePath)) === 'Tower'
          ) {
            throw Object.assign(new Error('Injected entry stat failure'), {
              code: 'EIO',
            })
          }

          return super.statEntry(absolutePath)
        }
      }

      const adapter = new FailingStatAdapter(library)

      const outcome = await scanLibrary(
        { db, storage: adapter, library },
        { mode: 'deep', repairLegacyUnicode: true, force: true },
      )

      expect(outcome.status).toBe('aborted')
      expect(outcome.abortReason).toBe('storage_unavailable')

      expect(outcome.errors).toContainEqual({
        path: 'Terrain/Tower',
        reason: expect.stringContaining('Terrain/Tower/tower.stl'),
      })

      expect(outcome.modelsCreated).toBe(0)
      expect(outcome.modelsMissing).toBe(0)
      expect(outcome.modelsRenamed).toBe(0)
      expect(outcome.filesCreated).toBe(0)
      expect(outcome.filesMissing).toBe(0)

      expect((await identity(legacy))?.id).toBe(before.id)
      expect((await identity(legacy))?.missing_at).toBeNull()
      expect(await identity(physical)).toBeUndefined()
      expect(await identity(excludedPhysical)).toBeUndefined()

      const filesAfter = await db.execute(sql`
        SELECT id, filename, missing_at
        FROM model_files
        WHERE model_id = ${before.id}
        ORDER BY id
      `)

      expect(filesAfter.rows).toEqual(filesBefore.rows)

      const exclusions = await db.execute<{ path: string }>(sql`
        SELECT path FROM model_exclusions
        WHERE library_id = ${LIBRARY_ID}
      `)

      expect(exclusions.rows.map((row) => row.path)).toEqual([excludedLegacy])

      const recorded = await db.execute<{ errors: unknown }>(sql`
        SELECT errors FROM scan_runs
        WHERE id = ${outcome.scanRunId}
      `)

      expect(recorded.rows[0]?.errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: 'Terrain/Tower',
            reason: expect.stringContaining('Terrain/Tower/tower.stl'),
          }),
        ]),
      )
    })

    it('does not replace a legacy file identity after incomplete traversal', async () => {
      const folder = 'Dragons/Blue Dragon'
      const legacy = `${nfc}.stl`
      const physical = `${nfd}.stl`

      await writeFile(unicodeFixturePath(folder, physical), 'unicode safety fixture')

      await scan({ repairLegacyUnicode: true })

      const original = await db.execute<{ id: string }>(sql`
        SELECT f.id
        FROM model_files f
        JOIN models m ON m.id = f.model_id
        WHERE m.library_id = ${LIBRARY_ID}
          AND m.path = ${folder}
          AND f.filename = ${physical}
      `)

      const fileId = original.rows[0]!.id

      await db.execute(sql`
        UPDATE model_files
        SET filename = ${legacy}
        WHERE id = ${fileId}
      `)

      const adapter = storage()
      const list = adapter.list.bind(adapter)

      adapter.list = async (directory: string) => {
        if (directory === 'Terrain/Tower') {
          throw new Error('Synthetic incomplete traversal')
        }

        return list(directory)
      }

      const outcome = await scanLibrary({ db, storage: adapter, library }, { mode: 'deep' })

      expect(outcome.status).toBe('aborted')
      expect(outcome.abortReason).toBe('storage_unavailable')
      expect(outcome.dirsWalked).toBeGreaterThan(0)
      expect(outcome.filesSeen).toBeGreaterThan(0)

      expect(outcome.errors).toContainEqual({
        path: 'Terrain/Tower',
        reason: 'Synthetic incomplete traversal',
      })

      const recorded = await db.execute<{
        status: string
        abort_reason: string
        dirs_walked: number
        files_seen: number
        errors: unknown
      }>(sql`
        SELECT status, abort_reason,
               dirs_walked, files_seen, errors
        FROM scan_runs
        WHERE id = ${outcome.scanRunId}
      `)

      expect(recorded.rows[0]).toMatchObject({
        status: 'aborted',
        abort_reason: 'storage_unavailable',
        dirs_walked: outcome.dirsWalked,
        files_seen: outcome.filesSeen,
      })

      expect(recorded.rows[0]?.errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            path: 'Terrain/Tower',
            reason: 'Synthetic incomplete traversal',
          }),
        ]),
      )

      // Forced scans must also reject an incomplete inventory.
      const forced = await scanLibrary(
        { db, storage: adapter, library },
        { mode: 'deep', force: true, repairLegacyUnicode: true },
      )

      expect(forced.status).toBe('aborted')
      expect(forced.abortReason).toBe('storage_unavailable')
      expect(forced.modelsMissing).toBe(0)
      expect(forced.filesMissing).toBe(0)
      expect(forced.modelsRenamed).toBe(0)
      expect(forced.filesCreated).toBe(0)

      const records = await db.execute<{
        id: string
        filename: string
        missing_at: Date | null
      }>(sql`
        SELECT f.id, f.filename, f.missing_at
        FROM model_files f
        JOIN models m ON m.id = f.model_id
        WHERE m.library_id = ${LIBRARY_ID}
          AND m.path = ${folder}
          AND f.filename IN (${legacy}, ${physical})
      `)

      expect(records.rows).toHaveLength(1)
      expect(records.rows[0]?.id).toBe(fileId)
      expect(records.rows[0]?.filename).toBe(legacy)
      expect(records.rows[0]?.missing_at).toBeNull()
    })
  })

  describe('fast scan', () => {
    it('finds a new model added below an unchanged parent', async () => {
      await scan({ mode: 'deep' })

      // Parent "Dragons" keeps its mtime; only the new directory changes.
      await mkdir(path.join(root, 'Dragons', 'Green Dragon'), { recursive: true })
      await writeFile(path.join(root, 'Dragons', 'Green Dragon', 'green.stl'), 'g')

      const outcome = await scan({ mode: 'fast' })

      expect(outcome.status).toBe('succeeded')
      expect((await liveModels()).map((m) => m.path)).toContain('Dragons/Green Dragon')
    })

    it('does not lose models it skipped re-examining', async () => {
      await scan({ mode: 'deep' })
      const outcome = await scan({ mode: 'fast' })

      expect(outcome.status).toBe('succeeded')
      expect(outcome.modelsMissing).toBe(0)
      expect(await liveModels()).toHaveLength(6)
    })
  })
})
