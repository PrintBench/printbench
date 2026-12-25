/**
 * Turns the Open 3D Printer Database into the list the printer form offers.
 *
 * The source is assembled from two other projects and names the same thing more
 * than one way: "Creality K1" is sometimes the manufacturer, a K1C has an empty
 * model, and twelve different Halots are all called "HALOT". Its `full_name` is
 * the reliable field, so manufacturer and model are worked out from that.
 */

export type PrinterTechnology = 'FDM' | 'SLA' | 'SLS'

export interface CatalogPrinter {
  manufacturer: string
  model: string
  technology: PrinterTechnology
  /** Width, depth and height, when the source has them. */
  buildVolumeMm?: [number, number, number]
}

/** The parts of a source record that are read. */
export interface SourcePrinter {
  manufacturer?: unknown
  model?: unknown
  full_name?: unknown
  technology?: unknown
  specs?: { build_volume_mm?: { x?: unknown; y?: unknown; z?: unknown } | null } | null
  /** Checked field by field in `normaliseMaintenance`. */
  maintenance?: unknown
}

export type FilamentClass = 'standard' | 'abrasive' | 'volatile' | 'high_temperature'
export type MaintenanceUnit =
  'day' | 'week' | 'month' | 'print_hour' | 'print' | 'spool' | 'filament_cut'

/** Every part given has to hold for the interval to apply. */
export interface MaintenanceCondition {
  filament?: FilamentClass
  /** At least `min` and less than `below`, on average. */
  dailyPrintHours?: { min?: number; below?: number }
  usage?: 'production'
}

export interface MaintenanceInterval {
  every: number
  /** The far end, where the maker gives a range. */
  everyMax?: number
  unit: MaintenanceUnit
  condition?: MaintenanceCondition
}

export interface MaintenanceTask {
  /** Stable between refreshes: what people have done is recorded against it. */
  id: string
  name: string
  /** The first of these to run out makes the task due. */
  intervals: MaintenanceInterval[]
  /** Reasons to do it whatever the intervals say. */
  triggers: string[]
  /** Optional hardware it is about. */
  requires: string[]
  power?: 'off' | 'on' | 'both'
  tools: string[]
  supplies: string[]
  instructions: string[]
  warnings: string[]
  guideUrl?: string
}

export interface MaintenanceSchedule {
  manufacturer: string
  model: string
  publisher: string
  sourceUrl: string
  checkedOn: string
  notes: string[]
  tasks: MaintenanceTask[]
}

/**
 * Manufacturers the source spells more than one way, or confuses with a product
 * line or with the project a record was taken from. Keys are lower case.
 */
const MANUFACTURERS: Record<string, string> = {
  'creality k1': 'Creality',
  'elegoo neptune': 'Elegoo',
  epax: 'EPAX',
  flashforge: 'Flashforge',
  qidi: 'QIDI',
  uniformation: 'UniFormation',
  uvtools: 'Prusa',
  'voron design': 'Voron',
}

/** What `full_name` starts with where that is not the manufacturer as recorded. */
const NAME_PREFIXES: Record<string, string[]> = {
  'annex engineering': ['Annex'],
  'creality k1': ['Creality'],
  'elegoo neptune': ['Elegoo'],
  uvtools: ['UVtools Prusa'],
  'voron design': ['Voron'],
}

/** Resin printers the source files under FDM. */
const RESIN = new Set(
  [
    'Elegoo Jupiter SE',
    'Peopoly Phenom L',
    'Phrozen Sonic Mega 8K',
    'Phrozen Sonic XL 4K 2022',
    'UniFormation GKtwo',
  ].map(squash),
)

export class PrinterCatalogError extends Error {}

/** Letters, digits and "+" only: "Shadow6.0 Pro" and "Shadow 6.0 Pro" are one printer, MK3S+ is not MK3S. */
function squash(value: string): string {
  return value.toLowerCase().replace(/[^\p{L}\p{N}+]/gu, '')
}

