'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import type { Route } from 'next'
import { Check, Pencil, Play, Printer, Trash2 } from 'lucide-react'
import type { PrintRequestStatus, ShopifyChange } from '@pb/core/requests'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { Select } from '@/components/ui/select'
import { previewSource } from '@/components/model/preview-source'
import { cn } from '@/lib/cn'
import { assignPrinter, removeRequest, setStatus } from './actions'
import { PrinterSelect, RequestForm, type EditableRequest, type FormOptions } from './request-form'
import { STATUS_META } from './statuses'

export interface QueueRow extends EditableRequest {
  status: PrintRequestStatus
  requesterId: string | null
  /** ISO strings: Dates do not need to survive the round trip, only render. */
  createdAt: string
  /** Set once marking it printed or failed has written it to the print history. */
  printRunId: string | null
  /** The Shopify order it came from, and what has changed there since. */
  shopify: { orderName: string; wanted: number; change: ShopifyChange | null } | null
  modelPublicId: string | null
  modelMissing: boolean
  previewPhotoId: string | null
  thumbFileId: string | null
  filename: string | null
  overdue: boolean
  dueSoon: boolean
  /** True when the signed-in user raised this one. */
  mine: boolean
}

const SHOPIFY_CHANGE: Record<ShopifyChange, (wanted: number) => string> = {
  cancelled: () => 'Cancelled or refunded in Shopify',
  fulfilled: () => 'Already fulfilled in Shopify',
  quantity: (wanted) => `Shopify order now needs ${wanted}`,
}

