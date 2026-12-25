/**
 * Webhook subscriptions, and the delivery bookkeeping the worker runs on.
 *
 * Everything that decides what is sent and when lives here, against
 * Postgres, so it can be tested without a network. The worker only does the
 * HTTP request (apps/worker/src/webhooks).
 */

import { and, desc, eq, inArray, lt, sql } from 'drizzle-orm'
import { schema, type Database } from '@pb/db'
import { decryptSecret, encryptSecret } from '../security/secret-box'
import { WEBHOOK_CHANNEL, forgetWebhookInterest } from './emit'
import { isWebhookEventType } from './event-types'
import { checkWebhookUrl } from './address-guard'
import { discordBody, eventSubject, isDiscordWebhook } from './discord'
import { generateWebhookSecret } from './signing'

export class WebhookValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WebhookValidationError'
  }
}

/**
 * Delays before each retry, in seconds: a minute, then five, half an hour,
 * two hours, six, twelve, and a day. Eight attempts over about two days,
 * long enough to ride out a receiver that is down for a weekend morning.
 */
export const RETRY_DELAYS_SECONDS = [60, 300, 1800, 7200, 21600, 43200, 86400] as const
export const MAX_ATTEMPTS = RETRY_DELAYS_SECONDS.length + 1

/** A webhook failing every delivery for this long is switched off. */
export const DISABLE_AFTER_MS = 3 * 24 * 60 * 60 * 1000

/** How long the previous secret keeps signing after a rotation. */
export const ROTATION_OVERLAP_MS = 24 * 60 * 60 * 1000

/** Deliveries and events are kept this long for the delivery log. */
export const DELIVERY_RETENTION_DAYS = 30

/** Read lazily: suites that mock @pb/db load this module without a schema. */
function summary() {
  return {
    id: schema.webhooks.id,
    url: schema.webhooks.url,
    description: schema.webhooks.description,
    events: schema.webhooks.events,
    active: schema.webhooks.active,
    disabledReason: schema.webhooks.disabledReason,
    failingSince: schema.webhooks.failingSince,
    previousSecretExpiresAt: schema.webhooks.previousSecretExpiresAt,
    createdAt: schema.webhooks.createdAt,
    updatedAt: schema.webhooks.updatedAt,
  }
}

export type WebhookSummary = Awaited<ReturnType<typeof listWebhooks>>[number]

function cleanEvents(events: readonly string[]): string[] {
  const unique = [...new Set(events.map((event) => event.trim()))]
  if (unique.length === 0) throw new WebhookValidationError('Choose at least one event.')
  if (unique.includes('*')) return ['*']
  const unknown = unique.filter((event) => !isWebhookEventType(event))
  if (unknown.length > 0) {
    throw new WebhookValidationError(`Unknown event: ${unknown.join(', ')}`)
  }
  return unique.sort()
}

function cleanDescription(value: string | null | undefined): string | null {
  const text = value?.trim() ?? ''
  if (text.length > 200)
    throw new WebhookValidationError('Keep the description under 200 characters.')
  return text || null
}

export function listWebhooks(db: Database) {
  return db.select(summary()).from(schema.webhooks).orderBy(desc(schema.webhooks.createdAt))
}

export async function getWebhook(db: Database, id: string): Promise<WebhookSummary | null> {
  const [row] = await db
    .select(summary())
    .from(schema.webhooks)
    .where(eq(schema.webhooks.id, id))
    .limit(1)
  return row ?? null
}

export interface NewWebhook {
  url: string
  events: readonly string[]
  description?: string | null
  createdBy?: string | null
  /** The `webhookAllowPrivateNetworks` setting. */
  allowPrivate: boolean
}

