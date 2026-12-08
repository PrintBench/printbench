import { listPrinters, namePage } from '@pb/api'
import { listPrinterSummaries } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { printerView } from '@/lib/api/serialise'

export const GET = apiRoute(listPrinters, async ({ db, query }) =>
  namePage((await listPrinterSummaries(db)).map(printerView), query),
)
