import { MAX_PAGE_SIZE, getSystemInfo } from '@pb/api'
import { getSettings } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'

export const GET = apiRoute(getSystemInfo, async ({ db }) => {
  const settings = await getSettings(db)
  return {
    product: 'PrintBench' as const,
    version: process.env.PB_VERSION ?? 'unknown',
    apiVersion: '1' as const,
    siteName: settings.siteName,
    limits: { maxPageSize: MAX_PAGE_SIZE, requestsPerMinute: settings.apiRequestsPerMinute },
  }
})
