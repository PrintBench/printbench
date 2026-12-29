import { boolean, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'

export const bambuCloudConnection = pgTable('bambu_cloud_connection', {
  id: text('id').primaryKey(),
  generation: uuid('generation').notNull().defaultRandom(),
  mqttUsername: text('mqtt_username').notNull(),
  /** Encrypted at rest. A backup without a passphrase leaves this empty. */
  credentials: text('credentials'),
})

export const bambuCloudPrinters = pgTable('bambu_cloud_printers', {
  id: uuid('id').primaryKey().defaultRandom(),
  serial: text('serial').notNull().unique(),
  name: text('name').notNull(),
  model: text('model'),
  selected: boolean('selected').notNull().default(false),
  /** When the monitor was last asked to start reporting this printer. */
  watchedSince: timestamp('watched_since', { withTimezone: true }).notNull().defaultNow(),
  /** Selected, but absent from the account's latest printer list. */
  missing: boolean('missing').notNull().default(false),
})

/** Current telemetry belongs to this run of the worker and is left out of backups. */
export const bambuCloudStatus = pgTable('bambu_cloud_status', {
  printerId: uuid('printer_id')
    .primaryKey()
    .references(() => bambuCloudPrinters.id, { onDelete: 'cascade' }),
  connectionGeneration: uuid('connection_generation').notNull(),
  availability: text('availability', {
    enum: [
      'waiting',
      'online',
      'offline',
      'stale',
      'sign-in-required',
      'broker-unreachable',
      'broker-disconnected',
    ],
  }).notNull(),
  snapshot: jsonb('snapshot').$type<{
    state: 'idle' | 'preparing' | 'printing' | 'paused' | 'finished' | 'failed' | 'unknown'
    jobName: string | null
    /** Bambu's job or subtask id, which tells one print of a file from the next. Absent in older rows. */
    jobId?: string | null
    progress: number | null
    minutesRemaining: number | null
  }>(),
  /**
   * Live temperatures in °C, kept apart from the snapshot because a restarted
   * worker goes on from the snapshot's job and has no use for old readings.
   */
  temperatures: jsonb('temperatures').$type<{
    nozzle: number | null
    nozzleTarget: number | null
    bed: number | null
    bedTarget: number | null
  }>(),
  reportAt: timestamp('report_at', { withTimezone: true }),
  /** The printer last said it was off, which an outage can hide from `availability`. */
  offline: boolean('offline').notNull().default(false),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull(),
})
