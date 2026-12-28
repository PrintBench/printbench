import { redirect } from 'next/navigation'
import { getSessionUser } from '@pb/auth'
import { can, getSettings, isDemoMode, queueStats } from '@pb/core'
import { countShopifyReview } from '@pb/core/shopify-orders'
import { getDb } from '@pb/db'
import { countMaintenanceDue } from '@/lib/maintenance'
import { needsFirstRunSetup } from '@/lib/setup'
import { Sidebar } from '@/components/shell/sidebar'
import { PreviewStatusProvider } from '@/components/model/preview-status-provider'
import { ActivityPanel } from '@/components/shell/activity-panel'
import { DemoBanner } from '@/components/shell/demo-banner'

export const dynamic = 'force-dynamic'

/**
 * Every page under this layout requires a session. The check lives here rather
 * than in middleware so it runs in the Node runtime with database access; each
 * mutating action re-checks permission anyway.
 */
export default async function AppLayout({ children }: { children: React.ReactNode }) {
  if (await needsFirstRunSetup()) redirect('/setup')

  const user = await getSessionUser()
  if (!user) redirect('/login')

  const db = getDb()
  const policyUser = { id: user.id, role: user.role ?? 'viewer', banned: user.banned ?? false }
  const demo = isDemoMode()

  /*
   * The counts are read here rather than inside the nav so the pills are
   * right on first paint and cost one read each per page view. Each is skipped
   * for a user who cannot see its link at all, and they run alongside the
   * settings read rather than after it.
   */
  const [{ siteName }, queue, maintenanceDue, toReview] = await Promise.all([
    getSettings(db),
    can(policyUser, 'request:create') ? queueStats(db) : null,
    can(policyUser, 'maintenance:log') ? countMaintenanceDue() : 0,
    can(policyUser, 'shopify:manage') ? countShopifyReview(db) : 0,
  ])

  // What is still to come off a printer. Done and cancelled are finished with.
  const counts = {
    ...(queue && { '/queue': queue.open }),
    '/maintenance': maintenanceDue,
    '/admin/shopify': toReview,
  }

  return (
    <div className="flex min-h-dvh flex-col lg:flex-row">
      <Sidebar
        siteName={siteName}
        counts={counts}
        // The browser cannot read PRINTBENCH_DEMO, so the sidebar's can() is told.
        user={{ ...policyUser, demo, name: user.name, email: user.email }}
      />
      <main className="min-w-0 flex-1">
        <div className="mx-auto max-w-6xl px-5 py-8 sm:px-8">
          {demo && <DemoBanner />}
          <PreviewStatusProvider>{children}</PreviewStatusProvider>
        </div>
      </main>
      <ActivityPanel />
    </div>
  )
}
