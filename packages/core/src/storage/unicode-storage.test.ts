// @covers LIB-001 SCAN-002
// @contract core/local-adapter
import assert from 'node:assert/strict'
import { test } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { LocalAdapter } from '../storage/local-adapter'
import type { StorageEntry } from './types'

import { walkLibrary } from '../library/walker'

import { groupModels } from '../library/grouping'

const NFC = 'Osterb\u00e4r'
const NFD = 'Osterba\u0308r'

async function fixture(run: (root: string, adapter: LocalAdapter) => Promise<void>) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pb-unicode-storage-'))

  const adapter = new LocalAdapter({
    id: 'unicode-regression',
    kind: 'in_place',
    backend: 'local',
    allowWrites: false,
    path: root,
  })

  try {
    await run(root, adapter)
  } finally {
    await fs.rm(root, {
      recursive: true,
      force: true,
    })
  }
}

async function read(adapter: LocalAdapter, relative: string): Promise<string> {
  const chunks: Buffer[] = []

  for await (const chunk of await adapter.createReadStream(relative)) {
    chunks.push(Buffer.from(chunk))
  }

  return Buffer.concat(chunks).toString('utf8')
}

test('local adapter preserves mixed Unicode paths', async () => {
  await fixture(async (root, adapter) => {
    await fs.mkdir(path.join(root, NFC))
    await fs.writeFile(path.join(root, NFC, `${NFD}.stl`), 'original mesh')

    // Filesystems may change the spelling during creation. The adapter
    // must preserve the spelling actually returned by enumeration.
    const directory = (await fs.readdir(root))[0]!
    const filename = (await fs.readdir(path.join(root, directory)))[0]!
    const relative = `${directory}/${filename}`

    assert.equal(relative.normalize('NFC'), `${NFC}/${NFC}.stl`)

    const directories = await adapter.list('')
    assert.equal(directories.length, 1)
    assert.equal(directories[0]?.path, directory)

    const entries = await adapter.list(directory)
    assert.equal(entries.length, 1)
    assert.equal(entries[0]?.path, relative)

    const entry = await adapter.stat(relative)
    assert.ok(entry)
    assert.equal(entry.path, relative)
    assert.equal(await read(adapter, relative), 'original mesh')
  })
})

test('local adapter preserves decomposed directory names', async () => {
  await fixture(async (root, adapter) => {
    await fs.mkdir(path.join(root, NFD))
    await fs.writeFile(path.join(root, NFD, 'model.stl'), 'mesh data')

    const physical = (await fs.readdir(root))[0]!
    assert.equal(physical.normalize('NFC'), NFC)

    const entries = await adapter.list('')
    assert.equal(entries.length, 1)
    assert.equal(entries[0]?.path, physical)

    assert.equal(await read(adapter, `${physical}/model.stl`), 'mesh data')
  })
})

test('distinct Unicode filenames retain distinct content', async () => {
  await fixture(async (root, adapter) => {
    await fs.mkdir(path.join(root, 'Models'))

    const first = `Models/${NFC}.stl`
    const second = `Models/${NFD}.stl`

    await fs.writeFile(path.join(root, first), 'first mesh', { flag: 'wx' })

    let supportsDistinctNames = true

    try {
      await fs.writeFile(path.join(root, second), 'second mesh', { flag: 'wx' })
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error
      supportsDistinctNames = false
    }

    const physical = (await fs.readdir(path.join(root, 'Models'))).map(
      (filename) => `Models/${filename}`,
    )

    const entries = await adapter.list('Models')

    assert.deepEqual(new Set(entries.map((entry) => entry.path)), new Set(physical))

    if (supportsDistinctNames) {
      // Normalization-sensitive volumes must retain both names and contents.
      assert.equal(entries.length, 2)
      assert.deepEqual(new Set(physical), new Set([first, second]))

      assert.equal(await read(adapter, first), 'first mesh')
      assert.equal(await read(adapter, second), 'second mesh')
    } else {
      // Normalization-insensitive volumes can represent only one spelling
      // at a time. Test both requested spellings independently.
      assert.equal(entries.length, 1)

      const existing = entries[0]!.path
      assert.equal(existing.normalize('NFC'), first)
      assert.equal(await read(adapter, existing), 'first mesh')

      await fs.rm(path.join(root, existing))
      await fs.writeFile(path.join(root, second), 'second mesh', { flag: 'wx' })

      const remaining = await adapter.list('Models')
      const actual = await fs.readdir(path.join(root, 'Models'))

      assert.equal(remaining.length, 1)
      assert.equal(remaining[0]?.path, `Models/${actual[0]}`)
      assert.equal(remaining[0]!.path.normalize('NFC'), first)
      assert.equal(await read(adapter, remaining[0]!.path), 'second mesh')
    }
  })
})

