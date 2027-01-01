'use server'
import { requireUser } from '@pb/auth'
import {
  archiveFilament,
  archiveSpool,
  assertCan,
  attachSpoolLabel,
  blankSpoolCodes,
  createSpool,
  editFilament,
  editSpool,
  lookupFilamentCode,
  measureSpool,
  pickerSearch,
  refreshFilamentFromCatalog,
  remainingFromMeasurement,
  spoolLabelCodes,
  type CatalogPick,
  type FilamentInput,
  type FilamentLookup,
  type SpoolInput,
} from '@pb/core'
import { getDb } from '@pb/db'
import { revalidatePath } from 'next/cache'

type Result = { ok: true; id?: string } | { ok: false; error: string }
async function manage(action: (actorId: string) => Promise<string | void>): Promise<Result> {
  try {
    const user = await requireUser()
    assertCan(user, 'filament:manage')
    const id = await action(user.id)
    revalidatePath('/filaments', 'layout')
    revalidatePath('/models', 'layout')
    revalidatePath('/prints')
    revalidatePath('/')
    return { ok: true, ...(id ? { id } : {}) }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Could not save the filament.',
    }
  }
}
export async function addSpool(input: SpoolInput): Promise<Result> {
  return manage((actor) => createSpool(getDb(), input, actor))
}
export async function saveSpool(id: string, input: SpoolInput): Promise<Result> {
  return manage(() => editSpool(getDb(), id, input))
}
export async function saveFilament(id: string, input: FilamentInput): Promise<Result> {
  return manage(() => editFilament(getDb(), id, input))
}
export async function refreshFromCatalog(filamentId: string): Promise<Result> {
  return manage(() => refreshFilamentFromCatalog(getDb(), filamentId))
}
/** The spool form's "find in catalogue" box. Reads Postgres only; never leaves the server. */
export async function findInCatalog(query: string): Promise<CatalogPick[]> {
  const user = await requireUser()
  assertCan(user, 'filament:view')
  return pickerSearch(getDb(), String(query ?? ''))
}
type Codes<T> = { ok: true; codes: T } | { ok: false; error: string }
async function codes<T>(make: () => Promise<T>): Promise<Codes<T>> {
  try {
    assertCan(await requireUser(), 'filament:manage')
    return { ok: true, codes: await make() }
  } catch (error) {
    return {
      ok: false,
      error: error instanceof Error ? error.message : 'Could not make the labels.',
    }
  }
}
/** Each spool's code, giving one to any spool from before labels existed. */
export async function codesForSpools(ids: string[]): Promise<Codes<Record<string, string>>> {
  return codes(() => spoolLabelCodes(getDb(), ids.map(String)))
}
export async function codesForBlanks(count: number): Promise<Codes<string[]>> {
  return codes(() => blankSpoolCodes(getDb(), count))
}
export async function attachLabel(id: string, code: string): Promise<Result> {
  return manage(async () => {
    await attachSpoolLabel(getDb(), id, code)
    return id
  })
}
/** What the spool form's barcode field holds: a product, a label, or nothing known yet. */
export async function lookupCode(value: string): Promise<FilamentLookup> {
  const user = await requireUser()
  assertCan(user, 'filament:view')
  return lookupFilamentCode(getDb(), String(value ?? '').slice(0, 500))
}
export async function setSpoolArchived(id: string, archived: boolean): Promise<Result> {
  return manage(() => archiveSpool(getDb(), id, archived))
}
export async function setFilamentArchived(id: string, archived: boolean): Promise<Result> {
  return manage(() => archiveFilament(getDb(), id, archived))
}
export async function correctSpool(
  id: string,
  input: { remainingG?: number; wholeG?: number; emptyG?: number; reason: string },
): Promise<Result> {
  return manage((actor) => {
    const remaining =
      input.wholeG !== undefined
        ? remainingFromMeasurement(input.wholeG, input.emptyG ?? NaN)
        : (input.remainingG ?? NaN)
    return measureSpool(getDb(), id, remaining, input.reason, actor)
  })
}
