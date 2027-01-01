// @covers SETUP-001 ACCOUNT-001 SCAN-001 BROWSE-001 BROWSE-002 MOVE-001 DELETE-001 UPLOAD-001 UPLOAD-005 MERGE-001 REMIX-001 USER-003 API-001 COST-001 FILAMENT-002 FILAMENT-003
// @bug db999b1 609569b b16b8da 9224bfd daf970a a24a11f #247 c348b40
import { test, expect, type Page } from '@playwright/test'
import { randomUUID } from 'node:crypto'
import { execFileSync } from 'node:child_process'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { sql } from 'drizzle-orm'
import { createDb, schema } from '@pb/db'
import { createCollection, createFilament, createSpool, withLibraryScanLocks } from '@pb/core'
import { createApiToken } from '@pb/auth/api-tokens'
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

/** Presses Sign in on a filled-in form, waiting its turn when other tests have just done so. */
async function submitSignIn(page: Page) {
  const button = page.getByRole('button', { name: 'Sign in', exact: true })
  async function attemptSignIn() {
    const response = page.waitForResponse(
      (result) =>
        result.request().method() === 'POST' &&
        new URL(result.url()).pathname === '/api/auth/sign-in/email',
    )
    await button.click()
    return response
  }

  let response = await attemptSignIn()
  // The browser tests share one local IP and can fill Better Auth's sign-in window.
  if (response.status() === 429) {
    const seconds = Number(await response.headerValue('x-retry-after'))
    expect(seconds).toBeGreaterThan(0)
    await new Promise((resolve) => setTimeout(resolve, seconds * 1000))
    response = await attemptSignIn()
  }
  expect(response.ok()).toBe(true)
}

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

/*
 * The (app) layout redirects a signed-out visitor, but Next renders each page
 * alongside it. A page that threw on a missing session still redirected, and
 * also logged an UnauthenticatedError that Diagnostics showed as a fault.
 */
