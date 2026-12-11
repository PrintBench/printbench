// @covers LIB-001 SCAN-002
// @contract core/local-adapter
import assert from 'node:assert/strict'
import { test } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { LocalAdapter } from '../storage/local-adapter'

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
    const relative = `${NFC}/${NFD}.stl`

    await fs.mkdir(path.join(root, NFC))
    await fs.writeFile(path.join(root, relative), 'original mesh')

    const entries = await adapter.list(NFC)

    assert.equal(entries.length, 1)
    const listed = entries[0]
    assert.ok(listed)
    assert.equal(listed.path, relative)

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

    const entries = await adapter.list('')

    assert.equal(entries.length, 1)
    const listed = entries[0]
    assert.ok(listed)
    assert.equal(listed.path, NFD)

    assert.equal(await read(adapter, `${NFD}/model.stl`), 'mesh data')
  })
})

test('distinct Unicode filenames retain distinct content', async () => {
  await fixture(async (root, adapter) => {
    await fs.mkdir(path.join(root, 'Models'))

    const first = `Models/${NFC}.stl`
    const second = `Models/${NFD}.stl`

    await fs.writeFile(path.join(root, first), 'first mesh', { flag: 'wx' })

    await fs.writeFile(path.join(root, second), 'second mesh', { flag: 'wx' })

    const entries = await adapter.list('Models')

    assert.equal(entries.length, 2)

    assert.deepEqual(new Set(entries.map((entry) => entry.path)), new Set([first, second]))

    assert.equal(await read(adapter, first), 'first mesh')

    assert.equal(await read(adapter, second), 'second mesh')
  })
})

test('walker and grouping preserve physical identity', async () => {
  await fixture(async (root, adapter) => {
    const directory = `${NFC}/${NFD}`

    await fs.mkdir(path.join(root, directory), { recursive: true })

    const first = `${directory}/${NFC}.stl`
    const second = `${directory}/${NFD}.stl`

    await fs.writeFile(path.join(root, first), 'first mesh', { flag: 'wx' })

    await fs.writeFile(path.join(root, second), 'second mesh', { flag: 'wx' })

    const walk = await walkLibrary(adapter, {
      mode: 'deep',
    })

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
