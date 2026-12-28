import { ApiError, getPrinter } from '@pb/api'
import { getPrinterSummary } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { printerView } from '@/lib/api/serialise'

export const GET = apiRoute(getPrinter, async ({ db, params }) => {
  const printer = await getPrinterSummary(db, params.id)
  if (!printer) throw new ApiError('not_found')
  return printerView(printer)
})
