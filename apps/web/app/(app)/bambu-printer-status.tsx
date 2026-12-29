'use client'

import { useEffect, useState, useTransition } from 'react'
import { Camera, Heater, Printer, Thermometer, type LucideIcon } from 'lucide-react'
import type { BambuDashboardPrinter, BambuTemperatures } from '@pb/core/bambu-monitor'
import type { CameraTile } from '@pb/core/camera-pictures'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { cn } from '@/lib/cn'
import { demoPrinterStatus } from '@/lib/demo-printer-status'
import { requestCameraPicture } from './camera-actions'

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

type Cameras = Record<string, CameraTile>

export function BambuPrinterStatus({
  initial,
  initialCameras = {},
}: {
  initial: BambuDashboardPrinter[]
  initialCameras?: Cameras
}) {
  const [printers, setPrinters] = useState(initial)
  const [cameras, setCameras] = useState(initialCameras)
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
          setCameras({})
          return
        }
        if (!response.ok) throw new Error('Printer status unavailable')
        const data = (await response.json()) as {
          printers: BambuDashboardPrinter[]
          cameras?: Cameras
        }
        setPrinters(data.printers)
        setCameras(data.cameras ?? {})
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

  return <PrinterStatus printers={printers} cameras={cameras} unavailable={unavailable} />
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
  cameras = {},
  unavailable = false,
  simulated = false,
}: {
  printers: BambuDashboardPrinter[]
  cameras?: Cameras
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
        {printers.map(({ id, name, model, availability, snapshot, temperatures, reportAt }) => {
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
          // Readings are only current while the printer reports, so they go with its status.
          const readings =
            status !== 'unknown' &&
            availability === 'online' &&
            (temperatures?.nozzle != null || temperatures?.bed != null)
              ? temperatures
              : null
          const card = (
            <Card key={id} className={cn('min-w-0 p-4', readings && 'sm:col-span-2 lg:col-span-1')}>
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
              {showJob && cameras[id] && <CameraPicture printer={name} tile={cameras[id]} />}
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
          if (!readings) return card
          // A row of its own keeps each printer's temperatures beside its status.
          return (
            <div
              key={id}
              role="group"
              aria-label={name}
              className="col-span-full grid gap-3 sm:grid-cols-2 lg:grid-cols-3"
            >
              {card}
              <TemperatureCard
                label="Nozzle"
                printer={name}
                icon={Thermometer}
                current={readings.nozzle}
                target={readings.nozzleTarget}
              />
              <TemperatureCard
                label="Bed"
                printer={name}
                icon={Heater}
                current={readings.bed}
                target={readings.bedTarget}
              />
            </div>
          )
        })}
      </div>
    </section>
  )
}

function formatTemperature(value: number) {
  return `${Math.round(value)} °C`
}

function TemperatureCard({
  label,
  printer,
  icon: Icon,
  current,
  target,
}: {
  label: string
  printer: string
  icon: LucideIcon
  current: BambuTemperatures['nozzle']
  target: BambuTemperatures['nozzleTarget']
}) {
  return (
    <Card className="min-w-0 self-start p-4">
      <div className="flex items-start gap-3">
        <span className="flex size-9 shrink-0 items-center justify-center rounded-[var(--radius-control)] bg-[var(--color-surface-2)] text-[var(--color-ink-muted)]">
          <Icon aria-hidden className="size-4" />
        </span>
        <div className="min-w-0">
          <h3 className="text-sm font-medium">{label}</h3>
          <p className="break-words text-xs text-[var(--color-ink-muted)]">{printer}</p>
        </div>
      </div>
      <p className="mt-3 text-2xl font-semibold tabular-nums">
        {current == null ? '—' : formatTemperature(current)}
      </p>
      {target != null && (
        <p className="mt-1 text-xs tabular-nums text-[var(--color-ink-muted)]">
          {target > 0 ? `Target ${formatTemperature(target)}` : 'Heater off'}
        </p>
      )}
    </Card>
  )
}

function formatAge(iso: string, now: number) {
  const minutes = Math.max(0, Math.round((now - new Date(iso).getTime()) / 60_000))
  if (minutes < 1) return 'just now'
  if (minutes < 60) return `${minutes} min ago`
  const hours = Math.floor(minutes / 60)
  return hours < 24 ? `${hours} h ago` : `${Math.floor(hours / 24)} d ago`
}

/** The camera watching a printer: its latest picture, and a way to ask for a fresh one. */
function CameraPicture({ printer, tile }: { printer: string; tile: CameraTile }) {
  const [asked, setAsked] = useState<string | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [submitting, startTransition] = useTransition()
  const [now, setNow] = useState(() => Date.now())
  useEffect(() => {
    const timer = window.setInterval(() => setNow(Date.now()), 30_000)
    return () => window.clearInterval(timer)
  }, [])
  // A worker that never answers should not leave the button waiting for ever.
  useEffect(() => {
    if (asked === null) return
    const timer = window.setTimeout(() => setAsked(null), 2 * 60_000)
    return () => window.clearTimeout(timer)
  }, [asked])

  // Waiting lasts until a newer picture arrives, the request is cleared, or the worker gives up.
  const waiting =
    tile.pending || (asked !== null && asked === (tile.picture?.url ?? '') && !tile.problem)
  const resting = tile.restingUntil !== null && new Date(tile.restingUntil).getTime() > now

  return (
    <div className="mt-3 space-y-1.5">
      {tile.picture ? (
        <a
          href={tile.picture.fullUrl}
          target="_blank"
          rel="noreferrer"
          className="block overflow-hidden rounded-[var(--radius-control)] bg-[var(--color-surface-2)]"
        >
          {/* eslint-disable-next-line @next/next/no-img-element -- served by our own route, already sized */}
          <img
            src={tile.picture.url}
            alt={`Camera picture of ${printer}`}
            width={tile.picture.width}
            height={tile.picture.height}
            className="aspect-video h-auto w-full object-cover"
          />
        </a>
      ) : (
        <div className="flex aspect-video items-center justify-center rounded-[var(--radius-control)] bg-[var(--color-surface-2)] text-xs text-[var(--color-ink-muted)]">
          No picture yet
        </div>
      )}
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-[var(--color-ink-muted)]">
        <span className="flex items-center gap-1">
          <Camera aria-hidden className="size-3.5" />
          {tile.picture?.takenAt
            ? `Taken ${formatAge(tile.picture.takenAt, now)}`
            : tile.cameraName}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          className="ml-auto h-7 px-2"
          disabled={submitting || waiting || resting}
          onClick={() => {
            setError(null)
            startTransition(async () => {
              const result = await requestCameraPicture(tile.cameraId)
              if (result.ok) setAsked(tile.picture?.url ?? '')
              else setError(result.error)
            })
          }}
        >
          {waiting ? 'Taking a picture…' : 'Take one now'}
        </Button>
      </div>
      {(error ?? tile.problem) && (
        <p role="alert" className="text-xs text-[var(--color-danger)]">
          {error ?? tile.problem}
        </p>
      )}
    </div>
  )
}
