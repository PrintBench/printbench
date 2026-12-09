// @covers SETUP-001 ACCOUNT-001 SCAN-001 BROWSE-001 BROWSE-002 MOVE-001 DELETE-001 UPLOAD-001 USER-003
// @bug 609569b b16b8da 9224bfd
import { test, expect } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { sql } from 'drizzle-orm'
import { createDb, schema } from '@pb/db'
import { createCollection, withLibraryScanLocks } from '@pb/core'
import { createThrowawayAccount } from '../lib/throwaway-account'

// An ordinary tetrahedron, small enough to keep the smoke suite fast while
// still exercising parsing, geometry analysis and generated thumbnails.
const mesh = Buffer.from(`solid smoke
facet normal 0 0 -1
outer loop
vertex 0 0 0
vertex 0 10 0
vertex 10 0 0
endloop
endfacet
facet normal 0 -1 0
outer loop
vertex 0 0 0
vertex 10 0 0
vertex 0 0 10
endloop
endfacet
facet normal 1 1 1
outer loop
vertex 10 0 0
vertex 0 10 0
vertex 0 0 10
endloop
endfacet
facet normal -1 0 0
outer loop
vertex 0 10 0
vertex 0 0 0
vertex 0 0 10
endloop
endfacet
endsolid smoke
`)

test.describe.configure({ mode: 'serial' })

test('existing authentication checks against the production web server', async () => {
  const { db, pool } = createDb()
  try {
    const existing = await db.execute<{ users: number; libraries: number }>(sql`
      SELECT (SELECT count(*)::int FROM "user") AS users,
             (SELECT count(*)::int FROM libraries) AS libraries`)
    expect(existing.rows[0], 'Use an empty test database, never an existing instance').toEqual({
      users: 0,
      libraries: 0,
    })
    execFileSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/verify-phase1.mts'], {
      env: { ...process.env, VERIFY_BASE_URL: 'http://localhost:3000' },
      stdio: 'inherit',
      timeout: 60_000,
    })
  } finally {
    await pool.end()
  }
})

