import Link from 'next/link'
import type { Route } from 'next'
import { CalendarClock, ClipboardList, Printer, TriangleAlert } from 'lucide-react'
import {
  DUE_SOON_DAYS,
  OPEN_REQUEST_STATUSES,
  can,
  listFilamentsOnHand,
  listQueuePrinters,
  listRequesters,
  listRequests,
  queueStats,
  type PrintRequestStatus,
  type QueueStats,
} from '@pb/core'
import { countShopifyReview } from '@pb/core/shopify-orders'
import { getSessionUser } from '@pb/auth'
import { getDb } from '@pb/db'
import { PageHeader } from '@/components/shell/page-header'
import { NotPermitted } from '@/components/shell/not-permitted'
import { Card } from '@/components/ui/card'
import { EmptyState } from '@/components/ui/empty-state'
import { Stat } from '@/components/ui/stat'
import { AddRequests } from './add-requests'
import { QueueFilters } from './queue-filters'
import { RequestRow, type QueueRow } from './request-row'
import { STATUS_META } from './statuses'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'Print queue' }

const PAGE_LIMIT = 200
const DAY_MS = 24 * 60 * 60 * 1000

interface Filter {
  key: string
  label: string
  status?: PrintRequestStatus[]
  due?: 'overdue' | 'soon'
  count: (stats: QueueStats) => number
}

const forStatus = (status: PrintRequestStatus, count: (stats: QueueStats) => number): Filter => ({
  key: status,
  label: STATUS_META[status].label,
  status: [status],
  count,
})

const FILTERS: Filter[] = [
  {
    key: 'open',
    label: 'Open',
    status: [...OPEN_REQUEST_STATUSES],
    count: (stats) => stats.open,
  },
  forStatus('requested', (stats) => stats.waiting),
  forStatus('printing', (stats) => stats.printing),
  forStatus('failed', (stats) => stats.failed),
  forStatus('reprint', (stats) => stats.reprint),
  forStatus('done', (stats) => stats.done),
  forStatus('cancelled', (stats) => stats.cancelled),
  {
    key: 'all',
    label: 'Everything',
    count: (stats) => stats.open + stats.done + stats.cancelled,
  },
]

/** Reached from the numbers at the top, which already say what they are. */
const DUE_FILTERS: Filter[] = [
  { key: 'overdue', label: 'Overdue', due: 'overdue', count: (stats) => stats.overdue },
  { key: 'soon', label: 'Due soon', due: 'soon', count: (stats) => stats.dueSoon },
]

const UUID = /^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i
const idOrNothing = (value: string | undefined) => (value && UUID.test(value) ? value : undefined)

