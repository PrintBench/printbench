/**
 * The shape a print arrives in from outside: the log-a-print form today, the
 * public API next. Dates are ISO strings because neither a browser form nor a
 * JSON body can carry a Date.
 *
 * Normalised here, once, so every caller turns the same input into the same
 * PrintEntry.
 */

import { eq } from 'drizzle-orm'
import { schema, type Database } from '@pb/db'
import type { FilamentUsageInput } from './filament-fields'
import type { BedAdhesion, NozzleType } from './print-fields'
import type { PrintEntry, PrintStatus } from './print-service'

export interface PrintInput {
  recordingKey?: string
  filamentUsage?: FilamentUsageInput[]
  filamentCostManual?: boolean
  modelFileId?: string | null
  printerName?: string | null
  material?: string | null
  colorHex?: string | null
  layerHeightMm?: number | null
  nozzleMm?: number | null
  nozzleType?: NozzleType | null
  filamentBrand?: string | null
  colorName?: string | null
  filamentCost?: number | null
  infillPercent?: number | null
  wallCount?: number | null
  supports?: boolean | null
  adhesion?: BedAdhesion | null
  nozzleTempC?: number | null
  bedTempC?: number | null
  slicerName?: string | null
  slicerVersion?: string | null
  slicerProfile?: string | null
  status?: PrintStatus
  startedAt?: string | null
  finishedAt?: string | null
  durationMin?: number | null
  filamentUsedG?: number | null
  rating?: number | null
  notes?: string | null
}

/** Absent fields become null and the status defaults to success. */
export function printEntryFromInput(input: PrintInput): Omit<PrintEntry, 'modelId'> {
  return {
    recordingKey: input.recordingKey,
    filamentUsage: input.filamentUsage,
    filamentCostManual: input.filamentCostManual,
    modelFileId: input.modelFileId || null,
    printerName: input.printerName ?? null,
    material: input.material ?? null,
    colorHex: input.colorHex ?? null,
    layerHeightMm: input.layerHeightMm ?? null,
    nozzleMm: input.nozzleMm ?? null,
    nozzleType: input.nozzleType ?? null,
    filamentBrand: input.filamentBrand ?? null,
    colorName: input.colorName ?? null,
    filamentCost: input.filamentCost ?? null,
    infillPercent: input.infillPercent ?? null,
    wallCount: input.wallCount ?? null,
    supports: input.supports ?? null,
    adhesion: input.adhesion ?? null,
    nozzleTempC: input.nozzleTempC ?? null,
    bedTempC: input.bedTempC ?? null,
    slicerName: input.slicerName ?? null,
    slicerVersion: input.slicerVersion ?? null,
    slicerProfile: input.slicerProfile ?? null,
    status: input.status ?? 'success',
    startedAt: input.startedAt ? new Date(input.startedAt) : null,
    finishedAt: input.finishedAt ? new Date(input.finishedAt) : null,
    durationMin: input.durationMin ?? null,
    filamentUsedG: input.filamentUsedG ?? null,
    rating: input.rating ?? null,
    notes: input.notes ?? null,
  }
}

/** A print's current status, used to tell an edit from a completion. */
export async function printStatusOf(db: Database, printId: string): Promise<string | undefined> {
  const rows = await db
    .select({ status: schema.printRuns.status })
    .from(schema.printRuns)
    .where(eq(schema.printRuns.id, printId))
    .limit(1)
  return rows[0]?.status
}
