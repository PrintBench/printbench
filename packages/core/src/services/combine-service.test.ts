// @covers UPLOAD-005 MERGE-001
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { sql } from 'drizzle-orm'
import { createDb } from '@pb/db'
import { addFileToModel, listMergeCandidates, mergeModels } from './combine-service'
import { LocalAdapter } from '../storage/local-adapter'
import { scanLibrary } from '../scan/scan-service'
import type { LibraryLocation } from '../storage/types'

/**
 * Making several files one model.
 *
 * Real database, real files, and a scan after every change: the scan decides
 * what a model is from the folders, so a combination it would split again is
 * not a combination.
 */

const LIBRARY = '4e000000-0000-4000-8000-000000000101'
const OTHER = '4e000000-0000-4000-8000-000000000102'
const READ_ONLY = '4e000000-0000-4000-8000-000000000103'
const USER = 'combine-service-test-user'

describe('combining files into one model', { tags: ['integration'] }, () => {
  let pool: ReturnType<typeof createDb>['pool']
  let db: ReturnType<typeof createDb>['db']
  let base = ''

  const location = (id: string): LibraryLocation => ({
    id,
    kind: id === READ_ONLY ? 'in_place' : 'managed',
    backend: 'local',
    allowWrites: id !== READ_ONLY,
    path: path.join(base, id),
  })
  const adapter = (id: string) => new LocalAdapter(location(id))
  const onDisk = async (id = LIBRARY) =>
    (await readdir(path.join(base, id), { recursive: true, withFileTypes: true }))
      .filter((entry) => entry.isFile())
      .map((entry) => path.relative(path.join(base, id), path.join(entry.parentPath, entry.name)))
      .sort()

  const put = async (file: string, contents: string, library = LIBRARY) => {
    const target = path.join(base, library, file)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, contents)
  }
  const scan = async (id = LIBRARY) => {
    const result = await scanLibrary(
      { db, storage: adapter(id), library: location(id) },
      { mode: 'deep' },
    )
    expect(result.status).toBe('succeeded')
  }

  const models = async (library = LIBRARY) =>
    (
      await db.execute<{
        id: string
        name: string
        path: string
        notes: string | null
        file_count: number
        cover: string | null
      }>(sql`
        SELECT m.id, m.name, m.path, m.notes, m.file_count, f.filename AS cover
        FROM models m LEFT JOIN model_files f ON f.id = m.preview_file_id
        WHERE m.library_id = ${library} AND m.missing_at IS NULL ORDER BY m.name`)
    ).rows
  const model = async (name: string, library = LIBRARY) => {
    const found = (await models(library)).find((row) => row.name === name)
    if (!found) throw new Error(`no model named ${name}`)
    return found
  }
  const filenames = async (id: string) =>
    (
      await db.execute<{ filename: string }>(sql`
        SELECT filename FROM model_files
        WHERE model_id = ${id} AND missing_at IS NULL ORDER BY filename COLLATE "C"`)
    ).rows.map((row) => row.filename)

  const add = (id: string, name: string, contents: string) =>
    addFileToModel(db, adapter(LIBRARY), id, name, (to) => put(to, contents))
  const merge = (target: string, ...sources: string[]) =>
    mergeModels(db, async (library) => adapter(library.id), target, sources)

  beforeAll(() => {
    ;({ pool, db } = createDb())
  })
  const cleanup = async () => {
    await db.execute(sql`DELETE FROM libraries WHERE id IN (${LIBRARY}, ${OTHER}, ${READ_ONLY})`)
    await db.execute(sql`DELETE FROM tags WHERE slug LIKE 'combine-%'`)
    await db.execute(sql`DELETE FROM collections WHERE slug LIKE 'combine-%'`)
    await db.execute(sql`DELETE FROM "user" WHERE id = ${USER}`)
    if (base) await rm(base, { recursive: true, force: true })
  }
  afterAll(async () => {
    await cleanup()
    await pool.end()
  })

  beforeEach(async () => {
    await cleanup()
    base = await mkdtemp(path.join(tmpdir(), 'pb-combine-'))
    for (const id of [LIBRARY, OTHER, READ_ONLY]) {
      await mkdir(path.join(base, id))
      const { kind, allowWrites, path: root } = location(id)
      await db.execute(sql`
        INSERT INTO libraries (id, name, kind, backend, path, allow_writes, write_sidecar)
        VALUES (${id}, ${id}, ${kind}, 'local', ${root!}, ${allowWrites}, false)`)
    }
    // The inner case is the bigger file, so left to itself it would take the cover.
    await put('outer.3mf', 'outer')
    await put('inner.3mf', 'the inner case')
    await scan()
  })

  it('adds a file to a model that was one loose file, and a rescan agrees', async () => {
    const outer = await model('Outer')
    await add(outer.id, 'lid.3mf', 'a lid larger than the case')
    await scan()

    const after = await model('Outer')
    expect(after).toMatchObject({ id: outer.id, path: 'outer', file_count: 2, cover: 'outer.3mf' })
    expect(await filenames(outer.id)).toEqual(['lid.3mf', 'outer.3mf'])
    expect((await models()).map((row) => row.name)).toEqual(['Inner', 'Outer'])
  })

  it('never overwrites a file, and keeps one that would become its own model', async () => {
    const { id } = await model('Outer')
    await add(id, 'outer.3mf', 'second version')
    await add(id, 'Hinges/stl/pin.stl', 'pin')
    await scan()

    expect(await filenames(id)).toEqual(['outer (2).3mf', 'outer.3mf', 'stl/pin.stl'])
    expect(await readFile(path.join(base, LIBRARY, 'outer/outer.3mf'), 'utf8')).toBe('outer')
    expect(await models()).toHaveLength(2)
  })

  it('lets an added picture become the cover of a model that had none', async () => {
    const { id } = await model('Outer')
    await add(id, 'finished.png', 'picture')
    await scan()
    expect((await model('Outer')).cover).toBe('finished.png')
  })

  it('does not reuse a folder name that is taken or that scans treat specially', async () => {
    await put('parts.3mf', 'loose')
    await put('Box/box.stl', 'a folder already called box')
    await put('box.3mf', 'loose')
    await scan()
    const loose = (await models()).filter((row) => /^(parts|box)\.3mf$/.test(row.path))
    for (const row of loose) await add(row.id, 'extra.stl', 'extra')
    await scan()

    const after = await models()
    expect(after).toHaveLength(5)
    for (const row of loose) {
      expect(after.find((other) => other.id === row.id)).toMatchObject({ file_count: 2 })
    }
  })

  it('merges two models, keeping one listing and what people added to both', async () => {
    const outer = await model('Outer')
    const inner = await model('Inner')
    await db.execute(sql`
      INSERT INTO "user" (id, name, email) VALUES (${USER}, 'Combiner', 'combine@example.test')`)
    await db.execute(sql`UPDATE models SET notes = 'The shell' WHERE id = ${outer.id}`)
    await db.execute(sql`UPDATE models SET notes = 'Print slowly' WHERE id = ${inner.id}`)
    await db.execute(sql`
      WITH t AS (INSERT INTO tags (name, slug) VALUES
        ('Combine shared', 'combine-shared'), ('Combine inner', 'combine-inner') RETURNING id, slug)
      INSERT INTO model_tags (model_id, tag_id)
      SELECT ${inner.id}::uuid, id FROM t
      UNION ALL SELECT ${outer.id}::uuid, id FROM t WHERE slug = 'combine-shared'`)
    await db.execute(sql`
      WITH c AS (INSERT INTO collections (name, slug, public_id)
        VALUES ('Combine', 'combine-set', 'combine-set') RETURNING id)
      INSERT INTO collection_models (collection_id, model_id) SELECT id, ${inner.id}::uuid FROM c`)
    await db.execute(sql`
      INSERT INTO model_notes (model_id, user_id, body) VALUES (${inner.id}, ${USER}, 'Warped once')`)
    await db.execute(sql`
      INSERT INTO print_runs (model_id, model_file_id)
      SELECT model_id, id FROM model_files WHERE model_id = ${inner.id}`)
    await db.execute(sql`
      INSERT INTO model_links (model_id, url, title) VALUES
        (${outer.id}, 'https://example.test/outer', 'Original model page'),
        (${inner.id}, 'https://example.test/inner', 'Original model page')`)
    // Both have a photo as their thumbnail, and only the main listing's may stay one.
    await db.execute(sql`
      INSERT INTO model_photos
        (model_id, caption, is_cover, image_key, thumb_key, width, height, byte_size)
      VALUES (${outer.id}, 'Outer', true, 'combine-a', 'combine-a', 1, 1, 1),
             (${inner.id}, 'Inner', true, 'combine-b', 'combine-b', 1, 1, 1)`)

    await merge(outer.id, inner.id)
    await scan()

    expect(await models()).toEqual([
      {
        id: outer.id,
        name: 'Outer',
        path: 'outer',
        notes: 'The shell\n\nInner\nPrint slowly',
        file_count: 2,
        cover: 'outer.3mf',
      },
    ])
    expect(await onDisk()).toEqual(['outer/inner.3mf', 'outer/outer.3mf'])
    const kept = await db.execute(sql`
      SELECT
        (SELECT count(*)::int FROM model_tags WHERE model_id = ${outer.id}) AS tags,
        (SELECT count(*)::int FROM collection_models WHERE model_id = ${outer.id}) AS collections,
        (SELECT count(*)::int FROM model_notes WHERE model_id = ${outer.id}) AS notes,
        (SELECT f.filename FROM print_runs p JOIN model_files f ON f.id = p.model_file_id
         WHERE p.model_id = ${outer.id}) AS printed,
        (SELECT array_agg(caption ORDER BY caption) FROM model_photos
         WHERE model_id = ${outer.id}) AS photos,
        (SELECT array_agg(caption) FROM model_photos
         WHERE model_id = ${outer.id} AND is_cover) AS thumbnail,
        (SELECT array_agg(title ORDER BY position) FROM model_links
         WHERE model_id = ${outer.id}) AS links`)
    expect(kept.rows[0]).toEqual({
      tags: 2,
      collections: 1,
      notes: 1,
      printed: 'inner.3mf',
      photos: ['Inner', 'Outer'],
      thumbnail: ['Outer'],
      links: ['Original model page', 'Original model page (Inner)'],
    })
  })

  it('merges a folder from another library, with subfolders and clashing names', async () => {
    await put('Inner Case/outer.3mf', 'same name, different part', OTHER)
    await put('Inner Case/stl/hinge.stl', 'hinge', OTHER)
    await put('Inner Case/.printbench.json', '{"version":1,"name":"Inner Case"}', OTHER)
    await scan(OTHER)
    const outer = await model('Outer')
    await merge(outer.id, (await model('Inner Case', OTHER)).id)
    await scan()
    await scan(OTHER)

    expect(await filenames(outer.id)).toEqual([
      'Inner Case - outer.3mf',
      'outer.3mf',
      'stl/hinge.stl',
    ])
    expect(await models(OTHER)).toEqual([])
    expect(await onDisk(OTHER)).toEqual([])
  })

  it('puts every file back when a merge fails part-way', async () => {
    const outer = await model('Outer')
    const inner = await model('Inner')
    await put('Zed/zed.stl', 'zed')
    await scan()
    const zed = await model('Zed')
    // Gone from disk since the last scan, so moving it fails after inner has moved.
    await rm(path.join(base, LIBRARY, 'Zed/zed.stl'))

    await expect(merge(outer.id, inner.id, zed.id)).rejects.toThrow('Every file was put back')
    expect(await onDisk()).toEqual(['inner.3mf', 'outer/outer.3mf'])
    expect((await models()).map((row) => row.name)).toEqual(['Inner', 'Outer', 'Zed'])
  })

  it('refuses to change a read-only library, and does not offer its models', async () => {
    await put('Theirs/theirs.stl', 'theirs', READ_ONLY)
    await scan(READ_ONLY)
    const outer = await model('Outer')
    const theirs = await model('Theirs', READ_ONLY)

    await expect(merge(outer.id, theirs.id)).rejects.toThrow('read-only')
    await expect(merge(theirs.id, outer.id)).rejects.toThrow('read-only')
    expect(await onDisk(READ_ONLY)).toEqual(['Theirs/theirs.stl'])
    expect((await listMergeCandidates(db, outer.id, 'theirs')).map((row) => row.name)).toEqual([])
    expect((await listMergeCandidates(db, outer.id, 'inner')).map((row) => row.name)).toEqual([
      'Inner',
    ])
  })
})