export function catalogKey(printer: { manufacturer: string; model: string }): string {
  return `${squash(printer.manufacturer)}/${squash(printer.model)}`
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim().replace(/\s+/g, ' ') : ''
}

function modelFrom(fullName: string, manufacturer: string, fallback: string): string {
  const prefixes = [...(NAME_PREFIXES[manufacturer.toLowerCase()] ?? []), manufacturer]
  for (const prefix of prefixes) {
    if (fullName.toLowerCase().startsWith(`${prefix.toLowerCase()} `)) {
      return fullName.slice(prefix.length + 1).trim()
    }
  }
  return fallback
}

function volumeOf(source: SourcePrinter): CatalogPrinter['buildVolumeMm'] {
  const volume = source.specs?.build_volume_mm
  const sides = [volume?.x, volume?.y, volume?.z]
  return sides.every((side) => typeof side === 'number' && side > 0)
    ? (sides as [number, number, number])
    : undefined
}

/** Throws on a record it cannot name, so a refresh stops rather than dropping printers quietly. */
function nameOf(record: SourcePrinter): { manufacturer: string; model: string } {
  const recorded = text(record.manufacturer)
  const manufacturer = MANUFACTURERS[recorded.toLowerCase()] ?? recorded
  const model = modelFrom(text(record.full_name), recorded, text(record.model))
  if (!manufacturer || !model) {
    throw new PrinterCatalogError(`Unusable record: ${JSON.stringify(record)}`)
  }
  return { manufacturer, model }
}

const order = new Intl.Collator('en', { numeric: true, sensitivity: 'base' })
const byMakeAndModel = (
  a: { manufacturer: string; model: string },
  b: { manufacturer: string; model: string },
) => order.compare(a.manufacturer, b.manufacturer) || order.compare(a.model, b.model)

export function normalisePrinters(records: SourcePrinter[]): CatalogPrinter[] {
  const found = new Map<string, CatalogPrinter>()

  for (const record of records) {
    const { manufacturer, model } = nameOf(record)
    const technology: unknown = RESIN.has(squash(`${manufacturer} ${model}`))
      ? 'SLA'
      : record.technology === 'MSLA' || record.technology === 'DLP'
        ? 'SLA'
        : record.technology
    if (technology !== 'FDM' && technology !== 'SLA' && technology !== 'SLS') {
      throw new PrinterCatalogError(
        `${manufacturer} ${model}: unknown technology ${String(technology)}`,
      )
    }

    const buildVolumeMm = volumeOf(record)
    const printer: CatalogPrinter = {
      manufacturer,
      model,
      technology,
      ...(buildVolumeMm && { buildVolumeMm }),
    }
    const key = catalogKey(printer)
    const earlier = found.get(key)
    // The first record names it; a later duplicate can still fill in the size.
    if (!earlier) found.set(key, printer)
    else if (!earlier.buildVolumeMm && buildVolumeMm) earlier.buildVolumeMm = buildVolumeMm
  }

  return [...found.values()].sort(byMakeAndModel)
}

const UNITS: readonly unknown[] = [
  'day',
  'week',
  'month',
  'print_hour',
  'print',
  'spool',
  'filament_cut',
]
const FILAMENTS: readonly unknown[] = ['standard', 'abrasive', 'volatile', 'high_temperature']

type Fields = Record<string, unknown>

/**
 * The maintenance schedules, keyed to the names `normalisePrinters` gives.
 *
 * Throws on anything it does not understand. An interval read wrongly, or a
 * condition passed over, would tell people the wrong day and look right.
 */
