'use client'

import { useState, useTransition } from 'react'
import Link from 'next/link'
import { useRouter } from 'next/navigation'
import { FolderInput, FolderPlus, Heart, Trash2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Select } from '@/components/ui/select'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { ModelCard, type ModelCardProps } from '@/components/model/model-card'
import { cn } from '@/lib/cn'
import { applyModelAction, type BulkOperation } from './bulk-actions'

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
  const [panel, setPanel] = useState<BulkOperation['kind'] | null>(null)
  const [collectionId, setCollectionId] = useState('')
  const [libraryId, setLibraryId] = useState('')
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
                <p className="w-full px-2 text-xs">Deselect packages to move or remove models.</p>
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
