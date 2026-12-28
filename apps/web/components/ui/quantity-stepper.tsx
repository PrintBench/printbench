'use client'

import { Minus, Plus } from 'lucide-react'
import { MAX_QUANTITY, clampQuantity } from '@pb/core/requests'

/**
 * How many copies: buttons either side of a number that can still be typed.
 *
 * Most requests are for one or two, which is a tap; the odd one is for sixty,
 * which should not be sixty taps.
 */
export function QuantityStepper({
  id,
  value,
  max = MAX_QUANTITY,
  onChange,
}: {
  id: string
  value: number
  max?: number
  onChange: (value: number) => void
}) {
  const clamp = (next: number) => Math.min(clampQuantity(next), max)
  const button =
    'flex w-10 shrink-0 items-center justify-center text-[var(--color-ink-muted)] transition-colors hover:bg-[var(--color-surface-2)] hover:text-[var(--color-ink)] disabled:pointer-events-none disabled:opacity-40 [&_svg]:size-4'

  return (
    <div className="flex h-10 w-full overflow-hidden rounded-[var(--radius-control)] border border-[var(--color-border)] bg-[var(--color-surface)] focus-within:border-[var(--color-accent)]">
      <button
        type="button"
        aria-label="One fewer"
        disabled={value <= 1}
        onClick={() => onChange(clamp(value - 1))}
        className={button}
      >
        <Minus />
      </button>
      <input
        id={id}
        type="text"
        inputMode="numeric"
        value={value}
        onFocus={(event) => event.target.select()}
        onChange={(event) => onChange(clamp(Number(event.target.value.replace(/\D/g, '')) || 1))}
        className="w-full min-w-0 border-x border-[var(--color-border)] bg-transparent text-center text-sm tabular-nums text-[var(--color-ink)] outline-none"
      />
      <button
        type="button"
        aria-label="One more"
        disabled={value >= max}
        onClick={() => onChange(clamp(value + 1))}
        className={button}
      >
        <Plus />
      </button>
    </div>
  )
}
