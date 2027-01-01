import { and, eq, inArray, sql, type SQL } from 'drizzle-orm'
import { schema, type Database } from '@pb/db'
import {
  MAX_PLANNED_G,
  MAX_PROJECT_NAME,
  MAX_PROJECT_NOTES,
  PROJECT_STATUSES,
  type ProjectStatus,
} from './project-fields'

export * from './project-fields'

/**
 * Projects: the models, requests, prints and materials of one piece of work.
 *
 * Nothing is copied into a project and nothing is owned by one. Deleting a
 * project only ungroups what was in it.
 */

/** Something wrong with what was asked for, worded for the person who asked. */
export class ProjectError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ProjectError'
  }
}

/** A transaction will do for what runs inside one. */
type Db = Pick<Database, 'select' | 'delete' | 'execute'>

const GONE = 'That project no longer exists.'

export interface ProjectInput {
  name: string
  notes?: string | null
  status?: ProjectStatus
  dueAt?: Date | null
}

export interface ProjectSummary {
  id: string
  name: string
  notes: string | null
  status: ProjectStatus
  dueAt: Date | null
  /** Past its date and not done. */
  overdue: boolean
  /** Models that are still on disk. */
  modelCount: number
  /** Requests still to come off a printer, and those that have. Cancelled ones are neither. */
  openRequests: number
  doneRequests: number
  printCount: number
  /** Finished prints only, as with spool stock: one still running has not used its filament. */
  filamentG: number
  durationMin: number
  /** Null when no print recorded what it cost, which is not the same as free. */
  filamentCost: number | null
  createdAt: Date
}

export interface ProjectMaterial {
  filamentId: string
  name: string
  brand: string | null
  material: string
  colorName: string | null
  colorHex: string | null
  /** False for filament the prints used without anyone planning it. */
  planned: boolean
  plannedG: number | null
  usedG: number
  /** What is left on spools of it, for the whole instance. */
  onHandG: number
}

/* ---------------------------------------------------------------- projects */

function clean(input: Partial<ProjectInput>) {
  const values: Partial<typeof schema.projects.$inferInsert> = {}
  if (input.name !== undefined) {
    const name = input.name.trim()
    if (!name) throw new ProjectError('A project needs a name.')
    if (name.length > MAX_PROJECT_NAME) {
      throw new ProjectError(`Keep project names under ${MAX_PROJECT_NAME} characters.`)
    }
    values.name = name
  }
  if (input.notes !== undefined) {
    values.notes = input.notes?.trim().slice(0, MAX_PROJECT_NOTES) || null
  }
  if (input.status !== undefined) {
    if (!PROJECT_STATUSES.includes(input.status)) throw new ProjectError('That is not a status.')
    values.status = input.status
  }
  if (input.dueAt !== undefined) {
    if (input.dueAt && Number.isNaN(input.dueAt.getTime())) {
      throw new ProjectError('That is not a date.')
    }
    values.dueAt = input.dueAt
  }
  return values
}

export async function createProject(
  db: Database,
  input: ProjectInput,
  createdBy: string | null,
): Promise<{ id: string }> {
  const values = clean(input)
  const [row] = await db
    .insert(schema.projects)
    .values({ ...values, name: values.name!, createdBy })
    .returning({ id: schema.projects.id })
  return row!
}

/** A field left out is left alone; null clears it. */
export async function updateProject(
  db: Database,
  projectId: string,
  patch: Partial<ProjectInput>,
): Promise<void> {
  const updated = await db
    .update(schema.projects)
    .set({ ...clean(patch), updatedAt: new Date() })
    .where(eq(schema.projects.id, projectId))
    .returning({ id: schema.projects.id })
  if (updated.length === 0) throw new ProjectError(GONE)
}

/** Only the grouping goes. The foreign keys let go of everything that was in it. */
export async function deleteProject(db: Database, projectId: string): Promise<void> {
  await db.delete(schema.projects).where(eq(schema.projects.id, projectId))
}

export async function projectExists(db: Db, projectId: string): Promise<boolean> {
  const rows = await db
    .select({ id: schema.projects.id })
    .from(schema.projects)
    .where(eq(schema.projects.id, projectId))
  return rows.length > 0
}

