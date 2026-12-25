'use client'

import { useState } from 'react'
import Link from 'next/link'
import type { Route } from 'next'
import { ArrowLeft } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { UploadDropzone } from './upload-dropzone'

/**
 * Uploading into a model that already exists.
 *
 * A page rather than a panel on the model: a large file takes minutes, and a
 * panel that closed on a stray click would take the upload with it.
 */
export function AddToModel({
  publicId,
  name,
  libraryId,
  blocked,
}: {
  publicId: string
  name: string
  libraryId: string
  /** Why this model cannot take files, when it cannot. */
  blocked: string | null
}) {
  const [added, setAdded] = useState(0)

  return (
    <div className="max-w-3xl space-y-5 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface)] p-4 sm:p-6">
      {blocked ? (
        <p className="text-sm">{blocked}</p>
      ) : (
        <UploadDropzone
          libraryId={libraryId}
          modelPublicId={publicId}
          onUploaded={() => setAdded((count) => count + 1)}
        />
      )}
      {added > 0 && (
        <p role="status" className="text-sm">
          Added {added} file{added === 1 ? '' : 's'} to {name}. They show on its page once they have
          been indexed, usually within a few seconds.
        </p>
      )}
      <Button asChild variant="secondary" size="sm">
        <Link href={`/models/${publicId}` as Route}>
          <ArrowLeft />
          Back to {name}
        </Link>
      </Button>
    </div>
  )
}
