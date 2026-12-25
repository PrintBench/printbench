import { sql } from 'drizzle-orm'
import { pgTable, text, timestamp } from 'drizzle-orm/pg-core'
import { user } from './auth'

/**
 * What one person has chosen for themselves, as opposed to instance settings.
 *
 * Its own table because `user` belongs to better-auth and has to match the
 * shape its adapter expects. No row means every default.
 */
export const userPreferences = pgTable('user_preferences', {
  userId: text('user_id')
    .primaryKey()
    .references(() => user.id, { onDelete: 'cascade' }),
  /** Slicer ids to offer in "Open in…". Empty means no choice made: offer them all. */
  slicers: text('slicers')
    .array()
    .notNull()
    .default(sql`'{}'::text[]`),
  updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
})