export default async function QueuePage({
  searchParams,
}: {
  searchParams: Promise<{ filter?: string; q?: string; person?: string; printer?: string }>
}) {
  const user = await getSessionUser()
  const policyUser = { id: user?.id ?? '', role: user?.role ?? null }

  if (!user || !can(policyUser, 'request:create')) {
    return <NotPermitted what="the print queue" />
  }

  const params = await searchParams
  const filter =
    [...FILTERS, ...DUE_FILTERS].find((option) => option.key === params.filter) ?? FILTERS[0]!
  const query = typeof params.q === 'string' ? params.q.trim() : ''
  const person = idOrNothing(params.person)
  const printer = idOrNothing(params.printer)
  const narrowed = Boolean(query || person || printer)

  // Working the queue is a member's job; asking is open to anyone signed in.
  const canRun = can(policyUser, 'request:manage')
  const db = getDb()
  const [requests, stats, people, printers, filaments, toReview] = await Promise.all([
    listRequests(db, {
      status: filter.status,
      due: filter.due,
      query,
      requesterId: person,
      printerId: printer,
      limit: PAGE_LIMIT,
    }),
    queueStats(db),
    listRequesters(db),
    listQueuePrinters(db),
    can(policyUser, 'filament:view') ? listFilamentsOnHand(db) : [],
    canRun ? countShopifyReview(db) : 0,
  ])

  const empty = stats.open + stats.done + stats.cancelled === 0
  const options = {
    people: people.map(({ name }) => name),
    printers: canRun ? printers : [],
    filaments,
  }

  const now = new Date().getTime()
  const rows: QueueRow[] = requests.map((request) => {
    const open = OPEN_REQUEST_STATUSES.includes(request.status)
    const left = open && request.dueAt ? request.dueAt.getTime() - now : null
    return {
      id: request.id,
      reference: request.reference,
      title: request.title,
      notes: request.notes,
      requestedBy: request.requestedBy,
      requesterId: request.requesterId,
      quantity: request.quantity,
      priority: request.priority,
      status: request.status,
      material: request.material,
      colorHex: request.colorHex,
      printer: request.printer,
      dueAt: request.dueAt?.toISOString() ?? null,
      overdue: left !== null && left < 0,
      dueSoon: left !== null && left >= 0 && left < DUE_SOON_DAYS * DAY_MS,
      createdAt: request.createdAt.toISOString(),
      printRunId: request.printRunId,
      shopify: request.shopify,
      model: request.modelId
        ? { id: request.modelId, name: request.modelName ?? request.title, libraryName: null }
        : null,
      modelPublicId: request.modelPublicId,
      modelMissing: request.modelMissing,
      previewPhotoId: request.previewPhotoId,
      thumbFileId: request.thumbFileId,
      filename: request.filename,
      mine: request.createdBy === user.id,
    }
  })

  /** Another tab, still looking for the same thing. */
  const href = (key: string) => {
    const next = new URLSearchParams({ filter: key })
    if (query) next.set('q', query)
    if (person) next.set('person', person)
    if (printer) next.set('printer', printer)
    return `/queue?${next}` as Route
  }

  return (
    <>
      <PageHeader title="Print queue" description="What people have asked you to print." />

      {!empty && (
        <div className="mb-6 grid grid-cols-2 gap-3 lg:grid-cols-4">
          <Stat
            label="Open requests"
            value={String(stats.open)}
            icon={ClipboardList}
            href="/queue"
            current={filter.key === 'open' && !narrowed}
          />
          <Stat
            label="Overdue"
            value={String(stats.overdue)}
            icon={TriangleAlert}
            tone={stats.overdue > 0 ? 'danger' : 'neutral'}
            href={'/queue?filter=overdue' as Route}
            current={filter.key === 'overdue'}
          />
          <Stat
            label="Due soon"
            value={String(stats.dueSoon)}
            icon={CalendarClock}
            tone={stats.dueSoon > 0 ? 'warning' : 'neutral'}
            href={'/queue?filter=soon' as Route}
            current={filter.key === 'soon'}
          />
          <Stat
            label="Printing now"
            value={String(stats.printing)}
            icon={Printer}
            tone={stats.printing > 0 ? 'accent' : 'neutral'}
            href={'/queue?filter=printing' as Route}
            current={filter.key === 'printing'}
          />
        </div>
      )}

      {toReview > 0 && (
        <p className="mb-6 text-sm">
          <Link
            href={'/admin/shopify' as Route}
            className="text-[var(--color-accent)] hover:underline"
          >
            {toReview === 1
              ? '1 item ordered on Shopify needs review'
              : `${toReview} items ordered on Shopify need review`}
          </Link>{' '}
          before joining the queue.
        </p>
      )}

      <div className="mb-6">
        <AddRequests options={options} />
      </div>

      {!empty && (
        <div className="mb-4 space-y-3">
          <QueueFilters
            // Following a link to one person has to replace what was typed before.
            key={`${query}|${person}|${printer}`}
            query={query}
            person={person ?? ''}
            printer={printer ?? ''}
            people={people}
            printers={printers}
            hrefBase={`filter=${filter.key}`}
          />
          <nav aria-label="Status" className="flex flex-wrap gap-1.5">
            {FILTERS.map((option) => (
              <Link
                key={option.key}
                href={href(option.key)}
                aria-current={option.key === filter.key ? 'page' : undefined}
                className={
                  option.key === filter.key
                    ? 'rounded-full bg-[var(--color-accent-soft)] px-3 py-1 text-sm font-medium text-[var(--color-accent)]'
                    : 'rounded-full px-3 py-1 text-sm text-[var(--color-ink-muted)] hover:bg-[var(--color-surface-2)]'
                }
              >
                {option.label}
                {/* The counts are for the whole queue, so they would mislead beside a search. */}
                {!narrowed && option.count(stats) > 0 && (
                  <span className="ml-1.5 tabular-nums opacity-70">{option.count(stats)}</span>
                )}
              </Link>
            ))}
          </nav>
        </div>
      )}

      {rows.length === 0 ? (
        /*
         * An empty queue and an empty filter are different things, and saying
         * "nothing to print" while the tabs count eleven finished prints would
         * simply be wrong.
         */
        <EmptyState
          icon={<ClipboardList className="size-6" />}
          title={
            empty
              ? 'Nothing in the queue'
              : narrowed
                ? 'No requests match that'
                : `Nothing here under ${filter.label}`
          }
          description={
            empty
              ? 'When someone asks you to print something, put it here. It does not need a file: describe what they asked for, and link a model later if one turns up.'
              : 'Try another status, or look through everything.'
          }
          action={
            empty ? undefined : (
              <Link
                href={'/queue?filter=all' as Route}
                className="text-sm text-[var(--color-accent)] hover:underline"
              >
                Show everything
              </Link>
            )
          }
        />
      ) : (
        <>
          {/* Not clipped: the material list in an open edit form hangs below its row. */}
          <Card>
            <ul className="divide-y divide-[var(--color-border)]">
              {rows.map((request) => (
                <RequestRow key={request.id} request={request} options={options} canRun={canRun} />
              ))}
            </ul>
          </Card>
          {rows.length === PAGE_LIMIT && (
            <p className="mt-3 text-sm text-[var(--color-ink-muted)]">
              Showing the first {PAGE_LIMIT}. Search, or pick a status, to find the rest.
            </p>
          )}
        </>
      )}
    </>
  )
}
