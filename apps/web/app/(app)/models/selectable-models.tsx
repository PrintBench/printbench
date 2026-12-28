'use client'

import { useState, useTransition } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { Combine, FolderInput, FolderPlus, Heart, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Select } from '@/components/ui/select'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { ModelCard, type ModelCardProps } from '@/components/model/model-card'
import { cn } from '@/lib/cn'
import { applyModelAction, type BulkOperation } from './bulk-actions'
import { mergeInto } from './merge-actions'

type Choice = { id: string; name: string }
type Model = ModelCardProps & { libraryId: string }

function countModels(count: number) {
  return `${count} model${count === 1 ? '' : 's'}`
}

function successMessage(count: number, action: BulkOperation) {
  const models = countModels(count)
  switch (action.kind) {
    case 'move':
      return `Move queued for ${models}. Follow progress in Background activity.`
    case 'remove':
      return `Removed ${models} from the library.`
    case 'collection':
      return action.member
        ? `Added ${models} to the collection.`
        : `Removed ${models} from the collection.`
    case 'love':
      return `Saved ${models} to Liked.`
  }
}

export function SelectableModels({
  models,
  libraries,
  collections,
  permissions,
}: {
  models: Model[]
  libraries: Choice[]
  collections: Choice[]
  permissions: Record<BulkOperation['kind'], boolean>
}) {
  const router = useRouter()
  const [ids, setIds] = useState<string[]>([])
  const [panel, setPanel] = useState<BulkOperation['kind'] | 'merge' | null>(null)
  const [collectionId, setCollectionId] = useState('')
  const [libraryId, setLibraryId] = useState('')
  const [mainId, setMainId] = useState('')
  const [message, setMessage] = useState('')
  const [errors, setErrors] = useState<string[]>([])
  const [queued, setQueued] = useState(false)
  const [pending, startTransition] = useTransition()
  const selected = models.filter((model) => ids.includes(model.publicId))
  const count = selected.length
  const hasPackage = selected.some((model) => model.isPackage)
  const destinations = libraries.filter((library) =>
    selected.some((model) => model.libraryId !== library.id),
  )
  const enabled = Object.values(permissions).some(Boolean)

  function select(next: string[]) {
    setIds(next)
    setMessage('')
    setErrors([])
    setQueued(false)
  }

  function apply(action: BulkOperation) {
    setPanel(null)
    setErrors([])
    setQueued(false)
    setMessage('Updating selected models…')
    startTransition(async () => {
      try {
        const result = await applyModelAction(
          selected.map((model) => model.publicId),
          action,
        )
        if (!result.failures) {
          if (action.kind === 'collection') setCollectionId('')
          setMessage(result.error)
          return
        }
        const failures = result.failures
        const successes = count - failures.length - result.alreadyThere
        const summary = successes ? successMessage(successes, action) : 'No models updated.'
        setMessage(
          result.alreadyThere
            ? `${summary} Already in that library: ${result.alreadyThere}.`
            : summary,
        )
        setQueued(action.kind === 'move' && successes > 0)
        if (action.kind === 'move' && successes > 0)
          window.dispatchEvent(new Event('model-move-queued'))
        if (failures.length || action.kind === 'move' || action.kind === 'remove') {
          setIds(failures.map((failure) => failure.publicId))
        }
        setErrors(
          failures.map(({ publicId, error }) => {
            const model = selected.find((item) => item.publicId === publicId)!
            return `${model.name} (${model.libraryName} · ${model.path}): ${error}`
          }),
        )
      } catch {
        setMessage('Could not confirm the result. Refresh the page before retrying.')
      }
    })
  }

  function merge() {
    const others = selected.filter((model) => model.publicId !== mainId)
    setPanel(null)
    setErrors([])
    setQueued(false)
    setMessage('Starting the merge…')
    startTransition(async () => {
      try {
        const result = await mergeInto(
          mainId,
          others.map((model) => model.publicId),
        )
        if (!result.ok) {
          setMessage(result.error)
          return
        }
        setMessage('Merge queued. Follow progress in Background activity.')
        setIds([])
        window.dispatchEvent(new Event('model-move-queued'))
      } catch {
        setMessage('Could not confirm the result. Refresh the page before retrying.')
      }
    })
  }

  return (
    <>
      {enabled && (
        <div className="sticky top-0 z-10 mb-4 flex flex-wrap items-center gap-2 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface)] p-2">
          <label className="flex cursor-pointer items-center gap-2 px-2 py-1 text-sm">
            <input
              type="checkbox"
              aria-label="Select all models on this page"
              checked={count === models.length}
              ref={(input) => {
                if (input) input.indeterminate = count > 0 && count < models.length
              }}
              disabled={pending}
              onChange={(event) =>
                select(event.target.checked ? models.map((model) => model.publicId) : [])
              }
            />
            Select page
          </label>
          {count > 0 && (
            <>
              <span className="mr-auto px-1 text-sm" aria-live="polite">
                {count} selected
              </span>
              {permissions.move && (
                <Popover
                  open={panel === 'move'}
                  onOpenChange={(open) => {
                    setPanel(open ? 'move' : null)
                    setLibraryId('')
                  }}
                >
                  <PopoverTrigger asChild>
                    <Button variant="secondary" size="sm" disabled={pending || hasPackage}>
                      <FolderInput /> Move
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent className="w-72 space-y-3 p-3">
                    {destinations.length ? (
                      <>
                        <div className="space-y-1 text-sm">
                          <label htmlFor="bulk-destination">Destination library</label>
                          <Select
                            id="bulk-destination"
                            value={libraryId}
                            onChange={(event) => setLibraryId(event.target.value)}
                          >
                            <option value="">Choose a library</option>
                            {destinations.map((library) => (
                              <option key={library.id} value={library.id}>
                                {library.name}
                              </option>
                            ))}
                          </Select>
                        </div>
                        <Button
                          size="sm"
                          disabled={!libraryId}
                          onClick={() => apply({ kind: 'move', libraryId })}
                        >
                          Move {countModels(count)}
                        </Button>
                      </>
                    ) : (
                      <p className="text-sm">
                        There is no other writable library for this selection.
                      </p>
                    )}
                  </PopoverContent>
                </Popover>
              )}
              {/* Merging edits every model it touches, the permission moving them takes. */}
              {permissions.move && count > 1 && (
                <Popover
                  open={panel === 'merge'}
                  onOpenChange={(open) => {
                    setPanel(open ? 'merge' : null)
                    setMainId('')
                  }}
                >
                  <PopoverTrigger asChild>
                    <Button variant="secondary" size="sm" disabled={pending || hasPackage}>
                      <Combine /> Merge
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent className="w-80 space-y-3 p-3">
                    <div className="space-y-1 text-sm">
                      <label htmlFor="bulk-merge-main">Main model</label>
                      <Select
                        id="bulk-merge-main"
                        value={mainId}
                        onChange={(event) => setMainId(event.target.value)}
                      >
                        <option value="">Choose the one to keep</option>
                        {selected.map((model) => (
                          <option key={model.publicId} value={model.publicId}>
                            {model.name}
                          </option>
                        ))}
                      </Select>
                    </div>
                    <p className="text-xs text-[var(--color-ink-muted)]">
                      It keeps its name, creator, licence and cover. Files, tags, collections,
                      notes, photos and prints from the others move into it. Share links to the
                      others stop working, and a merge cannot be undone.
                    </p>
                    <Button size="sm" disabled={!mainId} onClick={merge}>
                      Merge {countModels(count)}
                    </Button>
                  </PopoverContent>
                </Popover>
              )}
              {permissions.collection && (
                <Popover
                  open={panel === 'collection'}
                  onOpenChange={(open) => setPanel(open ? 'collection' : null)}
                >
                  <PopoverTrigger asChild>
                    <Button variant="secondary" size="sm" disabled={pending}>
                      <FolderPlus /> Collections
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent className="w-72 space-y-3 p-3">
                    {collections.length ? (
                      <>
                        <div className="space-y-1 text-sm">
                          <label htmlFor="bulk-collection">Collection</label>
                          <Select
                            id="bulk-collection"
                            value={collectionId}
                            onChange={(event) => setCollectionId(event.target.value)}
                          >
                            <option value="">Choose a collection</option>
                            {collections.map((collection) => (
                              <option key={collection.id} value={collection.id}>
                                {collection.name}
                              </option>
                            ))}
                          </Select>
                        </div>
                        <div className="flex gap-2">
                          <Button
                            size="sm"
                            disabled={!collectionId}
                            onClick={() =>
                              apply({ kind: 'collection', collectionId, member: true })
                            }
                          >
                            Add to collection
                          </Button>
                          <Button
                            variant="secondary"
                            size="sm"
                            disabled={!collectionId}
                            onClick={() =>
                              apply({ kind: 'collection', collectionId, member: false })
                            }
                          >
                            Remove from it
                          </Button>
                        </div>
                      </>
                    ) : (
                      <p className="text-sm">
                        No collections yet.{' '}
                        <Link className="underline" href="/collections">
                          Create a collection
                        </Link>
                      </p>
                    )}
                  </PopoverContent>
                </Popover>
              )}
              {permissions.love && (
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={pending}
                  onClick={() => apply({ kind: 'love' })}
                >
                  <Heart /> Love
                </Button>
              )}
              {permissions.remove && (
                <Popover
                  open={panel === 'remove'}
                  onOpenChange={(open) => setPanel(open ? 'remove' : null)}
                >
                  <PopoverTrigger asChild>
                    <Button variant="secondary" size="sm" disabled={pending || hasPackage}>
                      <Trash2 /> Remove
                    </Button>
                  </PopoverTrigger>
                  <PopoverContent className="w-72 space-y-3 p-3">
                    <p className="text-sm">
                      Remove {countModels(count)} from the index? Their files stay in storage. Tags,
                      collection memberships and print history are removed. You can re-index the
                      files from library settings.
                    </p>
                    <div className="flex gap-2">
                      <Button variant="danger" size="sm" onClick={() => apply({ kind: 'remove' })}>
                        Remove {countModels(count)}
                      </Button>
                      <Button variant="ghost" size="sm" onClick={() => setPanel(null)}>
                        Cancel
                      </Button>
                    </div>
                  </PopoverContent>
                </Popover>
              )}
              <Button variant="ghost" size="sm" disabled={pending} onClick={() => select([])}>
                Clear
              </Button>
              {hasPackage && (permissions.move || permissions.remove) && (
                <p className="w-full px-2 text-xs">
                  Deselect packages to move, merge or remove models.
                </p>
              )}
            </>
          )}
        </div>
      )}
      <div role="status" className="text-sm">
        {message && (
          <p className="mb-3">
            {message}{' '}
            {queued && (
              <button type="button" className="underline" onClick={() => router.refresh()}>
                Refresh libraries
              </button>
            )}
          </p>
        )}
        {errors.length > 0 && (
          <ul className="mb-3 list-disc space-y-1 pl-5 text-[var(--color-danger)]">
            {errors.map((error, index) => (
              <li key={index}>{error}</li>
            ))}
          </ul>
        )}
      </div>
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5">
        {models.map((model) => (
          <div
            key={model.publicId}
            className={cn(
              'relative grid min-w-0 rounded-[var(--radius-card)]',
              ids.includes(model.publicId) && 'ring-2 ring-[var(--color-accent)]',
            )}
          >
            <ModelCard {...model} />
            {enabled && (
              <label className="absolute right-2 top-2 grid size-8 cursor-pointer place-items-center rounded-[var(--radius-control)] border border-[var(--color-border)] bg-[var(--color-surface)]">
                <input
                  type="checkbox"
                  aria-label={`Select ${model.name}`}
                  checked={ids.includes(model.publicId)}
                  disabled={pending}
                  onChange={(event) =>
                    select(
                      event.target.checked
                        ? [...ids, model.publicId]
                        : ids.filter((id) => id !== model.publicId),
                    )
                  }
                />
              </label>
            )}
          </div>
        ))}
      </div>
    </>
  )
}
