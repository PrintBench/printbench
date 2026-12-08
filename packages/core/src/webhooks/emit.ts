/**
 * Writing events to the outbox.
 *
 * `emitEvent` is called next to the change it describes, by whichever process
 * made the change. It inserts a `domain_events` row and nudges the worker
 * with a NOTIFY, which Postgres only delivers once the surrounding
 * transaction commits, so a change that rolls back sends nothing.
 *
 * Emitting must never break the change it reports: a failure is logged and
 * swallowed. And an instance with no webhook pays almost nothing, because
 * which event types anyone listens for is cached for a short while.
 */

import { sql } from 'drizzle-orm'
import { schema, type Database } from '@pb/db'
import type { WebhookEventType } from './event-types'

/** The channel the worker listens on for new events and retries. */
export const WEBHOOK_CHANNEL = 'pb_webhooks'

/** How long a process trusts its idea of which events anyone wants. */
const INTEREST_TTL_MS = 30_000

let interest: { types: ReadonlySet<string>; at: number } | null = null

/**
 * Forget the cached interest, after a webhook is added, changed or removed.
 * Only reaches this process: the other one catches up within the TTL.
 */
export function forgetWebhookInterest(): void {
  interest = null
}

async function wantedTypes(db: EventDb): Promise<ReadonlySet<string>> {
  if (interest && Date.now() - interest.at < INTEREST_TTL_MS) return interest.types
  const rows = await db
    .select({ events: schema.webhooks.events })
    .from(schema.webhooks)
    .where(sql`${schema.webhooks.active}`)
  interest = { types: new Set(rows.flatMap((row) => row.events)), at: Date.now() }
  return interest.types
}

export interface EventData {
  /** The resource the event is about. */
  id: string
  /** The API path that returns the resource, when it still exists. */
  href?: string
  [field: string]: unknown
}

/** A database or an open transaction: inside one, the event commits or rolls back with the change. */
export type EventDb = Pick<Database, 'select' | 'insert' | 'execute'>

/** Models are addressed by their public id in the API. */
export function modelHref(publicId: string): string {
  return `/api/v1/models/${publicId}`
}

export function libraryHref(id: string): string {
  return `/api/v1/libraries/${id}`
}

/** Records an event for webhooks, if any webhook wants it. Never throws. */
export async function emitEvent(
  db: EventDb,
  type: WebhookEventType,
  data: EventData,
): Promise<void> {
  try {
    const wanted = await wantedTypes(db)
    if (!wanted.has(type) && !wanted.has('*')) return
    await db.insert(schema.domainEvents).values({ type, data })
    await db.execute(sql`SELECT pg_notify(${WEBHOOK_CHANNEL}, '')`)
  } catch (error) {
    console.error('[webhooks] could not record', type, error)
  }
}
