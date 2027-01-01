import Link from 'next/link'
import { notFound, redirect } from 'next/navigation'
import { getSessionUser } from '@pb/auth'
import { can, listSpools, scannedSpoolCode } from '@pb/core'
import { getDb } from '@pb/db'
import { NotPermitted } from '@/components/shell/not-permitted'
import { PageHeader } from '@/components/shell/page-header'
import { Button } from '@/components/ui/button'
import { spoolName } from '../spool-name'
import { AttachLabel } from './attach-label'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'New label' }

/** A label nobody has used yet, straight after scanning it. */
export default async function UnusedLabelPage({ params }: { params: Promise<{ code: string }> }) {
  const user = await getSessionUser()
  if (!can(user, 'filament:view')) return <NotPermitted what="the filament library" />
  const code = scannedSpoolCode((await params).code)
  if (!code) notFound()
  const spools = await listSpools(getDb())
  const used = spools.find((s) => s.code === code)
  if (used) redirect(`/filaments/${used.id}`)
  return (
    <>
      <PageHeader title={`Label ${code}`} description="This label is not on a spool yet." />
      {can(user, 'filament:manage') ? (
        <div className="max-w-xl space-y-4">
          <Button asChild size="lg" className="w-full">
            <Link href={`/filaments?label=${code}`}>Add a new roll</Link>
          </Button>
          <AttachLabel
            code={code}
            spools={spools
              .filter((s) => !s.archived)
              .map((s) => ({ id: s.id, name: spoolName(s), code: s.code }))}
          />
        </div>
      ) : (
        <p className="text-sm text-[var(--color-ink-muted)]">
          Ask someone who can manage filaments to put it on one.
        </p>
      )}
    </>
  )
}
