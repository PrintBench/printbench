import { cache } from 'react'
import { listPrinterMaintenance } from '@pb/core'
import { getDb } from '@pb/db'

/** Read once a request: the navigation, the Dashboard and the page itself all want it. */
export const readMaintenance = cache(() => listPrinterMaintenance(getDb()))

/** Tasks due now, across every printer. */
export async function countMaintenanceDue(): Promise<number> {
  return (await readMaintenance()).reduce((total, printer) => total + printer.due, 0)
}
