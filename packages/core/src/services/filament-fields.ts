export interface FilamentInput {
  name: string
  material: string
  brand?: string | null
  colorName?: string | null
  colorHex?: string | null
  diameterMm?: number
  nozzleTempC?: number | null
  bedTempC?: number | null
  notes?: string | null
  /** The catalogue colour this was filled in from; provenance only. */
  catalogVariantUuid?: string | null
}
export interface SpoolInput {
  filamentId?: string
  filament?: FilamentInput
  label?: string | null
  nominalWeightG?: number
  remainingG?: number
  emptyWeightG?: number | null
  purchaseCost?: number | null
  location?: string | null
  notes?: string | null
  lowStockG?: number
  /** The catalogue spool size this roll matches; provenance only. */
  catalogSizeUuid?: string | null
  /** The code on its printed label. Left out, a new spool is given one and an edit keeps it. */
  code?: string | null
  /** The manufacturer's barcode. Left out of an edit, it is kept. */
  barcode?: string | null
}

/** One filament there is some of, however many spools it is spread over. */
export interface FilamentOnHand {
  name: string
  brand: string | null
  material: string
  colorName: string | null
  colorHex: string | null
  spools: number
  remainingG: number
}

const includes = (text: string, part: string) => text.toLowerCase().includes(part.toLowerCase())

/**
 * A filament as a request's material: "eSUN PLA+", not just the "PLA" it is
 * filed under. Product names often repeat the brand or the material already, so
 * each is added only when it is missing.
 */
export function materialLabel(
  filament: Pick<FilamentOnHand, 'name' | 'brand' | 'material' | 'colorName' | 'colorHex'>,
): string {
  const { name, brand, material, colorName, colorHex } = filament
  return [
    brand && !includes(name, brand) && brand,
    name,
    !includes(name, material) && material,
    // A request keeps the colour itself; the name matters only when there is none.
    !colorHex && colorName && !includes(name, colorName) && colorName,
  ]
    .filter(Boolean)
    .join(' ')
}

/** Every word has to appear somewhere, so "black esun" finds what "esun pla+ black" does. */
export function matchFilaments<T extends Omit<FilamentOnHand, 'spools' | 'remainingG'>>(
  filaments: T[],
  query: string,
): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  return filaments.filter((filament) => {
    const text = [filament.brand, filament.name, filament.material, filament.colorName]
      .filter(Boolean)
      .join(' ')
      .toLowerCase()
    return words.every((word) => text.includes(word))
  })
}

/** A catalogue colour as the spool form's picker sees it. */
export interface CatalogPick {
  variantUuid: string
  filamentUuid: string
  brandName: string
  brandLogoPath: string | null
  filamentName: string
  material: string
  variantName: string
  colorHex: string | null
  minPrintTempC: number | null
  maxPrintTempC: number | null
  minBedTempC: number | null
  maxBedTempC: number | null
  discontinued: boolean
  /** Gone from the bundled catalogue; still shown for filament created from it. */
  removed: boolean
  sizes: CatalogPickSize[]
}
export interface CatalogPickSize {
  uuid: string
  filamentWeightG: number | null
  diameterMm: number | null
  emptySpoolWeightG: number | null
  spoolRefill: boolean
  discontinued: boolean
}

/**
 * The recommended temperature for a catalogue range: its midpoint, rounded to
 * 5 °C, because that is how people actually set a nozzle. One bound alone is
 * used as is.
 */
export function recommendedTemp(min: number | null, max: number | null): number | null {
  const value = min != null && max != null ? (min + max) / 2 : (min ?? max)
  if (value == null) return null
  const rounded = Math.round(value / 5) * 5
  return Math.min(500, Math.max(0, rounded))
}

/**
 * Filament (and, with a size, spool) fields filled in from a catalogue entry.
 * A starting point the user can edit: catalogue values are copied, not live.
 */
export function prefillFromCatalog(
  pick: CatalogPick,
  sizeUuid?: string | null,
): { filament: FilamentInput; spool: Partial<SpoolInput> } {
  const size = pick.sizes.find((s) => s.uuid === sizeUuid) ?? null
  const diameter = size?.diameterMm ?? pick.sizes.find((s) => s.diameterMm)?.diameterMm ?? 1.75
  // The brand prefix is dropped when the product name already starts with it
  // ("Prusament PLA" by Prusament), so the display name is not doubled.
  const name = pick.filamentName.toLowerCase().startsWith(pick.brandName.toLowerCase())
    ? `${pick.filamentName} ${pick.variantName}`
    : `${pick.brandName} ${pick.filamentName} ${pick.variantName}`
  return {
    filament: {
      name,
      material: pick.material,
      brand: pick.brandName,
      colorName: pick.variantName,
      colorHex: pick.colorHex,
      diameterMm: diameter,
      nozzleTempC: recommendedTemp(pick.minPrintTempC, pick.maxPrintTempC),
      bedTempC: recommendedTemp(pick.minBedTempC, pick.maxBedTempC),
      catalogVariantUuid: pick.variantUuid,
    },
    spool: size
      ? {
          nominalWeightG: size.filamentWeightG ?? undefined,
          emptyWeightG: size.emptySpoolWeightG,
          catalogSizeUuid: size.uuid,
        }
      : {},
  }
}

