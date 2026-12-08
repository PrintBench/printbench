'use server'

import { revalidatePath } from 'next/cache'
import { requireUser } from '@pb/auth'
import {
  PolicyError,
  WebhookUrlError,
  WebhookValidationError,
  assertCan,
  createWebhook,
  deleteWebhook,
  getSettings,
  getWebhook,
  pingWebhook,
  retryDelivery,
  revealWebhookSecret,
  rotateWebhookSecret,
  updateWebhook,
  type WebhookChanges,
} from '@pb/core'
import { getDb } from '@pb/db'
import { audit } from '@/lib/audit'
import { webhookTarget } from '@/lib/api/webhooks'

type Result<T = object> = ({ ok: true } & T) | { ok: false; error: string }

async function requireAdmin() {
  const user = await requireUser()
  assertCan(
    { id: user.id, role: user.role ?? null, banned: user.banned ?? false },
    'webhook:manage',
  )
  return user
}

function failure(error: unknown, fallback: string): { ok: false; error: string } {
  if (error instanceof WebhookUrlError || error instanceof WebhookValidationError) {
    return { ok: false, error: error.message }
  }
  if (error instanceof PolicyError) return { ok: false, error: 'Not permitted.' }
  console.error('[webhooks]', error)
  return { ok: false, error: fallback }
}

/** Adds a webhook and returns its signing secret, shown to the admin once here. */
export async function addWebhook(input: {
  url: string
  events: string[]
  description: string
}): Promise<Result<{ secret: string }>> {
  try {
    const user = await requireAdmin()
    const db = getDb()
    const { webhookAllowPrivateNetworks } = await getSettings(db)
    const { webhook, secret } = await createWebhook(db, {
      ...input,
      createdBy: user.id,
      allowPrivate: webhookAllowPrivateNetworks,
    })
    await audit(user, 'webhook.created', webhookTarget(webhook), { events: webhook.events })
    revalidatePath('/admin/webhooks')
    return { ok: true, secret }
  } catch (error) {
    return failure(error, 'Could not add the webhook.')
  }
}

export async function changeWebhook(id: string, changes: WebhookChanges): Promise<Result> {
  try {
    const user = await requireAdmin()
    const db = getDb()
    const { webhookAllowPrivateNetworks } = await getSettings(db)
    const updated = await updateWebhook(db, id, changes, webhookAllowPrivateNetworks)
    if (!updated) return { ok: false, error: 'That webhook no longer exists.' }
    await audit(user, 'webhook.updated', webhookTarget(updated), {
      changed: Object.keys(changes).join(', '),
    })
    revalidatePath('/admin/webhooks')
    return { ok: true }
  } catch (error) {
    return failure(error, 'Could not save the webhook.')
  }
}

export async function removeWebhook(id: string): Promise<Result> {
  try {
    const user = await requireAdmin()
    const removed = await deleteWebhook(getDb(), id)
    if (!removed) return { ok: false, error: 'That webhook no longer exists.' }
    await audit(user, 'webhook.deleted', webhookTarget({ id, url: removed.url }))
    revalidatePath('/admin/webhooks')
    return { ok: true }
  } catch (error) {
    return failure(error, 'Could not remove the webhook.')
  }
}

export async function showWebhookSecret(id: string): Promise<Result<{ secret: string }>> {
  try {
    await requireAdmin()
    const secret = await revealWebhookSecret(getDb(), id)
    if (!secret)
      return { ok: false, error: 'That secret cannot be read. Rotate it to make a new one.' }
    return { ok: true, secret }
  } catch (error) {
    return failure(error, 'Could not read the secret.')
  }
}

export async function rotateSecret(id: string): Promise<Result<{ secret: string }>> {
  try {
    const user = await requireAdmin()
    const db = getDb()
    const webhook = await getWebhook(db, id)
    const rotated = webhook ? await rotateWebhookSecret(db, id) : null
    if (!webhook || !rotated) return { ok: false, error: 'That webhook no longer exists.' }
    await audit(user, 'webhook.secret_rotated', webhookTarget(webhook), {
      previousValidUntil: rotated.previousSecretExpiresAt.toISOString(),
    })
    revalidatePath('/admin/webhooks')
    return { ok: true, secret: rotated.secret }
  } catch (error) {
    return failure(error, 'Could not rotate the secret.')
  }
}

export async function sendPing(id: string): Promise<Result> {
  try {
    await requireAdmin()
    if (!(await pingWebhook(getDb(), id)))
      return { ok: false, error: 'That webhook no longer exists.' }
    return { ok: true }
  } catch (error) {
    return failure(error, 'Could not send the test event.')
  }
}

export async function redeliver(webhookId: string, deliveryId: string): Promise<Result> {
  try {
    await requireAdmin()
    if (!(await retryDelivery(getDb(), webhookId, deliveryId))) {
      return { ok: false, error: 'That delivery is no longer kept.' }
    }
    return { ok: true }
  } catch (error) {
    return failure(error, 'Could not retry the delivery.')
  }
}
