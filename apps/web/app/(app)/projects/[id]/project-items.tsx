'use client'

import { useEffect, useRef, useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Loader2, Plus, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { RequestForm, type FormOptions } from '../../queue/request-form'
import type { Candidate } from '../actions'

type Result = { ok: true } | { ok: false; error: string }

/**
 * Searches for things that could join the project and adds the ones clicked.
 *
 * It stays open, because a project is usually filled several things at a time.
 */
export function AddToProject({
  label,
  placeholder,
  find,
  add,
  needsQuery = false,
}: {
  label: string
  placeholder: string
  find: (query: string) => Promise<Candidate[]>
  add: (id: string) => Promise<Result>
  /** There is nothing sensible to list before anything is typed. */
  needsQuery?: boolean
}) {
  const router = useRouter()
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [found, setFound] = useState<{ term: string; items: Candidate[] } | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  // Responses can arrive out of order; only the newest search may fill the list.
  const latest = useRef(0)
  const term = query.trim()
  const idle = needsQuery && term.length < 2

  useEffect(() => {
    const ticket = ++latest.current
    if (!open || idle) return
    const handle = setTimeout(async () => {
      try {
        const items = await find(term)
        if (ticket === latest.current) setFound({ term, items })
      } catch {
        if (ticket === latest.current) setError('Could not search just now.')
      }
    }, 200)
    return () => clearTimeout(handle)
  }, [open, idle, term, find])

  function choose(item: Candidate) {
    setError(null)
    startTransition(async () => {
      const result = await add(item.id)
      if (!result.ok) return setError(result.error)
      setFound((now) => now && { ...now, items: now.items.filter((other) => other.id !== item.id) })
      router.refresh()
    })
  }

  const items = idle ? [] : (found?.items ?? [])

  return (
    <Popover
      open={open}
      onOpenChange={(next) => {
        setOpen(next)
        setError(null)
        setQuery('')
        setFound(null)
      }}
    >
      <PopoverTrigger asChild>
        <Button variant="secondary" size="sm">
          <Plus />
          {label}
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-80 max-w-[calc(100vw-24px)] p-2">
        <Input
          autoFocus
          type="search"
          aria-label={placeholder}
          placeholder={placeholder}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          className="h-9"
        />
        <ul className="mt-1 max-h-64 overflow-y-auto">
          {items.map((item) => (
            <li key={item.id}>
              <button
                type="button"
                disabled={pending}
                onClick={() => choose(item)}
                className="w-full rounded-[var(--radius-control)] px-2 py-1.5 text-left hover:bg-[var(--color-surface-2)] disabled:opacity-50"
              >
                <span className="block truncate text-sm">{item.label}</span>
                {item.detail && (
                  <span className="block truncate text-xs text-[var(--color-ink-faint)]">
                    {item.detail}
                  </span>
                )}
              </button>
            </li>
          ))}
        </ul>
        {!idle && found?.term === term && items.length === 0 && (
          <p className="px-2 py-1.5 text-xs text-[var(--color-ink-muted)]">
            Nothing {term ? 'else matches that' : 'else to add'}.
          </p>
        )}
        {error && <p className="px-2 py-1.5 text-xs text-[var(--color-danger)]">{error}</p>}
      </PopoverContent>
    </Popover>
  )
}

/** Takes one thing out of the project. Nothing is deleted, so it does not ask first. */
export function RemoveFromProject({
  name,
  remove,
  className,
}: {
  name: string
  remove: () => Promise<Result>
  className?: string
}) {
  const router = useRouter()
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()
  const label = `Take ${name} out of this project`

  return (
    <div className={className}>
      <Button
        type="button"
        variant="secondary"
        size="icon"
        className="size-8"
        disabled={pending}
        aria-label={label}
        title={error ?? label}
        onClick={() =>
          startTransition(async () => {
            const result = await remove()
            if (result.ok) router.refresh()
            else setError(result.error)
          })
        }
      >
        {pending ? <Loader2 className="animate-spin" /> : <X />}
      </Button>
      {error && (
        <p role="alert" className="text-xs text-[var(--color-danger)]">
          {error}
        </p>
      )}
    </div>
  )
}

/** The queue's own form, already pointing at this project. */
export function NewProjectRequest({
  projectId,
  options,
  children,
}: {
  projectId: string
  options: FormOptions
  /** The other ways to add a request, shown beside the button. */
  children: React.ReactNode
}) {
  const [open, setOpen] = useState(false)
  return open ? (
    <Card className="mb-3 w-full">
      <RequestForm options={options} initialProjectId={projectId} onClose={() => setOpen(false)} />
    </Card>
  ) : (
    <div className="mb-3 flex flex-wrap gap-2">
      <Button variant="secondary" size="sm" onClick={() => setOpen(true)}>
        <Plus />
        New request
      </Button>
      {children}
    </div>
  )
}
