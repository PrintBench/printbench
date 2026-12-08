import { ApiError, deleteWebhook, getWebhook, updateWebhook } from '@pb/api'
import {
  deleteWebhook as removeWebhook,
  getSettings,
  updateWebhook as changeWebhook,
} from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { findWebhook, webhookTarget, webhookView } from '@/lib/api/webhooks'

export const GET = apiRoute(getWebhook, async ({ db, params }) =>
  webhookView(await findWebhook(db, params.id)),
)

export const PATCH = apiRoute(updateWebhook, async ({ db, params, body, audit }) => {
  await findWebhook(db, params.id)
  const { webhookAllowPrivateNetworks } = await getSettings(db)
  const updated = await changeWebhook(db, params.id, body, webhookAllowPrivateNetworks)
  if (!updated) throw new ApiError('not_found')
  await audit('webhook.updated', webhookTarget(updated), { changed: Object.keys(body).join(', ') })
  return webhookView(updated)
})

export const DELETE = apiRoute(deleteWebhook, async ({ db, params, audit }) => {
  const removed = await removeWebhook(db, params.id)
  if (!removed) throw new ApiError('not_found')
  await audit('webhook.deleted', webhookTarget({ id: params.id, url: removed.url }))
})
