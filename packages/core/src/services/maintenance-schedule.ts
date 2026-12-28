/**
 * Works out when a maintenance task is due, from the maker's intervals and what
 * the printer has done since it was last seen to. No database: maintenance-service
 * supplies the counts.
 */

import type {
  FilamentClass,
  MaintenanceInterval,
  MaintenanceTask,
} from '@pb/printer-catalog/maintenance'

const DAY = 86_400_000
/** Makers count in spools, and a spool is a kilogram whatever its size on the shelf here. */
const SPOOL_G = 1000
/** How far through an interval a task is worth mentioning before it is due. */
const SOON = 0.8
/** The days an average of printing hours is taken over. */
export const AVERAGE_DAYS = 30
/** "More or less continuously", which no maker puts a figure on. */
const PRODUCTION_HOURS_A_DAY = 16

/** What a printer has done over some stretch of time, from its logged prints. */
export interface PrinterUsage {
  prints: number
  minutes: number
  /** Grams by material, as it was typed or as the spool said. An empty name is one nobody gave. */
  filament: { material: string; grams: number }[]
}

export const NO_USAGE: PrinterUsage = { prints: 0, minutes: 0, filament: [] }

/** `as-needed` has no interval that can be counted, so it is never due. */
export type MaintenanceStatus = 'due' | 'soon' | 'ok' | 'as-needed'

export interface MaintenanceDue {
  status: MaintenanceStatus
  /** Share of the interval used up: 1 is due. */
  progress: number
  /** Why, in a few words: "Due since 3 Dec", "2.1 of 3 spools". */
  reason: string | null
}

/**
 * The kinds of filament a material counts as, as the schedules sort them. Read
 * loosely, because materials are typed by hand. A miss only means the interval
 * for ordinary filament is used.
 */
export function filamentClasses(material: string): FilamentClass[] {
  const word = (words: string) =>
    new RegExp(`(^|[^a-z])(${words})\\d*(?![a-z])`, 'i').test(material)
  const abrasive = word('cf|gf|wood|woodfill') || /(carbon|glass)[\s-]*(fib|fill)/i.test(material)
  return [
    abrasive ? 'abrasive' : 'standard',
    ...(word('abs|asa') ? (['volatile'] as const) : []),
    ...(word('pa|paht|ppa|pc|pps|psu|ppsu|pei|peek|pekk|ultem|nylon|polycarbonate')
      ? (['high_temperature'] as const)
      : []),
  ]
}

export function maintenanceDue(
  task: Pick<MaintenanceTask, 'intervals'>,
  context: {
    /** When it was last done, or when counting began. */
    since: Date
    now: Date
    /** From `since` until now. */
    usage: PrinterUsage
    hoursPerDay: number
  },
): MaintenanceDue {
  const counted = task.intervals.filter(countable)
  if (counted.length === 0) return { status: 'as-needed', progress: 0, reason: null }

  let nearest: { progress: number; reason: string } | null = null
  for (const interval of counted) {
    if (!applies(interval, context.usage, context.hoursPerDay)) continue
    const candidate = measure(interval, context)
    if (!nearest || candidate.progress > nearest.progress) nearest = candidate
  }
  // Such as a lens to clean only after ABS, on a printer that has had none.
  if (!nearest) return { status: 'ok', progress: 0, reason: null }
  const { progress } = nearest
  return { ...nearest, status: progress >= 1 ? 'due' : progress >= SOON ? 'soon' : 'ok' }
}

/**
 * Cuts are not something a print records. "Every print" is a habit rather than
 * a date: as a reminder it would be due whenever the printer had been used.
 */
function countable({ unit, every }: MaintenanceInterval): boolean {
  return unit !== 'filament_cut' && !(unit === 'print' && every <= 1)
}

function gramsOf(usage: PrinterUsage, kind: FilamentClass | undefined): number | null {
  const matching = usage.filament.filter(
    ({ material }) => !kind || filamentClasses(material).includes(kind),
  )
  return matching.length > 0 ? matching.reduce((total, { grams }) => total + grams, 0) : null
}

