import Link from 'next/link'
import { getSessionUser } from '@pb/auth'
import { WEBHOOK_EVENTS, can, getSettings, listDeliveries, listWebhooks } from '@pb/core'
import { getDb } from '@pb/db'
import { NotPermitted } from '@/components/shell/not-permitted'
import { PageHeader } from '@/components/shell/page-header'
import { deliveryView, webhookView } from '@/lib/api/webhooks'
import { WebhookList } from './webhook-list'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Webhooks' }

export default async function WebhooksPage() {
  const user = await getSessionUser()
  if (!can({ id: user?.id ?? '', role: user?.role ?? null }, 'webhook:manage')) {
    return <NotPermitted what="webhooks" />
  }

  const db = getDb()
  const [webhooks, settings] = await Promise.all([listWebhooks(db), getSettings(db)])
  const deliveries = await Promise.all(
    webhooks.map(async (webhook) =>
      (await listDeliveries(db, webhook.id, { limit: 10 })).map(deliveryView),
    ),
  )

  return (
    <>
      <PageHeader
        title="Webhooks"
        description="PrintBench POSTs signed events to these addresses when things change: a print logged, a model added, a spool running low. Receivers verify the signature with any Standard Webhooks library."
      />
      <p className="mb-6 text-sm text-[var(--color-ink-muted)]">
        Private network addresses are{' '}
        {settings.webhookAllowPrivateNetworks ? 'allowed' : 'not allowed'} (
        <Link href="/admin/settings" className="underline underline-offset-2">
          System settings
        </Link>
        ). Each event names its resource and gives an API path to fetch it in full.
      </p>
      <WebhookList
        webhooks={webhooks.map((webhook, index) => ({
          ...webhookView(webhook),
          deliveries: deliveries[index]!,
        }))}
        events={Object.entries(WEBHOOK_EVENTS)
          .filter(([type]) => type !== 'webhook.ping')
          .map(([type, description]) => ({ type, description }))}
      />
    </>
  )
}
