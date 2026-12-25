'use client'

import { useId, useState, useTransition } from 'react'
import { Check, ChevronRight, ExternalLink, TriangleAlert } from 'lucide-react'
import type { PrinterMaintenance, PrinterTask } from '@pb/core'
import { cn } from '@/lib/cn'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { markDone, setSkipped, undoDone } from './actions'

type Run = (action: () => Promise<{ ok: true } | { ok: false; error: string }>) => void

interface TaskProps {
  printer: PrinterMaintenance
  userId: string
  /** May say a printer does not need a task, and remove anybody's record. */
  canManage: boolean
  pending: boolean
  run: Run
}

export function PrinterTasks({
  printer,
  userId,
  canManage,
}: Pick<TaskProps, 'printer' | 'userId' | 'canManage'>) {
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()
  const run: Run = (action) => {
    setError(null)
    startTransition(async () => {
      const result = await action()
      if (!result.ok) setError(result.error)
    })
  }

  const wanted = printer.tasks.filter((task) => !task.skipped)
  const due = wanted.filter((task) => task.status === 'due')
  const soon = wanted.filter((task) => task.status === 'soon')
  const make = [printer.manufacturer, printer.model].filter(Boolean).join(' ')
  const shared = { printer, userId, canManage, pending, run }

  return (
    <Card>
      <section id={printer.id} aria-label={printer.name} className="scroll-mt-6">
        <header className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 py-3">
          <div className="min-w-0 flex-1 basis-40">
            <h2 className="break-words font-semibold">{printer.name}</h2>
            {make !== printer.name && (
              <p className="text-xs text-[var(--color-ink-muted)]">{make}</p>
            )}
          </div>
          {due.length > 0 ? (
            <Badge tone="danger">{due.length} due</Badge>
          ) : (
            <Badge>{soon.length > 0 ? 'Nothing due yet' : 'Up to date'}</Badge>
          )}
          {due.length > 1 && (
            <Button
              variant="secondary"
              size="sm"
              disabled={pending}
              onClick={() => {
                if (!confirm(`Record all ${due.length} due tasks on ${printer.name} as done now?`))
                  return
                run(() =>
                  markDone(
                    printer.id,
                    due.map((task) => task.id),
                  ),
                )
              }}
            >
              <Check />
              All due done
            </Button>
          )}
        </header>

        {error && (
          <p role="alert" className="px-4 pb-3 text-sm text-[var(--color-danger)]">
            {error}
          </p>
        )}
        {printer.usageUnknown && (
          <p className="px-4 pb-3 text-xs text-[var(--color-ink-muted)]">
            No prints logged on this printer in the last 30 days, so tasks counted in spools or
            print hours may be due sooner than shown.
          </p>
        )}

        <TaskList tasks={due} {...shared} />
        <TaskList title="Coming up" tasks={soon} {...shared} />
        <TaskList
          title="Up to date"
          tasks={wanted.filter((task) => task.status === 'ok')}
          folded
          {...shared}
        />
        <TaskList
          title="When needed"
          tasks={wanted.filter((task) => task.status === 'as-needed')}
          folded
          {...shared}
        />
        <TaskList
          title="Not needed on this printer"
          tasks={printer.tasks.filter((task) => task.skipped)}
          folded
          {...shared}
        />

        {printer.schedule && (
          <footer className="space-y-1 border-t border-[var(--color-border)] px-4 py-3 text-xs text-[var(--color-ink-muted)]">
            {printer.schedule.notes.map((note) => (
              <p key={note}>{note}</p>
            ))}
            <p>
              Tasks never recorded here are counted from {day(printer.since)}. Based on{' '}
              <a
                href={printer.schedule.sourceUrl}
                target="_blank"
                rel="noreferrer"
                className="underline underline-offset-2"
              >
                {printer.schedule.publisher}’s maintenance guide
              </a>
              .
            </p>
          </footer>
        )}
      </section>
    </Card>
  )
}

function TaskList({
  title,
  tasks,
  folded = false,
  ...shared
}: TaskProps & { title?: string; tasks: PrinterTask[]; folded?: boolean }) {
  const [open, setOpen] = useState(!folded)
  const listId = useId()
  if (tasks.length === 0) return null
  const heading = 'px-4 py-2 text-xs font-semibold text-[var(--color-ink-muted)]'
  return (
    <div className="border-t border-[var(--color-border)]">
      {title && !folded && <h3 className={heading}>{title}</h3>}
      {title && folded && (
        <h3>
          <button
            type="button"
            aria-expanded={open}
            aria-controls={listId}
            onClick={() => setOpen(!open)}
            className={cn(heading, 'flex w-full items-center gap-2 hover:text-[var(--color-ink)]')}
          >
            <ChevronRight className={cn('size-4 transition-transform', open && 'rotate-90')} />
            {title} ({tasks.length})
          </button>
        </h3>
      )}
      <ul id={listId} hidden={!open} className="divide-y divide-[var(--color-border)]">
        {tasks.map((task) => (
          <TaskRow key={task.id} task={task} {...shared} />
        ))}
      </ul>
    </div>
  )
}

