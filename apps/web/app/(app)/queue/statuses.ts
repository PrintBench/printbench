import {
  Check,
  CircleSlash,
  Clock,
  Play,
  RotateCcw,
  TriangleAlert,
  type LucideIcon,
} from 'lucide-react'
import type { PrintRequestStatus } from '@pb/core/requests'

/** What each status is called, in the order they are offered. */
export const STATUS_META: Record<
  PrintRequestStatus,
  { label: string; icon: LucideIcon; class: string }
> = {
  requested: { label: 'Pending', icon: Clock, class: 'text-[var(--color-ink-muted)]' },
  printing: { label: 'Printing', icon: Play, class: 'text-[var(--color-accent)]' },
  failed: { label: 'Failed', icon: TriangleAlert, class: 'text-[var(--color-danger)]' },
  reprint: { label: 'Re-print', icon: RotateCcw, class: 'text-[var(--color-warning)]' },
  done: { label: 'Printed', icon: Check, class: 'text-[var(--color-success)]' },
  cancelled: { label: 'Cancelled', icon: CircleSlash, class: 'text-[var(--color-ink-faint)]' },
}
