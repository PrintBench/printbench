'use client'

import { useEffect, useState } from 'react'
import { useRouter } from 'next/navigation'
import { RefreshCw } from 'lucide-react'
import type { ShopifySettings } from '@pb/core/shopify-orders'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { LocalTime } from '@/components/ui/local-time'
import { checkNow, chooseNames, connectShop, disconnectShop } from './actions'
import { useAction } from './use-action'

const DOCS_URL = 'https://docs.printbench.app/admin/shopify'
/** How often the page looks again while a check is running. */
const CHECKING_REFRESH_MS = 3_000

const STATUS = {
  ok: 'Connected',
  'sign-in-required': 'Reconnect needed',
  unreachable: 'Last check failed',
  'worker-stopped': 'Worker not responding',
} as const

export function ShopSettings({
  settings,
  canManage,
}: {
  settings: ShopifySettings | null
  canManage: boolean
}) {
  const router = useRouter()
  const { run, pending, error } = useAction()
  const [editing, setEditing] = useState(false)
  const checking = settings?.checking ?? false

  useEffect(() => {
    if (!checking) return
    const timer = window.setInterval(() => router.refresh(), CHECKING_REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [checking, router])

  function connect(data: FormData) {
    run(
      () =>
        connectShop({
          shop: String(data.get('shop') ?? ''),
          clientId: String(data.get('client-id') ?? ''),
          clientSecret: String(data.get('client-secret') ?? ''),
        }),
      () => setEditing(false),
    )
  }

  return (
    <Card className="mb-6" id="shopify-shop">
      <CardHeader>
        <div className="flex flex-wrap items-center gap-2">
          <CardTitle>{settings?.shopName ?? 'Connect a shop'}</CardTitle>
          <Badge>Beta</Badge>
          {settings && (
            <Badge role="status" tone={settings.status === 'ok' ? 'accent' : 'danger'}>
              {STATUS[settings.status]}
            </Badge>
          )}
        </div>
        <CardDescription>
          {settings
            ? `${settings.shopDomain}. PrintBench checks for orders every five minutes, and never changes anything in Shopify.`
            : 'Paid orders are read from Shopify and added to the print queue. PrintBench never changes anything in Shopify.'}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        {settings && (
          <div className="flex flex-wrap items-center gap-2">
            <Button
              type="button"
              variant="secondary"
              size="sm"
              disabled={pending || checking}
              onClick={() => run(checkNow)}
            >
              <RefreshCw className={checking ? 'animate-spin' : undefined} />
              {checking ? 'Checking…' : 'Check now'}
            </Button>
            {canManage && (
              <>
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  disabled={pending}
                  onClick={() => setEditing(true)}
                >
                  Reconnect
                </Button>
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={pending}
                  onClick={() => {
                    if (
                      confirm(
                        'Disconnect this shop? The saved sign-in and any orders waiting for review are removed. Requests already in the queue stay.',
                      )
                    )
                      run(disconnectShop, () => setEditing(false))
                  }}
                >
                  Disconnect
                </Button>
              </>
            )}
            <span className="text-xs text-[var(--color-ink-muted)]">
              {settings.lastSyncAt ? (
                <>
                  Last checked <LocalTime value={settings.lastSyncAt} />
                </>
              ) : (
                'Not checked yet'
              )}
            </span>
          </div>
        )}
        {settings?.status === 'worker-stopped' && (
          <p className="text-sm text-[var(--color-danger)]">
            The background worker isn’t responding, so no orders are being read. Check that it is
            running, and look at its log.
          </p>
        )}
        {settings?.lastError && settings.status !== 'ok' && (
          <p className="text-sm text-[var(--color-danger)]">{settings.lastError}</p>
        )}

        {canManage && (!settings || editing) && (
          <form
            className="space-y-3"
            // Not `action`, which empties the form even when the shop was refused.
            onSubmit={(event) => {
              event.preventDefault()
              connect(new FormData(event.currentTarget))
            }}
          >
            <div className="grid max-w-3xl gap-3 sm:grid-cols-3">
              <label className="space-y-1 text-sm font-medium">
                <span>Shop address</span>
                <Input
                  name="shop"
                  placeholder="your-shop.myshopify.com"
                  defaultValue={settings?.shopDomain}
                  autoComplete="off"
                  maxLength={200}
                  required
                  disabled={pending}
                />
              </label>
              <label className="space-y-1 text-sm font-medium">
                <span>Client ID</span>
                <Input
                  name="client-id"
                  defaultValue={settings?.clientId}
                  autoComplete="off"
                  maxLength={200}
                  required
                  disabled={pending}
                />
              </label>
              <label className="space-y-1 text-sm font-medium">
                <span>Client secret</span>
                <Input
                  name="client-secret"
                  type="password"
                  autoComplete="off"
                  maxLength={500}
                  required
                  disabled={pending}
                />
              </label>
            </div>
            <div className="flex gap-2">
              <Button type="submit" size="sm" disabled={pending}>
                {pending ? 'Connecting…' : 'Connect shop'}
              </Button>
              {settings && (
                <Button
                  type="button"
                  variant="ghost"
                  size="sm"
                  disabled={pending}
                  onClick={() => setEditing(false)}
                >
                  Cancel
                </Button>
              )}
            </div>
            <p className="max-w-3xl text-xs text-[var(--color-ink-muted)]">
              The ID and secret come from a small app you make for your own shop in Shopify’s Dev
              Dashboard, with the read_orders and read_products permissions.{' '}
              <a href={DOCS_URL} target="_blank" rel="noreferrer" className="underline">
                How to make one
              </a>
              . The secret is stored encrypted.
            </p>
          </form>
        )}

        {settings && canManage && (
          <label className="flex max-w-3xl items-start gap-2 text-sm">
            <input
              type="checkbox"
              className="mt-0.5 size-4 accent-[var(--color-accent)]"
              checked={settings.importNames}
              disabled={pending}
              onChange={(event) => {
                const next = event.currentTarget.checked
                run(() => chooseNames(next))
              }}
            />
            <span>
              <span className="font-medium">Add customers’ names to People</span>
              <span className="block text-xs text-[var(--color-ink-muted)]">
                Everyone who can sign in can see names on the queue. When this is off, requests only
                show the order number. Customers who share a name share one entry in People.
              </span>
            </span>
          </label>
        )}
        {settings?.namesProblem && (
          <p className="max-w-3xl text-sm text-[var(--color-danger)]">
            {settings.namesProblem === 'scope'
              ? 'Names are missing because the Shopify app does not have the read_customers permission.'
              : 'Shopify withheld customers’ names. Check the app’s protected customer data access, and that the shop’s Shopify plan includes names.'}
          </p>
        )}

        {error && (
          <p role="alert" className="text-sm text-[var(--color-danger)]">
            {error}
          </p>
        )}
      </CardContent>
    </Card>
  )
}
