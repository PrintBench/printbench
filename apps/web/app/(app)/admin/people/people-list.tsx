'use client'

import { useState, useTransition } from 'react'
import { useRouter } from 'next/navigation'
import Link from 'next/link'
import type { Route } from 'next'
import { Check, Loader2, Merge, Pencil, Plus, Trash2 } from 'lucide-react'
import { MAX_NAME } from '@pb/core/requests'
import { Button } from '@/components/ui/button'
import { Card, CardContent } from '@/components/ui/card'
import { Field } from '@/components/ui/field'
import { Input } from '@/components/ui/input'
import { LocalTime } from '@/components/ui/local-time'
import { PersonInput } from '../../queue/person-input'
import { addPerson, mergePerson, removePerson, renamePerson } from './actions'

interface Person {
  id: string
  name: string
  requests: number
  open: number
  lastRequestedAt: string | null
}

type Named = Pick<Person, 'id' | 'name'>

/** One page of people, each changed in place. */
export function PeopleList({
  people,
  everyone,
}: {
  people: Person[]
  /** On any page, to merge with. */
  everyone: Named[]
}) {
  return (
    <Card>
      <CardContent className="px-4 py-1.5">
        <ul className="divide-y divide-[var(--color-border)]">
          {people.map((person) => (
            <PersonRow key={person.id} person={person} everyone={everyone} />
          ))}
        </ul>
      </CardContent>
    </Card>
  )
}

export function AddPerson() {
  const router = useRouter()
  const [name, setName] = useState('')
  const [message, setMessage] = useState<{ ok: boolean; text: string } | null>(null)
  const [pending, startTransition] = useTransition()

  return (
    <form
      onSubmit={(event) => {
        event.preventDefault()
        setMessage(null)
        startTransition(async () => {
          const result = await addPerson(name)
          if (!result.ok) return setMessage({ ok: false, text: result.error })
          // Said out loud, since in name order they may be on another page.
          setMessage({ ok: true, text: `Added ${name.trim()}.` })
          setName('')
          router.refresh()
        })
      }}
    >
      <div className="flex gap-2">
        <Input
          aria-label="Name of the person to add"
          placeholder="Add a person"
          value={name}
          maxLength={MAX_NAME}
          onChange={(event) => setName(event.target.value)}
          className="w-full sm:w-56"
        />
        <Button type="submit" className="h-10" disabled={pending || !name.trim()}>
          {pending ? <Loader2 className="animate-spin" /> : <Plus />}
          Add
        </Button>
      </div>
      {message && (
        <p
          role="status"
          className={
            message.ok
              ? 'mt-1 text-xs text-[var(--color-ink-muted)]'
              : 'mt-1 text-xs text-[var(--color-danger)]'
          }
        >
          {message.text}
        </p>
      )}
    </form>
  )
}

