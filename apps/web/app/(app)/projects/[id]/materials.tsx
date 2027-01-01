'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Check, Loader2, Plus } from 'lucide-react'
import type { MaterialChoice, ProjectMaterial } from '@pb/core'
import { MAX_PLANNED_G } from '@pb/core/projects'
import { formatWeight } from '@/components/filament/format'
import { Swatch } from '@/components/filament/swatch'
import { Badge } from '@/components/ui/badge'
import { Button } from '@/components/ui/button'
import { Card } from '@/components/ui/card'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { removeMaterial, setMaterial } from '../actions'
import { RemoveFromProject } from './project-items'

/** Product names often start with the brand already: "Prusament PLA". */
const describe = ({
  name,
  brand,
  colorName,
}: Pick<MaterialChoice, 'name' | 'brand' | 'colorName'>) =>
  [brand && !name.toLowerCase().includes(brand.toLowerCase()) && brand, name, colorName]
    .filter(Boolean)
    .join(' ')

/** An empty box is "nobody has worked it out", which is allowed. */
const gramsOf = (text: string) => (text.trim() === '' ? null : Number(text))

/** What the project was meant to use beside what its prints did use. */
export function Materials({
  projectId,
  materials,
  choices,
  canEdit,
}: {
  projectId: string
  materials: ProjectMaterial[]
  choices: MaterialChoice[]
  canEdit: boolean
}) {
  return (
    <div className="space-y-3">
      {canEdit && choices.length > 0 && <AddMaterial projectId={projectId} choices={choices} />}
      {materials.length === 0 ? (
        <p className="text-sm text-[var(--color-ink-muted)]">
          Nothing planned, and no print here has recorded which spool it used.
        </p>
      ) : (
        <Card>
          <ul className="divide-y divide-[var(--color-border)]">
            {materials.map((row) => (
              <MaterialRow
                // Saved elsewhere, the amount in the box has to start again from it.
                key={`${row.filamentId}|${row.plannedG}`}
                projectId={projectId}
                row={row}
                canEdit={canEdit}
              />
            ))}
          </ul>
        </Card>
      )}
    </div>
  )
}

function MaterialRow({
  projectId,
  row,
  canEdit,
}: {
  projectId: string
  row: ProjectMaterial
  canEdit: boolean
}) {
  const name = describe(row)
  const toUse = row.plannedG === null ? null : Math.max(0, row.plannedG - row.usedG)
  const short = toUse !== null && toUse > row.onHandG

  return (
    <li className="flex flex-wrap items-center gap-x-4 gap-y-2 px-4 py-3">
      <Swatch colorHex={row.colorHex} className="size-5" />
      <div className="min-w-0 flex-1 basis-48">
        <p className="flex flex-wrap items-center gap-2 text-sm font-medium">
          {name}
          <span className="text-xs font-normal text-[var(--color-ink-faint)]">{row.material}</span>
          {short && <Badge tone="danger">Not enough left</Badge>}
        </p>
        <p className="mt-0.5 text-xs text-[var(--color-ink-muted)]">
          {formatWeight(row.usedG)} used
          {row.plannedG !== null && ` of ${formatWeight(row.plannedG)} planned`}
          {!row.planned && ', not planned'}
          {' · '}
          {formatWeight(Math.max(0, row.onHandG))} on your spools
        </p>
      </div>
      {canEdit && (
        <PlannedInput projectId={projectId} filamentId={row.filamentId} name={name} row={row} />
      )}
      {canEdit && row.planned && (
        <RemoveFromProject name={name} remove={() => removeMaterial(projectId, row.filamentId)} />
      )}
    </li>
  )
}

function PlannedInput({
  projectId,
  filamentId,
  name,
  row,
}: {
  projectId: string
  filamentId: string
  name: string
  row: ProjectMaterial
}) {
  const router = useRouter()
  const saved = row.plannedG === null ? '' : String(row.plannedG)
  const [grams, setGrams] = useState(saved)
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  return (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault()
        setError(null)
        startTransition(async () => {
          const result = await setMaterial(projectId, filamentId, gramsOf(grams))
          if (result.ok) router.refresh()
          else setError(result.error)
        })
      }}
    >
      <GramsInput label={`Planned grams of ${name}`} value={grams} onChange={setGrams} />
      {grams !== saved && (
        <Button type="submit" size="sm" disabled={pending}>
          {pending ? <Loader2 className="animate-spin" /> : <Check />}
          Save
        </Button>
      )}
      {error && <p className="w-full text-xs text-[var(--color-danger)]">{error}</p>}
    </form>
  )
}

function AddMaterial({ projectId, choices }: { projectId: string; choices: MaterialChoice[] }) {
  const router = useRouter()
  const [filamentId, setFilamentId] = useState('')
  const [grams, setGrams] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  return (
    <form
      className="flex flex-wrap items-center gap-2"
      onSubmit={(event) => {
        event.preventDefault()
        setError(null)
        startTransition(async () => {
          const result = await setMaterial(projectId, filamentId, gramsOf(grams))
          if (!result.ok) return setError(result.error)
          setFilamentId('')
          setGrams('')
          router.refresh()
        })
      }}
    >
      <div className="w-72 max-w-full">
        <Select
          aria-label="Filament to plan"
          value={filamentId}
          onChange={(event) => setFilamentId(event.target.value)}
          className="h-9"
        >
          <option value="">Choose a filament</option>
          {choices.map((choice) => (
            <option key={choice.id} value={choice.id}>
              {describe(choice)} ({choice.material})
            </option>
          ))}
        </Select>
      </div>
      <GramsInput label="Planned grams" value={grams} onChange={setGrams} />
      <Button type="submit" variant="secondary" size="sm" disabled={pending || !filamentId}>
        {pending ? <Loader2 className="animate-spin" /> : <Plus />}
        Add filament
      </Button>
      {error && <p className="w-full text-xs text-[var(--color-danger)]">{error}</p>}
    </form>
  )
}

function GramsInput({
  label,
  value,
  onChange,
}: {
  label: string
  value: string
  onChange: (value: string) => void
}) {
  return (
    <span className="flex items-center gap-1.5 text-xs text-[var(--color-ink-muted)]">
      <Input
        type="number"
        min={0.01}
        max={MAX_PLANNED_G}
        step="any"
        aria-label={label}
        placeholder="Planned"
        value={value}
        onChange={(event) => onChange(event.target.value)}
        className="h-9 w-28"
      />
      g
    </span>
  )
}
