'use client'

import { useState, useTransition } from 'react'
import Link from 'next/link'
import type { Route } from 'next'
import { useRouter } from 'next/navigation'
import {
  CheckCircle2,
  Loader2,
  Pencil,
  Plug,
  Plus,
  Printer,
  Search,
  Trash2,
  XCircle,
} from 'lucide-react'
import type { PrintHostProtocol } from '@pb/core'
import { findCatalogPrinter, type PrinterKind } from '@pb/core/printers'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Card, CardContent } from '@/components/ui/card'
import { Badge } from '@/components/ui/badge'
import { EmptyState } from '@/components/ui/empty-state'
import { removePrinter, testPrinter } from './actions'
import { PROTOCOLS, PrinterForm } from './printer-form'

export interface PrinterView {
  id: string
  name: string
  manufacturer: string | null
  model: string | null
  kind: PrinterKind
  monitored: boolean
  protocol: PrintHostProtocol | null
  endpoint: string | null
  hasApiKey: boolean
  lastSeenOk: string | null
  openRequests: number
  prints: number
  maintenanceDue: number
}

/** Fewer than this are quicker to look through than to search. */
const SEARCH_FROM = 8

/** "Bambu Lab P1S · 256 × 256 × 256 mm", with whatever of that is known. */
function describe(printer: PrinterView): string {
  const make = [printer.manufacturer, printer.model].filter(Boolean).join(' ')
  const size = findCatalogPrinter(printer.manufacturer, printer.model)?.buildVolumeMm
  return [make, size && `${size.map((side) => Math.round(side)).join(' × ')} mm`]
    .filter(Boolean)
    .join(' · ')
}

