'use client'

import { useEffect, useState, useTransition } from 'react'
import { Combine, Loader2 } from 'lucide-react'
import type { MergeCandidate } from '@pb/core'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { findMergeCandidates, mergeInto } from '../merge-actions'

/**
 * Folding other listings into this one.
 *
 * The models grid can merge what is ticked there, but only within one page of
 * it. From here any model can be found by name.
 */
export function MergeButton({ publicId, name }: { publicId: string; name: string }) {
  const [open, setOpen] = useState(false)
  const [query, setQuery] = useState('')
  const [found, setFound] = useState<MergeCandidate[] | null>(null)
  const [chosen, setChosen] = useState<MergeCandidate[]>([])
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  useEffect(() => {
    if (!open) return
    let stale = false
    const timer = setTimeout(
      () => {
        findMergeCandidates(publicId, query)
          .then((models) => {
            if (!stale) setFound(models)
          })
          .catch(() => {
            if (!stale) setError('Could not search your models.')
          })
      },
      query ? 250 : 0,
    )
    return () => {
      stale = true
      clearTimeout(timer)
    }
  }, [open, publicId, query])

  function change(next: boolean) {
    setOpen(next)
    setQuery('')
    setFound(null)
    setChosen([])
    setError(null)
  }

  function merge() {
    setError(null)
    startTransition(async () => {
      const result = await mergeInto(
        publicId,
        chosen.map((model) => model.publicId),
      )
      if (!result.ok) {
        setError(result.error)
        return
      }
      change(false)
      window.dispatchEvent(new Event('model-move-queued'))
    })
  }

  const isChosen = (model: MergeCandidate) =>
    chosen.some((other) => other.publicId === model.publicId)
  // What is ticked stays listed while the search moves on to something else.
  const listed = [...chosen, ...(found ?? []).filter((model) => !isChosen(model))]

  return (
    <Popover open={open} onOpenChange={change}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="sm" title={`Merge other models into ${name}`}>
          <Combine />
          <span className="hidden sm:inline">Merge</span>
        </Button>
      </PopoverTrigger>

      <PopoverContent className="w-80 space-y-3 p-3">
        <div>
          <p className="text-sm font-medium">Merge other models into this one</p>
          <p className="mt-1 text-xs text-[var(--color-ink-muted)]">
            {name} keeps its name, creator, licence and cover. Files, tags, collections, notes,
            photos and prints from the others move into it.
          </p>
        </div>

        <Input
          type="search"
          aria-label="Find a model to merge"
          placeholder="Find a model"
          value={query}
          onChange={(event) => setQuery(event.target.value)}
        />

        {found === null && !error ? (
          <p className="flex items-center gap-2 text-xs text-[var(--color-ink-muted)]">
            <Loader2 className="size-3 animate-spin" />
            Looking for models…
          </p>
        ) : listed.length === 0 ? (
          <p className="text-xs text-[var(--color-ink-muted)]">
            No models to merge. Packages and models in read-only libraries are left out.
          </p>
        ) : (
          <ul className="max-h-64 space-y-1 overflow-y-auto">
            {listed.map((model) => (
              <li key={model.publicId}>
                <label className="flex cursor-pointer items-center gap-2 rounded-[var(--radius-control)] px-2 py-1.5 hover:bg-[var(--color-surface-2)]">
                  <input
                    type="checkbox"
                    aria-label={model.name}
                    checked={isChosen(model)}
                    disabled={pending}
                    onChange={() =>
                      setChosen((current) =>
                        isChosen(model)
                          ? current.filter((other) => other.publicId !== model.publicId)
                          : [...current, model],
                      )
                    }
                  />
                  <span className="min-w-0">
                    <span className="block truncate text-sm">{model.name}</span>
                    <span className="block truncate text-xs text-[var(--color-ink-faint)]">
                      {model.libraryName} · {model.path}
                    </span>
                  </span>
                </label>
              </li>
            ))}
          </ul>
        )}

        {error && (
          <p role="alert" className="text-xs text-[var(--color-danger)]">
            {error}
          </p>
        )}

        {chosen.length > 0 && (
          <p className="text-xs text-[var(--color-ink-muted)]">
            Share links to the merged models stop working, and a merge cannot be undone.
          </p>
        )}
        <Button size="sm" disabled={pending || chosen.length === 0} onClick={merge}>
          {pending && <Loader2 className="animate-spin" />}
          {chosen.length === 0
            ? 'Merge into this model'
            : `Merge ${chosen.length} model${chosen.length === 1 ? '' : 's'} into this one`}
        </Button>
      </PopoverContent>
    </Popover>
  )
}
