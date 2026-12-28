/**
 * What maintenance each printer is due, and the record of what has been done.
 *
 * The tasks come from the catalogue bundled with PrintBench, matched on make and
 * model. Use is counted from logged prints, the only record there is of it.
 */

import { and, eq, sql } from 'drizzle-orm'
import { schema, type Database } from '@pb/db'
import {
  findMaintenanceSchedule,
  type MaintenanceSchedule,
  type MaintenanceTask,
} from '@pb/printer-catalog/maintenance'
import {
  AVERAGE_DAYS,
  NO_USAGE,
  describeInterval,
  maintenanceDue,
  type MaintenanceDue,
  type PrinterUsage,
} from './maintenance-schedule'
import { byPrinterName } from './printer-fields'

export type { MaintenanceStatus } from './maintenance-schedule'

export class MaintenanceError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'MaintenanceError'
  }
}

export interface PrinterTask extends Omit<MaintenanceTask, 'intervals'>, MaintenanceDue {
  /** In words. */
  intervals: string[]
  lastDone: { id: string; at: Date; userId: string | null; userName: string | null } | null
  /** Someone has said this printer does not need it. */
  skipped: boolean
}

export interface PrinterMaintenance {
  id: string
  name: string
  manufacturer: string | null
  model: string | null
  /** Where tasks that have never been recorded are counted from. */
  since: Date
  /** Null when the catalogue has nothing for this make and model. */
  schedule: Pick<MaintenanceSchedule, 'publisher' | 'sourceUrl' | 'notes'> | null
  /** Most pressing first. */
  tasks: PrinterTask[]
  due: number
  soon: number
  /** Some tasks depend on use, and no recent print says how much there has been. */
  usageUnknown: boolean
}

type DoneRow = {
  id: string
  print_host_id: string
  task_id: string
  done_at: string
  user_id: string | null
  user_name: string | null
}

/** Every printer, by name. */
export async function listPrinterMaintenance(
  db: Database,
  now = new Date(),
): Promise<PrinterMaintenance[]> {
  const hosts = await db
    .select({
      id: schema.printHosts.id,
      name: schema.printHosts.name,
      manufacturer: schema.printHosts.manufacturer,
      model: schema.printHosts.model,
      since: schema.printHosts.maintenanceSince,
    })
    .from(schema.printHosts)
  const printers = hosts
    .map((host) => ({ ...host, schedule: findMaintenanceSchedule(host.manufacturer, host.model) }))
    .sort(byPrinterName)
  // Counted on every page for the navigation, so do nothing where there is nothing to count.
  if (!printers.some(({ schedule }) => schedule)) {
    return printers.map((printer) => ({
      ...printer,
      schedule: null,
      tasks: [],
      due: 0,
      soon: 0,
      usageUnknown: false,
    }))
  }

  const [doneRows, skips] = await Promise.all([
    db.execute<DoneRow>(sql`
      SELECT DISTINCT ON (l.print_host_id, l.task_id)
             l.id, l.print_host_id, l.task_id, l.done_at, l.user_id, u.name AS user_name
      FROM printer_maintenance_log l LEFT JOIN "user" u ON u.id = l.user_id
      ORDER BY l.print_host_id, l.task_id, l.done_at DESC, l.created_at DESC`),
    db.select().from(schema.printerMaintenanceSkips),
  ])
  const done = new Map(doneRows.rows.map((row) => [`${row.print_host_id}/${row.task_id}`, row]))
  const skipped = new Set(skips.map((row) => `${row.printHostId}/${row.taskId}`))

  const recent = new Date(now.getTime() - AVERAGE_DAYS * 86_400_000)
  const sinceOf = (printer: { id: string; since: Date }, taskId: string) => {
    const row = done.get(`${printer.id}/${taskId}`)
    return row ? new Date(row.done_at) : printer.since
  }
  const usageSince = await readUsage(
    db,
    printers.flatMap(({ schedule, ...printer }) =>
      schedule
        ? [recent, ...schedule.tasks.map(({ id }) => sinceOf(printer, id))].map((since) => ({
            printer: printer.id,
            since,
          }))
        : [],
    ),
  )

  return printers.map(({ schedule, ...printer }) => {
    const lately = usageSince(printer.id, recent)
    const tasks = (schedule?.tasks ?? []).map((task): PrinterTask => {
      const key = `${printer.id}/${task.id}`
      const row = done.get(key)
      const since = sinceOf(printer, task.id)
      return {
        ...task,
        ...maintenanceDue(task, {
          since,
          now,
          usage: usageSince(printer.id, since),
          hoursPerDay: lately.minutes / 60 / AVERAGE_DAYS,
        }),
        intervals: task.intervals.map(describeInterval),
        lastDone: row
          ? { id: row.id, at: since, userId: row.user_id, userName: row.user_name }
          : null,
        skipped: skipped.has(key),
      }
    })
    const wanted = tasks.filter((task) => !task.skipped)
    return {
      ...printer,
      schedule: schedule && {
        publisher: schedule.publisher,
        sourceUrl: schedule.sourceUrl,
        notes: schedule.notes,
      },
      tasks: tasks.sort((a, b) => b.progress - a.progress),
      due: wanted.filter(({ status }) => status === 'due').length,
      soon: wanted.filter(({ status }) => status === 'soon').length,
      usageUnknown: lately.prints === 0 && (schedule?.tasks.some(dependsOnUse) ?? false),
    }
  })
}

