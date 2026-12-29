// @covers REMIX-001 SIDECAR-001
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { eq, sql } from 'drizzle-orm'
import { createDb, schema } from '@pb/db'
import { mergeModels } from './combine-service'
import { getModelDetail } from './model-query-service'
import { updateModel } from './model-service'
import { finishUploadMetadata, pendingUploadIds } from './upload-metadata'
import { LocalAdapter } from '../storage/local-adapter'
import { scanLibrary } from '../scan/scan-service'
import type { LibraryLocation } from '../storage/types'

/**
 * Real files and real scans, because the promise is that the record outlives
 * the things around it: the upload, the original, and the database itself.
 */

const LIBRARY = '4e000000-0000-4000-8000-000000000201'
const OTHER = '4e000000-0000-4000-8000-000000000202'
const USER = 'remix-service-test-user'

describe('recording what a model is a remix of', { tags: ['integration'] }, () => {
  let pool: ReturnType<typeof createDb>['pool']
  let db: ReturnType<typeof createDb>['db']
  let base = ''

  const location = (id: string): LibraryLocation => ({
    id,
    kind: 'managed',
    backend: 'local',
    allowWrites: true,
    path: path.join(base, id),
  })
  const put = async (file: string, library = LIBRARY) => {
    const target = path.join(base, library, file)
    await mkdir(path.dirname(target), { recursive: true })
    await writeFile(target, file)
  }
  const scan = async (id = LIBRARY) => {
    const uploads = await pendingUploadIds(db, id)
    const outcome = await scanLibrary(
      { db, storage: new LocalAdapter(location(id)), library: location(id) },
      { mode: 'deep' },
    )
    expect(outcome.status).toBe('succeeded')
    await finishUploadMetadata(db, uploads, outcome)
  }
  const model = async (name: string) => {
    const [row] = await db
      .select()
      .from(schema.models)
      .where(sql`name = ${name} AND library_id IN (${LIBRARY}, ${OTHER})`)
    if (!row) throw new Error(`no model named ${name}`)
    return row
  }
  const detail = async (name: string) => (await getModelDetail(db, (await model(name)).publicId))!
  const originals = async (name: string) => (await detail(name)).remixOf
  const remixes = async (name: string) => (await detail(name)).remixes.map((row) => row.name)

  const cleanup = async () => {
    await db.execute(sql`DELETE FROM libraries WHERE id IN (${LIBRARY}, ${OTHER})`)
    await db.execute(sql`DELETE FROM "user" WHERE id = ${USER}`)
    if (base) await rm(base, { recursive: true, force: true })
  }
  const addLibraries = async () => {
    for (const id of [LIBRARY, OTHER]) {
      await db
        .insert(schema.libraries)
        .values({ id, name: id, kind: 'managed', path: location(id).path, writeSidecar: true })
    }
  }

  beforeAll(() => {
    ;({ pool, db } = createDb())
  })
  afterAll(async () => {
    await cleanup()
    await pool.end()
  })
  beforeEach(async () => {
    await cleanup()
    base = await mkdtemp(path.join(tmpdir(), 'pb-remix-'))
    // The remixes sort before "Original", so a rebuild indexes them first.
    await put('Bracket/bracket.stl')
    await put('Original/original.stl')
    await put('Elsewhere/elsewhere.stl', OTHER)
    await addLibraries()
    await scan()
    await scan(OTHER)
  })

  it('takes the original given with an upload, whatever that model is called by then', async () => {
    const original = await model('Original')
    await db.insert(schema.user).values({ id: USER, name: USER, email: `${USER}@example.test` })
    await put('Clip/clip.stl')
    await db.insert(schema.apiUploads).values({
      userId: USER,
      libraryId: LIBRARY,
      relativePath: 'Clip/clip.stl',
      storedPath: 'Clip/clip.stl',
      state: 'processing',
      size: 1,
      expiresAt: new Date(Date.now() + 3_600_000),
      uploadMetadata: {
        tags: [],
        collections: [],
        remixOf: [
          { publicId: original.publicId, name: 'Original' },
          { url: 'https://www.example.test/thing/42/' },
        ],
      },
    })
    await updateModel(db, original.id, { name: 'Renamed' })
    await scan()

    expect(await originals('Clip')).toEqual([
      { publicId: original.publicId, name: 'Renamed', url: null },
      { publicId: null, name: 'example.test/thing/42', url: 'https://www.example.test/thing/42/' },
    ])
    expect(await remixes('Renamed')).toEqual(['Clip'])
    expect(await remixes('Bracket')).toEqual([])
  })

  it('still credits an original that has been removed from the library', async () => {
    const original = await model('Original')
    await updateModel(db, (await model('Bracket')).id, {
      remixOf: [{ publicId: original.publicId }],
    })
    await updateModel(db, original.id, { name: 'Renamed' })
    await db.delete(schema.models).where(eq(schema.models.id, original.id))

    expect(await originals('Bracket')).toEqual([{ publicId: null, name: 'Renamed', url: null }])
  })

  it('refuses a model as its own original, one that is gone, and an unsafe link', async () => {
    const bracket = await model('Bracket')
    const good = [{ publicId: (await model('Original')).publicId }]
    expect(await updateModel(db, bracket.id, { remixOf: good })).toMatchObject({ ok: true })

    for (const bad of [
      { publicId: bracket.publicId },
      { publicId: 'no-such-model' },
      { name: 'Trap', url: 'javascript:alert(1)' },
    ]) {
      const result = await updateModel(db, bracket.id, { name: 'Changed', remixOf: [bad] })
      expect(result.ok, JSON.stringify(bad)).toBe(false)
    }
    // A refused save changes nothing.
    expect((await originals('Bracket')).map((row) => row.name)).toEqual(['Original'])

    await updateModel(db, bracket.id, { remixOf: [] })
    expect(await originals('Bracket')).toEqual([])
  })

  it('is rebuilt from sidecars after the database is lost, in any order', async () => {
    await updateModel(db, (await model('Bracket')).id, {
      remixOf: [
        { publicId: (await model('Original')).publicId },
        { publicId: (await model('Elsewhere')).publicId },
        { name: 'Benchy', url: 'https://example.test/benchy' },
      ],
    })
    await db.execute(sql`DELETE FROM libraries WHERE id IN (${LIBRARY}, ${OTHER})`)
    await addLibraries()

    await scan()
    // Until the other library is scanned, its model is credited by name alone.
    expect((await originals('Bracket')).map((row) => [row.name, row.publicId !== null])).toEqual([
      ['Original', true],
      ['Elsewhere', false],
      ['Benchy', false],
    ])

    await scan(OTHER)
    expect((await originals('Bracket'))[1]!.publicId).toBe((await model('Elsewhere')).publicId)
    expect(await remixes('Original')).toEqual(['Bracket'])
  })

  it('follows both ends of a remix through a merge', async () => {
    const original = await model('Original')
    const elsewhere = await model('Elsewhere')
    await updateModel(db, (await model('Bracket')).id, {
      remixOf: [{ publicId: original.publicId }],
    })
    await updateModel(db, original.id, {
      remixOf: [{ publicId: elsewhere.publicId }, { name: 'Benchy' }],
    })

    // Original goes into Elsewhere, which it was itself a remix of.
    await mergeModels(db, async (library) => new LocalAdapter(location(library.id)), elsewhere.id, [
      original.id,
    ])

    expect((await originals('Bracket')).map((row) => row.publicId)).toEqual([elsewhere.publicId])
    expect(await originals('Elsewhere')).toEqual([{ publicId: null, name: 'Benchy', url: null }])
  })
})