test('browser scan, upload, thumbnail delivery and revoked permissions', async ({ page }) => {
  const { db, pool } = createDb()
  const run = randomUUID()
  const email = `smoke-${run}@example.test`
  const password = `throwaway-${randomUUID()}`
  const scanId = randomUUID()
  const uploadId = randomUUID()
  const root = process.env.SMOKE_ROOT!
  const scanPath = path.join(root, 'scan')
  const uploadPath = path.join(root, 'upload')

  async function indexed(libraryId: string) {
    const result = await db.execute<{
      public_id: string
      file_id: string
      thumb_state: string
    }>(sql`
      SELECT m.public_id, f.id AS file_id, f.thumb_state
      FROM models m JOIN model_files f ON f.model_id = m.id
      WHERE m.library_id = ${libraryId} LIMIT 1`)
    return result.rows[0]
  }

  try {
    await mkdir(path.join(scanPath, 'Smoke Model'), { recursive: true })
    await mkdir(uploadPath, { recursive: true })
    await writeFile(path.join(scanPath, 'Smoke Model', 'smoke.stl'), mesh)
    await createThrowawayAccount(db, { name: 'Smoke Admin', email, password })
    await db.execute(sql`UPDATE "user" SET role = 'admin' WHERE email = ${email}`)
    await db.execute(sql`
      INSERT INTO libraries (id, name, kind, backend, path, allow_writes, write_sidecar)
      VALUES (${scanId}, 'Smoke Scan Library', 'in_place', 'local', ${scanPath}, false, false),
             (${uploadId}, 'Smoke Upload Library', 'managed', 'local', ${uploadPath}, true, false)`)

    await page.goto('/login')
    await page.locator('input[name="email"]').fill(email)
    await page.locator('input[name="password"]').fill(password)
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await expect(page).toHaveURL('http://localhost:3000/')

    await page.goto('/admin/libraries')
    const scanCard = page
      .locator('div')
      .filter({ has: page.getByRole('heading', { name: 'Smoke Scan Library', exact: true }) })
      .filter({ has: page.getByRole('button', { name: 'Deep scan', exact: true }) })
      .last()
    await scanCard.getByRole('button', { name: 'Deep scan', exact: true }).click()
    await expect
      .poll(
        async () => {
          const result = await db.execute<{ status: string }>(
            sql`SELECT status FROM scan_runs WHERE library_id = ${scanId} ORDER BY created_at DESC LIMIT 1`,
          )
          return result.rows[0]?.status
        },
        { timeout: 60_000, message: 'Web action must reach the running worker' },
      )
      .toBe('succeeded')
    await expect
      .poll(async () => (await indexed(scanId))?.thumb_state, { timeout: 60_000 })
      .toBe('ok')
    const scanned = (await indexed(scanId))!
    await page.goto(`/models/${scanned.public_id}`)
    await expect(page.getByRole('heading', { name: 'Smoke Model', exact: true })).toBeVisible()
    const thumbnail = await page.request.get(`/api/files/${scanned.file_id}/thumb`)
    expect(thumbnail.status()).toBe(200)
    expect(thumbnail.headers()['content-type']).toBe('image/webp')
    expect((await thumbnail.body()).length).toBeGreaterThan(100)
    expect((await fetch(`http://localhost:3000/api/files/${scanned.file_id}/thumb`)).status).toBe(
      403,
    )

    await page.goto('/upload')
    await page.getByLabel('Save to library').selectOption(uploadId)
    await page.locator('input[type="file"]').first().setInputFiles({
      name: 'uploaded-smoke.stl',
      mimeType: 'application/octet-stream',
      buffer: mesh,
    })
    await page.getByRole('button', { name: 'Upload 1', exact: true }).click()
    await expect
      .poll(async () => (await indexed(uploadId))?.thumb_state, {
        timeout: 60_000,
        message: 'Browser upload must be indexed and rendered by the worker',
      })
      .toBe('ok')
    expect(await readFile(path.join(uploadPath, 'uploaded-smoke.stl'))).toEqual(mesh)
    const uploaded = (await indexed(uploadId))!
    await page.goto(`/models/${uploaded.public_id}`)
    await expect(page.getByRole('heading', { level: 1 })).toContainText(/uploaded.smoke/i)

    // Keep the admin page open, revoke the role, then click its existing
    // control. This exercises server enforcement, not just hiding a button.
    await page.goto('/admin/libraries')
    await db.execute(sql`UPDATE "user" SET role = 'viewer' WHERE email = ${email}`)
    await page.getByRole('button', { name: 'Deep scan', exact: true }).first().click()
    await expect(page.getByText('Not permitted.', { exact: true })).toBeVisible()
    const runs = await db.execute<{ n: number }>(
      sql`SELECT count(*)::int AS n FROM scan_runs WHERE library_id IN (${scanId}, ${uploadId})`,
    )
    expect(runs.rows[0]?.n).toBe(2)
    await page.goto('/upload')
    await expect(page.getByText("don't have access", { exact: false })).toBeVisible()
    await page.goto(`/models/${scanned.public_id}`)
    await expect(page.getByRole('heading', { name: 'Smoke Model', exact: true })).toBeVisible()
  } finally {
    try {
      await db.execute(sql`DELETE FROM libraries WHERE id IN (${scanId}, ${uploadId})`)
      await db.execute(sql`DELETE FROM "user" WHERE email = ${email}`)
    } finally {
      await pool.end()
    }
  }
})

