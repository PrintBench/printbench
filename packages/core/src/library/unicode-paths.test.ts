// @covers SCAN-002
// @contract core/grouping
import assert from 'node:assert/strict'
import { test } from 'vitest'
import fs from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'

import { normalizePath, basename, dirname, joinPath, isSafeRelativePath } from '../library/paths'

import { groupModels } from '../library/grouping'

const NFC = 'Osterb\u00e4r'
const NFD = 'Osterba\u0308r'

test('NFC and NFD are distinct physical names', () => {
  assert.notEqual(NFC, NFD)
  assert.equal(NFC.normalize('NFC'), NFD.normalize('NFC'))
})

test('preserve decomposed Unicode filename', () => {
  const filename = `${NFD}.stl`

  assert.equal(normalizePath(filename), filename)
})

test('preserve mixed Unicode directory and filename', () => {
  const relative = `${NFC}/${NFD}.stl`

  assert.equal(normalizePath(relative), relative)
})

test('basename preserves exact filename', () => {
  const filename = `${NFD}.stl`

  assert.equal(basename(`${NFC}/${filename}`), filename)
})

test('dirname preserves exact directory name', () => {
  assert.equal(dirname(`${NFD}/model.stl`), NFD)
})

test('joinPath preserves mixed normalization', () => {
  assert.equal(joinPath(NFC, `${NFD}.stl`), `${NFC}/${NFD}.stl`)
})

test('normalization does not merge distinct filenames', () => {
  assert.notEqual(normalizePath(`${NFC}.stl`), normalizePath(`${NFD}.stl`))
})

test('physical path remains readable after normalization', async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'pb-unicode-'))

  try {
    const directory = path.join(root, NFC)
    const filename = `${NFD}.stl`
    const relative = `${NFC}/${filename}`

    await fs.mkdir(directory)

    await fs.writeFile(path.join(directory, filename), 'synthetic model')

    const physical = await fs.readFile(path.join(root, normalizePath(relative)), 'utf8')

    assert.equal(physical, 'synthetic model')
  } finally {
    await fs.rm(root, {
      recursive: true,
      force: true,
    })
  }
})

test('grouping preserves physical filenames', () => {
  const root = {
    path: '',
    files: [],
    dirs: [
      {
        path: NFC,
        files: [
          {
            name: `${NFD}.stl`,
            size: 84,
            mtimeMs: 1,
          },
        ],
        dirs: [],
      },
    ],
  }

  const result = groupModels(root)

  assert.equal(result.models.length, 1)

  const model = result.models[0]
  assert.ok(model)

  const file = model.files[0]
  assert.ok(file)

  assert.equal(file.path, `${NFC}/${NFD}.stl`)
})

test('grouping does not collapse distinct Unicode files', () => {
  const root = {
    path: '',
    files: [
      {
        name: `${NFC}.stl`,
        size: 84,
        mtimeMs: 1,
      },
      {
        name: `${NFD}.stl`,
        size: 134,
        mtimeMs: 2,
      },
    ],
    dirs: [],
  }

  const result = groupModels(root)

  assert.equal(result.models.length, 2)

  assert.equal(new Set(result.models.map((model) => model.path)).size, 2)
})

test('safe relative Unicode paths remain allowed', () => {
  assert.equal(isSafeRelativePath(`${NFC}/${NFD}.stl`), true)
})

test('path traversal remains rejected', () => {
  for (const value of [
    '../outside.stl',
    'models/../../outside.stl',
    '/etc/passwd',
    'C:\\Windows\\file.stl',
    '\\\\server\\share\\file.stl',
    'models\\..\\outside.stl',
    'models/./file.stl',
    'model\0.stl',
  ]) {
    assert.equal(
      isSafeRelativePath(value),
      false,
      `Unexpectedly accepted: ${JSON.stringify(value)}`,
    )
  }
})
