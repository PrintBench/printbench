'use client'

import { useState } from 'react'
import { Printer } from 'lucide-react'
import type { ShopifyReviewItem } from '@pb/core/shopify-orders'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { ModelPicker, type PickedModel } from '../../queue/model-picker'
import { decide } from './actions'
import { useAction } from './use-action'

/** Enough orders to recognise a product by; the count says how many more there are. */
const ORDERS_SHOWN = 5

export function ReviewList({ items }: { items: ShopifyReviewItem[] }) {
  return (
    <Card className="mb-6">
      <CardHeader>
        <CardTitle>To review</CardTitle>
        <CardDescription>
          {items.length > 0
            ? 'Products ordered for the first time. Choose once, and later orders follow the same choice.'
            : 'Nothing to review. A product ordered for the first time waits here until you say whether you print it.'}
        </CardDescription>
      </CardHeader>
      {items.length > 0 && (
        <CardContent className="p-0">
          <ul className="divide-y divide-[var(--color-border)] border-t border-[var(--color-border)]">
            {items.map((item) => (
              <ReviewRow key={item.lineId} item={item} />
            ))}
          </ul>
        </CardContent>
      )}
    </Card>
  )
}

function ReviewRow({ item }: { item: ShopifyReviewItem }) {
  const { run, pending, error } = useAction()
  const [linking, setLinking] = useState(false)
  const [model, setModel] = useState<PickedModel | null>(null)
  const [allVariants, setAllVariants] = useState(false)
  const name = item.variantTitle ? `${item.title}, ${item.variantTitle}` : item.title
  const more = item.orders.length - ORDERS_SHOWN

  const choose = (decision: 'print' | 'ignore') =>
    run(() => decide(item.lineId, { decision, modelId: model?.id ?? null, allVariants }))

  return (
    <li className="flex flex-wrap items-start gap-x-6 gap-y-3 px-5 py-4">
      <div className="min-w-0 flex-1 basis-72">
        <div className="flex flex-wrap items-center gap-2">
          <span className="text-sm font-medium">{item.title}</span>
          {item.variantTitle && <Badge>{item.variantTitle}</Badge>}
          {item.quantity > 1 && <Badge>×{item.quantity}</Badge>}
        </div>
        <ul className="mt-1 space-y-0.5 text-xs text-[var(--color-ink-muted)]">
          {item.orders.slice(0, ORDERS_SHOWN).map((order, index) => (
            <li key={index} className="break-words">
              {[
                order.name,
                order.customerName,
                order.quantity > 1 && `×${order.quantity}`,
                order.details?.replaceAll('\n', ' · '),
              ]
                .filter(Boolean)
                .join(' · ')}
            </li>
          ))}
          {more > 0 && (
            <li>
              and {more} more {more === 1 ? 'order' : 'orders'}
            </li>
          )}
        </ul>
        {item.sku && <p className="mt-1 text-xs text-[var(--color-ink-faint)]">SKU {item.sku}</p>}
        {!item.remembered && (
          <p className="mt-1 text-xs text-[var(--color-ink-muted)]">
            Not one of the shop’s products, so this choice is only for this order.
          </p>
        )}
      </div>

      <div className="w-full space-y-2 sm:w-80">
        {linking ? (
          <div>
            <label
              htmlFor={`model-${item.lineId}`}
              className="mb-1 block text-xs font-medium text-[var(--color-ink-muted)]"
            >
              Model to print
            </label>
            <ModelPicker
              id={`model-${item.lineId}`}
              value={model}
              initialQuery={item.title}
              onChange={setModel}
            />
          </div>
        ) : (
          <button
            type="button"
            className="text-xs text-[var(--color-accent)] hover:underline"
            aria-label={`Link ${name} to a model`}
            onClick={() => setLinking(true)}
          >
            Link to a model
          </button>
        )}
        {item.variantTitle && item.remembered && (
          <label className="flex items-center gap-2 text-xs">
            <input
              type="checkbox"
              className="size-4 accent-[var(--color-accent)]"
              checked={allVariants}
              disabled={pending}
              onChange={(event) => setAllVariants(event.currentTarget.checked)}
            />
            Same for every variant of this product
          </label>
        )}
        <div className="flex gap-2">
          <Button
            type="button"
            size="sm"
            disabled={pending}
            aria-label={`Print ${name}`}
            onClick={() => choose('print')}
          >
            <Printer />
            Print this
          </Button>
          <Button
            type="button"
            size="sm"
            variant="ghost"
            disabled={pending}
            aria-label={`Ignore ${name}`}
            onClick={() => choose('ignore')}
          >
            Not printed
          </Button>
        </div>
        {error && (
          <p role="alert" className="text-xs text-[var(--color-danger)]">
            {error}
          </p>
        )}
      </div>
    </li>
  )
}
