import { ApiError } from '@pb/api'
import {
  listFilaments,
  listSpools,
  type Filament,
  type FilamentInput,
  type Spool,
  type SpoolInput,
} from '@pb/core'
import type { Database } from '@pb/db'
import { filamentView, spoolView } from './serialise'

/*
 * The filament service edits by replacing every field, as the form sends them
 * all. The API promises merge semantics, so a PATCH is laid over what is
 * stored first.
 */

export async function findFilament(db: Database, id: string): Promise<Filament> {
  const filament = (await listFilaments(db)).find((entry) => entry.id === id)
  if (!filament) throw new ApiError('not_found')
  return filament
}

export async function findSpool(db: Database, id: string): Promise<Spool> {
  const spool = (await listSpools(db)).find((entry) => entry.id === id)
  if (!spool) throw new ApiError('not_found')
  return spool
}

export async function filamentResponse(db: Database, id: string) {
  const [filament, spools] = await Promise.all([findFilament(db, id), listSpools(db)])
  return filamentView(filament, spools)
}

export async function spoolResponse(db: Database, id: string) {
  return spoolView(await findSpool(db, id))
}

export function filamentInput(
  current: Partial<FilamentInput>,
  patch: Partial<FilamentInput>,
): FilamentInput {
  const merged = { ...current }
  for (const [key, value] of Object.entries(patch)) {
    if (value !== undefined) (merged as Record<string, unknown>)[key] = value
  }
  return merged as FilamentInput
}

/** A spool body in the API's field names as the service's input, laid over the stored spool. */
export function spoolInput(
  current: Spool | null,
  body: {
    label?: string | null
    nominalWeight?: number
    emptyWeight?: number | null
    purchaseCost?: number | null
    location?: string | null
    notes?: string | null
    lowStockThreshold?: number
    catalogSizeUuid?: string | null
    code?: string | null
    barcode?: string | null
  },
): SpoolInput {
  const pick = <T>(value: T | undefined, fallback: T): T => (value === undefined ? fallback : value)
  return {
    label: pick(body.label, current?.label ?? null),
    nominalWeightG: pick(body.nominalWeight, current?.nominalWeightG),
    emptyWeightG: pick(body.emptyWeight, current?.emptyWeightG ?? null),
    purchaseCost: pick(body.purchaseCost, current?.purchaseCost ?? null),
    location: pick(body.location, current?.location ?? null),
    notes: pick(body.notes, current?.notes ?? null),
    lowStockG: pick(body.lowStockThreshold, current?.lowStockG),
    catalogSizeUuid: pick(body.catalogSizeUuid, current?.catalogSizeUuid ?? null),
    // The service keeps these when they are left out, and makes a code for a new spool.
    code: body.code,
    barcode: body.barcode,
  }
}

export const filamentTarget = (filament: { id: string; name: string }) => ({
  type: 'filament',
  id: filament.id,
  label: filament.name,
})

export const spoolTarget = (spool: Spool) => ({
  type: 'spool',
  id: spool.id,
  label: spool.label ?? spool.filament.name,
})
