'use client'

import type { UploadMetadata } from '@pb/core'
import { useCallback, useEffect, useRef, useState } from 'react'
import { useRouter } from 'next/navigation'
import * as tus from 'tus-js-client'
import { CheckCircle2, FolderUp, TriangleAlert, Upload, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { cn } from '@/lib/cn'
import { createModelUploadTicket, createUploadTicket } from './actions'

/**
 * Resumable uploads, via tus.
 *
 * Resumability is the point. A single miniature can be hundreds of megabytes
 * and a pack can be gigabytes; losing all of it to a dropped connection at 90%
 * is the difference between a feature people use and one they avoid. tus
 * resumes from the last confirmed byte, including across a page reload.
 *
 * Folder drag-and-drop preserves the directory structure, because that
 * structure is exactly what the scanner uses to group files into models — a
 * flattened upload of "Dragon/stl/body.stl" would become an unrelated loose
 * file.
 */

type Status = 'queued' | 'uploading' | 'done' | 'failed'

interface Item {
  id: number
  file: File
  /** Path within the drop, so folder structure survives. */
  relativePath: string
  progress: number
  status: Status
  error?: string
  cancellation: AbortController
}

/** Formats the same way the rest of the app does. */
function formatSize(bytes: number): string {
  const units = ['B', 'KB', 'MB', 'GB']
  const exponent = Math.min(Math.floor(Math.log(Math.max(bytes, 1)) / Math.log(1024)), 3)
  return `${(bytes / 1024 ** exponent).toFixed(exponent === 0 ? 0 : 1)} ${units[exponent]}`
}

export function UploadDropzone({
  libraryId,
  modelPublicId,
  metadata,
  onBusyChange,
  onUploaded,
}: {
  libraryId: string
  /** Set to add the files to this model instead of creating new ones. */
  modelPublicId?: string
  metadata?: UploadMetadata
  onBusyChange?: (busy: boolean) => void
  onUploaded?: () => void
}) {
  const router = useRouter()
  const [starting, setStarting] = useState(false)
  const [items, setItems] = useState<Item[]>([])
  const [dragging, setDragging] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const nextId = useRef(0)
  const inputRef = useRef<HTMLInputElement>(null)
  const folderRef = useRef<HTMLInputElement>(null)

  const busy = starting || items.some((item) => item.status === 'uploading')
  useEffect(() => {
    onBusyChange?.(busy)
  }, [busy, onBusyChange])

  const add = useCallback((files: { file: File; relativePath: string }[]) => {
    const added = files.map(({ file, relativePath }): Item => ({
      id: nextId.current++,
      cancellation: new AbortController(),
      file,
      relativePath,
      progress: 0,
      status: 'queued',
    }))
    setItems((current) => [...current, ...added])
  }, [])

  const update = useCallback((id: number, patch: Partial<Item>) => {
    setItems((current) => current.map((item) => (item.id === id ? { ...item, ...patch } : item)))
  }, [])

  async function start() {
    if (!libraryId) {
      setError('Choose a library first.')
      return
    }
    setError(null)

    setStarting(true)
    try {
      const sharedTicket = modelPublicId
        ? await createModelUploadTicket(modelPublicId)
        : metadata
          ? null
          : await createUploadTicket(libraryId)
      if (sharedTicket && !sharedTicket.ok) {
        setError(sharedTicket.error)
        return
      }

      for (const item of items) {
        if (item.status === 'done' || item.status === 'uploading') continue

        // This loop holds a snapshot of the queue. Removal can happen while
        // waiting for an earlier ticket or while this row's ticket is in flight.
        const { signal } = item.cancellation
        if (signal.aborted) continue
        const ticket =
          sharedTicket ??
          (await createUploadTicket(libraryId, {
            path: item.relativePath,
            size: item.file.size,
            metadata: metadata!,
          }))
        if (signal.aborted) continue
        if (!ticket.ok) {
          update(item.id, { status: 'failed', error: ticket.error })
          continue
        }
        const upload = new tus.Upload(item.file, {
          endpoint: ticket.endpoint,
          // Five megabytes: small enough that a dropped connection loses little,
          // large enough that per-chunk overhead stays negligible on a big file.
          chunkSize: 5 * 1024 * 1024,
          retryDelays: [0, 1000, 3000, 5000, 10_000],
          metadata: {
            libraryId,
            relativePath: item.relativePath,
            filename: item.file.name,
          },
          // Lets tus resume this exact file after a reload instead of restarting.
          storeFingerprintForResuming: true,
          removeFingerprintOnSuccess: true,
          fingerprint: async (file) =>
            [
              'printbench-upload-v3',
              window.location.protocol,
              window.location.host,
              libraryId,
              // A resumed upload keeps the ticket it began with, and so its model.
              ...(modelPublicId ? [`model:${modelPublicId}`] : []),
              file.name,
              file.type,
              file.size,
              file.lastModified,
              item.relativePath,
              ...(metadata ? [JSON.stringify(metadata)] : []),
            ].join('|'),
          onError: (uploadError) => {
            signal.removeEventListener('abort', abort)
            // A refusal is worded for the person; tus wraps it in request details.
            const refusal =
              uploadError instanceof tus.DetailedError &&
              uploadError.originalResponse?.getStatus() === 422
                ? uploadError.originalResponse.getBody()
                : null
            update(item.id, { status: 'failed', error: refusal || uploadError.message })
          },
          onProgress: (sent, total) => {
            update(item.id, { status: 'uploading', progress: total > 0 ? sent / total : 0 })
          },
          onSuccess: () => {
            signal.removeEventListener('abort', abort)
            update(item.id, { status: 'done', progress: 1 })
            // The worker queues a scan on completion, so the model appears on its
            // own; refresh so the library counts catch up.
            router.refresh()
            onUploaded?.()
          },
        })

        const abort = () => void upload.abort()
        signal.addEventListener('abort', abort, { once: true })
        update(item.id, { status: 'uploading' })
        upload.start()
      }
    } catch {
      setError('Could not start the upload. Please try again.')
    } finally {
      setStarting(false)
    }
  }

  function cancel(item: Item) {
    item.cancellation.abort()
    setItems((current) => current.filter((entry) => entry.id !== item.id))
  }

  /**
   * Reads a drop, walking directories when the browser exposes them.
   *
   * webkitGetAsEntry is non-standard but universally supported, and it is the
   * only way to get the folder structure out of a drag-and-drop.
   */
  async function onDrop(event: React.DragEvent) {
    event.preventDefault()
    setDragging(false)

    const entries = [...event.dataTransfer.items]
      .map((item) => item.webkitGetAsEntry?.())
      .filter((entry): entry is FileSystemEntry => entry != null)

    if (entries.length === 0) {
      add([...event.dataTransfer.files].map((file) => ({ file, relativePath: file.name })))
      return
    }

    const collected: { file: File; relativePath: string }[] = []
    await Promise.all(entries.map((entry) => walkEntry(entry, '', collected)))
    add(collected)
  }

  const pending = items.filter((item) => item.status !== 'done')
  const totalBytes = items.reduce((sum, item) => sum + item.file.size, 0)

  return (
    <div className="space-y-4">
      <div
        onDragOver={(event) => {
          event.preventDefault()
          setDragging(true)
        }}
        onDragLeave={() => setDragging(false)}
        onDrop={(event) => void onDrop(event)}
        className={cn(
          'rounded-[var(--radius-card)] border-2 border-dashed p-6 sm:p-8 text-center transition-colors',
          dragging
            ? 'border-[var(--color-accent)] bg-[var(--color-accent-soft)]'
            : 'border-[var(--color-border-strong)]',
        )}
      >
        <Upload className="mx-auto mb-3 size-7 text-[var(--color-ink-faint)]" />
        <p className="text-sm font-medium">Drop files or folders here</p>
        <p className="mt-1 text-sm text-[var(--color-ink-muted)]">
          {modelPublicId
            ? 'They join this model. Unpack ZIP files first.'
            : 'Folder structure is kept and ZIP files are unpacked automatically.'}
        </p>

        <div className="mt-4 flex flex-wrap justify-center gap-2">
          <Button variant="secondary" size="sm" onClick={() => inputRef.current?.click()}>
            Choose files
          </Button>
          <Button variant="secondary" size="sm" onClick={() => folderRef.current?.click()}>
            <FolderUp />
            Choose a folder
          </Button>
        </div>

        <input
          ref={inputRef}
          type="file"
          multiple
          hidden
          onChange={(event) =>
            add([...(event.target.files ?? [])].map((file) => ({ file, relativePath: file.name })))
          }
        />
        <input
          ref={folderRef}
          type="file"
          multiple
          hidden
          // Non-standard but universally supported; the only way to pick a whole
          // folder and keep its structure.
          {...({ webkitdirectory: '', directory: '' } as Record<string, string>)}
          onChange={(event) =>
            add(
              [...(event.target.files ?? [])].map((file) => ({
                file,
                relativePath:
                  (file as File & { webkitRelativePath?: string }).webkitRelativePath || file.name,
              })),
            )
          }
        />
      </div>

      {error && (
        <p role="alert" className="text-sm text-[var(--color-danger)]">
          {error}
        </p>
      )}

      {items.length > 0 && (
        <>
          <div className="flex items-center justify-between">
            <p className="text-sm text-[var(--color-ink-muted)]">
              {items.length} file{items.length === 1 ? '' : 's'} · {formatSize(totalBytes)}
            </p>
            <div className="flex gap-2">
              <Button variant="ghost" size="sm" disabled={busy} onClick={() => setItems([])}>
                Clear
              </Button>
              <Button
                size="sm"
                disabled={starting || pending.length === 0}
                onClick={() => void start()}
              >
                <Upload />
                Upload {pending.length > 0 ? pending.length : ''}
              </Button>
            </div>
          </div>

          <ul className="divide-y divide-[var(--color-border)] overflow-hidden rounded-[var(--radius-card)] border border-[var(--color-border)]">
            {items.map((item) => (
              <li key={item.id} className="flex items-center gap-3 px-3 py-2">
                <span className="w-5 shrink-0">
                  {item.status === 'done' && (
                    <CheckCircle2 className="size-4 text-[var(--color-success)]" />
                  )}
                  {item.status === 'failed' && (
                    <TriangleAlert className="size-4 text-[var(--color-danger)]" />
                  )}
                </span>

                <span className="min-w-0 flex-1">
                  <span className="block truncate text-sm" title={item.relativePath}>
                    {item.relativePath}
                  </span>
                  {item.status === 'uploading' && (
                    <span className="mt-1 block h-1 w-full overflow-hidden rounded-full bg-[var(--color-surface-2)]">
                      <span
                        className="block h-full bg-[var(--color-accent)] transition-[width]"
                        style={{ width: `${Math.round(item.progress * 100)}%` }}
                      />
                    </span>
                  )}
                  {item.error && (
                    <span className="block text-xs text-[var(--color-danger)]">{item.error}</span>
                  )}
                </span>

                <span className="shrink-0 text-xs tabular-nums text-[var(--color-ink-muted)]">
                  {item.status === 'uploading'
                    ? `${Math.round(item.progress * 100)}%`
                    : formatSize(item.file.size)}
                </span>

                {item.status !== 'done' && (
                  <button
                    type="button"
                    onClick={() => cancel(item)}
                    aria-label={`Remove ${item.relativePath}`}
                    className="shrink-0 text-[var(--color-ink-faint)] hover:text-[var(--color-ink)]"
                  >
                    <X className="size-4" />
                  </button>
                )}
              </li>
            ))}
          </ul>
        </>
      )}
    </div>
  )
}

/** Recursively reads a dropped directory entry. */
async function walkEntry(
  entry: FileSystemEntry,
  prefix: string,
  out: { file: File; relativePath: string }[],
): Promise<void> {
  if (entry.isFile) {
    const file = await new Promise<File>((resolve, reject) =>
      (entry as FileSystemFileEntry).file(resolve, reject),
    )
    out.push({ file, relativePath: prefix ? `${prefix}/${entry.name}` : entry.name })
    return
  }

  if (!entry.isDirectory) return
  const reader = (entry as FileSystemDirectoryEntry).createReader()
  const nested = prefix ? `${prefix}/${entry.name}` : entry.name

  /*
   * readEntries returns at most 100 entries per call and signals the end with
   * an empty batch. Reading once silently truncates any folder with more than
   * a hundred files, which a model pack very often has.
   */
  for (;;) {
    const batch = await new Promise<FileSystemEntry[]>((resolve, reject) =>
      reader.readEntries(resolve, reject),
    )
    if (batch.length === 0) break
    await Promise.all(batch.map((child) => walkEntry(child, nested, out)))
  }
}
