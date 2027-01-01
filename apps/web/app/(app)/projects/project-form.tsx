'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import type { Route } from 'next'
import { Check, Loader2, Pencil, Plus, Trash2 } from 'lucide-react'
import {
  MAX_PROJECT_NAME,
  MAX_PROJECT_NOTES,
  PROJECT_STATUSES,
  PROJECT_STATUS_LABELS,
  type ProjectStatus,
} from '@pb/core/projects'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { dayOf, endOfDay } from '../queue/due-date'
import { create, remove, update, type ProjectFields } from './actions'

export interface EditableProject extends ProjectFields {
  id: string
}

/** Opens the form for a new project, and goes to it once it is made. */
export function NewProject() {
  const router = useRouter()
  const [open, setOpen] = useState(false)

  if (!open) {
    return (
      <Button onClick={() => setOpen(true)}>
        <Plus />
        New project
      </Button>
    )
  }
  return (
    <Card>
      <ProjectForm
        onClose={() => setOpen(false)}
        save={async (fields) => {
          const result = await create(fields)
          if (result.ok) router.push(`/projects/${result.id}` as Route)
          return result
        }}
      />
    </Card>
  )
}

export function ProjectControls({ project }: { project: EditableProject }) {
  const router = useRouter()
  const [editing, setEditing] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  if (editing) {
    return (
      <Card className="mb-6">
        <ProjectForm
          project={project}
          onClose={() => setEditing(false)}
          save={async (fields) => {
            const result = await update(project.id, fields)
            if (result.ok) {
              setEditing(false)
              router.refresh()
            }
            return result
          }}
        />
      </Card>
    )
  }

  return (
    <div className="mb-6 flex flex-wrap items-center gap-2">
      <Button variant="secondary" size="sm" onClick={() => setEditing(true)}>
        <Pencil />
        Edit project
      </Button>
      <Button
        variant="ghost"
        size="sm"
        disabled={pending}
        onClick={() => {
          if (
            !confirm(
              `Delete "${project.name}"? Its models, requests, prints and filament all stay where they are.`,
            )
          )
            return
          startTransition(async () => {
            const result = await remove(project.id)
            if (result.ok) router.push('/projects')
            else setError(result.error)
          })
        }}
      >
        {pending ? <Loader2 className="animate-spin" /> : <Trash2 />}
        Delete
      </Button>
      {error && <p className="text-sm text-[var(--color-danger)]">{error}</p>}
    </div>
  )
}

function ProjectForm({
  project,
  save,
  onClose,
}: {
  project?: EditableProject
  save: (fields: ProjectFields) => Promise<{ ok: true } | { ok: false; error: string }>
  onClose: () => void
}) {
  const [name, setName] = useState(project?.name ?? '')
  const [notes, setNotes] = useState(project?.notes ?? '')
  const [status, setStatus] = useState<ProjectStatus>(project?.status ?? 'active')
  const [due, setDue] = useState(dayOf(project?.dueAt ?? null))
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  return (
    <form
      className="space-y-4 p-4"
      onSubmit={(event) => {
        event.preventDefault()
        setError(null)
        startTransition(async () => {
          const result = await save({
            name,
            notes,
            status,
            // Untouched means unchanged, whatever time zone this is edited from.
            dueAt: project && due === dayOf(project.dueAt) ? project.dueAt : endOfDay(due),
          })
          if (!result.ok) setError(result.error)
        })
      }}
    >
      <h2 className="text-sm font-semibold">{project ? 'Edit project' : 'New project'}</h2>
      <div className="grid gap-3 sm:grid-cols-4">
        <Field label="Name" htmlFor="project-name" className="sm:col-span-2">
          <Input
            autoFocus
            value={name}
            maxLength={MAX_PROJECT_NAME}
            onChange={(event) => setName(event.target.value)}
            placeholder="Market stall, spring"
          />
        </Field>
        <Field label="Status" htmlFor="project-status">
          <Select
            value={status}
            onChange={(event) => setStatus(event.target.value as ProjectStatus)}
          >
            {PROJECT_STATUSES.map((value) => (
              <option key={value} value={value}>
                {PROJECT_STATUS_LABELS[value]}
              </option>
            ))}
          </Select>
        </Field>
        <Field label="Due" htmlFor="project-due">
          <Input type="date" value={due} onChange={(event) => setDue(event.target.value)} />
        </Field>
      </div>
      <Field label="Notes" htmlFor="project-notes">
        <textarea
          rows={3}
          value={notes}
          maxLength={MAX_PROJECT_NOTES}
          onChange={(event) => setNotes(event.target.value)}
          className="w-full rounded-[var(--radius-control)] border border-[var(--color-border)] bg-[var(--color-surface)] px-3 py-2 text-sm text-[var(--color-ink)] transition-colors focus:border-[var(--color-accent)]"
        />
      </Field>
      {error && <p className="text-sm text-[var(--color-danger)]">{error}</p>}
      <div className="flex items-center gap-2">
        <Button type="submit" disabled={pending || !name.trim()}>
          {pending ? <Loader2 className="animate-spin" /> : <Check />}
          {project ? 'Save changes' : 'Create project'}
        </Button>
        <Button type="button" variant="ghost" onClick={onClose}>
          Cancel
        </Button>
      </div>
    </form>
  )
}
