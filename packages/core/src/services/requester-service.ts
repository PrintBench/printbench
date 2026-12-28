/**
 * People who ask for prints.
 *
 * A name typed on a request is remembered, so the same person can be picked
 * next time and everything they have asked for can be found together. They can
 * also be added ahead of time, by whoever runs the queue.
 */

import { sql, type SQL } from 'drizzle-orm'
import type { Database } from '@pb/db'
import { MAX_NAME } from './request-lines'

export interface Requester {
  id: string
  name: string
  requests: number
  /** How many of those are still to be printed. */
  open: number
  lastRequestedAt: Date | null
}

export class RequesterError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RequesterError'
  }
}

/**
 * The person with this name, added if they are new. Names are compared without
 * regard to case and the first spelling is kept, so "sam" finds Sam.
 */
export async function rememberRequester(
  db: Database,
  name: string | null,
): Promise<{ id: string; name: string } | null> {
  if (!name) return null
  // The no-op update is what makes RETURNING give back a row that already existed.
  const rows = await db.execute<{ id: string; name: string }>(sql`
    INSERT INTO requesters (name) VALUES (${name})
    ON CONFLICT (lower(name)) DO UPDATE SET name = requesters.name
    RETURNING id, name`)
  return rows.rows[0]!
}

const TALLY = sql`
  SELECT p.id, p.name, count(r.id)::int AS requests,
         count(r.id) FILTER (WHERE r.status NOT IN ('done', 'cancelled'))::int AS open,
         max(r.created_at) AS last
  FROM requesters p LEFT JOIN print_requests r ON r.requester_id = p.id`

async function tally(db: Database, rest: SQL): Promise<Requester[]> {
  const rows = await db.execute<{
    id: string
    name: string
    requests: number
    open: number
    last: string | null
  }>(sql`${TALLY} ${rest}`)
  return rows.rows.map(({ last, ...row }) => ({
    ...row,
    lastRequestedAt: last ? new Date(last) : null,
  }))
}

/** Everyone, whoever asks most often first. */
export async function listRequesters(db: Database): Promise<Requester[]> {
  return tally(db, sql`GROUP BY p.id ORDER BY requests DESC, p.name ASC`)
}

/**
 * One page of people by name, for managing a long list.
 *
 * A page past the end gives the last one, since removing the only person on it
 * would otherwise leave someone looking at nothing.
 */
export async function pageRequesters(
  db: Database,
  { query = '', page = 1, pageSize }: { query?: string; page?: number; pageSize: number },
): Promise<{ people: Requester[]; total: number; page: number }> {
  // Not LIKE, so that % and _ in a search are only themselves.
  const matches = sql`WHERE position(lower(${query.trim()}) IN lower(p.name)) > 0`
  const counted = await db.execute<{ total: number }>(
    sql`SELECT count(*)::int AS total FROM requesters p ${matches}`,
  )
  const total = counted.rows[0]!.total
  const last = Math.max(Math.ceil(total / pageSize), 1)
  const current = Math.min(Math.max(Math.trunc(page) || 1, 1), last)
  const people = await tally(
    db,
    sql`${matches} GROUP BY p.id ORDER BY lower(p.name), p.id
        LIMIT ${pageSize} OFFSET ${(current - 1) * pageSize}`,
  )
  return { people, total, page: current }
}

/** Adds someone before they have asked for anything. */
export async function addRequester(
  db: Database,
  name: string,
): Promise<{ id: string; name: string }> {
  const wanted = name.trim().slice(0, MAX_NAME)
  if (!wanted) throw new RequesterError('A person needs a name.')
  const rows = await db.execute<{ id: string; name: string }>(sql`
    INSERT INTO requesters (name) VALUES (${wanted})
    ON CONFLICT (lower(name)) DO NOTHING RETURNING id, name`)
  const added = rows.rows[0]
  if (!added) throw new RequesterError(`${wanted} is already on the list.`)
  return added
}

/** Names already used, so the "requested by" field can suggest rather than ask. */
export async function requesterSuggestions(db: Database): Promise<string[]> {
  return (await listRequesters(db)).map((requester) => requester.name)
}

/** Corrects a name everywhere it is shown, past requests included. */
export async function renameRequester(
  db: Database,
  id: string,
  name: string,
): Promise<{ from: string; to: string }> {
  const to = name.trim().slice(0, MAX_NAME)
  if (!to) throw new RequesterError('A person needs a name.')

  return db.transaction(async (tx) => {
    const found = await tx.execute<{ name: string }>(
      sql`SELECT name FROM requesters WHERE id = ${id} FOR UPDATE`,
    )
    const from = found.rows[0]?.name
    if (from === undefined) throw new RequesterError('That person is no longer on the list.')

    const taken = await tx.execute(
      sql`SELECT 1 FROM requesters WHERE lower(name) = lower(${to}) AND id <> ${id}`,
    )
    if (taken.rows.length > 0) throw new RequesterError(`${to} is already on the list.`)

    await tx.execute(sql`UPDATE requesters SET name = ${to} WHERE id = ${id}`)
    return { from, to }
  })
}

/**
 * Makes two entries for one person into one: everything `id` asked for becomes
 * `intoId`'s, and `id` leaves the list.
 *
 * Deliberately separate from renaming, which still refuses a name in use. A
 * merge cannot be undone, so it has to be asked for and not mistyped into.
 */
export async function mergeRequester(
  db: Database,
  id: string,
  intoId: string,
): Promise<{ from: string; into: string; requests: number }> {
  if (id === intoId) throw new RequesterError('Choose somebody else to merge with.')

  return db.transaction(async (tx) => {
    // In id order, so two people merging the same pair opposite ways cannot deadlock.
    const found = await tx.execute<{ id: string; name: string }>(sql`
      SELECT id, name FROM requesters WHERE id IN (${id}, ${intoId}) ORDER BY id FOR UPDATE`)
    const from = found.rows.find((row) => row.id === id)?.name
    const into = found.rows.find((row) => row.id === intoId)?.name
    if (from === undefined || into === undefined) {
      throw new RequesterError('That person is no longer on the list.')
    }

    const moved = await tx.execute(sql`
      UPDATE print_requests SET requester_id = ${intoId}, requested_by = ${into}
      WHERE requester_id = ${id}`)
    await tx.execute(sql`DELETE FROM requesters WHERE id = ${id}`)
    return { from, into, requests: moved.rowCount ?? 0 }
  })
}

/**
 * Takes someone off the list. Their requests are never deleted.
 *
 * `eraseName` decides what those requests say afterwards: the name as it was,
 * which is what tidying up the list wants, or nothing, for a person who asked
 * not to be kept on record.
 */
export async function deleteRequester(
  db: Database,
  id: string,
  { eraseName }: { eraseName: boolean },
): Promise<{ name: string }> {
  return db.transaction(async (tx) => {
    const found = await tx.execute<{ name: string }>(
      sql`SELECT name FROM requesters WHERE id = ${id} FOR UPDATE`,
    )
    const name = found.rows[0]?.name
    if (name === undefined) throw new RequesterError('That person is no longer on the list.')

    // The text beside the link may predate a rename, so it is brought up to date.
    await tx.execute(sql`
      UPDATE print_requests SET requested_by = ${eraseName ? null : name}
      WHERE requester_id = ${id}`)
    await tx.execute(sql`DELETE FROM requesters WHERE id = ${id}`)
    return { name }
  })
}
