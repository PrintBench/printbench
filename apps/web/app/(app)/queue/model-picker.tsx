'use client'

import { useEffect, useRef, useState, useTransition } from 'react'
import { Box, Loader2, Search, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { findModels, type ModelChoice } from './actions'

export type PickedModel = Pick<ModelChoice, 'id' | 'name' | 'libraryName'>

/**
 * Chooses a model from the library, by searching for it.
 *
 * Once one is chosen the search box gives way to its name, so there is never
 * a half-typed search sitting where the answer should be.
 */
export function ModelPicker({
  id,
  value,
  initialQuery = '',
  onChange,
}: {
  id: string
  value: PickedModel | null
  /** Usually the request's own title: the obvious first thing to search for. */
  initialQuery?: string
  onChange: (model: PickedModel | null) => void
}) {
  const [query, setQuery] = useState(initialQuery)
  const [found, setFound] = useState<{ term: string; models: ModelChoice[] } | null>(null)
  const [searching, startSearch] = useTransition()

  /*
   * The result of the newest keystroke, not of the newest response. Search
   * responses arrive out of order often enough that without this the list can
   * settle on the answer to a prefix the user has already typed past.
   */
  const latest = useRef(0)
  const term = query.trim()

  useEffect(() => {
    if (value || term.length < 2) return

    // Debounced: every keystroke hitting the database is a lot of round trips
    // for a field that changes fast.
    const handle = setTimeout(() => {
      const ticket = ++latest.current
      startSearch(async () => {
        const models = await findModels(term)
        if (ticket === latest.current) setFound({ term, models })
      })
    }, 200)

    return () => clearTimeout(handle)
  }, [term, value])

  if (value) {
    return (
      <div className="flex h-10 items-center gap-2 rounded-[var(--radius-control)] border border-[var(--color-border)] bg-[var(--color-surface-2)] pl-3 pr-1">
        <Box className="size-4 shrink-0 text-[var(--color-ink-faint)]" />
        <span className="min-w-0 flex-1 truncate text-sm">
          {value.name}
          {value.libraryName && (
            <span className="text-[var(--color-ink-faint)]"> · {value.libraryName}</span>
          )}
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          aria-label={`Choose a different model instead of ${value.name}`}
          onClick={() => onChange(null)}
        >
          <X />
          Change
        </Button>
      </div>
    )
  }

  const results = term.length >= 2 ? (found?.models ?? []) : []
  const settled = !searching && found?.term === term

  return (
    <div>
      <div className="relative">
        <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-[var(--color-ink-faint)]" />
        <Input
          id={id}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          placeholder="Search your library"
          autoComplete="off"
          className="pl-9 pr-9"
        />
        {searching && (
          <Loader2 className="absolute right-3 top-1/2 size-4 -translate-y-1/2 animate-spin text-[var(--color-ink-faint)]" />
        )}
      </div>

      {results.length > 0 && (
        <ul
          aria-label="Matching models"
          className="mt-1 max-h-56 overflow-y-auto rounded-[var(--radius-control)] border border-[var(--color-border)] p-1"
        >
          {results.map((model) => (
            <li key={model.id}>
              <button
                type="button"
                onClick={() => onChange(model)}
                className="flex w-full items-baseline gap-2 rounded-[var(--radius-control)] px-2 py-1.5 text-left hover:bg-[var(--color-surface-2)]"
              >
                <span className="min-w-0 truncate text-sm">{model.name}</span>
                {model.libraryName && (
                  <span className="min-w-0 truncate text-xs text-[var(--color-ink-faint)]">
                    {model.libraryName}
                  </span>
                )}
              </button>
            </li>
          ))}
        </ul>
      )}

      {settled && term.length >= 2 && results.length === 0 && (
        <p className="mt-1.5 text-xs text-[var(--color-ink-muted)]">
          Nothing in the library matches that. Choose &ldquo;Not in the library yet&rdquo; to
          describe it instead.
        </p>
      )}
    </div>
  )
}
