'use client'
import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import { Button } from '@/components/ui/button'
import { Field } from '@/components/ui/field'
import { Select } from '@/components/ui/select'
import { attachLabel } from '../../actions'

export function AttachLabel({
  code,
  spools,
}: {
  code: string
  spools: { id: string; name: string; code: string | null }[]
}) {
  const router = useRouter()
  const [id, setId] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()
  const old = spools.find((spool) => spool.id === id)?.code
  if (spools.length === 0) return null
  return (
    <form
      className="space-y-4 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface)] p-4"
      onSubmit={(event) => {
        event.preventDefault()
        setError(null)
        startTransition(async () => {
          const result = await attachLabel(id, code)
          if (result.ok) router.push(`/filaments/${id}`)
          else setError(result.error)
        })
      }}
    >
      <Field
        label="Or put it on a spool you have"
        htmlFor="label-spool"
        hint={
          old
            ? `If you have printed this spool’s own label, ${old}, it will stop working.`
            : undefined
        }
      >
        <Select id="label-spool" required value={id} onChange={(e) => setId(e.target.value)}>
          <option value="">Choose a spool…</option>
          {spools.map((spool) => (
            <option key={spool.id} value={spool.id}>
              {spool.name}
            </option>
          ))}
        </Select>
      </Field>
      {error && (
        <p role="alert" className="text-sm text-[var(--color-danger)]">
          {error}
        </p>
      )}
      <Button variant="secondary" disabled={pending || !id}>
        {pending ? 'Saving…' : 'Use this label'}
      </Button>
    </form>
  )
}
