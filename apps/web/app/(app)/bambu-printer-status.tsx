'use client'

import { useEffect, useState } from 'react'
import { Printer } from 'lucide-react'
import type { BambuDashboardPrinter } from '@pb/core/bambu-monitor'
import { Badge } from '@/components/ui/badge'
import { Card } from '@/components/ui/card'
import { demoPrinterStatus } from '@/lib/demo-printer-status'

const REFRESH_MS = 10_000
const REFRESH_TIMEOUT_MS = 8_000

const statusLabels = {
  waiting: 'Waiting for a report',
  offline: 'Offline',
  stale: 'Status is stale',
  'sign-in-required': 'Sign-in required',
  unknown: 'Status unavailable',
  idle: 'Idle',
  preparing: 'Preparing',
  printing: 'Printing',
  paused: 'Paused',
  finished: 'Finished',
  failed: 'Failed',
} as const

function formatRemaining(minutes: number) {
  if (minutes < 60) return `${minutes} min`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest ? `${hours} h ${rest} min` : `${hours} h`
}

export function BambuPrinterStatus({ initial }: { initial: BambuDashboardPrinter[] }) {
  const [printers, setPrinters] = useState(initial)
  const [unavailable, setUnavailable] = useState(false)

  useEffect(() => {
    let pending: AbortController | undefined
    async function refresh() {
      if (document.visibilityState !== 'visible' || pending) return
      const request = new AbortController()
      pending = request
      // A request that never settles would stop every later one and leave old progress on screen.
      let timedOut = false
      const timeout = window.setTimeout(() => {
        timedOut = true
        request.abort()
      }, REFRESH_TIMEOUT_MS)
      try {
        const response = await fetch('/api/printer-status', {
          cache: 'no-store',
          signal: request.signal,
        })
        if (response.status === 401 || response.status === 403) {
          setPrinters([])
          return
        }
        if (!response.ok) throw new Error('Printer status unavailable')
        const data = (await response.json()) as { printers: BambuDashboardPrinter[] }
        setPrinters(data.printers)
        setUnavailable(false)
      } catch {
        if (timedOut || !request.signal.aborted) setUnavailable(true)
      } finally {
        window.clearTimeout(timeout)
        pending = undefined
      }
    }
    function visibilityChanged() {
      if (document.visibilityState === 'visible') void refresh()
      else pending?.abort()
    }
    const interval = window.setInterval(() => void refresh(), REFRESH_MS)
    document.addEventListener('visibilitychange', visibilityChanged)
    return () => {
      pending?.abort()
      window.clearInterval(interval)
      document.removeEventListener('visibilitychange', visibilityChanged)
    }
  }, [])

  return <PrinterStatus printers={printers} unavailable={unavailable} />
}

export function DemoPrinterStatus({ initial }: { initial: BambuDashboardPrinter }) {
  const [printer, setPrinter] = useState(initial)

  useEffect(() => {
    const interval = window.setInterval(() => setPrinter(demoPrinterStatus()), REFRESH_MS)
    return () => window.clearInterval(interval)
  }, [])

  return <PrinterStatus printers={[printer]} simulated />
}

function PrinterStatus({
  printers,
  unavailable = false,
  simulated = false,
}: {
  printers: BambuDashboardPrinter[]
  unavailable?: boolean
  simulated?: boolean
}) {
  if (printers.length === 0) return null
  return (
    <section aria-labelledby="printer-status-heading" className="mb-8">
      <div className="mb-3 flex items-center gap-2">
        <h2 id="printer-status-heading" className="text-sm font-semibold">
          Printer status
        </h2>
        {simulated && <Badge>Simulated</Badge>}
      </div>
      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
        {printers.map(({ id, name, model, availability, snapshot, reportAt }) => {
          const status = unavailable
            ? 'unknown'
            : availability === 'online'
              ? (snapshot?.state ?? 'unknown')
              : availability
          const showJob =
            status === 'preparing' ||
            status === 'printing' ||
            status === 'paused' ||
            status === 'finished' ||
            status === 'failed'
          const progress = showJob ? snapshot?.progress : null
          const remaining =
            showJob && status !== 'finished' && status !== 'failed'
              ? snapshot?.minutesRemaining
              : null
          return (
            <Card key={id} className="min-w-0 p-4">
              <div className="flex items-start gap-3">
                <span className="flex size-9 shrink-0 items-center justify-center rounded-[var(--radius-control)] bg-[var(--color-surface-2)] text-[var(--color-ink-muted)]">
                  <Printer aria-hidden className="size-4" />
                </span>
                {/* In a narrow card the badge moves below, so it cannot squeeze the name. */}
                <div className="flex min-w-0 flex-1 flex-wrap items-start gap-2">
                  <div className="min-w-0 flex-[1_1_8rem]">
                    <h3 className="break-words text-sm font-medium">{name}</h3>
                    {model && model !== name && (
                      <p className="text-xs text-[var(--color-ink-muted)]">{model}</p>
                    )}
                  </div>
                  <Badge
                    tone={
                      status === 'printing'
                        ? 'accent'
                        : status === 'failed' || status === 'sign-in-required'
                          ? 'danger'
                          : 'neutral'
                    }
                  >
                    {statusLabels[status]}
                  </Badge>
                </div>
              </div>
              {showJob && snapshot?.jobName && (
                <p className="mt-3 break-words text-sm">{snapshot.jobName}</p>
              )}
              {(progress != null || remaining != null) && (
                <div className="mt-3 space-y-1.5">
                  {progress != null && (
                    <progress
                      aria-label={`Print progress on ${name}`}
                      className="block h-2 w-full accent-[var(--color-accent)]"
                      value={progress}
                      max={100}
                    />
                  )}
                  <div className="flex flex-wrap gap-x-3 text-xs tabular-nums text-[var(--color-ink-muted)]">
                    {progress != null && <span>{progress}%</span>}
                    {remaining != null && <span>{formatRemaining(remaining)} left</span>}
                  </div>
                </div>
              )}
              {status === 'stale' && reportAt && (
                <p className="mt-3 text-xs text-[var(--color-ink-muted)]">
                  Last report{' '}
                  <time dateTime={reportAt}>
                    {new Date(reportAt).toISOString().slice(11, 16)} UTC
                  </time>
                </p>
              )}
            </Card>
          )
        })}
      </div>
    </section>
  )
}
