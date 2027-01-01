import { index, numeric, pgTable, primaryKey, timestamp, uuid } from 'drizzle-orm/pg-core'
import { filaments } from './filaments'
import { models } from './models'
import { projects } from './projects'

/* Apart from `projects` because prints refer to that, and filaments to prints. */

export const projectModels = pgTable(
  'project_models',
  {
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    modelId: uuid('model_id')
      .notNull()
      .references(() => models.id, { onDelete: 'cascade' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.modelId] }),
    index('project_models_model_idx').on(t.modelId),
  ],
)

/** Filament a project is meant to use. What it did use comes from its prints. */
export const projectFilaments = pgTable(
  'project_filaments',
  {
    projectId: uuid('project_id')
      .notNull()
      .references(() => projects.id, { onDelete: 'cascade' }),
    filamentId: uuid('filament_id')
      .notNull()
      .references(() => filaments.id, { onDelete: 'cascade' }),
    /** Null when nobody has worked out how much it will take. */
    plannedG: numeric('planned_g', { precision: 10, scale: 2 }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.projectId, t.filamentId] }),
    index('project_filaments_filament_idx').on(t.filamentId),
  ],
)
