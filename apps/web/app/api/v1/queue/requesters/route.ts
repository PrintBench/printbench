import { listQueueRequesters, namePage } from '@pb/api'
import { listRequesters } from '@pb/core'
import { apiRoute, iso } from '@/lib/api/handler'

export const GET = apiRoute(listQueueRequesters, async ({ db, query }) => {
  const people = await listRequesters(db)
  return namePage(
    people.map((person) => ({
      id: person.id,
      name: person.name,
      requestCount: person.requests,
      openCount: person.open,
      lastRequestedAt: iso(person.lastRequestedAt),
    })),
    query,
  )
})