/** Work in hand first, and the soonest due at the top of it. */
export function listProjects(
  db: Database,
  options: { status?: ProjectStatus[] } = {},
): Promise<ProjectSummary[]> {
  return selectProjects(
    db,
    options.status?.length
      ? sql`p.status = ANY(${sql.param(options.status)}::project_status[])`
      : sql`true`,
  )
}

export async function getProject(db: Database, projectId: string): Promise<ProjectSummary | null> {
  return (await selectProjects(db, sql`p.id = ${projectId}`))[0] ?? null
}

async function selectProjects(db: Database, where: SQL): Promise<ProjectSummary[]> {
  const result = await db.execute<{
    id: string
    name: string
    notes: string | null
    status: ProjectStatus
    due_at: string | null
    overdue: boolean
    model_count: number
    open_requests: number
    done_requests: number
    print_count: number
    filament_g: string
    duration_min: number
    filament_cost: string | null
    created_at: string
  }>(sql`
    SELECT p.id, p.name, p.notes, p.status, p.due_at, p.created_at,
           (p.status <> 'done' AND p.due_at IS NOT NULL AND p.due_at < now()) AS overdue,
           (SELECT count(*)::int FROM project_models pm JOIN models m ON m.id = pm.model_id
             WHERE pm.project_id = p.id AND m.missing_at IS NULL) AS model_count,
           requests.*, prints.*
    FROM projects p
    CROSS JOIN LATERAL (
      SELECT count(*) FILTER (WHERE r.status NOT IN ('done', 'cancelled'))::int AS open_requests,
             count(*) FILTER (WHERE r.status = 'done')::int AS done_requests
      FROM print_requests r WHERE r.project_id = p.id) requests
    CROSS JOIN LATERAL (
      SELECT count(*)::int AS print_count,
             coalesce(sum(r.filament_used_g) FILTER (WHERE r.status <> 'in_progress'), 0) AS filament_g,
             coalesce(sum(r.duration_min) FILTER (WHERE r.status <> 'in_progress'), 0)::int AS duration_min,
             sum(r.filament_cost) FILTER (WHERE r.status <> 'in_progress') AS filament_cost
      FROM print_runs r WHERE r.project_id = p.id) prints
    WHERE ${where}
    ORDER BY p.status, p.due_at NULLS LAST, lower(p.name), p.id`)

  return result.rows.map((row) => ({
    id: row.id,
    name: row.name,
    notes: row.notes,
    status: row.status,
    dueAt: row.due_at ? new Date(row.due_at) : null,
    overdue: row.overdue,
    modelCount: row.model_count,
    openRequests: row.open_requests,
    doneRequests: row.done_requests,
    printCount: row.print_count,
    filamentG: Number(row.filament_g),
    durationMin: row.duration_min,
    filamentCost: row.filament_cost === null ? null : Number(row.filament_cost),
    createdAt: new Date(row.created_at),
  }))
}

export interface ProjectChoice {
  id: string
  name: string
}

/** Projects something can still be put in, by name. */
export async function listProjectChoices(db: Database): Promise<ProjectChoice[]> {
  const result = await db.execute<{ id: string; name: string }>(sql`
    SELECT id, name FROM projects WHERE status <> 'done' ORDER BY lower(name), id`)
  return result.rows
}

/* ------------------------------------------------------------------ models */

export async function setProjectModel(
  db: Database,
  projectId: string,
  modelId: string,
  member: boolean,
): Promise<void> {
  const table = schema.projectModels
  if (!member) {
    await db.delete(table).where(and(eq(table.projectId, projectId), eq(table.modelId, modelId)))
    return
  }
  // Selected rather than inserted outright, so one deleted meanwhile is an answer and not a crash.
  const found = await db.execute(sql`
    WITH target AS (
      SELECT p.id AS project_id, m.id AS model_id FROM projects p, models m
      WHERE p.id = ${projectId} AND m.id = ${modelId}
    ), added AS (
      INSERT INTO project_models (project_id, model_id) SELECT project_id, model_id FROM target
      ON CONFLICT DO NOTHING
    )
    SELECT 1 FROM target`)
  if (found.rows.length === 0) {
    throw new ProjectError('That project or model no longer exists.')
  }
}

