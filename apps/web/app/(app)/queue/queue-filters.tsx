'use client'

import { useState } from 'react'
import { useRouter } from 'next/navigation'
import type { Route } from 'next'
import { Search } from 'lucide-react'
import { Input } from '@/components/ui/input'
import { Select } from '@/components/ui/select'
import { PersonInput } from './person-input'

/** Narrows the list by reference or words, by person and by printer. All of it lives in the URL. */
export function QueueFilters({
  query,
  person,
  printer,
  people,
  printers,
  hrefBase,
}: {
  query: string
  person: string
  printer: string
  people: { id: string; name: string }[]
  printers: { id: string; name: string }[]
  /** The current tab, which searching keeps. */
  hrefBase: string
}) {
  const router = useRouter()
  const [text, setText] = useState(query)
  const chosen = people.find(({ id }) => id === person)?.name ?? ''
  const [personText, setPersonText] = useState(chosen)

  function go(change: { q?: string; person?: string; printer?: string }) {
    const next = { q: text.trim(), person, printer, ...change }
    const params = new URLSearchParams(hrefBase)
    for (const [key, value] of Object.entries(next)) if (value) params.set(key, value)
    router.push(`/queue?${params}` as Route)
  }

  function showPerson(name: string) {
    const wanted = name.trim().toLowerCase()
    const found = people.find((option) => option.name.toLowerCase() === wanted)
    if (found) go({ person: found.id })
  }

  return (
    <form
      role="search"
      onSubmit={(event) => {
        event.preventDefault()
        go({})
      }}
      className="flex flex-wrap gap-2"
    >
      <div className="relative basis-full sm:min-w-52 sm:flex-1 sm:basis-0">
        <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-[var(--color-ink-faint)]" />
        <Input
          type="search"
          aria-label="Search the queue"
          value={text}
          onChange={(event) => {
            setText(event.target.value)
            // The browser's own clear button does not submit.
            if (event.target.value === '' && query) go({ q: '' })
          }}
          placeholder="Reference, model or person"
          className="h-9 pl-9"
        />
      </div>
      {people.length > 0 && (
        <div className="min-w-36 flex-1 sm:w-44 sm:flex-none">
          <PersonInput
            id="queue-filter-person"
            aria-label="Requested by"
            placeholder="Anyone"
            knownOnly
            people={people.map(({ name }) => name)}
            value={personText}
            onChange={(name) => {
              setPersonText(name)
              if (name === '' && person) go({ person: '' })
            }}
            onPick={showPerson}
            onKeyDown={(event) => {
              if (event.key !== 'Enter') return
              // Submitting would search again with the person chosen before.
              event.preventDefault()
              showPerson(personText)
            }}
            // A name left half typed is not what the list is showing.
            onBlur={() => setPersonText(chosen)}
            className="h-9"
          />
        </div>
      )}
      {printers.length > 0 && (
        <div className="min-w-36 flex-1 sm:w-44 sm:flex-none">
          <Select
            aria-label="Assigned printer"
            value={printer}
            onChange={(event) => go({ printer: event.target.value })}
            className="h-9"
          >
            <option value="">Any printer</option>
            {printers.map(({ id, name }) => (
              <option key={id} value={id}>
                {name}
              </option>
            ))}
          </Select>
        </div>
      )}
    </form>
  )
}
