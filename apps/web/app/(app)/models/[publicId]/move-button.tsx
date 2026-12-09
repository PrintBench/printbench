'use client'

import { useState, useTransition } from 'react'
import { Cloud, FolderInput, HardDrive, Loader2 } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { listMoveTargets, moveToLibrary, type MoveTarget } from './move-actions'

/**
 * Moving a model to another library.
 *
 * The fix for uploading to the wrong one, which otherwise means deleting the
 * model and uploading it again — losing its tags, notes, collections, print
 * history and share link on the way. So the panel says what comes with it:
 * the reason to use this rather than the obvious workaround is exactly what a
 * user cannot see from the outside.
 */

export function MoveButton({
  publicId,
  name,
  libraryName,
}: {
  publicId: string
  name: string
  libraryName: string
}) {
  const [open, setOpen] = useState(false)
  const [targets, setTargets] = useState<MoveTarget[] | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  function load(open: boolean) {
    setOpen(open)
    setError(null)
    if (!open) return
    // Fetched on open rather than with the page: most visits never touch this,
    // and the answer includes a path collision check per library.
    startTransition(async () => setTargets(await listMoveTargets(publicId)))
  }

  function move(target: MoveTarget) {
    setError(null)

    startTransition(async () => {
      const result = await moveToLibrary(publicId, target.id)
      if (!result.ok) {
        setError(result.error)
        return
      }
      setOpen(false)
      window.dispatchEvent(new Event('model-move-queued'))
    })
  }

  return (
    <Popover open={open} onOpenChange={load}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="sm" title={`Move ${name} to another library`}>
          <FolderInput />
          <span className="hidden sm:inline">Move</span>
        </Button>
      </PopoverTrigger>

      <PopoverContent className="w-80 space-y-3 p-3">
        <div>
          <p className="text-sm font-medium">Move to another library</p>
          <p className="mt-1 text-xs text-[var(--color-ink-muted)]">
            Currently in {libraryName}. The files move; its tags, notes, collections, print history
            and share link stay with it.
          </p>
        </div>

        {targets === null ? (
          <p className="flex items-center gap-2 text-xs text-[var(--color-ink-muted)]">
            <Loader2 className="size-3 animate-spin" />
            Looking for libraries…
          </p>
        ) : targets.length === 0 ? (
          /*
           * Said plainly. The usual cause is having only one library that can
           * be written to, which is not obvious from a panel showing nothing.
           */
          <p className="text-xs text-[var(--color-ink-faint)]">
            There is nowhere to move it to. A library can only receive a model if this app owns it,
            or if writes were turned on for it.
          </p>
        ) : (
          <ul className="space-y-1">
            {targets.map((target) => (
              <li key={target.id}>
                <Button
                  variant="secondary"
                  size="sm"
                  className="w-full justify-start"
                  disabled={pending || target.occupied}
                  onClick={() => move(target)}
                >
                  {target.backend === 's3' ? <Cloud /> : <HardDrive />}
                  <span className="truncate">{target.name}</span>
                </Button>
                {target.occupied && (
                  // Told here rather than as an error after choosing: the fix
                  // is to rename one of them, which is a different job.
                  <p className="mt-0.5 px-1 text-xs text-[var(--color-ink-faint)]">
                    Something is already at this model&rsquo;s path there.
                  </p>
                )}
              </li>
            ))}
          </ul>
        )}

        {error && <p className="text-xs text-[var(--color-danger)]">{error}</p>}
      </PopoverContent>
    </Popover>
  )
}
