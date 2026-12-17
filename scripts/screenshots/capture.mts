/// <reference lib="dom" />
/**
 * Takes the documentation screenshots from a freshly seeded instance.
 *
 *   npm run build -w @pb/web
 *   DATABASE_URL=<empty, migrated database> npm run screenshots
 *
 * Images are written under the same paths the docs site uses in
 * `docs/public/images`. The screens are listed in shots.ts.
 */
import { spawn, execFileSync, type ChildProcess } from 'node:child_process'
import { randomUUID } from 'node:crypto'
import { cp, mkdir, rm } from 'node:fs/promises'
import path from 'node:path'
import { parseArgs } from 'node:util'
import { chromium, type Page } from '@playwright/test'
import { sql } from 'drizzle-orm'
import { createDb, schema } from '@pb/db'
import { updateSettings } from '@pb/core'
import { addFixtures } from './fixtures'
import { daysAgo, NOW, seed, seedPeople } from './seed'
import { EMPTY_SHOTS, SETUP_SHOTS, shots, type Shot } from './shots'

const { values } = parseArgs({ options: { out: { type: 'string', default: 'docs-screenshots' } } })
const out = path.resolve(values.out)

if (!process.env.DATABASE_URL?.trim()) {
  throw new Error('Set DATABASE_URL to an empty, migrated database.')
}
// Refuses an existing instance, before anything is started or written.
execFileSync(process.execPath, ['node_modules/tsx/dist/cli.mjs', 'scripts/smoke/preflight.mts'], {
  stdio: 'inherit',
})

// A fixed path, because the Libraries page prints it.
const root = '/tmp/printbench-screenshots'
const origin = 'http://localhost:3000'
const env = {
  ...process.env,
  TZ: 'UTC',
  DATA_DIR: path.join(root, 'data'),
  // The folder picker starts here, so it opens on the sample library's folders.
  LIBRARY_ROOTS: path.join(root, 'library'),
  MANAGED_LIBRARY_ROOT: path.join(root, 'uploads'),
  BETTER_AUTH_SECRET: 'screenshot-only-secret-at-least-32-characters',
  BETTER_AUTH_URL: origin,
  APP_URL: origin,
  WORKER_URL: 'http://localhost:3001',
  WORKER_PORT: '3001',
  FILE_DELIVERY: 'node',
  NEXT_TELEMETRY_DISABLED: '1',
  // Dates rendered on the server follow the process's locale, not the browser's.
  LANG: 'en_GB.UTF-8',
  LC_ALL: 'en_GB.UTF-8',
}
Object.assign(process.env, env)

const servers: ChildProcess[] = []
function start(args: string[], cwd = '.') {
  // Each in its own process group, so stopping it also stops what it spawned.
  servers.push(spawn(args[0]!, args.slice(1), { cwd, env, stdio: 'inherit', detached: true }))
}

async function take(page: Page, shot: Shot) {
  await page.setViewportSize({ width: 1280, height: shot.height ?? 800 })
  await page.goto(shot.url)
  await page.waitForLoadState('networkidle')
  await shot.act?.(page)
  await page.waitForLoadState('networkidle')
  await page.evaluate(async () => {
    await document.fonts.ready
    const visible = Array.from(document.images).filter(
      (image) => image.getBoundingClientRect().top < window.innerHeight,
    )
    await Promise.all(visible.map((image) => image.decode().catch(() => {})))
  })
  // Park the pointer, or whatever was clicked last is drawn hovered.
  await page.mouse.move(1279, 0)
  const options = {
    path: path.join(out, shot.file),
    animations: 'disabled',
    caret: 'hide',
    // "Scan finished" notices from setting the instance up are not part of any screen.
    style: '[aria-label="Background activity"] { display: none }',
  } as const
  if (shot.element) await shot.element(page).screenshot(options)
  else await page.screenshot(options)
}

async function stop(server: ChildProcess) {
  if (server.exitCode !== null || server.signalCode !== null) return
  const exited = new Promise((resolve) => server.once('exit', resolve))
  try {
    process.kill(-server.pid!, 'SIGTERM')
  } catch {
    return
  }
  await exited
}

async function healthy(url: string) {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (
      await fetch(url).then(
        (response) => response.ok,
        () => false,
      )
    )
      return
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw new Error(`Nothing answered at ${url}`)
}

async function until(what: string, check: () => Promise<boolean>) {
  for (let attempt = 0; attempt < 240; attempt++) {
    if (await check()) return
    await new Promise((resolve) => setTimeout(resolve, 500))
  }
  throw new Error(`Timed out waiting for ${what}`)
}

