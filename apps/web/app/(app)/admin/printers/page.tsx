import { agentStatus } from '@pb/core/agent'
import { getSessionUser } from '@pb/auth'
import { can, getSetting, listManagedPrinters } from '@pb/core'
import { readBambuMonitorSettings } from '@pb/core/bambu-monitor'
import { readBlinkSettings } from '@pb/core/blink-monitor'
import { getDb } from '@pb/db'
import { PageHeader } from '@/components/shell/page-header'
import { NotPermitted } from '@/components/shell/not-permitted'
import { readMaintenance } from '@/lib/maintenance'
import { PrinterList } from './printer-list'
import { BambuCloudSettings } from './bambu-cloud-settings'
import { BlinkCameraSettings } from './blink-camera-settings'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Printers' }

export default async function PrintersPage() {
  const user = await getSessionUser()
  const policyUser = { id: user?.id ?? '', role: user?.role ?? null, banned: user?.banned }
  if (!can(policyUser, 'printer:manage')) {
    return <NotPermitted what="printer management" />
  }

  const canConnect = can(policyUser, 'printhost:manage')
  const [printers, maintenance] = await Promise.all([
    listManagedPrinters(getDb()),
    readMaintenance(),
  ])
  const due = new Map(maintenance.map((printer) => [printer.id, printer.due]))

  return (
    <>
      <PageHeader
        title="Printers"
        description="Every printer you own. Connecting one is optional, and lets PrintBench send it files or show what it is printing."
      />

      <PrinterList
        canConnect={canConnect}
        printers={printers.map((printer) => ({
          id: printer.id,
          name: printer.name,
          manufacturer: printer.manufacturer,
          model: printer.model,
          kind: printer.kind,
          monitored: printer.monitored,
          protocol: printer.protocol,
          endpoint: printer.endpoint,
          // Only whether a key exists ever reaches the browser, never the key.
          hasApiKey: printer.hasApiKey,
          lastSeenOk: printer.lastSeenOk?.toISOString() ?? null,
          openRequests: printer.openRequests,
          prints: printer.prints,
          maintenanceDue: due.get(printer.id) ?? 0,
        }))}
      />

      {canConnect ? (
        <ConnectedServices />
      ) : (
        // An admin who may not connect anything can only be on the demo.
        <p className="mt-8 text-sm text-[var(--color-ink-muted)]">
          This public demo keeps printer addresses, Bambu Cloud and Blink cameras switched off. They
          work as normal on your own PrintBench.
        </p>
      )}
    </>
  )
}

async function ConnectedServices() {
  const db = getDb()
  const [bambu, blink, agent, retentionDays] = await Promise.all([
    readBambuMonitorSettings(db),
    readBlinkSettings(db),
    agentStatus(db),
    getSetting(db, 'cameraSnapshotRetentionDays'),
  ])
  return (
    <>
      <div className="mt-8">
        <BambuCloudSettings settings={bambu} />
      </div>

      <BlinkCameraSettings settings={blink} agent={agent} retentionDays={retentionDays} />
    </>
  )
}
