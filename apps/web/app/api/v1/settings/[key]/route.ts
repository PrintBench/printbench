import { getSettings, resetSetting as clearSetting } from '@pb/core'
import { resetSetting } from '@pb/api'
import { apiRoute, forgetCachedSettings } from '@/lib/api/handler'

export const DELETE = apiRoute(resetSetting, async ({ db, params, audit }) => {
  await clearSetting(db, params.key)
  await audit('settings.reset', undefined, { setting: params.key })
  forgetCachedSettings()
  return getSettings(db)
})
