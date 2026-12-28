/**
 * The parts of a printer the add and edit form needs in the browser. Kept apart
 * from printer-service, which would bring the database with it.
 */

export {
  PRINTER_CATALOG,
  PRINTER_CATALOG_SOURCE,
  findCatalogPrinter,
  type CatalogPrinter,
  type PrinterTechnology,
} from '@pb/printer-catalog'

/**
 * What PrintBench can do with a printer: send it files over the network, follow
 * it through Bambu Cloud, or only refer to it by name.
 */
export type PrinterKind = 'network' | 'bambu' | 'reference'

export const BAMBU_MANUFACTURER = 'Bambu Lab'
export const MAX_PRINTER_NAME = 120
/** As many of one model as can be added in a single step. */
export const MAX_PRINTERS_AT_ONCE = 50

/** Names are compared this way everywhere, so "Workshop MK4 " is "workshop mk4". */
export function printerNameKey(name: string): string {
  return name.trim().toLowerCase()
}

const order = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })

/** By name, with "P1S 2" before "P1S 10". */
export function byPrinterName(a: { name: string }, b: { name: string }): number {
  return order.compare(a.name, b.name)
}

/**
 * Names for several printers of one model: "P1S 1", "P1S 2" and so on, passing
 * over any already in use. One printer keeps the plain name.
 */
export function numberedNames(base: string, count: number, taken: Iterable<string>): string[] {
  const used = new Set(Array.from(taken, printerNameKey))
  const name = base.trim()
  if (count === 1) return [name]
  const names: string[] = []
  for (let number = 1; names.length < count; number++) {
    const candidate = `${name} ${number}`
    if (!used.has(printerNameKey(candidate))) names.push(candidate)
  }
  return names
}

/** The name itself, or the first of "Name 2", "Name 3" and so on that nobody has. */
export function freeName(name: string, taken: Iterable<string>): string {
  const used = new Set(Array.from(taken, printerNameKey))
  let candidate = name.trim()
  for (let number = 2; used.has(printerNameKey(candidate)); number++) {
    candidate = `${name.trim()} ${number}`
  }
  return candidate
}
