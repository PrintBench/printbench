import type { Spool } from '@pb/core'

/** A roll in one line, for lists where several rolls may share a filament. */
export function spoolName(spool: Spool): string {
  const { filament } = spool
  return [
    spool.label,
    filament.brand,
    filament.name,
    filament.colorName,
    spool.location,
    `${spool.remainingG.toLocaleString('en-GB')} g left`,
  ]
    .filter(Boolean)
    .join(' · ')
}