/** Adds a webhook. The secret is returned here once and is never readable again. */
export async function createWebhook(
  db: Database,
  input: NewWebhook,
): Promise<{ webhook: WebhookSummary; secret: string }> {
  const url = checkWebhookUrl(input.url.trim(), input.allowPrivate).toString()
  const secret = generateWebhookSecret()
  const [webhook] = await db
    .insert(schema.webhooks)
    .values({
      url,
      events: cleanEvents(input.events),
      description: cleanDescription(input.description),
      secret: encryptSecret(secret),
      createdBy: input.createdBy ?? null,
    })
    .returning(summary())
  forgetWebhookInterest()
  return { webhook: webhook!, secret }
}

export interface WebhookChanges {
  url?: string
  events?: readonly string[]
  description?: string | null
  active?: boolean
}

/** Changes a webhook. Turning it back on forgets why it was turned off. */
export async function updateWebhook(
  db: Database,
  id: string,
  changes: WebhookChanges,
  allowPrivate: boolean,
): Promise<WebhookSummary | null> {
  const set: Partial<typeof schema.webhooks.$inferInsert> = { updatedAt: new Date() }
  if (changes.url !== undefined)
    set.url = checkWebhookUrl(changes.url.trim(), allowPrivate).toString()
  if (changes.events !== undefined) set.events = cleanEvents(changes.events)
  if (changes.description !== undefined) set.description = cleanDescription(changes.description)
  if (changes.active !== undefined) {
    set.active = changes.active
    if (changes.active) {
      set.disabledReason = null
      set.failingSince = null
    }
  }
  const [row] = await db
    .update(schema.webhooks)
    .set(set)
    .where(eq(schema.webhooks.id, id))
    .returning(summary())
  forgetWebhookInterest()
  return row ?? null
}

/** Removes a webhook with its delivery log. Returns its URL, or null if there was none. */
export async function deleteWebhook(db: Database, id: string): Promise<{ url: string } | null> {
  const [row] = await db
    .delete(schema.webhooks)
    .where(eq(schema.webhooks.id, id))
    .returning({ url: schema.webhooks.url })
  forgetWebhookInterest()
  return row ?? null
}

/**
 * Makes a new signing secret. The old one goes on signing alongside it for a
 * day, so a receiver can be updated without missing anything.
 */
export async function rotateWebhookSecret(
  db: Database,
  id: string,
  now = new Date(),
): Promise<{ secret: string; previousSecretExpiresAt: Date } | null> {
  const [current] = await db
    .select({ secret: schema.webhooks.secret })
    .from(schema.webhooks)
    .where(eq(schema.webhooks.id, id))
    .limit(1)
  if (!current) return null
  const secret = generateWebhookSecret()
  const previousSecretExpiresAt = new Date(now.getTime() + ROTATION_OVERLAP_MS)
  await db
    .update(schema.webhooks)
    .set({
      secret: encryptSecret(secret),
      previousSecret: current.secret,
      previousSecretExpiresAt,
      updatedAt: now,
    })
    .where(eq(schema.webhooks.id, id))
  return { secret, previousSecretExpiresAt }
}

/**
 * The current signing secret, for an admin setting up a receiver. Only the
 * admin page calls this; the API never returns a secret.
 */
export async function revealWebhookSecret(db: Database, id: string): Promise<string | null> {
  const [row] = await db
    .select({ secret: schema.webhooks.secret })
    .from(schema.webhooks)
    .where(eq(schema.webhooks.id, id))
    .limit(1)
  return row ? decryptSecret(row.secret) : null
}

/* ------------------------------------------------------------------ *
 * Fan-out and delivery
 * ------------------------------------------------------------------ */

function wants(events: readonly string[], type: string): boolean {
  return events.includes('*') || events.includes(type)
}

/**
 * Turns undispatched events into one delivery per interested, active
 * webhook. Rows are locked as they are taken, so two dispatchers never fan
 * out the same event twice. Returns how many events were dispatched.
 */
