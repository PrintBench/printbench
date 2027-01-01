'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Check, FolderKanban, Loader2 } from 'lucide-react'
import type { ProjectChoice } from '@pb/core'
import { MAX_PROJECT_NAME } from '@pb/core/projects'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Popover, PopoverContent, PopoverTrigger } from '@/components/ui/popover'
import { create, setModel } from '../../projects/actions'

/** Puts this model into projects, from the page you are on when you decide to. */
export function ProjectPicker({
  modelId,
  projects,
  memberOf,
}: {
  modelId: string
  /** The ones still being worked on. */
  projects: ProjectChoice[]
  /** The ones it is in, which may include some that are done. */
  memberOf: ProjectChoice[]
}) {
  const router = useRouter()
  const [name, setName] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  const member = new Set(memberOf.map((project) => project.id))
  const open = new Set(projects.map((project) => project.id))
  const listed = [...projects, ...memberOf.filter((project) => !open.has(project.id))]

  function toggle(projectId: string, next: boolean) {
    setError(null)
    startTransition(async () => {
      const result = await setModel(projectId, modelId, next)
      if (!result.ok) setError(result.error)
      else router.refresh()
    })
  }

  function addNew(event: React.FormEvent) {
    event.preventDefault()
    setError(null)
    startTransition(async () => {
      const created = await create({ name, notes: '', status: 'active', dueAt: null })
      if (!created.ok) return setError(created.error)
      setName('')
      const added = await setModel(created.id, modelId, true)
      if (!added.ok) setError(added.error)
      router.refresh()
    })
  }

  return (
    <Popover onOpenChange={(opened) => opened && setError(null)}>
      <PopoverTrigger asChild>
        <Button variant="ghost" size="sm" aria-label="Projects">
          <FolderKanban />
          <span className="hidden sm:inline">Projects</span>
        </Button>
      </PopoverTrigger>

      <PopoverContent className="w-72 p-2">
        <div className="max-h-64 overflow-y-auto">
          {listed.map((project) => (
            <label
              key={project.id}
              className="flex cursor-pointer items-center gap-2 rounded-[var(--radius-control)] px-2 py-1.5 text-sm hover:bg-[var(--color-surface-2)]"
            >
              <input
                type="checkbox"
                checked={member.has(project.id)}
                disabled={pending}
                onChange={(event) => toggle(project.id, event.target.checked)}
              />
              <span className="min-w-0 truncate">{project.name}</span>
            </label>
          ))}
        </div>

        <form
          onSubmit={addNew}
          className={
            listed.length > 0
              ? 'mt-1 flex gap-1.5 border-t border-[var(--color-border)] pt-2'
              : 'flex gap-1.5'
          }
        >
          <Input
            aria-label="New project"
            placeholder="New project"
            value={name}
            maxLength={MAX_PROJECT_NAME}
            onChange={(event) => setName(event.target.value)}
            className="h-8"
          />
          <Button
            type="submit"
            size="sm"
            aria-label="Create project and add this model"
            disabled={pending || !name.trim()}
          >
            {pending ? <Loader2 className="animate-spin" /> : <Check />}
          </Button>
        </form>

        {error && <p className="px-2 pt-2 text-xs text-[var(--color-danger)]">{error}</p>}
      </PopoverContent>
    </Popover>
  )
}