function dependsOnUse({ intervals }: MaintenanceTask): boolean {
  return intervals.some(({ unit }) => unit === 'spool' || unit === 'print_hour')
}

/**
 * What each printer has printed since each of several moments, in one query.
 *
 * A failed print wears the printer as much as a good one, so only prints still
 * running are left out. Filament comes from the spools a print was logged
 * against where there are any, since they say what each part of it was.
 */
async function readUsage(
  db: Database,
  wanted: { printer: string; since: Date }[],
): Promise<(printer: string, since: Date) => PrinterUsage> {
  const keyOf = (printer: string, since: Date) => `${printer}/${since.toISOString()}`
  const spans = [...new Map(wanted.map((span) => [keyOf(span.printer, span.since), span])).values()]
  const rows = await db.execute<{
    printer: string
    since: string
    material: string | null
    prints: number
    minutes: number
    grams: number
  }>(sql`
    WITH spans AS (
      SELECT printer, since
      FROM jsonb_to_recordset(${JSON.stringify(spans)}::jsonb) AS s(printer uuid, since timestamptz)
    ), prints AS (
      SELECT s.printer, s.since, p.id, p.material, p.filament_used_g,
             coalesce(p.duration_min, 0) AS minutes
      FROM spans s JOIN print_runs p ON p.print_host_id = s.printer
        AND p.status <> 'in_progress'
        AND coalesce(p.finished_at, p.started_at, p.created_at) > s.since
    ), used AS (
      SELECT p.printer, p.since, coalesce(p.material, '') AS material,
             coalesce(p.filament_used_g, 0) AS grams
      FROM prints p
      WHERE NOT EXISTS (SELECT 1 FROM print_filament_usage u WHERE u.print_run_id = p.id)
      UNION ALL
      SELECT p.printer, p.since,
             concat_ws(' ', u.snapshot->>'material', u.snapshot->>'name'), u.grams
      FROM prints p JOIN print_filament_usage u ON u.print_run_id = p.id
    )
    SELECT printer, since, NULL AS material, count(*)::int AS prints,
           sum(minutes)::float8 AS minutes, 0::float8 AS grams
    FROM prints GROUP BY printer, since
    UNION ALL
    SELECT printer, since, material, 0, 0, sum(grams)::float8 FROM used
    GROUP BY printer, since, material`)

  const found = new Map<string, PrinterUsage>()
  for (const row of rows.rows) {
    const key = keyOf(row.printer, new Date(row.since))
    const usage = found.get(key) ?? { prints: 0, minutes: 0, filament: [] }
    if (row.material === null) Object.assign(usage, { prints: row.prints, minutes: row.minutes })
    else usage.filament.push({ material: row.material, grams: row.grams })
    found.set(key, usage)
  }
  return (printer, since) => found.get(keyOf(printer, since)) ?? NO_USAGE
}

