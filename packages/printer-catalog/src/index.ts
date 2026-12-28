/**
 * The printers PrintBench knows by make and model.
 *
 * Bundled rather than fetched, because a self-hosted instance may have no
 * internet access. It is a few hundred short rows, so unlike the filament
 * catalogue it is imported directly instead of going through Postgres. See
 * docs/printer-catalog.md.
 */

import data from './printers.json' with { type: 'json' }
import { catalogKey, type CatalogPrinter } from './normalise'

export type { CatalogPrinter, PrinterTechnology } from './normalise'

/** Sorted by manufacturer, then model. */
export const PRINTER_CATALOG = data.printers as CatalogPrinter[]

/** Where the bundled rows came from. */
export const PRINTER_CATALOG_SOURCE = data.source

const byKey = new Map(PRINTER_CATALOG.map((entry) => [catalogKey(entry), entry]))

/**
 * The catalogue's entry for a make and model, however they are punctuated.
 *
 * Bambu Cloud says "A1 mini" where the catalogue says "A1 Mini". Null for a
 * printer the catalogue does not list, which people may still own.
 */
export function findCatalogPrinter(
  manufacturer: string | null | undefined,
  model: string | null | undefined,
): CatalogPrinter | null {
  if (!manufacturer || !model) return null
  return byKey.get(catalogKey({ manufacturer, model })) ?? null
}
