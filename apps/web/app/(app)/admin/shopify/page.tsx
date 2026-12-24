import { can } from '@pb/core'
import { getSessionUser } from '@pb/auth'
import { listShopifyReview, listShopifyRules, readShopifySettings } from '@pb/core/shopify-orders'
import { getDb } from '@pb/db'
import { NotPermitted } from '@/components/shell/not-permitted'
import { PageHeader } from '@/components/shell/page-header'
import { ReviewList } from './review-list'
import { RuleList } from './rule-list'
import { ShopSettings } from './shop-settings'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Shopify orders' }

/**
 * An admin connects the shop. Deciding what gets printed is working the queue,
 * so once there is a shop anyone who runs the queue can do that part.
 */
export default async function ShopifyPage() {
  const user = await getSessionUser()
  const policyUser = { id: user?.id ?? '', role: user?.role ?? null, banned: user?.banned }
  const canManage = can(policyUser, 'shopify:manage')
  if (!canManage && !can(policyUser, 'request:manage')) {
    return <NotPermitted what="Shopify orders" />
  }

  const db = getDb()
  const [settings, items, rules] = await Promise.all([
    readShopifySettings(db),
    listShopifyReview(db),
    listShopifyRules(db),
  ])
  if (!settings && !canManage) return <NotPermitted what="Shopify orders" />

  return (
    <>
      <PageHeader
        title="Shopify orders"
        description="Put what your shop sells into the print queue."
      />
      <ShopSettings settings={settings} canManage={canManage} />
      {settings && <ReviewList items={items} />}
      {settings && rules.length > 0 && <RuleList rules={rules} />}
    </>
  )
}