export function RequestRow({
  request,
  options,
  canRun,
  showProject = true,
}: {
  request: QueueRow
  options: FormOptions
  canRun: boolean
  /** Off on the project's own page, where it would say the same on every row. */
  showProject?: boolean
}) {
  const router = useRouter()
  const [editing, setEditing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  /*
   * Anyone signed in may raise a request, so the person looking at this row is
   * not necessarily allowed to act on it. Editing and cancelling follow
   * authorship; starting and finishing a print follow the role. The server
   * enforces both; this only decides what is worth rendering.
   */
  const canEdit = canRun || request.mine

  const meta = STATUS_META[request.status]
  const Icon = meta.icon
  const thumbnail = previewSource(request)
  const closed = request.status === 'done' || request.status === 'cancelled'
  const waiting = request.status === 'requested' || request.status === 'reprint'

  function run(work: () => Promise<{ ok: boolean; error?: string }>) {
    setError(null)
    startTransition(async () => {
      const result = await work()
      if (!result.ok) {
        setError(result.error ?? 'That did not work.')
        return
      }
      router.refresh()
    })
  }

  if (editing) {
    return (
      <li>
        <RequestForm request={request} options={options} onClose={() => setEditing(false)} />
      </li>
    )
  }

  const statuses = (Object.keys(STATUS_META) as PrintRequestStatus[]).filter(
    (status) =>
      canRun ||
      status === request.status ||
      // Someone may call off, reopen or ask again for their own, but not speak for the printer.
      status === 'requested' ||
      status === 'reprint' ||
      status === 'cancelled',
  )

  return (
    <li className="flex flex-wrap items-start gap-x-4 gap-y-3 px-4 py-3">
      <div className={cn('flex min-w-0 flex-1 basis-72 items-start gap-3', closed && 'opacity-60')}>
        {thumbnail ? (
          // eslint-disable-next-line @next/next/no-img-element
          <img
            src={thumbnail}
            alt=""
            className="size-12 shrink-0 rounded bg-[var(--color-surface-2)] object-cover"
          />
        ) : (
          <span className="flex size-12 shrink-0 items-center justify-center rounded bg-[var(--color-surface-2)]">
            <Icon className={cn('size-4', meta.class)} />
          </span>
        )}

        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="font-mono text-xs text-[var(--color-ink-muted)]">
              {request.reference}
            </span>
            {request.modelPublicId ? (
              <Link
                href={`/models/${request.modelPublicId}`}
                className="text-sm font-medium hover:underline"
              >
                {request.title}
              </Link>
            ) : (
              <span className="text-sm font-medium">{request.title}</span>
            )}
            {request.quantity > 1 && <Badge tone="neutral">×{request.quantity}</Badge>}
            {request.priority === 'high' && !closed && <Badge tone="danger">Urgent</Badge>}
            {request.priority === 'low' && !closed && <Badge tone="neutral">Low</Badge>}
            {request.overdue && <Badge tone="danger">Overdue</Badge>}
            {request.dueSoon && <Badge tone="accent">Due soon</Badge>}
            {request.shopify?.change && (
              <Badge tone="danger" title={`Shopify order ${request.shopify.orderName}`}>
                {SHOPIFY_CHANGE[request.shopify.change](request.shopify.wanted)}
              </Badge>
            )}
          </div>

          <p className="mt-0.5 text-xs text-[var(--color-ink-muted)]">
            {/*
             * The state of the library link is the thing worth saying on every
             * row: a request nobody can find a file for is the one that stalls,
             * and it should be visible without opening anything. A model called
             * what the request is called has already been named by the title.
             */}
            {!request.modelPublicId && (
              <span className="text-[var(--color-ink-faint)]">Not in the library yet</span>
            )}
            {[
              request.model && request.model.name !== request.title && request.model.name,
              request.modelMissing && 'Missing from disk',
              request.filename,
              request.material,
            ]
              .filter(Boolean)
              .map((detail, index) =>
                index > 0 || !request.modelPublicId ? ` · ${detail}` : detail,
              )}
            {request.colorHex && (
              <span
                role="img"
                aria-label={`Colour ${request.colorHex}`}
                title={request.colorHex}
                className="ml-1.5 inline-block size-3 rounded-full align-[-1px] ring-1 ring-inset ring-[var(--color-border)]"
                style={{ backgroundColor: request.colorHex }}
              />
            )}
          </p>

          <p className="mt-0.5 text-xs text-[var(--color-ink-muted)]">
            {request.requestedBy && (
              <>
                For{' '}
                {request.requesterId ? (
                  <Link
                    href={`/queue?filter=all&person=${request.requesterId}` as Route}
                    title={`Everything ${request.requestedBy} has asked for`}
                    className="text-[var(--color-ink)] hover:underline"
                  >
                    {request.requestedBy}
                  </Link>
                ) : (
                  request.requestedBy
                )}
                {' · '}
              </>
            )}
            {request.project && showProject && (
              <>
                <Link
                  href={`/projects/${request.project.id}` as Route}
                  className="text-[var(--color-ink)] hover:underline"
                >
                  {request.project.name}
                </Link>
                {' · '}
              </>
            )}
            Asked <Day value={request.createdAt} />
            {request.dueAt && (
              <>
                {request.overdue ? ' · was due ' : ' · due '}
                <Day value={request.dueAt} />
              </>
            )}
            {request.printRunId && ' · in the print history'}
          </p>

          {request.notes && (
            <p className="mt-1 line-clamp-2 whitespace-pre-line text-sm text-[var(--color-ink-muted)]">
              {request.notes}
            </p>
          )}

          {error && <p className="mt-1 text-xs text-[var(--color-danger)]">{error}</p>}
        </div>
      </div>

      <div className="flex flex-wrap items-center gap-2">
        {canRun && options.printers.length > 0 ? (
          <div className="w-40">
            <PrinterSelect
              aria-label={`Printer for ${request.reference}`}
              printers={options.printers}
              current={request.printer}
              value={request.printer?.id ?? ''}
              disabled={pending}
              onChange={(event) => {
                const printerId = event.target.value || null
                run(() => assignPrinter(request.id, printerId))
              }}
              className="h-8"
            />
          </div>
        ) : (
          request.printer && (
            <span className="flex items-center gap-1.5 text-xs text-[var(--color-ink-muted)]">
              <Printer className="size-3.5" />
              {request.printer.name}
            </span>
          )
        )}

        {canEdit ? (
          <div className="w-32">
            <Select
              aria-label={`Status of ${request.reference}`}
              value={request.status}
              disabled={pending}
              onChange={(event) => {
                const status = event.target.value as PrintRequestStatus
                run(() => setStatus(request.id, status))
              }}
              className={cn('h-8 font-medium', meta.class)}
            >
              {statuses.map((status) => (
                <option key={status} value={status}>
                  {STATUS_META[status].label}
                </option>
              ))}
            </Select>
          </div>
        ) : (
          <span className={cn('flex items-center gap-1.5 text-xs font-medium', meta.class)}>
            <Icon className="size-3.5" />
            {meta.label}
          </span>
        )}

        {canRun && waiting && (
          <StartButton
            request={request}
            options={options}
            pending={pending}
            onStart={(printerId) => run(() => setStatus(request.id, 'printing', printerId))}
          />
        )}

        {canRun && request.status === 'printing' && (
          <Button
            variant="secondary"
            size="sm"
            className="w-24"
            disabled={pending}
            aria-label={
              request.model
                ? `Mark ${request.reference} printed and add it to the print history`
                : `Mark ${request.reference} printed`
            }
            title={
              request.model
                ? 'Also records this in the print history'
                : 'Link a model to have this recorded in the print history'
            }
            onClick={() => run(() => setStatus(request.id, 'done'))}
          >
            <Check />
            Printed
          </Button>
        )}

        {canEdit && (
          <div className="flex">
            <Button
              variant="ghost"
              size="icon"
              className="size-8"
              disabled={pending}
              aria-label={`Edit ${request.reference}`}
              onClick={() => setEditing(true)}
            >
              <Pencil />
            </Button>
            <Button
              variant="ghost"
              size="icon"
              className="size-8"
              disabled={pending}
              aria-label={`Remove ${request.reference}`}
              onClick={() => {
                /*
                 * Cancelling keeps the record and is what people usually mean.
                 * Deleting is for a request that should never have existed, so
                 * it is the one that asks.
                 */
                if (
                  confirm(
                    `Remove ${request.reference}, "${request.title}", from the queue entirely?`,
                  )
                ) {
                  run(() => removeRequest(request.id))
                }
              }}
            >
              <Trash2 />
            </Button>
          </div>
        )}
      </div>
    </li>
  )
}

/**
 * Starts a request, asking which printer it is going on if nobody has said.
 *
 * That is the moment the answer is known, and with more than one printer it is
 * also the last chance to write it down.
 */
function StartButton({
  request,
  options,
  pending,
  onStart,
}: {
  request: QueueRow
  options: FormOptions
  pending: boolean
  onStart: (printerId?: string) => void
}) {
  const [open, setOpen] = useState(false)
  const asks = options.printers.length > 0 && !request.printer?.id

  const button = (
    <Button
      variant="secondary"
      size="sm"
      className="w-24"
      disabled={pending}
      aria-label={`Start printing ${request.reference}`}
      onClick={asks ? undefined : () => onStart()}
    >
      <Play />
      Start
    </Button>
  )
  if (!asks) return button

  const choose = (printerId?: string) => {
    setOpen(false)
    onStart(printerId)
  }

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>{button}</PopoverTrigger>
      <PopoverContent className="w-60 p-2">
        <p className="px-2 pb-1.5 pt-1 text-xs font-medium text-[var(--color-ink-muted)]">
          Which printer is it going on?
        </p>
        <div className="max-h-64 overflow-y-auto">
          {options.printers.map((printer) => (
            <button
              key={printer.id}
              type="button"
              onClick={() => choose(printer.id)}
              className="flex w-full items-center gap-2 rounded-[var(--radius-control)] px-2 py-1.5 text-left text-sm hover:bg-[var(--color-surface-2)]"
            >
              <Printer className="size-4 shrink-0 text-[var(--color-ink-faint)]" />
              <span className="truncate">{printer.name}</span>
            </button>
          ))}
        </div>
        <div className="mt-1 border-t border-[var(--color-border)] pt-1">
          <button
            type="button"
            onClick={() => choose()}
            className="w-full rounded-[var(--radius-control)] px-2 py-1.5 text-left text-sm text-[var(--color-ink-muted)] hover:bg-[var(--color-surface-2)]"
          >
            Start without assigning one
          </button>
        </div>
      </PopoverContent>
    </Popover>
  )
}

/**
 * A date in the reader's own time zone. The server usually renders in UTC, so
 * the two can disagree near midnight, hence the suppression.
 */
export function Day({ value }: { value: string }) {
  return (
    <time
      dateTime={value}
      title={new Date(value).toLocaleDateString('en-GB', { dateStyle: 'full' })}
      suppressHydrationWarning
    >
      {new Date(value).toLocaleDateString('en-GB', { day: 'numeric', month: 'short' })}
    </time>
  )
}