/** The printer and its tasks, or an error fit to show. */
async function scheduleOf(db: Database, printerId: string) {
  const [printer] = await db
    .select({
      name: schema.printHosts.name,
      manufacturer: schema.printHosts.manufacturer,
      model: schema.printHosts.model,
    })
    .from(schema.printHosts)
    .where(eq(schema.printHosts.id, printerId))
  if (!printer) throw new MaintenanceError('That printer no longer exists.')
  const tasks = findMaintenanceSchedule(printer.manufacturer, printer.model)?.tasks ?? []
  const taskNamed = (id: string) => {
    const task = tasks.find((candidate) => candidate.id === id)
    if (!task) throw new MaintenanceError(`That is not one of ${printer.name}’s tasks any more.`)
    return task
  }
  return { printer, taskNamed }
}

/** Several at once, because people do a printer's maintenance in one sitting. */
export async function recordMaintenance(
  db: Database,
  input: { printerId: string; taskIds: string[]; userId: string; doneAt?: Date },
  now = new Date(),
): Promise<{ printer: string; tasks: string[] }> {
  const doneAt = input.doneAt ?? now
  if (Number.isNaN(doneAt.getTime())) throw new MaintenanceError('That is not a date.')
  if (doneAt > now) throw new MaintenanceError('Maintenance cannot be recorded ahead of time.')
  if (input.taskIds.length === 0) throw new MaintenanceError('Choose what was done.')

  const { printer, taskNamed } = await scheduleOf(db, input.printerId)
  const tasks = [...new Set(input.taskIds)].map(taskNamed)
  await db.insert(schema.printerMaintenanceLog).values(
    tasks.map((task) => ({
      printHostId: input.printerId,
      taskId: task.id,
      taskName: task.name,
      userId: input.userId,
      doneAt,
    })),
  )
  return { printer: printer.name, tasks: tasks.map(({ name }) => name) }
}

/**
 * Takes back a record made by mistake. The one before it, if any, counts again.
 *
 * `onlyBy` limits it to that person's own records. Null when there is nothing to
 * remove, including when it was somebody else's.
 */
export async function undoMaintenance(
  db: Database,
  recordId: string,
  onlyBy: string | null,
): Promise<{ printerId: string; task: string } | null> {
  const [removed] = await db
    .delete(schema.printerMaintenanceLog)
    .where(
      and(
        eq(schema.printerMaintenanceLog.id, recordId),
        onlyBy ? eq(schema.printerMaintenanceLog.userId, onlyBy) : undefined,
      ),
    )
    .returning({
      printerId: schema.printerMaintenanceLog.printHostId,
      task: schema.printerMaintenanceLog.taskName,
    })
  return removed ?? null
}

/** For a part this printer does not have. */
export async function setMaintenanceSkipped(
  db: Database,
  printerId: string,
  taskId: string,
  skipped: boolean,
): Promise<{ printer: string; task: string }> {
  const { printer, taskNamed } = await scheduleOf(db, printerId)
  const task = taskNamed(taskId)
  const skips = schema.printerMaintenanceSkips
  if (skipped) {
    await db.insert(skips).values({ printHostId: printerId, taskId }).onConflictDoNothing()
  } else {
    await db.delete(skips).where(and(eq(skips.printHostId, printerId), eq(skips.taskId, taskId)))
  }
  return { printer: printer.name, task: task.name }
}
