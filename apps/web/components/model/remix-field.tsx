'use client'

import { useEffect, useId, useState } from 'react'
import { Link2, Plus, X } from 'lucide-react'
import type { ModelChoice, RemixSourceInput } from '@pb/core'
import { findRemixOriginals } from '@/app/(app)/models/remix-actions'
import { Input } from '@/components/ui/input'

/** The same ceiling the server applies. */
const MAX_ORIGINALS = 20

/** The web address someone typed or pasted, allowing for a missing https://. */
function webAddress(typed: string): string | null {
  const text = typed.trim()
  const url = /^[\w-]+(\.[\w-]+)+\//.test(text) ? `https://${text}` : text
  return /^https?:\/\/\S+$/i.test(url) && URL.canParse(url) ? url : null
}

/**
 * What a model is a remix of: models in the library, or ones published elsewhere.
 *
 * One box does for both, because which of the two it is depends on whether the
 * original happens to be here, and that is what the search finds out.
 *
 * A link left in the box counts, so pasting one and going straight to Save or
 * Upload does not lose it. It is counted here rather than added when the box
 * loses focus: that would shift the page and move the button being clicked.
 */
export function useRemixField(initial: RemixSourceInput[] = [], exclude?: string) {
  const [value, setValue] = useState(initial)
  const [query, setQuery] = useState('')
  const [first] = useState(initial)
  const url = webAddress(query)
  const pending: RemixSourceInput[] =
    url && !value.some((original) => original.url === url) ? [{ url }] : []
  return {
    /** A name box left empty means "no name", which the server fills in from the link. */
    sources: [...value, ...pending].map(({ name, ...original }) => ({
      ...original,
      name: name?.trim() || undefined,
    })),
    changed: value !== first || pending.length > 0,
    field: (
      <RemixField
        value={value}
        onChange={setValue}
        query={query}
        setQuery={setQuery}
        exclude={exclude}
      />
    ),
  }
}

function RemixField({
  value,
  onChange,
  query,
  setQuery,
  exclude,
}: {
  value: RemixSourceInput[]
  onChange: (value: RemixSourceInput[]) => void
  query: string
  setQuery: (query: string) => void
  /** The model being edited, which cannot be its own original. */
  exclude?: string
}) {
  const id = useId()
  const [found, setFound] = useState<{ query: string; models: ModelChoice[] } | null>(null)
  const [failed, setFailed] = useState(false)
  const typed = query.trim()
  const url = webAddress(typed)
  const searching = typed !== '' && !url

  useEffect(() => {
    if (!searching) return
    let stale = false
    const timer = setTimeout(() => {
      findRemixOriginals(typed, exclude)
        .then((models) => {
          if (stale) return
          setFound({ query: typed, models })
          setFailed(false)
        })
        .catch(() => {
          if (!stale) setFailed(true)
        })
    }, 250)
    return () => {
      stale = true
      clearTimeout(timer)
    }
  }, [searching, typed, exclude])

  function add(original: RemixSourceInput) {
    const same = (other: RemixSourceInput) =>
      original.publicId
        ? other.publicId === original.publicId
        : original.url
          ? other.url === original.url
          : !other.publicId &&
            !other.url &&
            other.name?.toLowerCase() === original.name?.toLowerCase()
    if (!value.some(same)) onChange([...value, original])
    setQuery('')
    setFound(null)
  }

  const models = (found?.models ?? []).filter(
    (model) => !value.some((original) => original.publicId === model.publicId),
  )
  const option =
    'flex w-full min-w-0 items-center gap-2 rounded-[var(--radius-control)] px-2 py-1.5 text-left text-sm hover:bg-[var(--color-surface-2)]'

  return (
    <div className="min-w-0 space-y-2 text-sm">
      <label className="block font-medium" htmlFor={id}>
        Remix of
      </label>
      {value.length > 0 && (
        <ul className="space-y-1.5" aria-label="Original models">
          {value.map((original, index) => (
            <li
              key={original.publicId ?? original.url ?? original.name}
              className="flex min-w-0 items-center gap-2 rounded-[var(--radius-control)] border border-[var(--color-border)] py-1 pl-2.5 pr-1"
            >
              {original.url ? (
                <span className="min-w-0 flex-1 space-y-1 py-1">
                  <Input
                    aria-label={`Name of the model at ${original.url}`}
                    placeholder="Name of the original (optional)"
                    maxLength={300}
                    value={original.name ?? ''}
                    onChange={(event) =>
                      onChange(
                        value.map((other, at) =>
                          at === index ? { ...other, name: event.target.value } : other,
                        ),
                      )
                    }
                  />
                  <span className="flex items-center gap-1 text-xs text-[var(--color-ink-muted)]">
                    <Link2 className="size-3 shrink-0" />
                    <span className="truncate">{original.url}</span>
                  </span>
                </span>
              ) : (
                <span className="min-w-0 flex-1 truncate">{original.name}</span>
              )}
              <button
                type="button"
                aria-label={`Remove ${original.name || original.url}`}
                onClick={() => onChange(value.filter((_, at) => at !== index))}
                className="flex size-8 shrink-0 items-center justify-center text-[var(--color-ink-faint)] hover:text-[var(--color-ink)]"
              >
                <X className="size-4" />
              </button>
            </li>
          ))}
        </ul>
      )}
      <Input
        id={id}
        type="search"
        autoComplete="off"
        placeholder="Find a model, or paste a link to one"
        aria-describedby={`${id}-hint`}
        maxLength={2000}
        value={query}
        disabled={value.length >= MAX_ORIGINALS}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={(event) => {
          if (event.key !== 'Enter' || event.nativeEvent.isComposing) return
          event.preventDefault()
          if (url) add({ url })
        }}
      />
      <p id={`${id}-hint`} className="text-xs text-[var(--color-ink-faint)]">
        If this was made from another model, say which. Leave blank if not.
      </p>
      {failed && searching && (
        <p role="alert" className="text-xs text-[var(--color-danger)]">
          Could not search your models.
        </p>
      )}
      {(url || (searching && found)) && (
        <ul
          aria-label="Models to choose from"
          className="max-h-64 overflow-y-auto rounded-[var(--radius-control)] border border-[var(--color-border)] p-1"
        >
          {url ? (
            <li>
              <button type="button" className={option} onClick={() => add({ url })}>
                <Link2 className="size-4 shrink-0" />
                <span className="truncate">Use this link</span>
              </button>
            </li>
          ) : (
            <>
              {models.map((model) => (
                <li key={model.publicId}>
                  <button
                    type="button"
                    className={option}
                    onClick={() => add({ publicId: model.publicId, name: model.name })}
                  >
                    <span className="min-w-0">
                      <span className="block truncate">{model.name}</span>
                      <span className="block truncate text-xs text-[var(--color-ink-faint)]">
                        {model.libraryName} · {model.path}
                      </span>
                    </span>
                  </button>
                </li>
              ))}
              <li>
                <button
                  type="button"
                  className={option}
                  onClick={() => add({ name: typed.slice(0, 300) })}
                >
                  <Plus className="size-4 shrink-0" />
                  <span className="truncate">
                    Use &ldquo;{typed}&rdquo;, which is not in my library
                  </span>
                </button>
              </li>
            </>
          )}
        </ul>
      )}
    </div>
  )
}
