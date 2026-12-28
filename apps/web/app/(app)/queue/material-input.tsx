'use client'

import { useState } from 'react'
import { matchFilaments, materialLabel, type FilamentOnHand } from '@pb/core/filaments'
import { MAX_NAME } from '@pb/core/requests'
import { Swatch } from '@/components/filament/swatch'
import { Input } from '@/components/ui/input'
import { cn } from '@/lib/cn'

/**
 * The material asked for, offering the filament there is to print it with.
 *
 * Still free text: "any PETG" is a fair request, and so is something nobody has
 * bought yet. Not a datalist because the colour is most of what tells two
 * spools apart, and a datalist can neither show one nor pass it on.
 */
export function MaterialInput({
  id,
  filaments,
  value,
  onChange,
  onPick,
  ...props
}: Omit<React.InputHTMLAttributes<HTMLInputElement>, 'onChange' | 'value'> & {
  id: string
  filaments: FilamentOnHand[]
  value: string
  onChange: (value: string) => void
  onPick: (filament: FilamentOnHand) => void
}) {
  const [open, setOpen] = useState(false)
  const [active, setActive] = useState(-1)

  const matches = open ? matchFilaments(filaments, value) : []
  const listId = `${id}-options`
  const optionId = (index: number) => `${id}-option-${index}`

  function show() {
    setOpen(true)
    setActive(-1)
  }

  function pick(filament: FilamentOnHand) {
    onPick(filament)
    setOpen(false)
  }

  function onKeyDown(event: React.KeyboardEvent) {
    if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
      event.preventDefault()
      if (!open) return show()
      if (matches.length === 0) return
      const step = event.key === 'ArrowDown' ? 1 : -1
      const next =
        active < 0 && step < 0
          ? matches.length - 1
          : (active + step + matches.length) % matches.length
      setActive(next)
      document.getElementById(optionId(next))?.scrollIntoView({ block: 'nearest' })
    } else if (event.key === 'Enter' && matches[active]) {
      // Choosing from the list, not sending the form.
      event.preventDefault()
      pick(matches[active])
    } else if (event.key === 'Escape') {
      setOpen(false)
    }
  }

  return (
    <div className="relative">
      <Input
        {...props}
        id={id}
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={matches.length > 0}
        aria-controls={matches.length > 0 ? listId : undefined}
        aria-activedescendant={matches[active] ? optionId(active) : undefined}
        autoComplete="off"
        value={value}
        maxLength={MAX_NAME}
        onChange={(event) => {
          onChange(event.target.value)
          show()
        }}
        onFocus={show}
        onClick={() => !open && show()}
        onBlur={() => setOpen(false)}
        onKeyDown={onKeyDown}
        placeholder="PLA, PETG"
      />

      {matches.length > 0 && (
        <ul
          id={listId}
          role="listbox"
          aria-label="Filament on hand"
          // Keeps focus in the box, so pressing on the list does not close it first.
          onMouseDown={(event) => event.preventDefault()}
          className="absolute inset-x-0 top-full z-20 mt-1 max-h-56 overflow-y-auto rounded-[var(--radius-control)] border border-[var(--color-border)] bg-[var(--color-surface)] p-1 shadow-lg"
        >
          {matches.map((filament, index) => (
            <li
              key={JSON.stringify([
                filament.brand,
                filament.name,
                filament.material,
                filament.colorName,
                filament.colorHex,
              ])}
              id={optionId(index)}
              role="option"
              aria-selected={index === active}
              onClick={() => pick(filament)}
              className={cn(
                'flex cursor-pointer items-center gap-2 rounded-[var(--radius-control)] px-2 py-1.5 hover:bg-[var(--color-surface-2)]',
                index === active && 'bg-[var(--color-surface-2)]',
              )}
            >
              <Swatch colorHex={filament.colorHex} className="size-4" />
              <span className="min-w-0 flex-1 truncate text-sm">
                {materialLabel(filament)}
                {filament.colorHex && filament.colorName && (
                  <span className="text-[var(--color-ink-muted)]"> · {filament.colorName}</span>
                )}
              </span>
              <span className="shrink-0 text-xs tabular-nums text-[var(--color-ink-faint)]">
                {filament.spools > 1 && `${filament.spools} spools · `}
                {Math.round(filament.remainingG).toLocaleString()} g
              </span>
            </li>
          ))}
        </ul>
      )}
    </div>
  )
}
