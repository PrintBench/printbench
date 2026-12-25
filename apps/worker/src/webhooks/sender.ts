/**
 * Runs webhook delivery in the worker.
 *
 * Wakes on a Postgres NOTIFY from `emitEvent` (or a retry or ping from the
 * web tier), and every 30 seconds regardless, which is the safety net for a
 * notification missed while the connection was down and the clock that
 * fires scheduled retries. Each wake-up fans new events out to webhooks,
 * then sends whatever is due, a few at a time.
 */

import type { Pool, PoolClient } from 'pg'
import {
  SYSTEM_ACTOR,
  WEBHOOK_CHANNEL,
  claimDueDeliveries,
  deliveryBodyFor,
  dispatchEvents,
  getSettings,
  recordAudit,
  recordDeliveryAttempt,
  signatureHeader,
  type DueDelivery,
} from '@pb/core'
import type { Database } from '@pb/db'
import { sendWebhook } from './send'

const SWEEP_MS = 30_000
const BATCH = 20
const CONCURRENCY = 4

export interface SenderOptions {
  db: Database
  pool: Pool
  userAgent: string
}

/** Sends one claimed delivery and records how it went. */
export async function deliver(
  db: Database,
  delivery: DueDelivery,
  { allowPrivate, userAgent }: { allowPrivate: boolean; userAgent: string },
): Promise<void> {
  const body = await deliveryBodyFor(db, delivery)
  const timestamp = Math.floor(Date.now() / 1000)
  const result = await sendWebhook(
    {
      url: delivery.url,
      body,
      headers: {
        'user-agent': userAgent,
        // The event id, so a receiver can drop a retry of something it already has.
        'webhook-id': delivery.event.id,
        'webhook-timestamp': String(timestamp),
        'webhook-signature': signatureHeader(delivery.secrets, delivery.event.id, timestamp, body),
      },
    },
    { allowPrivate },
  )
  const outcome = await recordDeliveryAttempt(db, delivery, result)
  // Only the host is logged or audited: the path is often the credential, as
  // in a Discord or Home Assistant webhook URL.
  const { host } = new URL(delivery.url)
  if (outcome.status !== 'succeeded') {
    console.warn(
      `[webhooks] ${delivery.event.type} to ${host} failed ` +
        `(attempt ${delivery.attempts + 1}): ${result.error ?? `HTTP ${result.status}`}`,
    )
  }
  if (outcome.disabledWebhook) {
    console.warn(`[webhooks] turned off the webhook to ${host}: failing for three days`)
    await recordAudit(db, {
      action: 'webhook.disabled',
      actor: SYSTEM_ACTOR,
      target: {
        type: 'webhook',
        id: outcome.disabledWebhook.id,
        label: host,
      },
      detail: { reason: 'Every delivery failed for three days.' },
      outcome: 'failure',
    })
  }
}

/** One pass: fan out new events, then send everything due. */
export async function pumpWebhooks(db: Database, userAgent: string): Promise<number> {
  while ((await dispatchEvents(db)) > 0) {
    // Keep going until the outbox is drained.
  }
  const { webhookAllowPrivateNetworks: allowPrivate } = await getSettings(db)
  let sent = 0
  for (;;) {
    const due = await claimDueDeliveries(db, BATCH)
    for (let start = 0; start < due.length; start += CONCURRENCY) {
      await Promise.all(
        due
          .slice(start, start + CONCURRENCY)
          .map((delivery) => deliver(db, delivery, { allowPrivate, userAgent })),
      )
    }
    sent += due.length
    if (due.length < BATCH) return sent
  }
}

/** Starts listening and sweeping. Returns a function that stops both. */
export function startWebhookSender({ db, pool, userAgent }: SenderOptions): () => Promise<void> {
  let running = true
  let busy: Promise<void> | null = null
  let again = false
  let client: PoolClient | null = null

  const pump = () => {
    if (!running) return
    if (busy) {
      again = true
      return
    }
    busy = pumpWebhooks(db, userAgent)
      .then(() => undefined)
      .catch((error) => console.error('[webhooks] delivery pass failed:', error))
      .finally(() => {
        busy = null
        if (again && running) {
          again = false
          pump()
        }
      })
  }

  const listen = async () => {
    try {
      client = await pool.connect()
      client.on('notification', pump)
      client.on('error', (error) => {
        console.error('[webhooks] listener connection lost:', error.message)
        client?.release(true)
        client = null
        if (running) setTimeout(() => void listen(), 5000)
      })
      await client.query(`LISTEN ${WEBHOOK_CHANNEL}`)
    } catch (error) {
      console.error('[webhooks] could not listen for events:', error)
      client?.release(true)
      client = null
      if (running) setTimeout(() => void listen(), 5000)
    }
  }

  void listen()
  const sweep = setInterval(pump, SWEEP_MS)
  pump()

  return async () => {
    running = false
    clearInterval(sweep)
    await busy
    if (client) {
      await client.query(`UNLISTEN ${WEBHOOK_CHANNEL}`).catch(() => undefined)
      client.release()
      client = null
    }
  }
}