const { db, pool } = createDb()
const browser = await chromium.launch()
try {
  // Something already listening would be photographed instead of this build.
  for (const url of [origin, env.WORKER_URL]) {
    if (
      await fetch(url).then(
        () => true,
        () => false,
      )
    )
      throw new Error(`${url} is already in use`)
  }

  await rm(root, { recursive: true, force: true })
  const library = path.join(root, 'library')
  await cp('demo-library', library, { recursive: true })
  await mkdir(env.MANAGED_LIBRARY_ROOT, { recursive: true })
  await addFixtures(library)

  start(['node', 'node_modules/next/dist/bin/next', 'start', 'apps/web', '--port', '3000'])
  start(['npm', 'run', 'start', '-w', '@pb/worker'])
  await healthy(`${origin}/api/health`)
  await healthy(`${env.WORKER_URL}/health`)

  const password = `throwaway-${randomUUID()}`
  // The update check asks GitHub, so its answer changes with every release.
  await updateSettings(db, { updateChecks: false })
  // Off by default, and the sharing guide shows it in use.
  await updateSettings(db, { publicSharing: true })

  const context = await browser.newContext({
    baseURL: origin,
    viewport: { width: 1280, height: 800 },
    locale: 'en-GB',
    timezoneId: 'UTC',
    colorScheme: 'light',
    reducedMotion: 'reduce',
  })
  const page = await context.newPage()
  page.setDefaultTimeout(20_000)
  await page.clock.setFixedTime(NOW)

  const failed: string[] = []
  async function capture(list: Shot[]) {
    for (const shot of list) {
      // One broken screen should not hide the state of all the others.
      try {
        await take(page, shot)
        console.log(`captured ${shot.file}`)
      } catch (error) {
        failed.push(shot.file)
        console.error(`FAILED ${shot.file}: ${String(error).split('\n').slice(0, 4).join(' ')}`)
      }
    }
  }

  await capture(SETUP_SHOTS)

  const { adminId, email } = await seedPeople(db, password)
  await page.goto('/login')
  await page.locator('input[name="email"]').fill(email)
  await page.locator('input[name="password"]').fill(password)
  await page.getByRole('button', { name: 'Sign in', exact: true }).click()
  await page.waitForURL(`${origin}/`)

  await capture(EMPTY_SHOTS)

  await db
    .insert(schema.libraries)
    .values({ name: 'Print Library', path: library, writeSidecar: false, createdAt: NOW })
  await page.goto('/admin/libraries')
  await page.getByRole('button', { name: 'Deep scan', exact: true }).click()
  // Digests come after the scan, and Library health finds duplicates with them.
  await until('the scan, thumbnails and digests', async () => {
    const result = await db.execute<{ done: boolean }>(sql`
      SELECT EXISTS (SELECT 1 FROM scan_runs WHERE status = 'succeeded')
        AND NOT EXISTS (SELECT 1 FROM model_files
                        WHERE previewable AND 'pending' IN (thumb_state, analysis_state))
        AND NOT EXISTS (SELECT 1 FROM pgboss.job
                        WHERE name = 'file.digest' AND state IN ('created', 'retry', 'active'))
        AS done`)
    return result.rows[0]!.done
  })
  // Somewhere to upload to, which the Upload page needs.
  await db.insert(schema.libraries).values({
    name: 'Uploads',
    kind: 'managed',
    path: env.MANAGED_LIBRARY_ROOT,
    allowWrites: true,
    createdAt: daysAgo(1),
  })
  const models = await seed(db, adminId)

  await page.goto('/admin/health')
  await page.getByRole('button', { name: 'Check again' }).click()
  await page.waitForTimeout(5_000)
  // Which copy of a duplicated file gets reported depends on random ids. Always
  // report the one in the package.
  await db.execute(sql`
    UPDATE problems SET model_id = copy.model_id, model_file_id = copy.id
    FROM model_files reported, model_files copy, models m
    WHERE problems.kind = 'duplicate_digest' AND reported.id = problems.model_file_id
      AND copy.digest = reported.digest AND m.id = copy.model_id AND m.path LIKE 'Cosmic Duo/%'`)
  // Problems found together share a timestamp, which leaves their order to chance.
  await db.execute(sql`
    UPDATE problems SET created_at = ${NOW.toISOString()}::timestamptz - make_interval(mins => ranked.position::int)
    FROM (SELECT p.id, row_number() OVER (ORDER BY m.path, p.kind) AS position
          FROM problems p LEFT JOIN models m ON m.id = p.model_id) AS ranked
    WHERE problems.id = ranked.id`)

  await capture(shots(models))
  if (failed.length > 0) throw new Error(`Could not capture: ${failed.join(', ')}`)
} finally {
  await browser.close()
  await pool.end()
  // Wait for them: the next capture needs the ports, and the worker is still using the files.
  await Promise.all(servers.map(stop))
  await rm(root, { recursive: true, force: true })
}
