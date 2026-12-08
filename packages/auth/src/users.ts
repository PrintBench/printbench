/**
 * Reading accounts, for the admin users page and the public API.
 *
 * Only the fields an admin is shown. Password hashes, sessions and accounts
 * stay in better-auth's tables and never pass through here.
 *
 * Exported on its own subpath, like clipper-tokens, so code outside Next (the
 * worker, scripts) can import it without the package root's request APIs.
 */

import { desc, eq, sql } from 'drizzle-orm'
import { schema, type Database } from '@pb/db'

const summary = {
  id: schema.user.id,
  name: schema.user.name,
  email: schema.user.email,
  role: schema.user.role,
  banned: schema.user.banned,
  createdAt: schema.user.createdAt,
  /**
   * The latest sign-in activity or API token use still on record. Sessions
   * are deleted when they end, so this is "seen at least this recently",
   * not a full history.
   */
  // Spelled out in full: in a one-table select Drizzle leaves columns
  // unqualified, and a bare "id" would bind to the subquery's own table.
  lastSeenAt: sql<Date | null>`GREATEST(
    (SELECT max(s.updated_at) FROM "session" s WHERE s.user_id = "user"."id"),
    (SELECT max(t.last_used_at) FROM "api_tokens" t WHERE t.user_id = "user"."id")
  )`.mapWith((value: string | Date | null) => (value === null ? null : new Date(value))),
}

/** Every account, newest first. The caller checks 'user:manage'. */
export function listUsers(db: Database) {
  return db.select(summary).from(schema.user).orderBy(desc(schema.user.createdAt))
}

export type UserSummary = Awaited<ReturnType<typeof listUsers>>[number]

/** One account, or null. The caller checks 'user:manage'. */
export async function getUserSummary(db: Database, id: string): Promise<UserSummary | null> {
  const [row] = await db.select(summary).from(schema.user).where(eq(schema.user.id, id)).limit(1)
  return row ?? null
}