export function normaliseMaintenance(records: SourcePrinter[]): MaintenanceSchedule[] {
  const found = new Map<string, MaintenanceSchedule>()
  for (const record of records) {
    if (!record.maintenance) continue
    const name = nameOf(record)
    const label = `${name.manufacturer} ${name.model}`
    const { source, notes, tasks } = record.maintenance as Fields
    const from = (source ?? {}) as Fields
    const schedule: MaintenanceSchedule = {
      ...name,
      publisher: required(from.publisher, `${label}: publisher`),
      sourceUrl: httpsUrl(from.url, `${label}: source`),
      checkedOn: required(from.checked_on, `${label}: checked_on`),
      notes: texts(notes),
      tasks: (Array.isArray(tasks) ? (tasks as Fields[]) : []).map((task) => taskOf(task, label)),
    }
    if (new Set(schedule.tasks.map(({ id }) => id)).size !== schedule.tasks.length) {
      throw new PrinterCatalogError(`${label}: two tasks share an id`)
    }
    if (!found.has(catalogKey(name))) found.set(catalogKey(name), schedule)
  }
  return [...found.values()].sort(byMakeAndModel)
}

function taskOf(task: Fields, printer: string): MaintenanceTask {
  const id = required(task.id, `${printer}: task id`)
  const label = `${printer}: ${id}`
  const instructions = texts(task.instructions)
  if (instructions.length === 0) throw new PrinterCatalogError(`${label}: no instructions`)
  const { power } = task
  if (power !== undefined && power !== 'off' && power !== 'on' && power !== 'both') {
    throw new PrinterCatalogError(`${label}: unknown power ${String(power)}`)
  }
  return {
    id,
    name: required(task.name, `${label}: name`),
    intervals: (Array.isArray(task.intervals) ? (task.intervals as Fields[]) : []).map((interval) =>
      intervalOf(interval, label),
    ),
    triggers: texts((task.triggers as Fields[] | undefined)?.map(({ description }) => description)),
    requires: texts(task.requires),
    ...(power && { power }),
    tools: texts(task.tools),
    supplies: texts(task.supplies),
    instructions,
    warnings: texts(task.warnings),
    ...(task.guide_url !== undefined && { guideUrl: httpsUrl(task.guide_url, label) }),
  }
}

function intervalOf(interval: Fields, label: string): MaintenanceInterval {
  const { every, every_max: everyMax, unit, condition, ...unknown } = interval
  const problem = () =>
    new PrinterCatalogError(`${label}: cannot use interval ${JSON.stringify(interval)}`)
  if (!positive(every) || (everyMax !== undefined && !positive(everyMax))) throw problem()
  if (!UNITS.includes(unit) || Object.keys(unknown).length > 0) throw problem()

  const {
    filament,
    daily_print_hours: hours,
    usage,
    ...rest
  } = (condition ?? {}) as { daily_print_hours?: { min?: number; below?: number } } & Fields
  if (Object.keys(rest).length > 0) throw problem()
  if (filament !== undefined && !FILAMENTS.includes(filament)) throw problem()
  if (usage !== undefined && usage !== 'production') throw problem()
  // Hours and prints are counted for the printer as a whole, not by filament.
  if (filament && (unit === 'print' || unit === 'print_hour')) throw problem()

  return {
    every,
    ...(everyMax !== undefined && { everyMax }),
    unit: unit as MaintenanceUnit,
    ...(condition !== undefined && {
      condition: {
        ...(filament !== undefined && { filament: filament as FilamentClass }),
        ...(hours && { dailyPrintHours: { min: hours.min, below: hours.below } }),
        ...(usage !== undefined && { usage: 'production' as const }),
      },
    }),
  }
}

function positive(value: unknown): value is number {
  return typeof value === 'number' && value > 0
}

function required(value: unknown, label: string): string {
  const found = text(value)
  if (!found) throw new PrinterCatalogError(`${label} is missing`)
  return found
}

function texts(value: unknown): string[] {
  return Array.isArray(value) ? value.map(text).filter(Boolean) : []
}

/** These become links people click. */
function httpsUrl(value: unknown, label: string): string {
  const url = required(value, label)
  if (!url.startsWith('https://')) throw new PrinterCatalogError(`${label}: not https: ${url}`)
  return url
}
