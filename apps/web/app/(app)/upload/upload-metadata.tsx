'use client'

import { useId, useState } from 'react'
import { X } from 'lucide-react'
import type { UploadMetadata, uploadOptions } from '@pb/core'
import { useRemixField } from '@/components/model/remix-field'
import { Button } from '@/components/ui/button'
import { SuggestInput } from '@/components/ui/suggest-input'

export type Options = Awaited<ReturnType<typeof uploadOptions>>

function useNames() {
  const [names, setNames] = useState<string[]>([])
  const [draft, setDraft] = useState('')
  const name = draft.trim()
  const canAdd = !!name && !names.some((n) => n.toLowerCase() === name.toLowerCase())
  // Include the last typed name even if the user goes straight to Upload.
  const values = canAdd ? [...names, name] : names
  return {
    names,
    draft,
    setDraft,
    values,
    canAdd,
    add() {
      setNames(values)
      setDraft('')
    },
    /** One chosen from the list, whatever part of it had been typed. */
    pick(value: string) {
      setNames([...names, value])
      setDraft('')
    },
    remove(value: string) {
      setNames(names.filter((n) => n !== value))
    },
  }
}

const willBeCreated = (typed: string, kind: string) => (
  <>
    &ldquo;{typed}&rdquo; will be added as a new {kind}.
  </>
)

function Names({
  label,
  kind,
  isKnown,
  options,
  field,
  limit,
  maxLength,
}: {
  label: string
  /** One of them, as in "a new tag". */
  kind: string
  /** For a name that exists but is not offered under exactly that name. */
  isKnown?: (name: string) => boolean
  options: string[]
  field: ReturnType<typeof useNames>
  limit: number
  maxLength: number
}) {
  const id = useId()
  const chosen = (name: string) => field.names.some((n) => n.toLowerCase() === name.toLowerCase())
  return (
    <div className="min-w-0 space-y-2">
      <label className="block font-medium" htmlFor={id}>
        {label}
      </label>
      <div className="flex gap-2">
        <SuggestInput
          id={id}
          options={options.filter((n) => !chosen(n))}
          listLabel={`Existing ${label.toLowerCase()}`}
          clearLabel={`Clear the ${kind}`}
          newHint={(typed) =>
            chosen(typed) ? 'Already added.' : isKnown?.(typed) ? null : willBeCreated(typed, kind)
          }
          placeholder="Choose or type a name"
          value={field.draft}
          disabled={field.names.length >= limit}
          maxLength={maxLength}
          onChange={field.setDraft}
          onPick={field.pick}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault()
              field.add()
            }
          }}
        />
        <Button
          type="button"
          variant="secondary"
          className="h-10"
          disabled={!field.canAdd}
          onClick={field.add}
        >
          Add
        </Button>
      </div>
      {!!field.names.length && (
        <div className="flex flex-wrap gap-1.5">
          {field.names.map((n) => (
            <button
              key={n}
              type="button"
              aria-label={'Remove ' + n}
              onClick={() => field.remove(n)}
              className="inline-flex max-w-full items-center gap-1 rounded-full bg-[var(--color-surface-2)] px-2.5 py-1 text-xs"
            >
              <span className="truncate">{n}</span>
              <X className="size-3 shrink-0" />
            </button>
          ))}
        </div>
      )}
    </div>
  )
}

export function useUploadMetadata(options: Options, disabled: boolean) {
  const [creator, setCreator] = useState('')
  const tags = useNames()
  const collections = useNames()
  const remix = useRemixField()
  const counts = new Map<string, number>()
  for (const c of options.collections) counts.set(c.name, (counts.get(c.name) ?? 0) + 1)
  const groups = new Map(
    options.collections.map((c) => [
      (counts.get(c.name) ?? 0) > 1 ? c.name + ' (' + c.slug + ')' : c.name,
      c,
    ]),
  )
  const metadata: UploadMetadata | undefined =
    creator.trim() || tags.values.length || collections.values.length || remix.sources.length
      ? {
          creator: creator.trim() || undefined,
          tags: tags.values,
          collections: collections.values.map((name) => {
            const group = groups.get(name)
            return group ? { id: group.id, name: group.name } : { name }
          }),
          remixOf: remix.sources.length ? remix.sources : undefined,
        }
      : undefined
  const fields = (
    <fieldset disabled={disabled} className="min-w-0 space-y-3 text-sm">
      <legend className="font-medium">
        Model details <span className="font-normal text-[var(--color-ink-muted)]">(optional)</span>
      </legend>
      <p className="text-xs text-[var(--color-ink-muted)]">
        Applies to every model in this upload or link. Choose existing names or type new ones. A
        creator here overrides the imported creator.
      </p>
      <div>
        <label className="block pb-2 font-medium" htmlFor="upload-creator">
          Creator
        </label>
        <SuggestInput
          id="upload-creator"
          options={options.creators}
          listLabel="Existing creators"
          clearLabel="Clear the creator"
          newHint={(typed) => willBeCreated(typed, 'creator')}
          value={creator}
          onChange={setCreator}
          maxLength={225}
          placeholder="Keep the imported creator"
        />
      </div>
      <div className="grid gap-3 sm:grid-cols-2">
        <Names
          field={collections}
          options={[...groups.keys()]}
          label="Collections"
          kind="collection"
          // Two sharing a name are listed as "Name (slug)", but typing the name still finds one.
          isKnown={(name) =>
            options.collections.some((c) => c.name.toLowerCase() === name.toLowerCase())
          }
          limit={50}
          maxLength={200}
        />
        <Names
          field={tags}
          options={options.tags}
          label="Tags"
          kind="tag"
          limit={200}
          maxLength={120}
        />
      </div>
      {remix.field}
    </fieldset>
  )
  return { fields, metadata }
}
