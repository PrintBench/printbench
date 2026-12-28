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
import path from 'node:path'
import { parseArgs } from 'node:util'
import type { Page } from '@playwright/test'
import { startSampleInstance } from './instance'
import { allowChanges, seedCameras, seedShopify } from './seed'
import {
  cameraShots,
  combineShots,
  EMPTY_SHOTS,
  SETUP_SHOTS,
  SHOPIFY_SHOTS,
  shots,
  type Shot,
} from './shots'

const { values } = parseArgs({ options: { out: { type: 'string', default: 'docs-screenshots' } } })
const out = path.resolve(values.out)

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

const failed: string[] = []
async function capture(page: Page, list: Shot[]) {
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

const instance = await startSampleInstance({
  beforeSignIn: (page) => capture(page, SETUP_SHOTS),
  beforeLibrary: (page) => capture(page, EMPTY_SHOTS),
})
try {
  await capture(instance.page, shots(instance.models))

  // The camera screens last, so no other screen shows camera pictures: see seedCameras.
  await seedCameras(instance.db)
  await capture(instance.page, cameraShots(instance.models))

  await seedShopify(instance.db)
  await capture(instance.page, SHOPIFY_SHOTS)

  await allowChanges(instance.db)
  await capture(instance.page, combineShots(instance.models))
  if (failed.length > 0) throw new Error(`Could not capture: ${failed.join(', ')}`)
} finally {
  await instance.close()
}
