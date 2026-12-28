import Link from 'next/link'
import { redirect } from 'next/navigation'
import { getSessionUser } from '@pb/auth'
import { SLICERS, getPreferredSlicers, isDemoMode } from '@pb/core'
import { can } from '@pb/core/policy'
import { PageHeader } from '@/components/shell/page-header'
import { Card, CardDescription, CardHeader, CardTitle } from '@/components/ui/card'
import { getDb } from '@pb/db'
import { listClipperTokens } from '@pb/auth/clipper-tokens'
import { ClipperSettings } from './clipper-settings'
import { PasswordForm } from './password-form'
import { readMakerWorldCookieStatus } from './makerworld-actions'
import { MakerWorldConnectionForm } from './makerworld-connection-form'
import { SlicerForm } from './slicer-form'
import { readThingiverseTokenStatus } from './thingiverse-actions'
import { ThingiverseConnectionForm } from './thingiverse-connection-form'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Account settings' }

export default async function AccountSettingsPage() {
  /*
   * The (app) layout already sends a signed-out visitor to /login, but Next
   * renders this page alongside it rather than after it. Throwing here would
   * not change where the visitor ends up; it would only log an
   * UnauthenticatedError for every expired session that lands on this page.
   */
  const user = await getSessionUser()
  if (!user) redirect('/login')

  /*
   * Everything on this page belongs to one person: a password, a choice of
   * slicers, browser clipper tokens, and credentials for MakerWorld and Thingiverse. On the demo that
   * person is every visitor at once, so all of it is refused server-side.
   * Saying so once beats a page of forms that each fail on submit.
   */
  if (isDemoMode()) {
    return (
      <>
        <PageHeader title="Account settings" description="Signed in as the shared demo account." />
        <Card className="max-w-3xl">
          <CardHeader>
            <CardTitle>Not available in the demo</CardTitle>
            <CardDescription>
              Everyone on this demo shares {user.email}, so its password, choice of slicers, browser
              clipper and MakerWorld and Thingiverse connections are switched off here. On your own
              PrintBench they all live on this page.
            </CardDescription>
          </CardHeader>
        </Card>
      </>
    )
  }

  const canImport = can(
    { id: user.id, role: user.role ?? null, banned: user.banned ?? false },
    'file:upload',
  )
  const db = getDb()
  const [preferredSlicers, clipperTokens, connections] = await Promise.all([
    getPreferredSlicers(db, user.id),
    listClipperTokens(db, user.id),
    canImport ? Promise.all([readMakerWorldCookieStatus(), readThingiverseTokenStatus()]) : null,
  ])

  return (
    <>
      <PageHeader
        title="Account settings"
        description="Manage your PrintBench account password, slicers, browser clipper and model source connections."
      />
      <div className="max-w-3xl space-y-6">
        <PasswordForm email={user.email} />
        {/* Tokens were made here until they moved; apps' own setup guides still send people here. */}
        <p id="api-tokens" className="text-sm text-[var(--color-ink-muted)]">
          Looking for API tokens? They are on the{' '}
          <Link href="/admin/api" className="underline underline-offset-2">
            API page
          </Link>
          .
        </p>
        <SlicerForm
          slicers={SLICERS.map(({ id, label }) => ({ id, label }))}
          initialChosen={preferredSlicers}
        />
        {(canImport || clipperTokens.length > 0) && (
          <ClipperSettings initialTokens={clipperTokens} canImport={canImport} />
        )}
        {connections && (
          <>
            {connections[0].ok ? (
              <MakerWorldConnectionForm initialSaved={connections[0].saved} />
            ) : (
              <p role="alert" className="text-sm text-[var(--color-danger)]">
                {connections[0].error}
              </p>
            )}
            {connections[1].ok ? (
              <ThingiverseConnectionForm initialSaved={connections[1].saved} />
            ) : (
              <p role="alert" className="text-sm text-[var(--color-danger)]">
                {connections[1].error}
              </p>
            )}
          </>
        )}
      </div>
    </>
  )
}
