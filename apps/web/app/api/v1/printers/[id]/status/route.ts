import { ApiError, getPrinterStatus } from '@pb/api'
import { probePrinter } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'

export const GET = apiRoute(getPrinterStatus, async ({ db, params }) => {
  const status = await probePrinter(db, params.id)
  if (!status) throw new ApiError('not_found')
  /*
   * The printer's own error text is not passed on: it can name the address or
   * port it was reached at, which only the admin is shown.
   */
  return { online: status.ok, state: status.state ?? null, version: status.version ?? null }
})