export async function dispatchEvents(db: Database, limit = 500): Promise<number> {
  return db.transaction(async (tx) => {
    const events = await tx
      .select({ id: schema.domainEvents.id, type: schema.domainEvents.type })
      .from(schema.domainEvents)
      .where(sql`${schema.domainEvents.dispatchedAt} IS NULL`)
      .orderBy(schema.domainEvents.occurredAt)
      .limit(limit)
      .for('update', { skipLocked: true })
    if (events.length === 0) return 0

    const active = await tx
      .select({ id: schema.webhooks.id, events: schema.webhooks.events })
      .from(schema.webhooks)
      .where(eq(schema.webhooks.active, true))
    const deliveries = events.flatMap((event) =>
      active
        .filter((webhook) => wants(webhook.events, event.type))
        .map((webhook) => ({ webhookId: webhook.id, eventId: event.id })),
    )
    if (deliveries.length > 0) await tx.insert(schema.webhookDeliveries).values(deliveries)
    await tx
      .update(schema.domainEvents)
      .set({ dispatchedAt: new Date() })
      .where(
        inArray(
          schema.domainEvents.id,
          events.map((event) => event.id),
        ),
      )
    return events.length
  })
}

export interface DueDelivery {
  id: string
  attempts: number
  webhookId: string
  url: string
  /** Decrypted secrets to sign with: the current one, then the previous during a rotation. */
  secrets: string[]
  event: { id: string; type: string; occurredAt: Date; data: unknown }
}

/** How long a claimed delivery is held before another sender may take it. */
const CLAIM_LEASE_SECONDS = 120

/**
 * Takes up to `limit` deliveries that are due, for an active webhook, and
 * pushes their next attempt time out by a lease so they are not taken twice
 * while the request is in flight. A sender that dies mid-request leaves the
 * delivery to be retried when the lease runs out.
 */
export async function claimDueDeliveries(
  db: Database,
  limit = 20,
  now = new Date(),
): Promise<DueDelivery[]> {
  const result = await db.execute<{
    id: string
    attempts: number
    webhook_id: string
    url: string
    secret: string
    previous_secret: string | null
    previous_secret_expires_at: string | null
    event_id: string
    type: string
    occurred_at: string
    data: unknown
  }>(sql`
    WITH due AS (
      SELECT d.id FROM webhook_deliveries d
      JOIN webhooks w ON w.id = d.webhook_id
      WHERE d.status = 'pending' AND d.next_attempt_at <= ${now.toISOString()}::timestamptz
        AND w.active
      ORDER BY d.next_attempt_at
      LIMIT ${limit}
      FOR UPDATE OF d SKIP LOCKED
    )
    UPDATE webhook_deliveries d
    SET next_attempt_at = ${now.toISOString()}::timestamptz
                          + make_interval(secs => ${CLAIM_LEASE_SECONDS})
    FROM due, webhooks w, domain_events e
    WHERE d.id = due.id AND w.id = d.webhook_id AND e.id = d.event_id
    RETURNING d.id, d.attempts, w.id AS webhook_id, w.url, w.secret, w.previous_secret,
              w.previous_secret_expires_at, e.id AS event_id, e.type, e.occurred_at, e.data`)

  return result.rows.flatMap((row) => {
    const current = decryptSecret(row.secret)
    // A secret the instance can no longer decrypt (its key changed) cannot sign anything.
    if (!current) return []
    const secrets = [current]
    if (
      row.previous_secret &&
      row.previous_secret_expires_at &&
      new Date(row.previous_secret_expires_at) > now
    ) {
      const previous = decryptSecret(row.previous_secret)
      if (previous) secrets.push(previous)
    }
    return [
      {
        id: row.id,
        attempts: row.attempts,
        webhookId: row.webhook_id,
        url: row.url,
        secrets,
        event: {
          id: row.event_id,
          type: row.type,
          occurredAt: new Date(row.occurred_at),
          data: row.data,
        },
      },
    ]
  })
}

/** The request body for an event: the same bytes on every attempt. */
export function deliveryBody(event: DueDelivery['event']): string {
  return JSON.stringify({
    type: event.type,
    timestamp: event.occurredAt.toISOString(),
    data: event.data,
  })
}

