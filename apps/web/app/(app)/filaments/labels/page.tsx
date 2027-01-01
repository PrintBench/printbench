import Link from 'next/link'
import { getSessionUser } from '@pb/auth'
import { can, isLocalOnly, listSpools } from '@pb/core'
import { getDb } from '@pb/db'
import { NotPermitted } from '@/components/shell/not-permitted'
import { PageHeader } from '@/components/shell/page-header'
import { originFromRequest } from '@/lib/request-origin'
import { LabelPrinter } from './label-printer'
import { spoolName } from './spool-name'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Print spool labels' }

export default async function LabelsPage({
  searchParams,
}: {
  searchParams: Promise<Record<string, string | string[] | undefined>>
}) {
  const user = await getSessionUser()
  if (!can(user, 'filament:manage')) return <NotPermitted what="spool labels" />
  const chosen = new Set([(await searchParams).spool ?? []].flat())
  const spools = (await listSpools(getDb())).filter((s) => !s.archived || chosen.has(s.id))
  const address =
    process.env.BETTER_AUTH_URL?.trim() ||
    process.env.APP_URL?.trim() ||
    (await originFromRequest()) ||
    'http://localhost:3000'
  const origin = new URL(address).origin
  return (
    <>
      <Link
        href="/filaments"
        className="mb-4 inline-block text-sm text-[var(--color-accent)] print:hidden"
      >
        ← Filaments
      </Link>
      <PageHeader
        title="Print spool labels"
        description="Scan a label with any phone camera to open its spool."
      />
      <LabelPrinter
        origin={origin}
        localOnly={isLocalOnly(origin)}
        initialChosen={spools.filter((s) => chosen.has(s.id)).map((s) => s.id)}
        // Newest first: the rolls just added are the ones that need a label.
        spools={spools.reverse().map((s) => ({
          id: s.id,
          code: s.code,
          name: spoolName(s),
          title: s.label || s.filament.name,
          details: [
            s.label ? s.filament.name : null,
            s.filament.brand,
            s.filament.material,
            s.filament.colorName,
          ]
            .filter(Boolean)
            .join(' · '),
        }))}
      />
    </>
  )
}
