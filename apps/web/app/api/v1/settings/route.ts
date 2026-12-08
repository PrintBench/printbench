import { getSettings as readSettings, updateSettings as changeSettings } from '@pb/core'
import { getSettings, updateSettings } from '@pb/api'
import { apiRoute, forgetCachedSettings } from '@/lib/api/handler'

export const GET = apiRoute(getSettings, async ({ db }) => readSettings(db))

export const PATCH = apiRoute(updateSettings, async ({ db, body, audit }) => {
  // The core validates every value before writing any, and leaves the
  // settings a demo instance fixes as they are.
  const settings = await changeSettings(db, body)
  const changed = Object.keys(body)
  if (changed.length > 0) {
    await audit('settings.updated', undefined, { changed: changed.join(', ') })
    // The rate limit applies to this very API, so it may not wait out the cache.
    forgetCachedSettings()
  }
  return settings
})
