import { sql } from 'drizzle-orm'
import { boolean, index, integer, jsonb, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { user } from './auth'

/**
 * Outbound webhooks: where to send events, and the signing secret to send
 * them with.
 *
 * Admin-only and instance-wide. The secret is stored encrypted with the
 * instance's secret box, because unlike an API token we have to use it, not
 * just compare against it. During a rotation the previous secret keeps
 * signing alongside the new one for a day, so receivers can switch over
 * without dropping events.
 */
export const webhooks = pgTable('webhooks', {
  id: uuid('id').primaryKey().defaultRandom(),
  url: text('url').notNull(),
  description: text('description'),
  /** Event types, or `*` for all of them. */
  events: text('events').array().notNull(),
  secret: text('secret').notNull(),
  previousSecret: text('previous_secret'),
  previousSecretExpiresAt: timestamp('previous_secret_expires_at', { withTimezone: true }),
  active: boolean('active').notNull().default(true),
  /** Why it was switched off, when PrintBench did it rather than an admin. */
  disabledReason: text('disabled_reason'),
  /** When deliveries started failing without a success since. Null while healthy. */
  failingSince: timestamp('failing_since', { withTimezone: true }),
  createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
  createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})

/**
 * The outbox: one row per change worth telling webhooks about.
 *
 * Written next to the change itself, so an event exists exactly when the
 * change does, whichever process made it. The worker fans each one out to
 * the matching webhooks and marks it dispatched.
 */
export const domainEvents = pgTable(
  'domain_events',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    type: text('type').notNull(),
    data: jsonb('data').notNull(),
    occurredAt: timestamp('occurred_at', { withTimezone: true }).notNull().defaultNow(),
    dispatchedAt: timestamp('dispatched_at', { withTimezone: true }),
  },
  (t) => [
    index('domain_events_undispatched_idx')
      .on(t.occurredAt)
      .where(sql`${t.dispatchedAt} IS NULL`),
  ],
)

/**
 * One event on its way to one webhook, and its own retry schedule.
 *
 * The table is the queue: the worker claims rows that are due, so backoff
 * times are exact, a manual retry is one update, and the admin page reads the
 * same rows the sender writes.
 */
export const webhookDeliveries = pgTable(
  'webhook_deliveries',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    webhookId: uuid('webhook_id')
      .notNull()
      .references(() => webhooks.id, { onDelete: 'cascade' }),
    eventId: uuid('event_id')
      .notNull()
      .references(() => domainEvents.id, { onDelete: 'cascade' }),
    /** `pending` until it succeeds or runs out of attempts (`failed`). */
    status: text('status', { enum: ['pending', 'succeeded', 'failed'] })
      .notNull()
      .default('pending'),
    attempts: integer('attempts').notNull().default(0),
    nextAttemptAt: timestamp('next_attempt_at', { withTimezone: true }).notNull().defaultNow(),
    lastAttemptAt: timestamp('last_attempt_at', { withTimezone: true }),
    /** HTTP status of the last answer; null when there was none. */
    lastStatus: integer('last_status'),
    lastError: text('last_error'),
    /** The start of the last response body, for the delivery log. */
    lastResponse: text('last_response'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    index('webhook_deliveries_due_idx')
      .on(t.nextAttemptAt)
      .where(sql`${t.status} = 'pending'`),
    index('webhook_deliveries_webhook_idx').on(t.webhookId, t.createdAt),
    index('webhook_deliveries_event_idx').on(t.eventId),
  ],
)
