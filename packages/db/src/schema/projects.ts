import { index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { projectStatus } from './enums'
import { user } from './auth'

/**
 * A piece of work that takes more than one print: a cosplay helmet, an order
 * for a market stall, a shelf of storage bins.
 *
 * Shared across the instance, like the queue it gathers requests from. Unlike a
 * collection, which says what models have in common, a project gets finished.
 *
 * What is in it lives in two places. A request or a print belongs to at most one
 * project, so each carries a `project_id` and what a project used can be added
 * up without counting a print twice. Models and filaments are shared between
 * projects, so those are join tables (see project-items).
 */
export const projects = pgTable(
  'projects',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    notes: text('notes'),
    status: projectStatus('status').notNull().default('active'),
    dueAt: timestamp('due_at', { withTimezone: true }),
    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('projects_status_idx').on(t.status, t.dueAt)],
)
