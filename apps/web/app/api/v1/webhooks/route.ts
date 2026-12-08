import { createWebhook, listWebhooks } from '@pb/api'
import { createWebhook as addWebhook, getSettings, listWebhooks as allWebhooks } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { webhookTarget, webhookView } from '@/lib/api/webhooks'

// An instance has a handful of webhooks, so this is always one page.
export const GET = apiRoute(listWebhooks, async ({ db }) => ({
  data: (await allWebhooks(db)).map(webhookView),
}))

export const POST = apiRoute(createWebhook, async ({ db, body, user, audit, setLocation }) => {
  const { webhookAllowPrivateNetworks } = await getSettings(db)
  // The secret is generated and stored encrypted; an admin reveals it in the UI.
  const { webhook } = await addWebhook(db, {
    url: body.url,
    events: body.events,
    description: body.description,
    createdBy: user!.id,
    allowPrivate: webhookAllowPrivateNetworks,
  })
  await audit('webhook.created', webhookTarget(webhook), { events: webhook.events })
  setLocation(`/api/v1/webhooks/${webhook.id}`)
  return webhookView(webhook)
})
