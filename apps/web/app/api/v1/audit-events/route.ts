import { auditEventsToCsv, listAuditEvents as findEvents, type AuditFilter } from '@pb/core'
import { decodeCursor, keysetPage, listAuditEvents } from '@pb/api'
import { z } from 'zod'
import { auditEventView } from '@/lib/api/admin'
import { apiRoute } from '@/lib/api/handler'

/** The same bound as the admin page's export: years of a home instance, and no more. */
const CSV_LIMIT = 5000

const auditKey = z.tuple([z.iso.datetime(), z.uuid()])

export const GET = apiRoute(listAuditEvents, async ({ db, query, audit }) => {
  const filter: AuditFilter = {
    category: query.category,
    action: query.action,
    actorId: query.actorId,
    outcome: query.outcome,
    from: query.since ? new Date(query.since) : undefined,
    to: query.until ? new Date(query.until) : undefined,
    query: query.q,
  }

  if (query.format === 'csv') {
    const { events } = await findEvents(db, { ...filter, limit: CSV_LIMIT })
    // Taking a copy of the trail away is itself on the trail, as on the admin page.
    await audit(
      'diagnostics.exported',
      { type: 'audit', label: 'Audit trail' },
      { events: events.length },
    )
    return new Response(auditEventsToCsv(events), {
      headers: {
        'Content-Type': 'text/csv; charset=utf-8',
        'Content-Disposition': 'attachment; filename="printbench-audit.csv"',
      },
    })
  }

  const after = query.cursor ? decodeCursor(query.cursor, auditKey) : null
  const { events } = await findEvents(db, {
    ...filter,
    before: after ? { at: new Date(after[0]), id: after[1] } : undefined,
    limit: query.limit + 1,
  })
  return keysetPage(events.map(auditEventView), query.limit, (event) => [
    event.occurredAt,
    event.id,
  ])
})
