import { sql } from 'drizzle-orm'
import {
  bigint,
  boolean,
  index,
  integer,
  pgTable,
  smallint,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import { bambuCloudPrinters } from './bambu'
import { printRuns } from './prints'

/**
 * The Blink account camera snapshots come from. One per instance, like Bambu Cloud's.
 *
 * Blink has no public API; see packages/core/src/services/blink-cloud.ts.
 */
export const blinkConnection = pgTable('blink_connection', {
  id: text('id').primaryKey(),
  /** A missing or revoked agent must never silently select direct mode. */
  agentId: uuid('agent_id'),
  /** Changes on every sign-in, so a worker holding older tokens notices. */
  generation: uuid('generation').notNull().defaultRandom(),
  /**
   * The device id PrintBench presents to Blink. Kept for the life of the
   * connection: a new one looks like a new phone, and Blink sends another code.
   */
  hardwareId: text('hardware_id').notNull(),
  accountId: bigint('account_id', { mode: 'number' }).notNull(),
  /** Blink's region, which names the account's REST host. */
  tier: text('tier').notNull(),
  /**
   * Encrypted at rest: the access token, the refresh token and when the access
   * token expires. A backup without a passphrase leaves this empty.
   */
  credentials: text('credentials'),
  /** What the worker last found, for Admin → Printers. */
  status: text('status', { enum: ['ok', 'sign-in-required', 'unreachable'] })
    .notNull()
    .default('ok'),
  lastError: text('last_error'),
  statusAt: timestamp('status_at', { withTimezone: true }).notNull().defaultNow(),
})

/** Cameras on the Blink account. Doorbells are never listed. */
export const blinkCameras = pgTable(
  'blink_cameras',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    blinkId: bigint('blink_id', { mode: 'number' }).notNull(),
    networkId: bigint('network_id', { mode: 'number' }).notNull(),
    /** Which family of Blink endpoints the camera answers on. */
    kind: text('kind', { enum: ['default', 'mini'] }).notNull(),
    productType: text('product_type').notNull(),
    name: text('name').notNull(),
    /**
     * The printer this camera watches. One camera per printer in this beta: a
     * deliberate choice, documented so people can say if it is too strict.
     */
    bambuPrinterId: uuid('bambu_printer_id')
      .unique()
      .references(() => bambuCloudPrinters.id, { onDelete: 'set null' }),
    /** Minutes between pictures while printing. */
    intervalMin: smallint('interval_min').notNull().default(10),
    /** Null when Blink does not say, as for wired cameras. */
    onBattery: boolean('on_battery'),
    battery: text('battery'),
    /** In use, but absent from the account's latest camera list. */
    missing: boolean('missing').notNull().default(false),
    /** Someone asked for a picture now. The worker clears it once it has tried. */
    snapRequestedAt: timestamp('snap_requested_at', { withTimezone: true }),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
    lastSnapAt: timestamp('last_snap_at', { withTimezone: true }),
    lastError: text('last_error'),
    /*
     * The camera's latest picture, whether or not a job was running: a test
     * picture from Admin has no job to belong to. Keys into the photo store.
     */
    latestImageKey: text('latest_image_key'),
    latestThumbKey: text('latest_thumb_key'),
    latestWidth: integer('latest_width'),
    latestHeight: integer('latest_height'),
  },
  (t) => [uniqueIndex('blink_cameras_device_idx').on(t.networkId, t.blinkId)],
)

/**
 * One Bambu print job seen through a camera.
 *
 * A running job does not know which model it is printing, so its pictures
 * cannot hang off a model the way photos do. They gather here until someone
 * logs the print and attaches the job to it.
 */
export const printCameraJobs = pgTable(
  'print_camera_jobs',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Set null, not cascade: disconnecting Bambu must not throw away print history. */
    bambuPrinterId: uuid('bambu_printer_id').references(() => bambuCloudPrinters.id, {
      onDelete: 'set null',
    }),
    /** Kept so the job still says where it ran once the printer is gone. */
    printerName: text('printer_name').notNull(),
    /** Bambu's job or subtask id, or failing those the job name; tells one job from the next. */
    jobKey: text('job_key').notNull(),
    jobName: text('job_name'),
    startedAt: timestamp('started_at', { withTimezone: true }).notNull().defaultNow(),
    endedAt: timestamp('ended_at', { withTimezone: true }),
    endState: text('end_state', { enum: ['finished', 'failed', 'stopped'] }),
    /** Set once the print is logged. Unattached jobs are deleted after the retention period. */
    printRunId: uuid('print_run_id').references(() => printRuns.id, { onDelete: 'set null' }),
  },
  (t) => [
    // At most one job open per printer, whatever the worker does.
    uniqueIndex('print_camera_jobs_open_idx')
      .on(t.bambuPrinterId)
      .where(sql`${t.endedAt} is null`),
    index('print_camera_jobs_started_idx').on(t.startedAt),
    index('print_camera_jobs_print_idx').on(t.printRunId),
  ],
)

/** A picture taken during a job. The image lives in the photo store, like an uploaded photo. */
export const printCameraSnapshots = pgTable(
  'print_camera_snapshots',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    jobId: uuid('job_id')
      .notNull()
      .references(() => printCameraJobs.id, { onDelete: 'cascade' }),
    moment: text('moment', {
      enum: ['start', 'progress', 'paused', 'end', 'manual'],
    }).notNull(),
    /** Percent complete when it was taken, when the printer said. */
    progress: smallint('progress'),
    /** Keys into the photo store. Both are WebP. */
    imageKey: text('image_key').notNull(),
    thumbKey: text('thumb_key').notNull(),
    width: integer('width').notNull(),
    height: integer('height').notNull(),
    byteSize: integer('byte_size').notNull(),
    takenAt: timestamp('taken_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('print_camera_snapshots_job_idx').on(t.jobId, t.takenAt)],
)

// Pairings are local to an installation. Neither these nor outstanding work
// should be restored from a backup on another server.
export const printbenchAgents = pgTable('printbench_agents', {
  slot: text('slot').primaryKey(),
  id: uuid('id').notNull().defaultRandom().unique(),
  version: text('version'),
  pairingHash: text('pairing_hash'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
  tokenHash: text('token_hash'),
  lastSeen: timestamp('last_seen', { withTimezone: true }),
})

export const agentJobs = pgTable('agent_jobs', {
  id: uuid('id').primaryKey().defaultRandom(),
  agentId: uuid('agent_id')
    .notNull()
    .references(() => printbenchAgents.id, { onDelete: 'cascade' }),
  activeAt: timestamp('active_at', { withTimezone: true }),
  request: text('request'),
  response: text('response'),
  expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
})
