import { listQueuePrinters, namePage } from '@pb/api'
import { listQueuePrinters as readQueuePrinters } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'

export const GET = apiRoute(listQueuePrinters, async ({ db, query }) =>
  namePage(await readQueuePrinters(db), query),
)
