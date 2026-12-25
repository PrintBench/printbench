'use client'

import Link from 'next/link'
import type { ShopifyRule } from '@pb/core/shopify-orders'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { forget } from './actions'
import { useAction } from './use-action'

export function RuleList({ rules }: { rules: ShopifyRule[] }) {
  return (
    <Card>
      <CardHeader>
        <CardTitle>Products</CardTitle>
        <CardDescription>
          What happens when each product is ordered. Forget a choice to be asked again.
        </CardDescription>
      </CardHeader>
      <CardContent className="p-0">
        <ul className="divide-y divide-[var(--color-border)] border-t border-[var(--color-border)]">
          {rules.map((rule) => (
            <RuleRow key={rule.id} rule={rule} />
          ))}
        </ul>
      </CardContent>
    </Card>
  )
}

function RuleRow({ rule }: { rule: ShopifyRule }) {
  const { run, pending, error } = useAction()
  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-1 px-5 py-3">
      <div className="min-w-0 flex-1 basis-60">
        <div className="flex flex-wrap items-center gap-2 text-sm">
          <span className="font-medium">{rule.title}</span>
          {rule.allVariants ? (
            <Badge>Every variant</Badge>
          ) : (
            rule.variantTitle && <Badge>{rule.variantTitle}</Badge>
          )}
        </div>
        <p className="mt-0.5 text-xs text-[var(--color-ink-muted)]">
          {rule.decision === 'ignore' ? (
            'Not printed'
          ) : rule.modelPublicId ? (
            <>
              Goes in the queue as{' '}
              <Link href={`/models/${rule.modelPublicId}`} className="hover:underline">
                {rule.modelName}
              </Link>
            </>
          ) : (
            'Goes in the queue'
          )}
        </p>
        {error && <p className="mt-1 text-xs text-[var(--color-danger)]">{error}</p>}
      </div>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        disabled={pending}
        aria-label={`Forget the choice for ${rule.title}`}
        onClick={() => run(() => forget(rule.id))}
      >
        Forget
      </Button>
    </li>
  )
}