function applies(
  { condition, unit }: MaintenanceInterval,
  usage: PrinterUsage,
  hoursPerDay: number,
): boolean {
  if (!condition) return true
  const { filament, dailyPrintHours: hours, usage: pattern } = condition
  // Spools count up from none, so only an interval in days asks whether there was any.
  if (filament && unit !== 'spool' && gramsOf(usage, filament) === null) return false
  if (hours?.min !== undefined && hoursPerDay < hours.min) return false
  if (hours?.below !== undefined && hoursPerDay >= hours.below) return false
  return pattern !== 'production' || hoursPerDay >= PRODUCTION_HOURS_A_DAY
}

function measure(
  interval: MaintenanceInterval,
  { since, now, usage }: { since: Date; now: Date; usage: PrinterUsage },
): { progress: number; reason: string } {
  const { unit, every } = interval
  if (unit === 'day' || unit === 'week' || unit === 'month') {
    const dueAt =
      unit === 'month'
        ? addMonths(since, every)
        : new Date(since.getTime() + every * (unit === 'week' ? 7 : 1) * DAY)
    const progress = (now.getTime() - since.getTime()) / (dueAt.getTime() - since.getTime())
    return { progress, reason: `Due ${progress >= 1 ? 'since ' : ''}${shortDate(dueAt, now)}` }
  }
  const used =
    unit === 'spool'
      ? (gramsOf(usage, interval.condition?.filament) ?? 0) / SPOOL_G
      : unit === 'print_hour'
        ? usage.minutes / 60
        : usage.prints
  return {
    progress: used / every,
    reason: `${tidy(used)} of ${tidy(every)} ${every === 1 ? UNIT_NAMES[unit] : `${UNIT_NAMES[unit]}s`}`,
  }
}

/** 31 January and a month is the end of February, not the start of March. */
function addMonths(from: Date, months: number): Date {
  const date = new Date(from)
  date.setUTCMonth(date.getUTCMonth() + months)
  if (date.getUTCDate() !== from.getUTCDate()) date.setUTCDate(0)
  return date
}

function shortDate(date: Date, now: Date): string {
  return date.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    timeZone: 'UTC',
    ...(date.getUTCFullYear() !== now.getUTCFullYear() && { year: 'numeric' }),
  })
}

/** Rounded down, so 2.96 of 3 spools does not read as "3 of 3" and not due. */
function tidy(value: number): string {
  return (Math.floor(value * 10 + 1e-9) / 10).toLocaleString('en-GB')
}

const UNIT_NAMES: Record<MaintenanceInterval['unit'], string> = {
  day: 'day',
  week: 'week',
  month: 'month',
  print_hour: 'print hour',
  print: 'print',
  spool: 'spool',
  filament_cut: 'filament cut',
}

const FILAMENT_NAMES: Record<FilamentClass, string> = {
  standard: 'ordinary filament',
  abrasive: 'abrasive filament',
  volatile: 'ABS or ASA',
  high_temperature: 'high-temperature filament',
}

/** "Every 3–5 spools of ordinary filament". */
export function describeInterval({
  every,
  everyMax,
  unit,
  condition,
}: MaintenanceInterval): string {
  const count = everyMax ? `${tidy(every)}–${tidy(everyMax)}` : tidy(every)
  const length = count === '1' ? UNIT_NAMES[unit] : `${count} ${UNIT_NAMES[unit]}s`
  const { filament, dailyPrintHours: hours, usage } = condition ?? {}
  const when = [
    filament && (unit === 'spool' ? 'of ' : 'when printing ') + FILAMENT_NAMES[filament],
    hours && `when printing ${hoursText(hours)}`,
    usage && 'when printing around the clock',
  ].filter(Boolean)
  return [`Every ${length}`, ...when].join(' ')
}

function hoursText({ min, below }: { min?: number; below?: number }): string {
  if (min !== undefined && below !== undefined) return `${min} to ${below} hours a day`
  if (min !== undefined) return `${min} hours a day or more`
  return `less than ${below} hour${below === 1 ? '' : 's'} a day`
}
