/**
 * Due dates are picked as a day but stored as a moment.
 *
 * The moment is the end of that day where the person is, so something needed
 * on Friday is not called overdue on Friday morning.
 */

/** From a date input's `2026-08-14` to an ISO timestamp. */
export function endOfDay(day: string): string | null {
  if (!day) return null
  const date = new Date(`${day}T23:59:59`)
  return Number.isNaN(date.getTime()) ? null : date.toISOString()
}

/** Back again, for editing. */
export function dayOf(iso: string | null): string {
  if (!iso) return ''
  const date = new Date(iso)
  const pad = (value: number) => String(value).padStart(2, '0')
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
}
