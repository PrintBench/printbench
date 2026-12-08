import { getQueueStats } from '@pb/api'
import { queueStats } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'

export const GET = apiRoute(getQueueStats, async ({ db }) => queueStats(db))
