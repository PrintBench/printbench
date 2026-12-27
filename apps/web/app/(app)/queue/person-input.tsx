'use client'

import { useRef, useState } from 'react'
import { ChevronDown, X } from 'lucide-react'
import { MAX_NAME, matchPeople } from '@pb/core/requests'
import { Input } from '@/components/ui/input'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { cn } from '@/lib/cn'

/**
 * Who asked: picked from the people already known, or typed if they are new.
 *
 * Not a `<datalist>`. Browsers show one with little or no sign that it is
 * there, and only for names containing exactly what was typed, so people
 * retyped a name, spelled it slightly differently and got a second person.
 * This one opens on a click, offers near misses, and says when a name is new.
 */
export function PersonInput({
  id,
  people,
  value,
  onChange,
  onPick,
  knownOnly = false,
  onKeyDown,
  onBlur,
  className,
  ...props
}: Omit<React.InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'value' | 'list'> & {
  id: string
  /** Everyone known, in the order to offer them. */
  people: string[]
  value: string
  onChange: (value: string) => void
  /** Someone was chosen from the list, rather than typed. */
  onPick?: (name: string) => void
  /** For finding someone already there, where a new name means nothing. */
  knownOnly?: boolean
}) {
  const input = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  /** Until something is typed, a name already in the field must not hide the others. */
  const [typing, setTyping] = useState(false)
  /** The option the arrow keys are on; -1 while still typing. */
  const [active, setActive] = useState(-1)

  const typed = value.trim()
  const matches = typing ? matchPeople(people, value) : people
  const isNew = typed !== '' && !people.some((name) => name.toLowerCase() === typed.toLowerCase())
  const showing = open && (matches.length > 0 || isNew)
  const listId = `${id}-options`

  function show(next: boolean) {
    setOpen(next)
    setTyping(false)
    setActive(-1)
  }

  function pick(name: string) {
    onChange(name)
    show(false)
    onPick?.(name)
  }

  function move(to: number) {
    setActive(to)
    document.getElementById(`${listId}-${to}`)?.scrollIntoView({ block: 'nearest' })
  }

  function handleKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    // Keys pressed inside an input method editor belong to it, Enter included.
    if (event.nativeEvent.isComposing) return
    if ((event.key === 'ArrowDown' || event.key === 'ArrowUp') && matches.length > 0) {
      event.preventDefault()
      const down = event.key === 'ArrowDown'
      if (!showing) setOpen(true)
      if (down) move(active + 1 < matches.length ? active + 1 : 0)
      else move(active > 0 ? active - 1 : matches.length - 1)
      return
    }
    const chosen = showing ? matches[active] : undefined
    if (event.key === 'Enter' && chosen !== undefined) {
      event.preventDefault()
      pick(chosen)
      return
    }
    // Enter is for the form now, and the list would be left over its result.
    if (event.key === 'Enter') show(false)
    onKeyDown?.(event)
  }

  return (
    <Popover open={showing} onOpenChange={show}>
      <PopoverAnchor asChild>
        <div className="relative">
          <Input
            {...props}
            ref={input}
            id={id}
            role="combobox"
            aria-expanded={showing}
            aria-controls={showing && matches.length > 0 ? listId : undefined}
            aria-autocomplete="list"
            aria-activedescendant={showing && active >= 0 ? `${listId}-${active}` : undefined}
            value={value}
            maxLength={MAX_NAME}
            autoComplete="off"
            onChange={(event) => {
              onChange(event.target.value)
              show(true)
              setTyping(true)
            }}
            onClick={() => !showing && show(true)}
            onBlur={(event) => {
              show(false)
              onBlur?.(event)
            }}
            onKeyDown={handleKeyDown}
            placeholder={props.placeholder ?? 'Whoever asked'}
            className={cn('pr-8', className)}
          />
          {value ? (
            <button
              type="button"
              aria-label="Clear the person"
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => {
                onChange('')
                show(false)
                input.current?.focus()
              }}
              className="absolute inset-y-0 right-0 flex w-8 items-center justify-center text-[var(--color-ink-faint)] hover:text-[var(--color-ink)]"
            >
              <X className="size-4" />
            </button>
          ) : (
            <ChevronDown
              aria-hidden
              className="pointer-events-none absolute right-2.5 top-1/2 size-4 -translate-y-1/2 text-[var(--color-ink-faint)]"
            />
          )}
        </div>
      </PopoverAnchor>

      <PopoverContent
        role="presentation"
        align="start"
        sideOffset={4}
        className="w-[max(14rem,var(--radix-popover-trigger-width))] p-1"
        // Typing goes on in the field while the list is open.
        onOpenAutoFocus={(event) => event.preventDefault()}
        onCloseAutoFocus={(event) => event.preventDefault()}
        onInteractOutside={(event) => {
          if (event.target === input.current) event.preventDefault()
        }}
        // Keeps focus in the field, whose blur would close the list before the click landed.
        onMouseDown={(event) => event.preventDefault()}
      >
        {matches.length > 0 && (
          <ul id={listId} role="listbox" aria-label="People" className="max-h-56 overflow-y-auto">
            {matches.map((name, index) => (
              <li
                key={name}
                id={`${listId}-${index}`}
                role="option"
                aria-selected={index === active}
                onClick={() => pick(name)}
                className={cn(
                  'cursor-pointer truncate rounded-[var(--radius-control)] px-2 py-1.5 text-sm hover:bg-[var(--color-surface-2)]',
                  index === active && 'bg-[var(--color-surface-2)]',
                )}
              >
                {name}
              </li>
            ))}
          </ul>
        )}
        {isNew && (
          <p role="status" className="px-2 py-1.5 text-xs text-[var(--color-ink-muted)]">
            {knownOnly ? (
              'Nobody has exactly that name.'
            ) : (
              <>&ldquo;{typed}&rdquo; will be added as a new person.</>
            )}
          </p>
        )}
      </PopoverContent>
    </Popover>
  )
}
