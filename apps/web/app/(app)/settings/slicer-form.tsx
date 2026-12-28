'use client'

import { useState, useTransition } from 'react'
import { Button } from '@/components/ui/button'
import { savePreferredSlicers } from './slicer-actions'

export function SlicerForm({
  slicers,
  initialChosen,
}: {
  slicers: { id: string; label: string }[]
  initialChosen: string[]
}) {
  const [chosen, setChosen] = useState(initialChosen)
  const [message, setMessage] = useState('')
  const [pending, startTransition] = useTransition()

  function toggle(id: string, on: boolean) {
    setMessage('')
    setChosen((current) => (on ? [...current, id] : current.filter((other) => other !== id)))
  }

  function submit(event: React.FormEvent<HTMLFormElement>) {
    event.preventDefault()
    setMessage('')
    startTransition(async () => {
      try {
        const result = await savePreferredSlicers(chosen)
        if (!result.ok) {
          setMessage(result.error)
          return
        }
        setChosen(result.chosen)
        setMessage(
          result.chosen.length > 0
            ? 'Saved. Only these slicers will be offered.'
            : 'Saved. Every slicer will be offered.',
        )
      } catch {
        setMessage('Could not save your slicers. Please try again.')
      }
    })
  }

  return (
    <section
      id="slicers"
      aria-labelledby="slicers-heading"
      className="scroll-mt-6 space-y-4 rounded-[var(--radius-card)] border border-[var(--color-border)] bg-[var(--color-surface)] p-6"
    >
      <div>
        <h2 id="slicers-heading" className="text-lg font-semibold">
          Slicers
        </h2>
        <p className="mt-1 text-sm text-[var(--color-ink-muted)]">
          Choose the slicers you use, and Open in slicer will offer only those. With none selected,
          it offers them all.
        </p>
      </div>
      <form onSubmit={submit} className="space-y-4">
        <fieldset disabled={pending} className="grid gap-x-6 gap-y-3 sm:grid-cols-2">
          <legend className="sr-only">Slicers to offer</legend>
          {slicers.map((slicer) => (
            <label key={slicer.id} className="flex items-center gap-2.5 text-sm">
              <input
                type="checkbox"
                checked={chosen.includes(slicer.id)}
                onChange={(event) => toggle(slicer.id, event.target.checked)}
                className="size-4 accent-[var(--color-accent)]"
              />
              {slicer.label}
            </label>
          ))}
        </fieldset>
        <Button type="submit" variant="secondary" disabled={pending}>
          {pending ? 'Saving…' : 'Save slicers'}
        </Button>
        <p role="status" aria-live="polite" className="text-sm">
          {message}
        </p>
      </form>
    </section>
  )
}
