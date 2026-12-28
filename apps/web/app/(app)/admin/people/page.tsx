import Link from 'next/link'
import type { Route } from 'next'
import { Contact } from 'lucide-react'
import { can, listRequesters, pageRequesters } from '@pb/core'
import { getSessionUser } from '@pb/auth'
import { getDb } from '@pb/db'
import { NotPermitted } from '@/components/shell/not-permitted'
import { PageHeader } from '@/components/shell/page-header'
import { Button } from '@/components/ui/button'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { AddPerson, PeopleList } from './people-list'

export const dynamic = 'force-dynamic'
export const metadata = { title: 'People' }

const PAGE_SIZE = 25

/**
 * Everyone who asks for prints. Whoever runs the queue looks after it, so it
 * needs no more access than the queue does.
 */
export default async function PeoplePage({
  searchParams,
}: {
  searchParams: Promise<{ q?: string | string[]; page?: string | string[] }>
}) {
  const user = await getSessionUser()
  if (!can({ id: user?.id ?? '', role: user?.role ?? null }, 'request:manage')) {
    return <NotPermitted what="people" />
  }

  const params = await searchParams
  const query = [params.q ?? ''].flat()[0]!.trim()
  const db = getDb()
  const [{ people, total, page }, everyone] = await Promise.all([
    pageRequesters(db, {
      query,
      page: Number([params.page ?? 1].flat()[0]),
      pageSize: PAGE_SIZE,
    }),
    // Whoever someone is merged into may be on another page.
    listRequesters(db),
  ])
  const first = (page - 1) * PAGE_SIZE
  const link = (target: number) =>
    `/admin/people?${new URLSearchParams({ ...(query && { q: query }), page: String(target) })}` as Route

  return (
    <div className="max-w-3xl">
      <PageHeader
        title="People"
        description="Who asks for prints. A name is added the first time it is typed on a print request, and suggested from then on. People here do not need an account."
      />

      <div className="mb-4 flex flex-wrap items-start justify-between gap-3">
        <form role="search" className="w-full sm:w-64">
          <Input
            type="search"
            name="q"
            key={query}
            defaultValue={query}
            placeholder="Find a person"
            aria-label="Find a person"
          />
        </form>
        <AddPerson />
      </div>

      {people.length === 0 ? (
        <EmptyState
          icon={<Contact className="size-6" />}
          title={query ? `Nobody called “${query}”` : 'Nobody yet'}
          description={
            query
              ? 'Check the spelling, or add them.'
              : 'Add someone, or name them on a print request.'
          }
          action={
            query ? (
              <Button asChild variant="secondary">
                <Link href={'/admin/people' as Route}>Show everyone</Link>
              </Button>
            ) : undefined
          }
        />
      ) : (
        <>
          <PeopleList
            everyone={everyone.map(({ id, name }) => ({ id, name }))}
            people={people.map((person) => ({
              ...person,
              lastRequestedAt: person.lastRequestedAt?.toISOString() ?? null,
            }))}
          />
          <nav aria-label="Pages" className="mt-4 flex items-center justify-between gap-3">
            <p className="text-sm text-[var(--color-ink-muted)]">
              {total > PAGE_SIZE
                ? `${first + 1}–${first + people.length} of ${total} people`
                : total === 1
                  ? '1 person'
                  : `${total} people`}
            </p>
            <div className="flex gap-2">
              {page > 1 && (
                <Button asChild variant="secondary" size="sm">
                  <Link href={link(page - 1)}>Previous</Link>
                </Button>
              )}
              {first + people.length < total && (
                <Button asChild variant="secondary" size="sm">
                  <Link href={link(page + 1)}>Next</Link>
                </Button>
              )}
            </div>
          </nav>
        </>
      )}
    </div>
  )
}
