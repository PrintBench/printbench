import { listMaintenance, namePage } from '@pb/api'
import { listPrinterMaintenance } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { maintenanceView } from '@/lib/api/serialise'

export const GET = apiRoute(listMaintenance, async ({ db, query, user }) => {
  const page = namePage(await listPrinterMaintenance(db), query)
  return { ...page, data: page.data.map((printer) => maintenanceView(printer, user!)) }
})