test('organise selected models together and keep their files when removing them', async ({
  page,
}) => {
  const { db, pool } = createDb()
  const run = randomUUID()
  const email = `bulk-${run}@example.test`
  const password = `throwaway-${randomUUID()}`
  const source = randomUUID()
  const target = randomUUID()
  const sourcePath = path.join(process.env.SMOKE_ROOT!, source)
  const targetPath = path.join(process.env.SMOKE_ROOT!, target)
  const names = ['Bulk Dragon', 'Bulk Tower', 'Keep Castle']
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const check = (name: string) =>
    page.getByRole('checkbox', { name: `Select ${name}`, exact: true })

  try {
    await createThrowawayAccount(db, { name: 'Bulk organiser', email, password })
    await db.execute(sql`UPDATE "user" SET role = 'member' WHERE email = ${email}`)
    await mkdir(targetPath, { recursive: true })
    await db.insert(schema.libraries).values([
      { id: source, name: 'Bulk source', kind: 'managed', backend: 'local', path: sourcePath },
      { id: target, name: 'Bulk destination', kind: 'managed', backend: 'local', path: targetPath },
    ])
    for (const name of names) {
      await mkdir(path.join(sourcePath, name), { recursive: true })
      await writeFile(path.join(sourcePath, name, 'mesh.stl'), mesh)
      const [model] = await db
        .insert(schema.models)
        .values({
          libraryId: source,
          path: name,
          name,
          slug: name.toLowerCase().replace(' ', '-'),
          publicId: randomUUID(),
        })
        .returning({ id: schema.models.id })
      await db.insert(schema.modelFiles).values({
        modelId: model!.id,
        filename: 'mesh.stl',
        extension: 'stl',
        category: 'model',
        size: mesh.length,
      })
    }
    const collection = await createCollection(db, { name: `Bulk collection ${run}` })

    await page.goto('/login')
    await page.locator('input[name="email"]').fill(email)
    await page.locator('input[name="password"]').fill(password)
    await button('Sign in').click()
    await expect(page).toHaveURL('http://localhost:3000/')

    await page.goto('/models')
    await check('Bulk Dragon').check()
    await button('Love').click()
    await expect(page.getByText('Saved 1 model to Liked.')).toBeVisible()
    await check('Bulk Tower').check()
    await button('Love').click()
    await expect(page.getByText('Saved 2 models to Liked.')).toBeVisible()
    await page.goto('/lists')
    await expect(page.getByRole('heading', { name: /^Bulk (Dragon|Tower)$/ })).toHaveCount(2)
    await expect(page.getByRole('heading', { name: 'Keep Castle' })).toHaveCount(0)

    await page.goto('/models')
    await page.getByRole('checkbox', { name: 'Select all models on this page' }).check()
    await check('Keep Castle').uncheck()
    await button('Collections').click()
    await page.getByLabel('Collection', { exact: true }).selectOption(collection.id)
    await button('Add to collection').click()
    await expect(page.getByText('Added 2 models to the collection.')).toBeVisible()
    await page.goto(`/collections/${collection.slug}`)
    await expect(page.getByRole('heading', { name: /^Bulk (Dragon|Tower)$/ })).toHaveCount(2)
    await expect(page.getByRole('heading', { name: 'Keep Castle' })).toHaveCount(0)

    await page.goto('/models')
    await check('Bulk Dragon').check()
    await check('Bulk Tower').check()
    await button('Move').click()
    await page.getByLabel('Destination library').selectOption(target)
    // A preceding move has started a scan. The next selection must still enter the queue.
    await withLibraryScanLocks(db, [target], async () => {
      const [scan] = await db
        .insert(schema.scanRuns)
        .values({
          libraryId: target,
          mode: 'fast',
          status: 'running',
        })
        .returning({ id: schema.scanRuns.id })
      try {
        await button('Move 2 models').click()
        await expect(page.getByText('Move queued for 2 models.', { exact: false })).toBeVisible()
        // Both jobs should have yielded their slot while the scan still owns the destination.
        await expect
          .poll(async () => {
            const delayed = await db.execute(sql`
            SELECT 1 FROM pgboss.job WHERE name = 'model.move' AND state = 'created'
              AND data->>'destinationLibraryId' = ${target} AND start_after > now()`)
            return delayed.rows.length
          })
          .toBe(2)
        await expect(
          page.getByText('Waiting to move “Bulk Dragon” until the libraries are free'),
        ).toBeVisible()
      } finally {
        await db.execute(sql`UPDATE scan_runs SET status = 'succeeded' WHERE id = ${scan!.id}`)
      }
    })
    await expect
      .poll(
        async () => {
          const result = await db.execute<{ name: string }>(sql`
        SELECT m.name FROM models m JOIN collection_models cm ON cm.model_id = m.id
        WHERE cm.collection_id = ${collection.id} AND m.library_id = ${target}
        ORDER BY m.name`)
          return result.rows.map((model) => model.name)
        },
        { timeout: 60000 },
      )
      .toEqual(['Bulk Dragon', 'Bulk Tower'])

    await page.reload()
    await check('Bulk Dragon').check()
    await check('Bulk Tower').check()
    await button('Collections').click()
    await page.getByLabel('Collection', { exact: true }).selectOption(collection.id)
    await button('Remove from it').click()
    await expect(page.getByText('Removed 2 models from the collection.')).toBeVisible()
    const members = await db.execute(
      sql`SELECT model_id FROM collection_models WHERE collection_id = ${collection.id}`,
    )
    expect(members.rows).toHaveLength(0)

    await button('Collections').click()
    await page.getByLabel('Collection', { exact: true }).selectOption(collection.id)
    await db.execute(sql`DELETE FROM collections WHERE id = ${collection.id}`)
    await button('Add to collection').click()
    await expect(page.getByText('That collection no longer exists.', { exact: true })).toBeVisible()
    await expect(check('Bulk Tower')).toBeChecked()

    await button('Remove').click()
    await button('Cancel').click()
    await expect(check('Bulk Dragon')).toBeChecked()
    await button('Remove').click()
    await button('Remove 2 models').click()
    await expect(check('Bulk Dragon')).toHaveCount(0)
    await expect(check('Bulk Tower')).toHaveCount(0)
    await expect(check('Keep Castle')).toBeVisible()
    for (const name of ['Bulk Dragon', 'Bulk Tower']) {
      expect(await readFile(path.join(targetPath, name, 'mesh.stl'))).toEqual(mesh)
    }

    // Age one queued move while the destination lock is held to exercise the retry deadline.
    await withLibraryScanLocks(db, [target], async () => {
      await check('Keep Castle').check()
      await button('Move').click()
      await page.getByLabel('Destination library').selectOption(target)
      await button('Move 1 model').click()
      await expect
        .poll(async () => {
          const updated = await db.execute(sql`UPDATE pgboss.job SET
          data = jsonb_set(data, '{waitingSince}', to_jsonb(0)), start_after = now()
          WHERE name = 'model.move' AND state = 'created' AND data ? 'waitingSince'
            AND data->>'destinationLibraryId' = ${target} AND data->>'modelName' = 'Keep Castle'
          RETURNING id`)
          return updated.rows.length
        })
        .toBe(1)
      await expect(
        page.getByText(/Could not move “Keep Castle”. The libraries stayed busy for two hours/),
      ).toBeVisible()
    })

    // An unindexed destination passes bulk admission. The member sees the worker's refusal.
    await mkdir(path.join(targetPath, 'Keep Castle'), { recursive: true })
    await check('Keep Castle').check()
    await button('Move').click()
    await page.getByLabel('Destination library').selectOption(target)
    await button('Move 1 model').click()
    await expect(
      page.getByText(/Could not move “Keep Castle”. There are already files at Keep Castle/),
    ).toBeVisible()
    expect(await readFile(path.join(sourcePath, 'Keep Castle', 'mesh.stl'))).toEqual(mesh)

    await check('Keep Castle').check()
    await button('Remove').click()
    await db.execute(sql`UPDATE "user" SET role = 'viewer' WHERE email = ${email}`)
    await button('Remove 1 model').click()
    await expect(page.getByText('Not permitted.', { exact: true })).toBeVisible()
    await page.reload()
    await check('Keep Castle').check()
    await expect(button('Love')).toBeEnabled()
    await expect(button('Move')).toHaveCount(0)
    await expect(button('Collections')).toHaveCount(0)
    await expect(button('Remove')).toHaveCount(0)
  } finally {
    try {
      await db.execute(sql`DELETE FROM libraries WHERE id IN (${source}, ${target})`)
      await db.execute(sql`DELETE FROM collections WHERE name = ${`Bulk collection ${run}`}`)
      await db.execute(sql`DELETE FROM "user" WHERE email = ${email}`)
    } finally {
      await pool.end()
    }
  }
})