/** The body this delivery's receiver understands: a message for Discord, the event otherwise. */
export async function deliveryBodyFor(
  db: Database,
  { url, event }: Pick<DueDelivery, 'url' | 'event'>,
): Promise<string> {
  if (!isDiscordWebhook(url)) return deliveryBody(event)
  return discordBody(event, await eventSubject(db, event))
}

export interface DeliveryResult {
  /** HTTP status, when the receiver answered. */
  status: number | null
  error: string | null
  /** The start of the response body. */
  response: string | null
}

/** A small spread on each delay, so retries from one outage do not arrive together. */
function withJitter(seconds: number, random = Math.random()): number {
  return Math.round(seconds * (0.9 + random * 0.2))
}

export interface RecordedOutcome {
  status: 'succeeded' | 'pending' | 'failed'
  /** Set when this failure switched the webhook off. */
  disabledWebhook?: { id: string; url: string }
}

/**
 * Records one attempt: success, a retry at the next backoff step, or giving
 * up. Also keeps the webhook's health: a success clears it, and a webhook
 * that has failed everything for three days is switched off.
 */
export async function recordDeliveryAttempt(
  db: Database,
  delivery: Pick<DueDelivery, 'id' | 'attempts' | 'webhookId'>,
  result: DeliveryResult,
  now = new Date(),
): Promise<RecordedOutcome> {
  const succeeded = result.status !== null && result.status >= 200 && result.status < 300
  const attempts = delivery.attempts + 1
  const outcome: RecordedOutcome['status'] = succeeded
    ? 'succeeded'
    : attempts >= MAX_ATTEMPTS
      ? 'failed'
      : 'pending'
  const delay = RETRY_DELAYS_SECONDS[Math.min(attempts - 1, RETRY_DELAYS_SECONDS.length - 1)]!

  await db
    .update(schema.webhookDeliveries)
    .set({
      status: outcome,
      attempts,
      lastAttemptAt: now,
      lastStatus: result.status,
      lastError: result.error?.slice(0, 500) ?? null,
      lastResponse: result.response?.slice(0, 4096) ?? null,
      nextAttemptAt:
        outcome === 'pending' ? new Date(now.getTime() + withJitter(delay) * 1000) : now,
    })
    .where(eq(schema.webhookDeliveries.id, delivery.id))

  if (succeeded) {
    await db
      .update(schema.webhooks)
      .set({ failingSince: null })
      .where(
        and(
          eq(schema.webhooks.id, delivery.webhookId),
          sql`${schema.webhooks.failingSince} IS NOT NULL`,
        ),
      )
    return { status: outcome }
  }

  // Start the failure clock if it is not running; switch off if it has run for three days.
  const [webhook] = await db
    .update(schema.webhooks)
    .set({
      failingSince: sql`COALESCE(${schema.webhooks.failingSince}, ${now.toISOString()}::timestamptz)`,
    })
    .where(eq(schema.webhooks.id, delivery.webhookId))
    .returning({
      failingSince: schema.webhooks.failingSince,
      active: schema.webhooks.active,
      url: schema.webhooks.url,
    })
  if (
    webhook?.active &&
    webhook.failingSince &&
    now.getTime() - webhook.failingSince.getTime() >= DISABLE_AFTER_MS
  ) {
    await db
      .update(schema.webhooks)
      .set({
        active: false,
        disabledReason: 'Every delivery failed for three days.',
        updatedAt: now,
      })
      .where(eq(schema.webhooks.id, delivery.webhookId))
    forgetWebhookInterest()
    return { status: outcome, disabledWebhook: { id: delivery.webhookId, url: webhook.url } }
  }
  return { status: outcome }
}

/** Wakes the worker's sender, for a retry or a ping made in the web process. */
export async function nudgeWebhookSender(db: Database): Promise<void> {
  await db.execute(sql`SELECT pg_notify(${WEBHOOK_CHANNEL}, '')`)
}

