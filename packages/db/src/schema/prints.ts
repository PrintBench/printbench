import { sql } from 'drizzle-orm'
import {
  boolean,
  check,
  index,
  integer,
  numeric,
  pgTable,
  primaryKey,
  smallint,
  text,
  timestamp,
  uuid,
  uniqueIndex,
} from 'drizzle-orm/pg-core'
import { bedAdhesion, nozzleType, printHostProtocol, printStatus } from './enums'
import { user } from './auth'
import { projects } from './projects'

/**
 * Print history — a log of actual prints against a model. Drives "printed 3x,
 * last on 12 Aug", the never-printed filter, and per-model success rates.
 */
export const printRuns = pgTable(
  'print_runs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    modelId: uuid('model_id').notNull(),
    /** Which file was actually printed, when known. */
    modelFileId: uuid('model_file_id'),
    userId: text('user_id').references(() => user.id, { onDelete: 'set null' }),

    /** The one project this is for; see projects. */
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'set null' }),

    /**
     * The printer it came off, when that is one PrintBench knows. The name is kept
     * beside it, and kept up to date with it, so a print still says where it was
     * made after the printer has been removed.
     */
    printHostId: uuid('print_host_id').references(() => printHosts.id, { onDelete: 'set null' }),
    printerName: text('printer_name'),
    material: text('material'),
    colorHex: text('color_hex'),
    layerHeightMm: numeric('layer_height_mm', { precision: 5, scale: 3 }),
    nozzleMm: numeric('nozzle_mm', { precision: 4, scale: 2 }),
    /* Diameter and material are separate questions; only one of them ruins a hot end. */
    nozzleType: nozzleType('nozzle_type'),

    /* Which spool, and what it cost. Cost is a bare number: a self-hosted
     * instance has one owner and therefore one currency. */
    filamentBrand: text('filament_brand'),
    colorName: text('color_name'),
    filamentCost: numeric('filament_cost', { precision: 10, scale: 2 }),
    filamentCostManual: boolean('filament_cost_manual').notNull().default(false),
    recordingKey: text('recording_key'),

    /* What the slicer was asked to do. Every one of these is nullable because
     * a print logged by hand legitimately does not know them, and a guessed
     * value is worse than an empty one. */
    infillPercent: smallint('infill_percent'),
    wallCount: smallint('wall_count'),
    /** Null is unknown; false is a deliberate "no supports". */
    supports: boolean('supports'),
    adhesion: bedAdhesion('adhesion'),
    nozzleTempC: smallint('nozzle_temp_c'),
    bedTempC: smallint('bed_temp_c'),
    slicerName: text('slicer_name'),
    slicerVersion: text('slicer_version'),
    /** The named profile inside the slicer, e.g. "0.20mm Standard @BBL X1C". */
    slicerProfile: text('slicer_profile'),

    status: printStatus('status').notNull().default('success'),
    startedAt: timestamp('started_at', { withTimezone: true }),
    finishedAt: timestamp('finished_at', { withTimezone: true }),
    durationMin: integer('duration_min'),
    filamentUsedG: numeric('filament_used_g', { precision: 10, scale: 2 }),

    /** 1-5, the user's own verdict on how it came out. */
    rating: smallint('rating'),
    notes: text('notes'),
    photoKey: text('photo_key'),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('print_runs_model_idx').on(t.modelId, t.startedAt),
    index('print_runs_user_idx').on(t.userId),
    index('print_runs_print_host_idx').on(t.printHostId),
    index('print_runs_project_idx')
      .on(t.projectId)
      .where(sql`${t.projectId} IS NOT NULL`),
    uniqueIndex('print_runs_recording_key_idx').on(t.recordingKey),
  ],
)

/**
 * A printer someone owns.
 *
 * Only the name is required. Most printers cannot be sent a file, because they
 * have no network connection or speak something PrintBench does not, but people
 * still queue work for them and log what came off them.
 */
export const printHosts = pgTable(
  'print_hosts',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    /** As in the bundled printer catalogue, or typed in for one it does not list. */
    manufacturer: text('manufacturer'),
    model: text('model'),

    /** How to send it files. All three are empty for a printer kept only as a record. */
    protocol: printHostProtocol('protocol'),
    endpoint: text('endpoint'),
    /** Encrypted at rest by packages/core/crypto. */
    credentials: text('credentials'),
    lastSeenOk: timestamp('last_seen_ok', { withTimezone: true }),

    /**
     * The Bambu Cloud printer this is. A serial rather than a foreign key: the
     * cloud rows are deleted when the account is disconnected, and the same
     * printer has to be recognised when it is connected again.
     */
    bambuSerial: text('bambu_serial').unique(),

    /**
     * What a maintenance task nobody has recorded is counted from. Not
     * `created_at`: a printer listed long before PrintBench kept track, or one
     * whose model was only filled in today, would have everything due at once.
     */
    maintenanceSince: timestamp('maintenance_since', { withTimezone: true }).notNull().defaultNow(),

    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [check('print_hosts_connection', sql`(${t.endpoint} IS NULL) = (${t.protocol} IS NULL)`)],
)

/**
 * Maintenance people have done. The task is the bundled schedule's id, and its
 * name is kept beside it so a record still reads if a refresh drops the task.
 */
export const printerMaintenanceLog = pgTable(
  'printer_maintenance_log',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    printHostId: uuid('print_host_id')
      .notNull()
      .references(() => printHosts.id, { onDelete: 'cascade' }),
    taskId: text('task_id').notNull(),
    taskName: text('task_name').notNull(),
    userId: text('user_id').references(() => user.id, { onDelete: 'set null' }),
    doneAt: timestamp('done_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('printer_maintenance_log_task_idx').on(t.printHostId, t.taskId, t.doneAt)],
)

/** Tasks a printer does not need, such as cleaning a camera it was sold without. */
export const printerMaintenanceSkips = pgTable(
  'printer_maintenance_skips',
  {
    printHostId: uuid('print_host_id')
      .notNull()
      .references(() => printHosts.id, { onDelete: 'cascade' }),
    taskId: text('task_id').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [primaryKey({ columns: [t.printHostId, t.taskId] })],
)