/** Every project a model is in, done ones included, for its own page. */
export async function projectsForModel(db: Database, modelId: string): Promise<ProjectChoice[]> {
  const result = await db.execute<{ id: string; name: string }>(sql`
    SELECT p.id, p.name FROM projects p
    JOIN project_models pm ON pm.project_id = p.id
    WHERE pm.model_id = ${modelId}
    ORDER BY p.status, lower(p.name), p.id`)
  return result.rows
}

/** Carries membership over a merge. Call before the merged rows are deleted. */
export async function mergeProjectModels(
  tx: Database,
  targetId: string,
  from: string[],
): Promise<void> {
  await tx.execute(sql`
    INSERT INTO project_models (project_id, model_id, created_at)
    SELECT project_id, ${targetId}::uuid, min(created_at)
    FROM project_models WHERE model_id IN ${from} GROUP BY project_id
    ON CONFLICT DO NOTHING`)
}

/* ----------------------------------------------------- requests and prints */

/**
 * Puts a request in a project, or takes it out of the one it was in.
 *
 * The print it logged goes too, unless someone has since filed that elsewhere.
 */
export async function setRequestProject(
  db: Database,
  requestId: string,
  projectId: string | null,
): Promise<void> {
  if (projectId && !(await projectExists(db, projectId))) throw new ProjectError(GONE)
  await db.transaction(async (tx) => {
    await tx.execute(sql`
      UPDATE print_runs SET project_id = ${projectId}, updated_at = now()
      FROM print_requests r
      WHERE r.id = ${requestId} AND print_runs.id = r.print_run_id
        AND print_runs.project_id IS NOT DISTINCT FROM r.project_id`)
    await tx
      .update(schema.printRequests)
      .set({ projectId, updatedAt: new Date() })
      .where(eq(schema.printRequests.id, requestId))
  })
}

export async function setPrintProject(
  db: Database,
  printId: string,
  projectId: string | null,
): Promise<void> {
  if (projectId && !(await projectExists(db, projectId))) throw new ProjectError(GONE)
  await db
    .update(schema.printRuns)
    .set({ projectId, updatedAt: new Date() })
    .where(eq(schema.printRuns.id, printId))
}

/* --------------------------------------------------------------- materials */

/**
 * What a filament is, rather than which row it is.
 *
 * A second spool added from the catalogue makes a second filament row, so a plan
 * made against one has to be met by prints from the other. The same five fields
 * as listFilamentsOnHand.
 */
const filamentKey = (alias: string) =>
  sql.raw(
    `lower(jsonb_build_array(${['name', 'brand', 'material', 'color_name', 'color_hex']
      .map((column) => `coalesce(${alias}.${column}, '')`)
      .join(', ')})::text)`,
  )

/** Planned filament, and anything else the project's prints took from a spool. */
export async function listProjectMaterials(
  db: Database,
  projectId: string,
): Promise<ProjectMaterial[]> {
  const result = await db.execute<{
    id: string
    name: string
    brand: string | null
    material: string
    color_name: string | null
    color_hex: string | null
    planned: boolean
    planned_g: string | null
    used_g: string
    on_hand_g: string
  }>(sql`
    WITH keyed AS (SELECT f.*, ${filamentKey('f')} AS key FROM filaments f),
    planned AS (
      SELECT k.key, sum(pf.planned_g) AS grams
      FROM project_filaments pf JOIN keyed k ON k.id = pf.filament_id
      WHERE pf.project_id = ${projectId} GROUP BY k.key),
    used AS (
      SELECT k.key, sum(u.grams) AS grams
      FROM print_runs r
      JOIN print_filament_usage u ON u.print_run_id = r.id
      JOIN filament_spools s ON s.id = u.spool_id
      JOIN keyed k ON k.id = s.filament_id
      WHERE r.project_id = ${projectId} AND r.status <> 'in_progress' GROUP BY k.key),
    stock AS (
      SELECT k.key, sum(c.amount_g) AS grams
      FROM filament_stock_changes c
      JOIN filament_spools s ON s.id = c.spool_id AND s.archived_at IS NULL
      JOIN keyed k ON k.id = s.filament_id AND k.archived_at IS NULL
      GROUP BY k.key)
    SELECT DISTINCT ON (lower(k.name), k.key)
           k.id, k.name, k.brand, k.material, k.color_name, k.color_hex,
           (planned.key IS NOT NULL) AS planned, planned.grams AS planned_g,
           coalesce(used.grams, 0) AS used_g, coalesce(stock.grams, 0) AS on_hand_g
    FROM keyed k
    LEFT JOIN planned ON planned.key = k.key
    LEFT JOIN used ON used.key = k.key
    LEFT JOIN stock ON stock.key = k.key
    WHERE planned.key IS NOT NULL OR used.key IS NOT NULL
    ORDER BY lower(k.name), k.key, k.created_at, k.id`)

  return result.rows.map((row) => ({
    filamentId: row.id,
    name: row.name,
    brand: row.brand,
    material: row.material,
    colorName: row.color_name,
    colorHex: row.color_hex,
    planned: row.planned,
    plannedG: row.planned_g === null ? null : Number(row.planned_g),
    usedG: Number(row.used_g),
    onHandG: Number(row.on_hand_g),
  }))
}