export interface FilamentUsageInput {
  spoolId: string
  grams: number
}
export class FilamentValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'FilamentValidationError'
  }
}

/**
 * Spool codes are read off a sticker and typed, so I, L, O and U are left out:
 * the first three look like digits. `spoolCode` in filament-service makes them.
 */
export const SPOOL_CODE_ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ'
export const SPOOL_CODE_LENGTH = 7

/**
 * The last character of a code, worked out from the others (Luhn, in base 32).
 * Without it a mistyped code would pass for a label nobody has used yet.
 */
export function spoolCodeCheck(body: string): string {
  const base = SPOOL_CODE_ALPHABET.length
  let sum = 0
  for (const [i, char] of [...body].reverse().entries()) {
    const value = SPOOL_CODE_ALPHABET.indexOf(char) * (i % 2 === 0 ? 2 : 1)
    sum += Math.floor(value / base) + (value % base)
  }
  return SPOOL_CODE_ALPHABET[(base - (sum % base)) % base]!
}

/** A spool code as typed or scanned, in its stored form; null when it is not one. */
export function normaliseSpoolCode(value: string): string | null {
  const code = value.toUpperCase().replace(/[\s-]/g, '').replace(/O/g, '0').replace(/[IL]/g, '1')
  if (code.length !== SPOOL_CODE_LENGTH) return null
  if ([...code].some((char) => !SPOOL_CODE_ALPHABET.includes(char))) return null
  return spoolCodeCheck(code.slice(0, -1)) === code.at(-1) ? code : null
}

/**
 * A label's QR code is a link, so that any phone camera can open it. Only the
 * code in it is used: the address may have changed since the label was printed.
 */
export function scannedSpoolCode(value: string): string | null {
  const link = /^https?:\/\/[^?#]*\/s\/([^/?#]+)\/?(?:[?#].*)?$/i.exec(value.trim())
  return normaliseSpoolCode(link ? link[1]! : value)
}

/** EAN-8, UPC-A, EAN-13 and GTIN-14 all end in the same kind of check digit. */
function isRetailBarcode(digits: string): boolean {
  if (!/^(\d{8}|\d{12,14})$/.test(digits)) return false
  const sum = [...digits].reverse().reduce((n, d, i) => n + Number(d) * (i % 2 ? 3 : 1), 0)
  return sum % 10 === 0
}

/**
 * A manufacturer's barcode in the form it is stored and compared in; null when
 * it is not something to remember, such as a link from a QR code.
 *
 * The same UPC is reported with a leading zero by some scanners (iPhones
 * included) and without by others, so the padding is removed.
 */
export function normaliseBarcode(value: string): string | null {
  const text = value.trim()
  const digits = text.replace(/[\s-]/g, '')
  if (isRetailBarcode(digits))
    return digits.length > 12 ? digits.replace(/^0{1,2}(?=\d{12}$)|^0(?=\d{13}$)/, '') : digits
  return /^[\x21-\x7e]{4,64}$/.test(text) && !text.includes('://') ? text : null
}

/** The ways the catalogue may have written a barcode, which keeps whatever its source had. */
export function barcodeSpellings(barcode: string): string[] {
  if (!/^\d{12,13}$/.test(barcode)) return [barcode]
  return [12, 13, 14].filter((n) => n >= barcode.length).map((n) => barcode.padStart(n, '0'))
}

export function weight(value: number, label = 'Weight', positive = false): number {
  if (!Number.isFinite(value) || value < 0 || (positive && value === 0) || value > 99999999) {
    throw new FilamentValidationError(
      `${label} must be a ${positive ? 'positive' : 'non-negative'} number below 100,000,000.`,
    )
  }
  const rounded = Math.round(value * 100) / 100
  if (positive && rounded === 0)
    throw new FilamentValidationError(`${label} must be at least 0.01.`)
  return rounded
}
export function remainingFromMeasurement(wholeG: number, emptyG: number): number {
  return weight(
    weight(wholeG, 'Whole spool weight') - weight(emptyG, 'Empty spool weight'),
    'Remaining filament',
  )
}
export function combineUsage(rows: FilamentUsageInput[]): FilamentUsageInput[] {
  if (!Array.isArray(rows) || rows.length > 100)
    throw new FilamentValidationError('Use at most 100 spool rows.')
  const combined = new Map<string, number>()
  for (const row of rows) {
    if (
      !row ||
      !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(row.spoolId)
    )
      throw new FilamentValidationError('Choose a valid spool.')
    combined.set(
      row.spoolId,
      weight(
        (combined.get(row.spoolId) ?? 0) + weight(row.grams, 'Filament used'),
        'Filament used',
      ),
    )
  }
  return [...combined].map(([spoolId, grams]) => ({ spoolId, grams }))
}
