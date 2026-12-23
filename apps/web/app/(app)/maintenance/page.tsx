import Link from 'next/link'
import { Printer } from 'lucide-react'
import { getSessionUser } from '@pb/auth'
import { can } from '@pb/core'
import { PageHeader } from '@/components/shell/page-header'
import { NotPermitted } from '@/components/shell/not-permitted'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { readMaintenance } from '@/lib/maintenance'
import { PrinterTasks } from './printer-tasks'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Maintenance' }

export default async function MaintenancePage() {
  const user = await getSessionUser()
  const policyUser = { id: user?.id ?? '', role: user?.role ?? null, banned: user?.banned }
  if (!can(policyUser, 'maintenance:log')) return <NotPermitted what="printer maintenance" />

  const canManage = can(policyUser, 'printer:manage')
  const printers = await readMaintenance()
  // The sort keeps names in order among printers with as much to do.
  const scheduled = printers
    .filter((printer) => printer.schedule)
    .sort((a, b) => b.due - a.due || b.soon - a.soon)
  const others = printers.filter((printer) => !printer.schedule)

  return (
    <>
      <PageHeader
        title="Maintenance"
        description="What each printer is due, from its maker’s recommendations."
      />

      {printers.length === 0 && (
        <EmptyState
          icon={<Printer />}
          title="No printers yet"
          description={
            canManage
              ? 'Add your printers with their make and model, and PrintBench will say what maintenance they need and when.'
              : 'Once an admin adds the printers here, this page will say what maintenance they need and when.'
          }
          action={
            canManage ? (
              <Button asChild>
                <Link href="/admin/printers">Add a printer</Link>
              </Button>
            ) : undefined
          }
        />
      )}

      <div className="space-y-6">
        {scheduled.map((printer) => (
          <PrinterTasks
            key={printer.id}
            printer={printer}
            userId={policyUser.id}
            canManage={canManage}
          />
        ))}
      </div>

      {others.length > 0 && (
        <section className="mt-8" aria-labelledby="no-schedule">
          <h2 id="no-schedule" className="text-sm font-semibold">
            Without a schedule
          </h2>
          <p className="mt-1 max-w-prose text-sm text-[var(--color-ink-muted)]">
            PrintBench has maintenance schedules for Bambu Lab printers so far, and matches them by
            make and model.
            {canManage && (
              <>
                {' '}
                If one of these is a Bambu Lab, choose its model on the{' '}
                <Link href="/admin/printers" className="underline underline-offset-2">
                  Printers
                </Link>{' '}
                page.
              </>
            )}
          </p>
          <ul className="mt-3 flex flex-wrap gap-x-5 gap-y-1 text-sm">
            {others.map((printer) => (
              <li key={printer.id}>
                {printer.name}{' '}
                <span className="text-[var(--color-ink-faint)]">
                  {[printer.manufacturer, printer.model].filter(Boolean).join(' ') || 'no model'}
                </span>
              </li>
            ))}
          </ul>
        </section>
      )}
    </>
  )
}
