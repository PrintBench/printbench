'use client'

import { useRef, useState } from 'react'
import { ChevronDown, X } from 'lucide-react'
import { matchNames } from '@pb/core/requests'
import { Input } from '@/components/ui/input'
import { Popover, PopoverAnchor, PopoverContent } from '@/components/ui/popover'
import { cn } from '@/lib/cn'

/** More than anyone reads through; past this, typing is the way to find one. */
const MAX_SHOWN = 100

/**
 * A name picked from the ones already known, or typed if it is new.
 *
 * Not a `<datalist>`. Browsers show one with little or no sign that it is
 * there, and only for names containing exactly what is in the field, so a field
 * that starts filled in seems to offer nothing else, and a name spelled
 * slightly differently becomes a second one. This one opens on a click, offers
 * near misses, and can say when a name is new.
 */
export function SuggestInput({
  id,
  options,
  listLabel,
  clearLabel,
  newHint,
  value,
  onChange,
  onPick,
  onKeyDown,
  onBlur,
  className,
  ...props
}: Omit<React.InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'value' | 'list'> & {
  id: string
  /** Every known name, in the order to offer them. */
  options: readonly string[]
  /** What the list holds, for screen readers. Must differ from the field's own label. */
  listLabel: string
  clearLabel: string
  /** What to say about a typed name that is not among the options, if anything. */
  newHint?: (typed: string) => React.ReactNode
  value: string
  onChange: (value: string) => void
  /** A name was chosen from the list, rather than typed. */
  onPick?: (name: string) => void
}) {
  const input = useRef<HTMLInputElement>(null)
  const [open, setOpen] = useState(false)
  /** Until something is typed, a name already in the field must not hide the others. */
  const [typing, setTyping] = useState(false)
  /** The option the arrow keys are on; -1 while still typing. */
  const [active, setActive] = useState(-1)

  const typed = value.trim()
  // Closed, there is nothing to match: some libraries have thousands of names.
  const found = !open ? [] : typing ? matchNames(options, value) : options
  const matches = found.slice(0, MAX_SHOWN)
  const isNew = typed !== '' && !options.some((name) => name.toLowerCase() === typed.toLowerCase())
  const hint = open && isNew ? newHint?.(typed) : null
  const showing = open && (matches.length > 0 || Boolean(hint))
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
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!open) return show(true)
      if (matches.length === 0) return
      if (event.key === 'ArrowDown') move(active + 1 < matches.length ? active + 1 : 0)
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
        <div className="relative w-full min-w-0">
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
            className={cn('pr-8', className)}
          />
          {value ? (
            <button
              type="button"
              aria-label={clearLabel}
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
          <ul
            id={listId}
            role="listbox"
            aria-label={listLabel}
            className="max-h-56 overflow-y-auto"
          >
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
        {found.length > matches.length && (
          <p className="px-2 py-1.5 text-xs text-[var(--color-ink-muted)]">
            {(found.length - matches.length).toLocaleString()} more. Type to narrow the list.
          </p>
        )}
        {hint && (
          <p role="status" className="px-2 py-1.5 text-xs text-[var(--color-ink-muted)]">
            {hint}
          </p>
        )}
      </PopoverContent>
    </Popover>
  )
}