function PersonRow({ person, everyone }: { person: Person; everyone: Named[] }) {
  const router = useRouter()
  const [mode, setMode] = useState<'view' | 'rename' | 'merge' | 'remove'>('view')
  const [name, setName] = useState(person.name)
  const [eraseName, setEraseName] = useState(false)
  const [mergeName, setMergeName] = useState('')
  const others = everyone.filter(({ id }) => id !== person.id)
  const wanted = mergeName.trim().toLowerCase()
  const into = others.find((other) => other.name.toLowerCase() === wanted)
  const [error, setError] = useState<string | null>(null)
  const [pending, startTransition] = useTransition()

  function open(next: typeof mode) {
    setMode(next)
    setName(person.name)
    setEraseName(false)
    setMergeName('')
    setError(null)
  }

  function run(work: () => Promise<{ ok: true } | { ok: false; error: string }>) {
    setError(null)
    startTransition(async () => {
      const result = await work()
      if (!result.ok) return setError(result.error)
      setMode('view')
      router.refresh()
    })
  }

  return (
    <li className="py-2.5">
      {mode === 'rename' ? (
        <form
          className="flex flex-wrap items-center gap-2"
          onSubmit={(event) => {
            event.preventDefault()
            run(() => renamePerson(person.id, name))
          }}
        >
          <Input
            autoFocus
            aria-label={`New name for ${person.name}`}
            value={name}
            maxLength={MAX_NAME}
            onChange={(event) => setName(event.target.value)}
            className="h-8 w-56"
          />
          <Button type="submit" size="sm" disabled={pending || !name.trim()}>
            {pending ? <Loader2 className="animate-spin" /> : <Check />}
            Save
          </Button>
          <Button type="button" variant="ghost" size="sm" onClick={() => open('view')}>
            Cancel
          </Button>
        </form>
      ) : (
        <div className="flex items-center gap-2">
          <div className="min-w-0 flex-1">
            <p className="truncate text-sm font-medium">{person.name}</p>
            <p className="text-xs text-[var(--color-ink-muted)]">
              {person.requests === 0 ? (
                'No requests'
              ) : (
                <>
                  <Link
                    href={`/queue?filter=all&person=${person.id}` as Route}
                    className="text-[var(--color-accent)] hover:underline"
                  >
                    {person.requests === 1 ? '1 request' : `${person.requests} requests`}
                  </Link>
                  {person.open > 0 && `, ${person.open} open`}
                  {person.lastRequestedAt && (
                    <>
                      {' · last '}
                      <LocalTime value={person.lastRequestedAt} />
                    </>
                  )}
                </>
              )}
            </p>
          </div>
          <Button
            variant="ghost"
            size="icon"
            className="size-8"
            aria-label={`Rename ${person.name}`}
            onClick={() => open('rename')}
          >
            <Pencil />
          </Button>
          {others.length > 0 && (
            <Button
              variant="ghost"
              size="icon"
              className="size-8"
              aria-label={`Merge ${person.name} into someone else`}
              title="Merge into someone else"
              onClick={() => open('merge')}
            >
              <Merge />
            </Button>
          )}
          <Button
            variant="ghost"
            size="icon"
            className="size-8"
            aria-label={`Remove ${person.name}`}
            onClick={() => open('remove')}
          >
            <Trash2 />
          </Button>
        </div>
      )}

      {mode === 'merge' && (
        <form
          className="mt-2 space-y-3 rounded-[var(--radius-control)] bg-[var(--color-surface-2)] p-3"
          onSubmit={(event) => {
            event.preventDefault()
            if (into) run(() => mergePerson(person.id, into.id))
          }}
        >
          <Field label={`Merge ${person.name} into`} htmlFor={`merge-${person.id}`}>
            <PersonInput
              id={`merge-${person.id}`}
              knownOnly
              people={others.map((other) => other.name)}
              value={mergeName}
              onChange={setMergeName}
              placeholder="Choose the person to keep"
            />
          </Field>
          <p className="text-xs text-[var(--color-ink-muted)]">
            {into
              ? `${
                  person.requests === 0
                    ? ''
                    : person.requests === 1
                      ? `1 request moves to ${into.name}. `
                      : `${person.requests} requests move to ${into.name}. `
                }${person.name} is taken off this list. This cannot be undone.`
              : 'For when one person is on the list twice. Their requests are kept together under the name you choose.'}
          </p>
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={pending || !into}>
              {pending && <Loader2 className="animate-spin" />}
              Merge
            </Button>
            <Button type="button" variant="ghost" size="sm" onClick={() => open('view')}>
              Cancel
            </Button>
          </div>
        </form>
      )}

      {mode === 'remove' && (
        <div className="mt-2 space-y-3 rounded-[var(--radius-control)] bg-[var(--color-surface-2)] p-3">
          <p className="text-sm">
            Remove {person.name} from this list? Their requests stay in the queue.
          </p>
          {person.requests > 0 && (
            <label className="flex cursor-pointer items-start gap-2 text-sm">
              <input
                type="checkbox"
                checked={eraseName}
                onChange={(event) => setEraseName(event.target.checked)}
                className="mt-1"
              />
              <span>
                Also take their name off those requests
                <span className="block text-xs text-[var(--color-ink-muted)]">
                  This cannot be undone. Notes on prints already logged, and the audit trail, are
                  not changed.
                </span>
              </span>
            </label>
          )}
          <div className="flex gap-2">
            <Button
              variant="danger"
              size="sm"
              disabled={pending}
              onClick={() => run(() => removePerson(person.id, eraseName))}
            >
              {pending && <Loader2 className="animate-spin" />}
              Remove
            </Button>
            <Button variant="ghost" size="sm" onClick={() => open('view')}>
              Cancel
            </Button>
          </div>
        </div>
      )}

      {error && <p className="mt-1 text-xs text-[var(--color-danger)]">{error}</p>}
    </li>
  )
}