export function PrinterList({
  printers,
  canConnect,
}: {
  printers: PrinterView[]
  /** False on the demo, where a printer may be listed but not given an address. */
  canConnect: boolean
}) {
  const router = useRouter()
  const [adding, setAdding] = useState(false)
  const [editing, setEditing] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const [probe, setProbe] = useState<Record<string, { ok: boolean | null; text: string }>>({})
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  function test(printer: PrinterView) {
    setProbe((current) => ({ ...current, [printer.id]: { ok: null, text: 'Checking…' } }))
    startTransition(async () => {
      const result = await testPrinter(printer.id)
      const text = result.ok
        ? `Reachable${result.version ? `: ${result.version}` : ''}${result.state ? ` (${result.state})` : ''}`
        : result.error
      setProbe((current) => ({ ...current, [printer.id]: { ok: result.ok, text } }))
      router.refresh()
    })
  }

  function remove(printer: PrinterView) {
    if (!confirm(`Remove ${printer.name}? Queue requests and print history keep its name.`)) return
    setError(null)
    startTransition(async () => {
      const result = await removePrinter(printer.id)
      if (!result.ok) setError(result.error)
      router.refresh()
    })
  }

  const words = query.trim().toLowerCase().split(/\s+/).filter(Boolean)
  const shown = printers.filter((printer) => {
    const text =
      `${printer.name} ${printer.manufacturer ?? ''} ${printer.model ?? ''}`.toLowerCase()
    return words.every((word) => text.includes(word))
  })
  const form = (printer: PrinterView | null) => {
    const close = () => {
      setAdding(false)
      setEditing(null)
    }
    return (
      <PrinterForm
        printer={printer}
        printers={printers}
        canConnect={canConnect}
        onCancel={close}
        onDone={() => {
          // What was said about the old address no longer applies.
          if (printer) setProbe(({ [printer.id]: _stale, ...rest }) => rest)
          close()
          router.refresh()
        }}
      />
    )
  }

  return (
    <section className="space-y-4" aria-label="Your printers">
      {!adding && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            size="sm"
            onClick={() => {
              setEditing(null)
              setAdding(true)
            }}
          >
            <Plus />
            Add a printer
          </Button>
          {printers.length >= SEARCH_FROM && (
            <div className="relative ml-auto w-full sm:w-64">
              <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-[var(--color-ink-faint)]" />
              <Input
                type="search"
                aria-label="Search printers"
                value={query}
                onChange={(event) => setQuery(event.target.value)}
                placeholder="Name or model"
                className="h-9 pl-9"
              />
            </div>
          )}
        </div>
      )}

      {adding && (
        <Card>
          <CardContent className="p-4">{form(null)}</CardContent>
        </Card>
      )}

      {error && (
        <p role="alert" className="text-sm text-[var(--color-danger)]">
          {error}
        </p>
      )}

      {printers.length === 0 && !adding && (
        <EmptyState
          icon={<Printer className="size-6" />}
          title="No printers yet"
          description="Add every printer you own, so the queue can say what each one is printing and history can say where a print was made. An address is optional."
        />
      )}
      {printers.length > 0 && shown.length === 0 && (
        <p className="py-6 text-center text-sm text-[var(--color-ink-muted)]">
          No printer matches “{query.trim()}”.
        </p>
      )}

      {shown.length > 0 && (
        <Card>
          <ul className="divide-y divide-[var(--color-border)]">
            {shown.map((printer) =>
              editing === printer.id ? (
                <li key={printer.id} className="p-4">
                  {form(printer)}
                </li>
              ) : (
                <li key={printer.id} className="flex flex-wrap items-center gap-3 px-4 py-3">
                  <Printer className="size-4 shrink-0 text-[var(--color-ink-faint)]" />
                  {/* basis-40 gives the details a readable width to claim, so the
                      buttons wrap below them on a phone instead of squeezing. */}
                  <div className="min-w-0 flex-1 basis-40">
                    <Details printer={printer} probe={probe[printer.id]} />
                  </div>
                  <div className="flex shrink-0 gap-1">
                    {printer.endpoint && (
                      <Button
                        variant="ghost"
                        size="sm"
                        onClick={() => test(printer)}
                        disabled={pending}
                      >
                        <Plug />
                        Test
                      </Button>
                    )}
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Edit ${printer.name}`}
                      onClick={() => {
                        setEditing(printer.id)
                        setAdding(false)
                      }}
                    >
                      <Pencil />
                    </Button>
                    <Button
                      variant="ghost"
                      size="icon"
                      aria-label={`Remove ${printer.name}`}
                      disabled={pending}
                      onClick={() => remove(printer)}
                    >
                      <Trash2 />
                    </Button>
                  </div>
                </li>
              ),
            )}
          </ul>
        </Card>
      )}
    </section>
  )
}

function Details({
  printer,
  probe,
}: {
  printer: PrinterView
  probe: { ok: boolean | null; text: string } | undefined
}) {
  const description = describe(printer)
  const link = 'underline-offset-2 hover:text-[var(--color-ink)] hover:underline'
  return (
    <>
      {/* Wraps so a descriptive printer name and its badges stack on a phone
          rather than running off the card. */}
      <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
        <span className="min-w-0 break-words">{printer.name}</span>
        {printer.protocol && (
          <Badge>{PROTOCOLS.find(({ value }) => value === printer.protocol)?.short}</Badge>
        )}
        {printer.monitored && <Badge>Bambu Cloud</Badge>}
        {printer.hasApiKey && <Badge>key stored</Badge>}
      </p>
      {description && description !== printer.name && (
        <p className="text-xs text-[var(--color-ink-muted)]">{description}</p>
      )}
      {printer.endpoint && (
        <p className="truncate font-mono text-xs text-[var(--color-ink-muted)]">
          {printer.endpoint}
        </p>
      )}
      {(printer.openRequests > 0 || printer.prints > 0 || printer.maintenanceDue > 0) && (
        <p className="mt-1 flex flex-wrap gap-x-3 text-xs text-[var(--color-ink-muted)]">
          {printer.openRequests > 0 && (
            <Link href={`/queue?printer=${printer.id}` as Route} className={link}>
              {printer.openRequests} in the queue
            </Link>
          )}
          {printer.prints > 0 && (
            <Link href={`/prints?printer=${printer.id}` as Route} className={link}>
              {printer.prints} print{printer.prints === 1 ? '' : 's'} logged
            </Link>
          )}
          {printer.maintenanceDue > 0 && (
            <Link href={`/maintenance#${printer.id}` as Route} className={link}>
              {printer.maintenanceDue} maintenance task{printer.maintenanceDue === 1 ? '' : 's'} due
            </Link>
          )}
        </p>
      )}
      {probe ? (
        <p className="mt-1 flex items-center gap-1.5 text-xs">
          {probe.ok === null ? (
            <Loader2 className="size-3 shrink-0 animate-spin" />
          ) : probe.ok ? (
            <CheckCircle2 className="size-3 shrink-0 text-[var(--color-success)]" />
          ) : (
            <XCircle className="size-3 shrink-0 text-[var(--color-danger)]" />
          )}
          {probe.text}
        </p>
      ) : (
        printer.lastSeenOk && (
          <p className="mt-1 text-xs text-[var(--color-ink-faint)]">
            Last reachable {new Date(printer.lastSeenOk).toLocaleString('en-GB')}
          </p>
        )
      )}
    </>
  )
}