test('walker and grouping preserve physical identity', async () => {
  await fixture(async (_root, adapter) => {
    const directory = `${NFC}/${NFD}`
    const first = `${directory}/${NFC}.stl`
    const second = `${directory}/${NFD}.stl`

    // The storage contract can represent distinct canonical equivalents,
    // even when the host filesystem cannot.
    const dir = (value: string): StorageEntry => ({
      path: value,
      isDirectory: true,
      size: 0,
      mtimeMs: 1,
    })

    const file = (value: string, size: number): StorageEntry => ({
      path: value,
      isDirectory: false,
      size,
      mtimeMs: 1,
    })

    const listings = new Map<string, StorageEntry[]>([
      ['', [dir(NFC)]],
      [NFC, [dir(directory)]],
      [directory, [file(first, 10), file(second, 11)]],
    ])

    class UnicodeListingAdapter extends LocalAdapter {
      override async list(relativeDir: string): Promise<StorageEntry[]> {
        return listings.get(relativeDir) ?? []
      }

      override async stat(relativePath: string): Promise<StorageEntry | null> {
        return listings.has(relativePath) ? dir(relativePath) : null
      }
    }

    const walk = await walkLibrary(new UnicodeListingAdapter(adapter.library), { mode: 'deep' })

    assert.deepEqual(walk.stats.errors, [])
    assert.equal(walk.stats.filesSeen, 2)

    const grouped = groupModels(walk.tree)
    const files = grouped.models.flatMap((model) => model.files.map((file) => file.path))

    assert.equal(files.length, 2)
    assert.deepEqual(new Set(files), new Set([first, second]))
  })
})

test('Unicode directories remain contained inside the root', async () => {
  await fixture(async (_root, adapter) => {
    for (const candidate of [
      '../outside.stl',
      `${NFD}/../../outside.stl`,
      '/etc/passwd',
      'C:\\Windows\\file.stl',
    ]) {
      await assert.rejects(adapter.createReadStream(candidate), { name: 'PathEscapeError' })
    }
  })
})

test('external symlinks remain blocked', async () => {
  await fixture(async (root, adapter) => {
    const outside = await fs.mkdtemp(path.join(os.tmpdir(), 'pb-outside-'))

    try {
      const target = path.join(outside, 'outside.stl')

      await fs.writeFile(target, 'outside content')

      await fs.symlink(target, path.join(root, `${NFD}.stl`))

      await assert.rejects(adapter.createReadStream(`${NFD}.stl`), { name: 'PathEscapeError' })
    } finally {
      await fs.rm(outside, {
        recursive: true,
        force: true,
      })
    }
  })
})

test('Unicode paths do not bypass read-only protection', async () => {
  await fixture(async (root, adapter) => {
    const relative = `${NFD}.stl`

    await fs.writeFile(path.join(root, relative), 'original')

    await assert.rejects(adapter.write(relative, 'replacement'), { name: 'ReadOnlyLibraryError' })

    await assert.rejects(adapter.remove(relative), { name: 'ReadOnlyLibraryError' })

    assert.equal(await read(adapter, relative), 'original')
  })
})
