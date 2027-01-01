import { catalogByBarcode, type CatalogDb } from './filament-catalog-service'
import {
  barcodeSpellings,
  normaliseBarcode,
  scannedSpoolCode,
  type CatalogPick,
} from './filament-fields'
import { listFilaments, listSpools, type FilamentDb, type Spool } from './filament-service'

export interface FilamentMatch {
  pick: CatalogPick
  sizeUuid: string
  /** A filament you already have in this colour, so adding a roll does not make a second one. */
  filamentId: string | null
}

export type FilamentLookup =
  /** A printed label: one roll. */
  | { kind: 'spool'; code: string; spool: Spool }
  /** A label that is not on a roll yet. */
  | { kind: 'unused_label'; code: string }
  /**
   * A manufacturer's barcode. `spool` is the last roll added with it, whose
   * details suit the next one. `matches` are the catalogue's, given as well
   * because a brand can use one barcode for several colours.
   */
  | { kind: 'product'; barcode: string; spool: Spool | null; matches: FilamentMatch[] }
  /** Nothing knows it. With a barcode, it will be found once a spool has been saved with it. */
  | { kind: 'unknown'; barcode: string | null }

/** What a scanned or typed code is: a label, a barcode on a box, or neither. */
export async function lookupFilamentCode(
  db: FilamentDb & CatalogDb,
  input: string,
): Promise<FilamentLookup> {
  const code = scannedSpoolCode(input)
  const barcode = normaliseBarcode(input)
  const spools = await listSpools(db)

  const labelled = code && spools.find((spool) => spool.code === code)
  if (labelled) return { kind: 'spool', code, spool: labelled }

  if (barcode) {
    // Oldest first, so the last is the newest. One of a filament still in use
    // comes before a newer one of a filament that was archived.
    const rolls = spools.filter((spool) => spool.barcode === barcode)
    const spool = rolls.findLast((roll) => !roll.filament.archived) ?? rolls.at(-1) ?? null
    const found = await catalogByBarcode(db, barcodeSpellings(barcode))
    if (spool || found.length) {
      const owned = found.length ? (await listFilaments(db)).filter((f) => !f.archived) : []
      return {
        kind: 'product',
        barcode,
        spool,
        matches: found.map(({ pick, sizeUuid }) => ({
          pick,
          sizeUuid,
          filamentId: owned.find((f) => f.catalogVariantUuid === pick.variantUuid)?.id ?? null,
        })),
      }
    }
  }
  return code ? { kind: 'unused_label', code } : { kind: 'unknown', barcode }
}