test('signed-out visits to account settings redirect without logging an error', async () => {
  const { db, pool } = createDb()
  // An account must exist, or the layout sends everyone to first-run setup.
  const email = `signed-out-${randomUUID()}@example.test`
  try {
    await createThrowawayAccount(db, { name: 'Settings owner', email, password: randomUUID() })
    const since = new Date()
    const response = await fetch('http://localhost:3000/settings', { redirect: 'manual' })
    expect(response.status).toBe(307)
    expect(response.headers.get('location')).toContain('/login')

    // Console output reaches app_logs in a batch every two seconds; wait out two.
    await new Promise((resolve) => setTimeout(resolve, 5_000))
    const logged = await db.execute<{ message: string }>(sql`
      SELECT message FROM app_logs
      WHERE source = 'web' AND at >= ${since.toISOString()}::timestamptz
        AND message LIKE '%UnauthenticatedError%'`)
    expect(logged.rows).toEqual([])
  } finally {
    await db.execute(sql`DELETE FROM "user" WHERE email = ${email}`)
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
      WHERE m.library_id = ${libraryId} AND f.extension = 'stl' LIMIT 1`)
    return result.rows[0]
  }

  try {
    await mkdir(path.join(scanPath, 'Smoke Model'), { recursive: true })
    await mkdir(uploadPath, { recursive: true })
    await writeFile(path.join(scanPath, 'Smoke Model', 'smoke.stl'), mesh)
    // A square pyramid has six triangles, so a stale STL canvas is detectable.
    await writeFile(
      path.join(scanPath, 'Smoke Model', 'pyramid.obj'),
      `v 0 0 0
v 10 0 0
v 10 10 0
v 0 10 0
v 5 5 10
f 1 4 3 2
f 1 2 5
f 2 3 5
f 3 4 5
f 4 1 5
`,
    )
    await writeFile(
      path.join(scanPath, 'Smoke Model', 'cover.svg'),
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><circle cx="5" cy="5" r="4"/></svg>',
    )
    // Enough artwork to require several pages even on desktop (BROWSE-001).
    for (let i = 1; i <= 15; i++) {
      await writeFile(
        path.join(scanPath, 'Smoke Model', `detail-${i}.svg`),
        '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"/>',
      )
    }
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

    const gallery = page.getByRole('group', { name: 'Preview files' })
    const previous = gallery.getByRole('button', { name: 'Previous thumbnails' })
    const next = gallery.getByRole('button', { name: 'Next thumbnails' })
    const thumbnails = gallery.getByRole('button', { name: /^Preview / })
    await expect(previous).toBeDisabled()
    await expect(gallery.getByText(/^1–\d+ of 18$/)).toBeVisible()
    await next.click()
    await expect(thumbnails.first()).not.toBeInViewport()
    await expect(thumbnails.first()).toHaveAttribute('aria-pressed', 'true')
    await previous.click()
    await expect(thumbnails.first()).toBeInViewport({ ratio: 1 })
    await thumbnails.last().focus()
    await expect(next).toBeDisabled()
    await expect(gallery.getByText(/–18 of 18$/)).toBeVisible()

    const stl = gallery.getByRole('button', { name: 'Preview smoke.stl' })
    await expect(stl.locator('img')).toHaveJSProperty('complete', true)
    await stl.click()
    await expect(page.getByText('4 triangles', { exact: true })).toBeVisible()
    const obj = gallery.getByRole('button', { name: 'Preview pyramid.obj' })
    await obj.click()
    await expect(obj).toHaveAttribute('aria-pressed', 'true')
    await expect(page.getByText('6 triangles', { exact: true })).toBeVisible()
    await gallery.getByRole('button', { name: 'Preview cover.svg' }).click()
    await expect(page.getByRole('img', { name: 'cover.svg' })).toHaveJSProperty('naturalWidth', 10)
    await page.getByRole('button', { name: '3D model', exact: true }).click()
    await expect(page.getByText('6 triangles', { exact: true })).toBeVisible()

    const group = await createCollection(db, { name: 'Kits ' + run })
    await page.goto('/upload')
    await page.getByLabel('Save to library').selectOption(uploadId)
    await page.getByLabel('Creator', { exact: true }).fill('Designer ' + run)
    const collections = page.getByLabel('Collections', { exact: true })
    await collections.fill('kits ' + run)
    await page.getByRole('option', { name: 'Kits ' + run }).click()
    await collections.fill('New set ' + run)
    await page.getByLabel('Tags', { exact: true }).fill('print-' + run)
    await page.getByLabel('Tags', { exact: true }).press('Enter')
    const original = page.getByLabel('Remix of', { exact: true })
    await original.fill('Smoke Model')
    await page.getByRole('button', { name: /^Smoke Model/ }).click()
    // Left in the box on purpose: a pasted link counts without being confirmed.
    await original.fill('https://example.test/original')
    // Hold the first metadata ticket while removing both its row and the next
    // one. The remaining file must still reach the worker on its own.
    const file = (name: string) => ({ name, mimeType: 'application/octet-stream', buffer: mesh })
    await page
      .locator('input[type="file"]')
      .first()
      .setInputFiles([file('waiting.stl'), file('removed.stl'), file('uploaded-smoke.stl')])
    await page.route(
      '**/upload',
      async (route) => {
        await page.getByRole('button', { name: 'Remove waiting.stl' }).click()
        await page.getByRole('button', { name: 'Remove removed.stl' }).click()
        await route.continue()
      },
      { times: 1 },
    )
    await page.getByRole('button', { name: 'Upload 3', exact: true }).click()
    await expect
      .poll(async () => {
        const rows = await db.execute<{ relative_path: string; state: string }>(sql`
        SELECT relative_path, state FROM api_uploads
        WHERE library_id = ${uploadId} ORDER BY relative_path`)
        return rows.rows
      })
      .toEqual([
        { relative_path: 'uploaded-smoke.stl', state: 'processing' },
        { relative_path: 'waiting.stl', state: 'pending' },
      ])
    await expect
      .poll(async () => (await indexed(uploadId))?.thumb_state, {
        timeout: 60_000,
        message: 'Browser upload must be indexed and rendered by the worker',
      })
      .toBe('ok')
    expect(await readFile(path.join(uploadPath, 'uploaded-smoke.stl'))).toEqual(mesh)
    const uploaded = (await indexed(uploadId))!
    await expect
      .poll(async () => {
        const matches = await db.execute<{ id: string; name: string }>(sql`
        SELECT c.id,c.name FROM models m JOIN creators a ON a.id=m.creator_id
        JOIN model_tags mt ON mt.model_id=m.id JOIN tags t ON t.id=mt.tag_id
        JOIN collection_models cm ON cm.model_id=m.id JOIN collections c ON c.id=cm.collection_id
        WHERE m.public_id=${uploaded.public_id} AND a.name=${'Designer ' + run} AND t.name=${'print-' + run}
        ORDER BY c.name`)
        return matches.rows
      })
      .toEqual([
        { id: group.id, name: 'Kits ' + run },
        expect.objectContaining({ name: 'New set ' + run }),
      ])
    await page.goto(`/models/${uploaded.public_id}`)
    await expect(page.getByRole('heading', { level: 1 })).toContainText(/uploaded.smoke/i)
    await expect(page.getByRole('link', { name: 'example.test/original' })).toHaveAttribute(
      'href',
      'https://example.test/original',
    )
    await page.getByRole('link', { name: 'Smoke Model', exact: true }).click()
    await expect(page.getByRole('heading', { name: 'Smoke Model', exact: true })).toBeVisible()
    await expect(page.getByRole('link', { name: /uploaded.smoke/i })).toBeVisible()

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
      await db.execute(
        sql`DELETE FROM collections WHERE name IN (${'Kits ' + run},${'New set ' + run})`,
      )
      await db.execute(sql`DELETE FROM tags WHERE name=${'print-' + run}`)
      await db.execute(sql`DELETE FROM creators WHERE name=${'Designer ' + run}`)
      await db.execute(sql`DELETE FROM "user" WHERE email = ${email}`)
    } finally {
      await pool.end()
    }
  }
})

test('build one model from several files by adding to it and by merging', async ({ page }) => {
  const { db, pool } = createDb()
  const email = `combine-${randomUUID()}@example.test`
  const password = `throwaway-${randomUUID()}`
  const library = randomUUID()
  const root = path.join(process.env.SMOKE_ROOT!, library)
  const button = (name: string) => page.getByRole('button', { name, exact: true })
  const listings = async () =>
    (
      await db.execute<{ public_id: string; name: string; files: string[] }>(sql`
        SELECT m.public_id, m.name, array_agg(f.filename ORDER BY f.filename) AS files
        FROM models m JOIN model_files f ON f.model_id = m.id AND f.missing_at IS NULL
        WHERE m.library_id = ${library} AND m.missing_at IS NULL
        GROUP BY m.id ORDER BY m.name`)
    ).rows
  const names = async () => (await listings()).map((row) => `${row.name}: ${row.files.join(', ')}`)

  try {
    await createThrowawayAccount(db, { name: 'Combiner', email, password })
    await db.execute(sql`UPDATE "user" SET role = 'member' WHERE email = ${email}`)
    await mkdir(root, { recursive: true })
    await db
      .insert(schema.libraries)
      .values({ id: library, name: 'Cases', kind: 'managed', backend: 'local', path: root })

    await page.goto('/login')
    await page.locator('input[name="email"]').fill(email)
    await page.locator('input[name="password"]').fill(password)
    await button('Sign in').click()
    await expect(page).toHaveURL('http://localhost:3000/')

    const file = (name: string) => ({ name, mimeType: 'application/octet-stream', buffer: mesh })
    await page.goto('/upload')
    await page
      .locator('input[type="file"]')
      .first()
      .setInputFiles([file('outer.stl'), file('inner.stl'), file('tray.stl')])
    await button('Upload 3').click()
    await expect
      .poll(names, { timeout: 60_000 })
      .toEqual(['Inner: inner.stl', 'Outer: outer.stl', 'Tray: tray.stl'])

    const outer = (await listings()).find((row) => row.name === 'Outer')!
    await page.goto(`/models/${outer.public_id}`)
    await page.getByRole('link', { name: 'Add files' }).click()
    await expect(page.getByRole('heading', { name: 'Add files to Outer' })).toBeVisible()
    const input = page.locator('input[type="file"]').first()
    // A refusal from the worker has to reach the person, in its own words.
    await input.setInputFiles(file('pack.zip'))
    await button('Upload 1').click()
    await expect(
      page.getByText('Unpack the ZIP first, then add the files inside it.', { exact: true }),
    ).toBeVisible()
    await page.getByRole('button', { name: 'Remove pack.zip' }).click()
    await input.setInputFiles(file('lid.stl'))
    await button('Upload 1').click()
    await expect(page.getByText('Added 1 file to Outer.', { exact: false })).toBeVisible()
    await expect
      .poll(names, { timeout: 60_000 })
      .toEqual(['Inner: inner.stl', 'Outer: lid.stl, outer.stl', 'Tray: tray.stl'])

    // From the model's own page, by name.
    await page.getByRole('link', { name: 'Back to Outer' }).click()
    await button('Merge').click()
    await page.getByLabel('Find a model to merge').fill('inner')
    await expect(page.getByRole('checkbox', { name: 'Tray' })).toHaveCount(0)
    await page.getByRole('checkbox', { name: 'Inner' }).check()
    await button('Merge 1 model into this one').click()
    await expect
      .poll(names, { timeout: 60_000 })
      .toEqual(['Outer: inner.stl, lid.stl, outer.stl', 'Tray: tray.stl'])
    await expect(page.getByText('Merged models into “Outer”')).toBeVisible()
    await expect(page.getByTitle('inner.stl', { exact: true }).first()).toBeVisible()

    // And from the grid, by ticking them.
    await page.goto('/models')
    await page.getByRole('checkbox', { name: 'Select Outer' }).check()
    await page.getByRole('checkbox', { name: 'Select Tray' }).check()
    await button('Merge').click()
    await page.getByLabel('Main model').selectOption({ label: 'Outer' })
    await button('Merge 2 models').click()
    await expect
      .poll(names, { timeout: 60_000 })
      .toEqual(['Outer: inner.stl, lid.stl, outer.stl, tray.stl'])
    expect((await listings())[0]!.public_id).toBe(outer.public_id)
  } finally {
    try {
      await db.execute(sql`DELETE FROM libraries WHERE id = ${library}`)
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

test('everyone manages their own API tokens on the API page, and an admin anyone’s', async ({
  page,
}) => {
  const { db, pool } = createDb()
  const run = randomUUID()
  const email = `tokens-${run}@example.test`
  const otherEmail = `tokens-other-${run}@example.test`
  const password = `throwaway-${randomUUID()}`
  const me = (token: string) =>
    fetch('http://localhost:3000/api/v1/me', { headers: { authorization: `Bearer ${token}` } })
  page.on('dialog', (dialog) => void dialog.accept())

  try {
    await createThrowawayAccount(db, { name: 'Token viewer', email, password })
    const otherId = await createThrowawayAccount(db, {
      name: 'Token owner',
      email: otherEmail,
      password,
    })
    await db.execute(
      sql`UPDATE "user" SET role = 'viewer' WHERE email IN (${email}, ${otherEmail})`,
    )
    const other = await createApiToken(db, {
      userId: otherId,
      role: 'viewer',
      name: 'Someone else’s script',
      scopes: ['model:read'],
      expiresAt: new Date(Date.now() + 86_400_000),
    })

    await page.goto('/login')
    await page.locator('input[name="email"]').fill(email)
    await page.locator('input[name="password"]').fill(password)
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await page.waitForURL('http://localhost:3000/')

    // A viewer reaches the page from the sidebar and is offered only their role's scopes.
    await page.getByRole('link', { name: 'API', exact: true }).click()
    await page.getByRole('button', { name: 'New token' }).click()
    await expect(page.getByRole('checkbox', { name: /^model:read/ })).toBeVisible()
    await expect(page.getByRole('checkbox', { name: /^model:write/ })).toHaveCount(0)
    await page.getByLabel('Token name').fill('My script')
    await page.getByRole('button', { name: 'Create token' }).click()
    const token = await page.getByLabel('New token').inputValue()
    expect((await me(token)).status).toBe(200)

    await expect(page.getByRole('button', { name: 'Revoke My script' })).toBeVisible()
    await expect(page.getByText('Someone else’s script')).toHaveCount(0)
    await page.getByRole('button', { name: 'Revoke My script' }).click()
    await expect(page.getByText('Revoked My script.')).toBeVisible()
    expect((await me(token)).status).toBe(401)

    // The same page shows an admin everyone's tokens.
    await db.execute(sql`UPDATE "user" SET role = 'admin' WHERE email = ${email}`)
    await page.reload()
    await expect(page.getByText(otherEmail)).toBeVisible()

    // Demoted with that page still open, they can press both buttons, but the server refuses.
    await page.getByRole('button', { name: 'New token' }).click()
    await page.getByLabel('Token name').fill('Beyond my role')
    await page.getByRole('checkbox', { name: /^model:write/ }).check()
    await db.execute(sql`UPDATE "user" SET role = 'viewer' WHERE email = ${email}`)
    await page.getByRole('button', { name: 'Create token' }).click()
    await expect(page.getByText(/Your role cannot use the .+ scope/)).toBeVisible()
    await page.getByRole('button', { name: 'Revoke Someone else’s script' }).click()
    await expect(page.getByText(/That token was not found/)).toBeVisible()
    expect((await me(other.token)).status).toBe(200)

    await db.execute(sql`UPDATE "user" SET role = 'admin' WHERE email = ${email}`)
    await page.reload()
    await page.getByRole('button', { name: 'Revoke Someone else’s script' }).click()
    await expect(page.getByText('Revoked Someone else’s script.')).toBeVisible()
    expect((await me(other.token)).status).toBe(401)
  } finally {
    try {
      await db.execute(sql`DELETE FROM "user" WHERE email IN (${email}, ${otherEmail})`)
    } finally {
      await pool.end()
    }
  }
})

/*
 * Browsers offer no clipboard on plain HTTP, except on localhost where these tests
 * run, so take it away. The admin must still be able to get at what they came for.
 */
test('an invitation link and a webhook secret can be copied by hand over plain HTTP', async ({
  page,
}) => {
  const { db, pool } = createDb()
  const run = randomUUID()
  const email = `copy-${run}@example.test`
  const password = randomUUID()
  const selected = () =>
    page.evaluate(() => {
      const input = document.activeElement as HTMLInputElement
      return input.value.slice(input.selectionStart ?? 0, input.selectionEnd ?? 0)
    })
  try {
    await createThrowawayAccount(db, { name: 'Copy Admin', email, password })
    await db.execute(sql`UPDATE "user" SET role = 'admin' WHERE email = ${email}`)
    await page.addInitScript(() => {
      Reflect.deleteProperty(Navigator.prototype, 'clipboard')
    })
    await page.goto('/login')
    await page.locator('input[name="email"]').fill(email)
    await page.locator('input[name="password"]').fill(password)
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await page.waitForURL('http://localhost:3000/')

    await page.goto('/admin/users')
    expect(await page.evaluate(() => 'clipboard' in navigator)).toBe(false)
    await page.getByRole('button', { name: 'Invite someone' }).click()
    await page.getByRole('button', { name: 'Create link', exact: true }).click()
    // Reloaded, only the list of unused invitations can still give the link.
    await expect(page.getByText('Invitation link', { exact: true })).toBeVisible()
    await page.reload()
    await page.getByRole('button', { name: 'Copy link', exact: true }).click()
    await page.getByLabel('Link to copy').click()
    const invite = await db.execute<{ token: string }>(sql`
      SELECT i.token FROM invitations i JOIN "user" u ON u.id = i.created_by WHERE u.email = ${email}`)
    expect(await selected()).toBe(`http://localhost:3000/invite/${invite.rows[0]!.token}`)

    await page.goto('/admin/webhooks')
    await page.getByRole('button', { name: 'Add a webhook' }).click()
    await page.getByLabel('Address').fill(`https://example.com/${run}`)
    await page.getByRole('button', { name: 'Add webhook', exact: true }).click()
    const secret = page.getByLabel('Signing secret')
    await expect(secret).not.toHaveValue('')
    await page.getByRole('button', { name: 'Copy', exact: true }).click()
    await expect(page.getByText('Select the secret and copy it using your browser.')).toBeVisible()
    await secret.click()
    expect(await selected()).toBe(await secret.inputValue())
  } finally {
    try {
      await db.execute(sql`DELETE FROM webhooks WHERE url = ${`https://example.com/${run}`}`)
      await db.execute(sql`DELETE FROM invitations WHERE created_by IN
        (SELECT id FROM "user" WHERE email = ${email})`)
      await db.execute(sql`DELETE FROM "user" WHERE email = ${email}`)
    } finally {
      await pool.end()
    }
  }
})

/*
 * Pocket and the API save a filament before its first spool. The web list was
 * built from spools alone, so such a filament was missing until it had one.
 */
test('a filament saved without a spool is listed and can be given one', async ({ page }) => {
  const { db, pool } = createDb()
  const run = randomUUID()
  const email = `filament-${run}@example.test`
  const password = randomUUID()
  const name = `Spoolless ${run.slice(0, 8)}`
  try {
    await createThrowawayAccount(db, { name: 'Filament Member', email, password })
    await db.execute(sql`UPDATE "user" SET role = 'member' WHERE email = ${email}`)
    await createFilament(db, { name, material: 'PETG' })

    await page.goto('/login')
    await page.locator('input[name="email"]').fill(email)
    await page.locator('input[name="password"]').fill(password)
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await page.waitForURL('http://localhost:3000/')

    await page.goto('/filaments')
    const card = page.getByRole('article', { name })
    await expect(card.getByText('No spools yet')).toBeVisible()

    // Archived, it can still be found and brought back.
    await card.getByRole('button', { name: 'Archive' }).click()
    await expect(card).toHaveCount(0)
    await page.getByLabel('Filter stock').selectOption('archived')
    await card.getByRole('button', { name: 'Restore' }).click()
    await expect(card).toHaveCount(0)
    await page.getByLabel('Filter stock').selectOption('active')

    await card.getByRole('button', { name: 'Add spool' }).click()
    await page.getByLabel('Starting filament remaining (g)').fill('640')
    await page.getByRole('button', { name: 'Save spool' }).click()
    const spool = page.getByRole('link').filter({ hasText: name })
    await expect(spool.getByText('640 g remaining')).toBeVisible()
    await expect(card).toHaveCount(0)

    // A scale reading includes the empty spool. Save only the filament as stock.
    await page.getByRole('button', { name: 'Add spool', exact: true }).click()
    await page.getByLabel('Filament', { exact: true }).selectOption({ label: name })
    await page.getByLabel('Weight includes the spool').check()
    await page.getByLabel('Whole spool weight (g)').fill('986')
    const tare = page.getByLabel('Empty spool weight (g)')
    await expect(tare).toHaveAttribute('required', '')
    await tare.fill('987')
    await expect(page.locator('#spool-remaining:invalid')).toHaveCount(1)
    await tare.fill('193')
    await expect(page.getByText('793 g filament remaining')).toBeVisible()
    await page.getByRole('button', { name: 'Save spool' }).click()
    await expect(spool.getByText('793 g remaining')).toBeVisible()

    // A USB scanner types the barcode and presses Enter. That looks it up, and
    // a barcode nothing knows is remembered once the roll is saved.
    const barcode = `T-${run}`
    await page.getByRole('button', { name: 'Add spool', exact: true }).click()
    await page.getByLabel('Barcode').fill(barcode)
    await page.getByLabel('Barcode').press('Enter')
    await expect(page.getByText('this barcode will be remembered')).toBeVisible()
    await page.getByLabel('Filament', { exact: true }).selectOption({ label: name })
    await page.getByLabel('Nominal filament weight (g)').fill('750')
    await page.getByLabel('Starting filament remaining (g)').fill('750')
    await page.getByLabel('Storage location').fill('Shelf 4')
    await page.getByRole('button', { name: 'Save spool' }).click()
    await expect(spool.getByText('750 g remaining')).toHaveCount(1)

    await page.getByRole('button', { name: 'Add spool', exact: true }).click()
    await page.getByLabel('Barcode').fill(barcode)
    await page.getByRole('button', { name: 'Look up' }).click()
    await expect(page.getByText(`Same as your last roll of ${name}`)).toBeVisible()
    await expect(page.getByLabel('Nominal filament weight (g)')).toHaveValue('750')
    await expect(page.getByLabel('Storage location')).toHaveValue('Shelf 4')
    // Another box, which nothing knows, must not be saved as the one before it.
    await page.getByLabel('Barcode').fill(`${barcode}-2`)
    await page.getByLabel('Barcode').press('Enter')
    await expect(page.getByText('this barcode will be remembered')).toBeVisible()
    await expect(page.getByLabel('Filament', { exact: true })).toHaveValue('')
    await expect(page.getByLabel('Storage location')).toHaveValue('')
    await page.getByLabel('Barcode').fill(barcode)
    await page.getByLabel('Barcode').press('Enter')
    await expect(page.getByLabel('Storage location')).toHaveValue('Shelf 4')
    await page.getByRole('button', { name: 'Save spool' }).click()
    await expect(spool.getByText('750 g remaining')).toHaveCount(2)

    // A printed label opens its spool, and a blank one goes on a new roll. The
    // print window itself would stop the test, so note what it was given.
    await page.evaluate(() => {
      window.print = () => {
        const labels = document.querySelectorAll('.label-print [data-label]')
        document.body.dataset.printed = Array.from(labels, (l) =>
          l.getAttribute('data-label'),
        ).join()
        window.dispatchEvent(new Event('afterprint'))
      }
    })
    const printed = async () => {
      await expect(page.locator('body')).toHaveAttribute('data-printed', /./)
      return (await page.locator('body').getAttribute('data-printed'))!.split(',')
    }
    await page.getByRole('link', { name: 'Print labels' }).click()
    await page.getByLabel('Search spools').fill('640 g left')
    await page.getByRole('button', { name: 'Select all' }).click()
    await page.getByRole('button', { name: 'Print 1 label' }).click()
    const [own] = await printed()
    await page.evaluate(() => delete document.body.dataset.printed)
    await page.getByLabel('Blank labels for new rolls').check()
    await page.getByLabel('Number of labels').fill('2')
    await page.getByRole('button', { name: 'Print 2 labels' }).click()
    const [forNew, forOld] = await printed()

    // Scanned on a phone that is signed out, a label is still where you end up.
    await page.context().clearCookies()
    await page.goto(`/s/${own}`)
    await page.locator('input[name="email"]').fill(email)
    await page.locator('input[name="password"]').fill(password)
    await submitSignIn(page)
    await expect(page.getByText('640 g remaining')).toBeVisible()
    await expect(page.getByText(own!, { exact: true })).toBeVisible()

    await page.goto(`/s/${forNew}`)
    await page.getByRole('link', { name: 'Add a new roll' }).click()
    await page.getByLabel('Filament', { exact: true }).selectOption({ label: name })
    await page.getByLabel('Starting filament remaining (g)').fill('512')
    await page.getByRole('button', { name: 'Save spool' }).click()
    await expect(spool.getByText('512 g remaining')).toBeVisible()
    await page.goto(`/s/${forNew}`)
    await expect(page.getByText('512 g remaining')).toBeVisible()

    await page.goto(`/s/${forOld}`)
    const choice = page.getByRole('option').filter({ hasText: name }).filter({ hasText: '793 g' })
    await page
      .getByLabel('Or put it on a spool you have')
      .selectOption((await choice.getAttribute('value'))!)
    await page.getByRole('button', { name: 'Use this label' }).click()
    await expect(page.getByText('793 g remaining')).toBeVisible()
  } finally {
    try {
      await db.execute(sql`DELETE FROM filament_stock_changes WHERE spool_id IN
        (SELECT s.id FROM filament_spools s JOIN filaments f ON f.id = s.filament_id WHERE f.name = ${name})`)
      await db.execute(sql`DELETE FROM filament_spools WHERE filament_id IN
        (SELECT id FROM filaments WHERE name = ${name})`)
      await db.execute(sql`DELETE FROM filaments WHERE name = ${name}`)
      await db.execute(sql`DELETE FROM "user" WHERE email = ${email}`)
    } finally {
      await pool.end()
    }
  }
})

async function signIn(page: Page, email: string, password: string) {
  await page.goto('/login')
  await page.locator('input[name="email"]').fill(email)
  await page.locator('input[name="password"]').fill(password)
  await submitSignIn(page)
  await page.waitForURL('http://localhost:3000/')
}

/*
 * Most LAN installs are plain HTTP, where the browser has no crypto.randomUUID.
 * These tests run on localhost, which does, so take it away before the page loads.
 */
test('a print can be logged and edited over plain HTTP', async ({ page }) => {
  const { db, pool } = createDb()
  const run = randomUUID()
  const library = randomUUID()
  const email = `print-${run}@example.test`
  const password = randomUUID()
  try {
    await createThrowawayAccount(db, { name: 'Print Member', email, password })
    await db.execute(sql`UPDATE "user" SET role = 'member' WHERE email = ${email}`)
    await db.insert(schema.libraries).values({
      id: library,
      name: 'Print history',
      kind: 'managed',
      backend: 'local',
      path: path.join(process.env.SMOKE_ROOT!, `prints-${run}`),
    })
    await db.insert(schema.models).values({
      libraryId: library,
      path: 'Bracket',
      name: 'Bracket',
      slug: 'bracket',
      publicId: run,
    })

    await page.addInitScript(() => {
      Reflect.deleteProperty(Crypto.prototype, 'randomUUID')
    })
    await signIn(page, email, password)

    await page.goto(`/models/${run}`)
    expect(await page.evaluate(() => 'randomUUID' in crypto)).toBe(false)
    await page.getByRole('button', { name: 'Log a print', exact: true }).click()
    await page.getByLabel('Notes', { exact: true }).fill('Warped at one corner')
    await page.getByRole('button', { name: 'Log print', exact: true }).click()
    await expect(
      page.getByRole('paragraph').filter({ hasText: 'Warped at one corner' }),
    ).toBeVisible()

    await page.getByRole('button', { name: 'Edit this print', exact: true }).click()
    await page.getByLabel('Notes', { exact: true }).fill('Fixed with a brim')
    await page.getByRole('button', { name: 'Save changes', exact: true }).click()
    await expect(page.getByRole('paragraph').filter({ hasText: 'Fixed with a brim' })).toBeVisible()
  } finally {
    try {
      await db.execute(sql`DELETE FROM libraries WHERE id = ${library}`)
      await db.execute(sql`DELETE FROM "user" WHERE email = ${email}`)
    } finally {
      await pool.end()
    }
  }
})

test('a print is costed from its sliced file, a spool and the electricity price', async ({
  page,
}) => {
  const { db, pool } = createDb()
  const run = randomUUID()
  const library = randomUUID()
  const email = `cost-${run}@example.test`
  const password = randomUUID()
  const label = `Cost ${run}`
  const root = path.join(process.env.SMOKE_ROOT!, `cost-${run}`)
  const gcode = `; total filament used [g] = 85.00
; estimated printing time (normal mode) = 5h 0m 0s
`
  try {
    await createThrowawayAccount(db, { name: 'Cost Admin', email, password })
    await db.execute(sql`UPDATE "user" SET role = 'admin' WHERE email = ${email}`)
    await mkdir(path.join(root, 'Bracket'), { recursive: true })
    await writeFile(path.join(root, 'Bracket', 'bracket.gcode'), gcode)
    await db
      .insert(schema.libraries)
      .values({ id: library, name: 'Costs', kind: 'managed', backend: 'local', path: root })
    const [model] = await db
      .insert(schema.models)
      .values({ libraryId: library, path: 'Bracket', name: 'Bracket', slug: 'b', publicId: run })
      .returning({ id: schema.models.id })
    await db.insert(schema.modelFiles).values({
      modelId: model!.id,
      filename: 'bracket.gcode',
      extension: 'gcode',
      category: 'slicer',
      size: gcode.length,
    })
    await createSpool(db, {
      filament: { name: label, material: 'PLA' },
      label,
      nominalWeightG: 1000,
      purchaseCost: 20,
    })

    await signIn(page, email, password)
    await page.goto('/admin/settings')
    const price = page.getByLabel('Electricity price per kWh')
    // Typed a key at a time: a decimal has to survive being half-entered.
    await price.press('ControlOrMeta+a')
    await price.pressSequentially('0.25')
    await page.getByRole('button', { name: 'Save settings' }).click()
    await expect(page.getByText('Saved', { exact: true })).toBeVisible()

    await page.goto(`/models/${run}`)
    await page.getByRole('button', { name: 'Estimate cost' }).click()
    const estimator = page.getByRole('region', { name: 'Cost estimate' })
    await estimator.getByLabel('Sliced file').selectOption({ label: 'bracket.gcode' })
    await expect(estimator.getByLabel('Weight (g)')).toHaveValue('85')
    const spool = await estimator.getByRole('option', { name: label }).getAttribute('value')
    await estimator.getByLabel('Filament', { exact: true }).selectOption(spool!)

    // 85 g of a 20.00 kilo spool, and 120 W for five hours at 0.25 a unit.
    await expect(estimator.getByText('1.70', { exact: true })).toBeVisible()
    await expect(estimator.getByText('0.15', { exact: true })).toBeVisible()
    await expect(estimator.getByText('1.85', { exact: true })).toBeVisible()
  } finally {
    try {
      await db.execute(sql`DELETE FROM settings`)
      await db.execute(sql`DELETE FROM filament_stock_changes WHERE spool_id IN
        (SELECT id FROM filament_spools WHERE label = ${label})`)
      await db.execute(sql`DELETE FROM filament_spools WHERE label = ${label}`)
      await db.execute(sql`DELETE FROM filaments WHERE name = ${label}`)
      await db.execute(sql`DELETE FROM libraries WHERE id = ${library}`)
      await db.execute(sql`DELETE FROM "user" WHERE email = ${email}`)
    } finally {
      await pool.end()
    }
  }
})
