import type { BambuDashboardPrinter } from '@pb/core/bambu-monitor'

const PRINT_DURATION_MINUTES = 180

export function demoPrinterStatus(now = Date.now()): BambuDashboardPrinter {
  // Use the clock so revisiting the Dashboard doesn't restart the print. Give zero its own minute.
  const elapsedMinutes = Math.floor(now / 60_000) % (PRINT_DURATION_MINUTES + 1)

  return {
    id: 'demo-printer',
    name: 'Workshop printer',
    model: 'Bambu Lab A1 mini',
    availability: 'online',
    snapshot: {
      state: 'printing',
      // The request the demo's queue has on this printer: apps/worker/src/demo/seed.ts.
      jobName: 'Gridfinity Bin 4x2',
      progress: Math.floor((elapsedMinutes / PRINT_DURATION_MINUTES) * 100),
      minutesRemaining: PRINT_DURATION_MINUTES - elapsedMinutes,
    },
    // Close to the targets, as a printer mid-print reads.
    temperatures: {
      nozzle: 219 + (Math.floor(now / 10_000) % 3),
      nozzleTarget: 220,
      bed: 65,
      bedTarget: 65,
    },
    reportAt: null,
  }
}
