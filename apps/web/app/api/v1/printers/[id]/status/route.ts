import { ApiError, getPrinterStatus } from '@pb/api'
import { probePrinter } from '@pb/core'
import { readBambuPrinterReport } from '@pb/core/bambu-monitor'
import { apiRoute } from '@/lib/api/handler'

export const GET = apiRoute(getPrinterStatus, async ({ db, params }) => {
  const status = await probePrinter(db, params.id)
  if (!status) throw new ApiError('not_found')
  if (status === 'no-connection') {
    const report = await readBambuPrinterReport(db, params.id)
    if (report) {
      return {
        online: report.availability === 'online',
        state: report.snapshot?.state ?? null,
        version: null,
        temperatures: report.temperatures,
      }
    }
    throw new ApiError('conflict', 'PrintBench has no connection to this printer.')
  }
  /*
   * The printer's own error text is not passed on: it can name the address or
   * port it was reached at, which only the admin is shown.
   */
  return {
    online: status.ok,
    state: status.state ?? null,
    version: status.version ?? null,
    temperatures: null,
  }
})