function TaskRow({ task, ...shared }: TaskProps & { task: PrinterTask }) {
  const { printer, pending, run } = shared
  const [open, setOpen] = useState(false)
  const detailsId = useId()
  // Each reads as a sentence of its own, so the later ones lose their capital.
  const intervals = task.intervals.join(', or ').replace(/, or Every/g, ', or every')
  const summary = [task.reason, intervals || task.triggers[0]].filter(Boolean).join(' · ')
  return (
    <li>
      <div className="flex items-center gap-2 px-4 py-2.5">
        <button
          type="button"
          aria-expanded={open}
          aria-controls={detailsId}
          onClick={() => setOpen(!open)}
          className="flex min-w-0 flex-1 items-start gap-2 text-left"
        >
          <ChevronRight
            className={cn(
              'mt-0.5 size-4 shrink-0 text-[var(--color-ink-faint)] transition-transform',
              open && 'rotate-90',
            )}
          />
          <span className="min-w-0">
            <span className="block text-sm font-medium">{task.name}</span>
            <span className="block text-xs text-[var(--color-ink-muted)]">{summary}</span>
          </span>
        </button>
        {!task.skipped && (
          <Button
            variant={task.status === 'due' ? 'secondary' : 'ghost'}
            size="sm"
            disabled={pending}
            aria-label={`Done: ${task.name}`}
            onClick={() => run(() => markDone(printer.id, [task.id]))}
          >
            <Check />
            Done
          </Button>
        )}
      </div>
      <div id={detailsId} hidden={!open} className="space-y-3 px-4 pb-4 pl-10 text-sm">
        <TaskDetails task={task} {...shared} />
      </div>
    </li>
  )
}

const POWER = {
  off: 'Turn the printer off first.',
  on: 'The printer needs to be on.',
  both: 'Turn the printer off to work on it, and on for the steps that move or heat it.',
}

/** "lint-free-cloth" is the schedule's id for a lint-free cloth. */
const spell = (ids: string[]) =>
  ids
    .map((id) => id.replace(/-/g, ' ').replace(/^(lint free|heat resistant)/, hyphenated))
    .join(', ')
const hyphenated = (words: string) => words.replace(' ', '-')

const day = (date: Date) =>
  date.toLocaleDateString('en-GB', {
    day: 'numeric',
    month: 'short',
    year: 'numeric',
    timeZone: 'UTC',
  })

function TaskDetails({
  task,
  printer,
  userId,
  canManage,
  pending,
  run,
}: TaskProps & { task: PrinterTask }) {
  const [date, setDate] = useState('')
  const dateId = useId()
  const { lastDone } = task
  const muted = 'text-[var(--color-ink-muted)]'
  return (
    <>
      {task.requires.length > 0 && (
        <p className={muted}>Only for a printer fitted with: {spell(task.requires)}.</p>
      )}
      {task.warnings.map((warning) => (
        <p key={warning} className="flex items-start gap-2">
          <TriangleAlert
            aria-hidden="true"
            className="mt-0.5 size-4 shrink-0 text-[var(--color-warning)]"
          />
          {warning}
        </p>
      ))}
      {task.power && <p>{POWER[task.power]}</p>}
      <ol className="list-decimal space-y-1 pl-5">
        {task.instructions.map((step) => (
          <li key={step}>{step}</li>
        ))}
      </ol>
      {task.guideUrl && (
        <a
          href={task.guideUrl}
          target="_blank"
          rel="noreferrer"
          className="inline-flex items-center gap-1.5 text-[var(--color-accent)] hover:underline"
        >
          Full guide
          <ExternalLink aria-hidden="true" className="size-3.5" />
        </a>
      )}
      <dl className={cn('space-y-1 text-xs', muted)}>
        {task.triggers.length > 0 && (
          <Fact name="Also do it when" value={task.triggers.join('; ')} />
        )}
        {task.tools.length > 0 && <Fact name="Tools" value={spell(task.tools)} />}
        {task.supplies.length > 0 && <Fact name="Supplies" value={spell(task.supplies)} />}
        <Fact
          name="Last done"
          value={
            lastDone
              ? `${day(lastDone.at)}${lastDone.userName ? ` by ${lastDone.userName}` : ''}`
              : 'not recorded'
          }
        />
      </dl>

      <div className="flex flex-wrap items-center gap-2">
        {!task.skipped && (
          <form
            className="flex flex-wrap items-center gap-2"
            onSubmit={(event) => {
              event.preventDefault()
              // Midday here, which is that date in every time zone it is likely to be read in.
              const at = new Date(`${date}T12:00:00`)
              const past = at < new Date() ? at.toISOString() : undefined
              run(() => markDone(printer.id, [task.id], past))
              setDate('')
            }}
          >
            <label htmlFor={dateId} className={cn('whitespace-nowrap text-xs', muted)}>
              Done earlier, on
            </label>
            <Input
              id={dateId}
              type="date"
              required
              value={date}
              max={localToday()}
              // The server's date can be a day away from the reader's.
              suppressHydrationWarning
              onChange={(event) => setDate(event.target.value)}
              className="h-8 w-auto"
            />
            <Button type="submit" variant="secondary" size="sm" disabled={pending || !date}>
              Record
            </Button>
          </form>
        )}
        {lastDone && (canManage || lastDone.userId === userId) && (
          <Button
            variant="ghost"
            size="sm"
            disabled={pending}
            onClick={() => run(() => undoDone(lastDone.id))}
          >
            Undo last record
          </Button>
        )}
        {canManage && (
          <Button
            variant="ghost"
            size="sm"
            disabled={pending}
            onClick={() => run(() => setSkipped(printer.id, task.id, !task.skipped))}
          >
            {task.skipped ? 'This printer needs it' : 'Not needed on this printer'}
          </Button>
        )}
      </div>
    </>
  )
}

function Fact({ name, value }: { name: string; value: string }) {
  return (
    <div>
      <dt className="inline font-medium">{name}: </dt>
      <dd className="inline">{value}</dd>
    </div>
  )
}

/** As a date input wants it. */
function localToday(): string {
  const now = new Date()
  return new Date(now.getTime() - now.getTimezoneOffset() * 60_000).toISOString().slice(0, 10)
}
