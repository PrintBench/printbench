import Link from 'next/link'
import type { Route } from 'next'
import { Card, CardContent } from '@/components/ui/card'
import { cn } from '@/lib/cn'

/** One number worth seeing at the top of a page, linking to what it counts. */
export function Stat({
  label,
  value,
  icon: Icon,
  href,
  tone = 'neutral',
  current = false,
}: {
  label: string
  value: string
  icon: React.ComponentType<{ className?: string }>
  href?: Route
  tone?: 'neutral' | 'accent' | 'warning' | 'danger'
  /** The page is already showing what this counts. */
  current?: boolean
}) {
  const body = (
    <CardContent className="flex items-center gap-3 p-4">
      <span
        className={cn(
          'flex size-9 items-center justify-center rounded-[var(--radius-control)] bg-[var(--color-surface-2)]',
          {
            neutral: 'text-[var(--color-ink-faint)]',
            accent: 'text-[var(--color-accent)]',
            warning: 'text-[var(--color-warning)]',
            danger: 'text-[var(--color-danger)]',
          }[tone],
        )}
      >
        <Icon className="size-4" />
      </span>
      <div className="min-w-0">
        <p className="text-xl font-semibold tabular-nums leading-tight">{value}</p>
        <p className="truncate text-xs text-[var(--color-ink-muted)]">{label}</p>
      </div>
    </CardContent>
  )

  return href ? (
    <Card
      className={cn(
        'transition-shadow hover:shadow-[var(--shadow-card)]',
        current && 'border-[var(--color-accent)]',
      )}
    >
      <Link href={href} aria-current={current ? 'page' : undefined}>
        {body}
      </Link>
    </Card>
  ) : (
    <Card>{body}</Card>
  )
}
