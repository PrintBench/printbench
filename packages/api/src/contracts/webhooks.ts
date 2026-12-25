/**
 * Webhooks: where PrintBench sends events, and how those sends went.
 *
 * Admin-only. Signing secrets never travel over the API, in either
 * direction: an admin reveals or rotates one in Admin → Webhooks, the way API
 * tokens are only ever shown to a person in Settings. Everything else about
 * a webhook can be managed here.
 */

import { z } from 'zod'
import { WEBHOOK_EVENT_TYPES, WEBHOOK_EVENTS } from '@pb/core/webhook-events'
import { defineContract } from '../contract'
import { pageQuerySchema, pageSchema } from '../pagination'
import { uuidParam } from './common'

const access = { scope: 'webhook:manage', action: 'webhook:manage' } as const

const eventTypes = WEBHOOK_EVENT_TYPES as [string, ...string[]]
const eventChoice = z.enum(['*', ...eventTypes])

export const webhookSchema = z
  .object({
    id: z.uuid(),
    /** Where events are POSTed. */
    url: z.string(),
    description: z.string().nullable(),
    /** Event types it receives, or `["*"]` for all. */
    events: z.array(z.string()),
    active: z.boolean(),
    /** Why PrintBench switched it off, such as three days of failed deliveries. */
    disabledReason: z.string().nullable(),
    /** Since when every delivery has failed; null while healthy. */
    failingSince: z.iso.datetime().nullable(),
    /** Until when the previous signing key also signs, after a rotation. */
    rotationEndsAt: z.iso.datetime().nullable(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  })
  .meta({ id: 'Webhook' })

export const webhookDeliverySchema = z
  .object({
    id: z.uuid(),
    /** `pending` until it succeeds or runs out of attempts. */
    status: z.enum(['pending', 'succeeded', 'failed']),
    attempts: z.number().int(),
    event: z.object({ id: z.uuid(), type: z.string(), occurredAt: z.iso.datetime() }),
    /** When the next attempt is due, while pending. */
    nextAttemptAt: z.iso.datetime().nullable(),
    lastAttemptAt: z.iso.datetime().nullable(),
    /** HTTP status of the last answer; null when there was none. */
    lastStatus: z.number().int().nullable(),
    lastError: z.string().nullable(),
    /** The first 4 KiB of the last answer. */
    lastResponse: z.string().nullable(),
    createdAt: z.iso.datetime(),
  })
  .meta({ id: 'WebhookDelivery' })

const webhookBody = z.object({
  url: z.url({ protocol: /^https?$/ }).max(2000),
  /** Event types, or `["*"]` for every event, including ones added later. */
  events: z.array(eventChoice).min(1).max(100),
  description: z.string().max(200).nullable().optional(),
})

export const listWebhooks = defineContract({
  id: 'listWebhooks',
  method: 'GET',
  path: '/webhooks',
  tag: 'Webhooks',
  summary: 'List webhooks',
  access,
  response: z.object({ data: z.array(webhookSchema) }),
})

export const createWebhook = defineContract({
  id: 'createWebhook',
  method: 'POST',
  path: '/webhooks',
  tag: 'Webhooks',
  summary: 'Add a webhook',
  description:
    'Events are POSTed to `url` in the Standard Webhooks format, signed with a secret ' +
    'the instance generates. An admin reveals the secret in Admin → Webhooks; it is never ' +
    'sent over the API. Addresses on private networks are refused when the ' +
    '`webhookAllowPrivateNetworks` setting is off, and link-local and cloud metadata ' +
    'addresses always are.',
  access,
  bodyExample: {
    url: 'https://example.com/hooks/printbench',
    events: ['print.logged', 'queue.created'],
    description: 'Workshop dashboard',
  },
  body: webhookBody,
  response: webhookSchema,
  status: 201,
  audited: true,
  idempotent: true,
})

export const getWebhook = defineContract({
  id: 'getWebhook',
  method: 'GET',
  path: '/webhooks/{id}',
  tag: 'Webhooks',
  summary: 'Get a webhook',
  access,
  params: uuidParam,
  response: webhookSchema,
})

export const updateWebhook = defineContract({
  id: 'updateWebhook',
  method: 'PATCH',
  path: '/webhooks/{id}',
  tag: 'Webhooks',
  summary: 'Change a webhook',
  description: 'Setting `active` to true also clears a reason PrintBench switched it off for.',
  access,
  params: uuidParam,
  bodyExample: { events: ['*'] },
  body: webhookBody.partial().extend({ active: z.boolean().optional() }),
  response: webhookSchema,
  audited: true,
})

export const deleteWebhook = defineContract({
  id: 'deleteWebhook',
  method: 'DELETE',
  path: '/webhooks/{id}',
  tag: 'Webhooks',
  summary: 'Remove a webhook and its delivery log',
  access,
  params: uuidParam,
  audited: true,
})

export const pingWebhook = defineContract({
  id: 'pingWebhook',
  method: 'POST',
  path: '/webhooks/{id}/ping',
  tag: 'Webhooks',
  summary: 'Send a test event',
  description:
    'Sends `webhook.ping` to this webhook alone, whatever it is subscribed to. Follow the ' +
    'delivery to see how the receiver answered.',
  access,
  params: uuidParam,
  response: z.object({ deliveryId: z.uuid() }),
  status: 202,
})

export const listWebhookDeliveries = defineContract({
  id: 'listWebhookDeliveries',
  method: 'GET',
  path: '/webhooks/{id}/deliveries',
  tag: 'Webhooks',
  summary: 'Recent deliveries',
  description: 'Newest first. Kept for 30 days.',
  access,
  params: uuidParam,
  query: pageQuerySchema,
  response: pageSchema(webhookDeliverySchema),
})

export const retryWebhookDelivery = defineContract({
  id: 'retryWebhookDelivery',
  method: 'POST',
  path: '/webhooks/{id}/deliveries/{deliveryId}/retry',
  tag: 'Webhooks',
  summary: 'Send a delivery again now',
  description: 'A delivery that had given up gets one more attempt.',
  access,
  params: z.object({ id: z.uuid(), deliveryId: z.uuid() }),
  status: 202,
  response: z.object({ deliveryId: z.uuid() }),
})

export const listWebhookEvents = defineContract({
  id: 'listWebhookEvents',
  method: 'GET',
  path: '/webhook-events',
  tag: 'Webhooks',
  summary: 'The events a webhook can receive',
  description:
    'Every event has `type`, `timestamp` and `data`. `data` names the resource (`id`, and ' +
    'often `publicId` or `libraryId`) and gives `href`, the API path that returns it in ' +
    'full, so a receiver fetches the current state with a token. Deleted resources have no ' +
    '`href`. Events may arrive out of order and, rarely, twice: use `webhook-id` to drop ' +
    'repeats.',
  access,
  response: z.object({
    data: z.array(z.object({ type: z.string(), description: z.string() })),
  }),
})

export function webhookEventCatalogue() {
  return Object.entries(WEBHOOK_EVENTS).map(([type, description]) => ({ type, description }))
}