/** Adds a filament to the plan, or changes how much of it is planned. */
export async function setProjectMaterial(
  db: Database,
  projectId: string,
  filamentId: string,
  plannedG: number | null,
): Promise<void> {
  if (plannedG !== null && !(plannedG > 0 && plannedG <= MAX_PLANNED_G)) {
    throw new ProjectError(
      `Planned filament must be between 0 and ${MAX_PLANNED_G.toLocaleString('en-GB')} g.`,
    )
  }
  await db.transaction(async (tx) => {
    const same = await sameFilament(tx, filamentId)
    if (same.length === 0) throw new ProjectError('That filament no longer exists.')
    if (!(await projectExists(tx, projectId))) throw new ProjectError(GONE)
    await removePlanned(tx, projectId, same)
    await tx
      .insert(schema.projectFilaments)
      .values({ projectId, filamentId, plannedG: plannedG === null ? null : String(plannedG) })
  })
}

/** Takes a filament off the plan. What prints used of it is still counted. */
export async function removeProjectMaterial(
  db: Database,
  projectId: string,
  filamentId: string,
): Promise<void> {
  await removePlanned(db, projectId, await sameFilament(db, filamentId))
}

async function sameFilament(db: Db, filamentId: string): Promise<string[]> {
  const result = await db.execute<{ id: string }>(sql`
    SELECT other.id FROM filaments f JOIN filaments other
      ON ${filamentKey('other')} = ${filamentKey('f')}
    WHERE f.id = ${filamentId}`)
  return result.rows.map((row) => row.id)
}

async function removePlanned(db: Db, projectId: string, filamentIds: string[]) {
  if (filamentIds.length === 0) return
  const table = schema.projectFilaments
  await db
    .delete(table)
    .where(and(eq(table.projectId, projectId), inArray(table.filamentId, filamentIds)))
}

export interface MaterialChoice {
  id: string
  name: string
  brand: string | null
  material: string
  colorName: string | null
}

/** Filament that could join the plan: not archived, not on it, each listed once. */
export async function listMaterialChoices(
  db: Database,
  projectId: string,
): Promise<MaterialChoice[]> {
  const result = await db.execute<{
    id: string
    name: string
    brand: string | null
    material: string
    color_name: string | null
  }>(sql`
    SELECT DISTINCT ON (lower(f.name), ${filamentKey('f')})
           f.id, f.name, f.brand, f.material, f.color_name
    FROM filaments f
    WHERE f.archived_at IS NULL AND NOT EXISTS (
      SELECT 1 FROM project_filaments pf JOIN filaments o ON o.id = pf.filament_id
      WHERE pf.project_id = ${projectId} AND ${filamentKey('o')} = ${filamentKey('f')})
    ORDER BY lower(f.name), ${filamentKey('f')}, f.created_at, f.id`)
  return result.rows.map(({ color_name, ...row }) => ({ ...row, colorName: color_name }))
}
