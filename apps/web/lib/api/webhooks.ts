import { ApiError } from '@pb/api'
import { getWebhook, type WebhookSummary, type WebhookDelivery } from '@pb/core'
import type { Database } from '@pb/db'
import { iso } from './handler'

export function webhookView(webhook: WebhookSummary) {
  return {
    id: webhook.id,
    url: webhook.url,
    description: webhook.description,
    events: webhook.events,
    active: webhook.active,
    disabledReason: webhook.disabledReason,
    failingSince: iso(webhook.failingSince),
    rotationEndsAt:
      webhook.previousSecretExpiresAt && webhook.previousSecretExpiresAt > new Date()
        ? webhook.previousSecretExpiresAt.toISOString()
        : null,
    createdAt: webhook.createdAt.toISOString(),
    updatedAt: webhook.updatedAt.toISOString(),
  }
}

export function deliveryView(delivery: WebhookDelivery) {
  return {
    id: delivery.id,
    status: delivery.status,
    attempts: delivery.attempts,
    event: {
      id: delivery.eventId,
      type: delivery.eventType,
      occurredAt: delivery.occurredAt.toISOString(),
    },
    nextAttemptAt: delivery.status === 'pending' ? delivery.nextAttemptAt.toISOString() : null,
    lastAttemptAt: iso(delivery.lastAttemptAt),
    lastStatus: delivery.lastStatus,
    lastError: delivery.lastError,
    lastResponse: delivery.lastResponse,
    createdAt: delivery.createdAt.toISOString(),
  }
}

export async function findWebhook(db: Database, id: string): Promise<WebhookSummary> {
  const webhook = await getWebhook(db, id)
  if (!webhook) throw new ApiError('not_found')
  return webhook
}

/** For the audit trail: a URL's host says which receiver without its path or query. */
export function webhookTarget(webhook: { id: string; url: string }) {
  let label = webhook.url
  try {
    label = new URL(webhook.url).host
  } catch {
    // Keep the URL as given.
  }
  return { type: 'webhook', id: webhook.id, label }
}