/** Sends a `webhook.ping` to one webhook, whatever events it is subscribed to. */
export async function pingWebhook(
  db: Database,
  id: string,
): Promise<{ deliveryId: string } | null> {
  const webhook = await getWebhook(db, id)
  if (!webhook) return null
  const [event] = await db
    .insert(schema.domainEvents)
    .values({
      type: 'webhook.ping',
      data: { id: webhook.id, href: `/api/v1/webhooks/${webhook.id}` },
      // Addressed to this webhook alone, so the dispatcher must not fan it out.
      dispatchedAt: new Date(),
    })
    .returning({ id: schema.domainEvents.id })
  const [delivery] = await db
    .insert(schema.webhookDeliveries)
    .values({ webhookId: id, eventId: event!.id })
    .returning({ id: schema.webhookDeliveries.id })
  await nudgeWebhookSender(db)
  return { deliveryId: delivery!.id }
}

export type WebhookDelivery = Awaited<ReturnType<typeof listDeliveries>>[number]

/** A webhook's deliveries, newest first, with a keyset on (createdAt, id). */
export function listDeliveries(
  db: Database,
  webhookId: string,
  options: { limit: number; before?: { at: Date; id: string } },
) {
  const at = sql`date_trunc('milliseconds', ${schema.webhookDeliveries.createdAt})`
  return db
    .select({
      id: schema.webhookDeliveries.id,
      status: schema.webhookDeliveries.status,
      attempts: schema.webhookDeliveries.attempts,
      nextAttemptAt: schema.webhookDeliveries.nextAttemptAt,
      lastAttemptAt: schema.webhookDeliveries.lastAttemptAt,
      lastStatus: schema.webhookDeliveries.lastStatus,
      lastError: schema.webhookDeliveries.lastError,
      lastResponse: schema.webhookDeliveries.lastResponse,
      createdAt: schema.webhookDeliveries.createdAt,
      eventId: schema.domainEvents.id,
      eventType: schema.domainEvents.type,
      occurredAt: schema.domainEvents.occurredAt,
    })
    .from(schema.webhookDeliveries)
    .innerJoin(schema.domainEvents, eq(schema.domainEvents.id, schema.webhookDeliveries.eventId))
    .where(
      and(
        eq(schema.webhookDeliveries.webhookId, webhookId),
        options.before
          ? sql`(${at} < ${options.before.at.toISOString()}::timestamptz OR (${at} = ${options.before.at.toISOString()}::timestamptz AND ${schema.webhookDeliveries.id} < ${options.before.id}))`
          : undefined,
      ),
    )
    .orderBy(desc(at), desc(schema.webhookDeliveries.id))
    .limit(options.limit)
}

/**
 * Sends a delivery again now. A failed one gets one more attempt; one still
 * pending simply goes to the front. Returns false if there is no such
 * delivery for that webhook.
 */
export async function retryDelivery(
  db: Database,
  webhookId: string,
  deliveryId: string,
): Promise<boolean> {
  const [row] = await db
    .update(schema.webhookDeliveries)
    .set({
      status: 'pending',
      nextAttemptAt: new Date(),
      // A delivery that had given up gets exactly one more try.
      attempts: sql`LEAST(${schema.webhookDeliveries.attempts}, ${MAX_ATTEMPTS - 1})`,
    })
    .where(
      and(
        eq(schema.webhookDeliveries.id, deliveryId),
        eq(schema.webhookDeliveries.webhookId, webhookId),
      ),
    )
    .returning({ id: schema.webhookDeliveries.id })
  if (!row) return false
  await nudgeWebhookSender(db)
  return true
}

/** Forgets events, and with them their deliveries, past the retention window. */
export async function pruneWebhookHistory(db: Database, now = new Date()): Promise<number> {
  const cutoff = new Date(now.getTime() - DELIVERY_RETENTION_DAYS * 24 * 60 * 60 * 1000)
  const removed = await db
    .delete(schema.domainEvents)
    .where(lt(schema.domainEvents.occurredAt, cutoff))
    .returning({ id: schema.domainEvents.id })
  return removed.length
}
