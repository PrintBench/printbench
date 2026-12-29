import { and, eq, inArray, ne, sql } from 'drizzle-orm'
import { z } from 'zod'
import { schema, type Database } from '@pb/db'
import { isWebUrl, type SidecarRemixSource } from '../sidecar/sidecar'

/**
 * Recording that a model is a remix, and of what.
 *
 * An original is either a model in the library, which is linked by its row so
 * that renaming or moving it changes nothing, or something published elsewhere,
 * which is a name with an optional web address.
 */

/** The sidecar format allows as many. A remix of more than this is a collection. */
export const MAX_REMIX_SOURCES = 20

export const remixSourceSchema = z
  .object({
    /** A model in the library. */
    publicId: z.string().trim().min(1).max(128).optional(),
    name: z.string().trim().min(1).max(300).optional(),
    url: z.string().trim().max(2000).refine(isWebUrl, 'Links must be web addresses.').optional(),
  })
  .refine((source) => source.publicId || source.name || source.url, 'Name the original model.')
export const remixSourcesSchema = z.array(remixSourceSchema).max(MAX_REMIX_SOURCES)
export type RemixSourceInput = z.infer<typeof remixSourceSchema>

export interface RemixSource {
  /** Null when the original is not a model in the library. */
  publicId: string | null
  name: string
  url: string | null
}

interface ResolvedSource {
  sourceModelId: string | null
  name: string
  url: string | null
}

/** "printables.com/model/3161-3d-benchy": what to call a link nobody named. */
function nameFromUrl(url: string): string {
  const { hostname, pathname } = new URL(url)
  return (hostname.replace(/^www\./, '') + pathname.replace(/\/+$/, '')).slice(0, 300)
}

/**
 * Turns what was asked for into rows, dropping repeats.
 *
 * `missing` counts models that are gone and were not named either, so there is
 * nothing left to record of them.
 */
export async function resolveRemixSources(
  db: Database,
  sources: RemixSourceInput[],
): Promise<{ resolved: ResolvedSource[]; missing: number }> {
  const publicIds = sources.flatMap((source) => source.publicId ?? [])
  const found = publicIds.length
    ? await db
        .select({
          id: schema.models.id,
          publicId: schema.models.publicId,
          name: schema.models.name,
        })
        .from(schema.models)
        .where(inArray(schema.models.publicId, publicIds))
    : []

  const resolved = new Map<string, ResolvedSource>()
  let missing = 0
  for (const source of sources) {
    const model = found.find((row) => row.publicId === source.publicId)
    if (model) {
      resolved.set(model.id, { sourceModelId: model.id, name: model.name, url: null })
      continue
    }
    const name = source.name ?? (source.url ? nameFromUrl(source.url) : null)
    if (!name) {
      missing++
      continue
    }
    const key = (source.url ?? name).toLowerCase()
    if (!resolved.has(key)) {
      resolved.set(key, { sourceModelId: null, name, url: source.url ?? null })
    }
  }
  return { resolved: [...resolved.values()], missing }
}

export async function replaceRemixSources(
  db: Database,
  modelId: string,
  sources: ResolvedSource[],
): Promise<void> {
  const table = schema.modelRemixSources
  await db.transaction(async (tx) => {
    await tx.delete(table).where(eq(table.modelId, modelId))
    if (sources.length === 0) return
    await tx
      .insert(table)
      .values(sources.map((source, position) => ({ ...source, modelId, position })))
  })
}

/** Adds to what each model already credits, for uploads that land in one that exists. */
export async function addRemixSources(
  db: Database,
  modelIds: string[],
  sources: RemixSourceInput[],
): Promise<void> {
  const { resolved } = await resolveRemixSources(db, sources)
  for (const [position, source] of resolved.entries()) {
    await db.execute(sql`
      INSERT INTO model_remix_sources (model_id, source_model_id, name, url, position)
      SELECT m.id, ${source.sourceModelId}::uuid, ${source.name}, ${source.url}, ${position}
      FROM models m
      WHERE m.id = ANY(${sql.param(modelIds)}::uuid[])
        AND m.id IS DISTINCT FROM ${source.sourceModelId}::uuid
        AND NOT EXISTS (
          SELECT 1 FROM model_remix_sources r
          WHERE r.model_id = m.id AND r.source_model_id IS NOT DISTINCT FROM ${source.sourceModelId}::uuid
            AND (r.source_model_id IS NOT NULL
                 OR lower(coalesce(r.url, r.name)) = lower(${source.url ?? source.name}))
        )`)
  }
}

/** What this model is a remix of, under the names those models have now. */
export async function listRemixSources(db: Database, modelId: string): Promise<RemixSource[]> {
  const { modelRemixSources: remix, models } = schema
  return db
    .select({
      publicId: models.publicId,
      name: sql<string>`coalesce(${models.name}, ${remix.name})`,
      url: remix.url,
    })
    .from(remix)
    .leftJoin(models, eq(models.id, remix.sourceModelId))
    .where(eq(remix.modelId, modelId))
    .orderBy(remix.position, remix.name)
}

/** The other direction: models here that were made from this one. */
export async function listRemixesOf(
  db: Database,
  modelId: string,
): Promise<{ id: string; publicId: string; name: string }[]> {
  const { modelRemixSources: remix, models } = schema
  return db
    .select({ id: models.id, publicId: models.publicId, name: models.name })
    .from(remix)
    .innerJoin(models, eq(models.id, remix.modelId))
    .where(eq(remix.sourceModelId, modelId))
    .orderBy(models.name, models.id)
}

/**
 * The originals as a sidecar records them.
 *
 * A model is written down by where it is on disk, because its ids do not
 * survive a rebuilt database.
 */
export async function remixSourcesForSidecar(
  db: Database,
  modelId: string,
): Promise<SidecarRemixSource[]> {
  const result = await db.execute<{
    name: string
    url: string | null
    library: string | null
    path: string | null
  }>(sql`
    SELECT coalesce(source.name, r.name) AS name, r.url,
           CASE WHEN source.id IS NULL THEN r.pending_library
                WHEN source.library_id <> model.library_id THEN l.name END AS library,
           coalesce(source.path, r.pending_path) AS path
    FROM model_remix_sources r
    JOIN models model ON model.id = r.model_id
    LEFT JOIN models source ON source.id = r.source_model_id
    LEFT JOIN libraries l ON l.id = source.library_id
    WHERE r.model_id = ${modelId}
    ORDER BY r.position, r.name
    LIMIT ${MAX_REMIX_SOURCES}`)
  return result.rows.map((row) => ({
    name: row.name,
    ...(row.url ? { url: row.url } : {}),
    ...(row.library ? { library: row.library } : {}),
    ...(row.path ? { path: row.path } : {}),
  }))
}

/** Records what a sidecar says. {@link linkPendingRemixSources} finds the models. */
export async function restoreRemixSources(
  db: Database,
  modelId: string,
  sources: SidecarRemixSource[],
): Promise<void> {
  const table = schema.modelRemixSources
  await db.delete(table).where(eq(table.modelId, modelId))
  if (sources.length === 0) return
  await db.insert(table).values(
    sources.map((source, position) => ({
      modelId,
      name: source.name,
      // Files are edited by hand, and this ends up as a link on a page.
      url: source.url && isWebUrl(source.url) ? source.url : null,
      pendingLibrary: source.library ?? null,
      pendingPath: source.path ?? null,
      position,
    })),
  )
}

/**
 * Links restored remixes to originals that have since been indexed.
 *
 * Runs after every scan, across libraries: the original may be in one that is
 * scanned later. One name and one path can only give one model, but two
 * libraries can share a name, hence DISTINCT ON.
 */
export async function linkPendingRemixSources(db: Database): Promise<void> {
  await db.execute(sql`
    WITH found AS (
      SELECT DISTINCT ON (r.model_id, source.id) r.id, source.id AS source_id
      FROM model_remix_sources r
      JOIN models model ON model.id = r.model_id
      JOIN models source ON source.path = r.pending_path AND source.id <> r.model_id
      JOIN libraries l ON l.id = source.library_id
      WHERE r.source_model_id IS NULL AND r.pending_path IS NOT NULL
        AND source.missing_at IS NULL
        AND (CASE WHEN r.pending_library IS NULL THEN source.library_id = model.library_id
                  ELSE l.name = r.pending_library END)
        AND NOT EXISTS (
          SELECT 1 FROM model_remix_sources other
          WHERE other.model_id = r.model_id AND other.source_model_id = source.id)
      ORDER BY r.model_id, source.id, r.position
    )
    UPDATE model_remix_sources r
    SET source_model_id = found.source_id, pending_library = NULL, pending_path = NULL
    FROM found WHERE found.id = r.id`)
}

/**
 * Carries remix records over a merge. Call before the merged rows are deleted.
 *
 * What the others were made from now goes for the target, and what was made
 * from them was made from the target.
 */
export async function mergeRemixSources(
  tx: Database,
  targetId: string,
  from: string[],
): Promise<void> {
  const remix = schema.modelRemixSources
  const merged = [targetId, ...from]
  await tx.execute(sql`
    INSERT INTO model_remix_sources
      (model_id, source_model_id, name, url, pending_library, pending_path, position)
    SELECT DISTINCT ON (r.source_model_id, lower(coalesce(r.url, r.name)))
           ${targetId}::uuid, r.source_model_id, r.name, r.url, r.pending_library, r.pending_path,
           (SELECT coalesce(max(position), -1) + 1 FROM model_remix_sources
             WHERE model_id = ${targetId}) + r.position
    FROM model_remix_sources r
    WHERE r.model_id IN ${from}
      AND (r.source_model_id IS NULL OR r.source_model_id NOT IN ${merged})
      AND NOT EXISTS (
        SELECT 1 FROM model_remix_sources mine
        WHERE mine.model_id = ${targetId} AND mine.source_model_id IS NULL
          AND r.source_model_id IS NULL
          AND lower(coalesce(mine.url, mine.name)) = lower(coalesce(r.url, r.name)))
    ON CONFLICT DO NOTHING`)
  await tx.execute(sql`
    INSERT INTO model_remix_sources (model_id, source_model_id, name, position)
    SELECT r.model_id, target.id, target.name, min(r.position)
    FROM model_remix_sources r JOIN models target ON target.id = ${targetId}
    WHERE r.source_model_id IN ${from} AND r.model_id NOT IN ${merged}
    GROUP BY r.model_id, target.id, target.name
    ON CONFLICT DO NOTHING`)
  await tx.delete(remix).where(inArray(remix.sourceModelId, from))
}

/** Keeps the name a remix falls back on in step with the model it names. */
export async function renameRemixSource(
  db: Database,
  modelId: string,
  name: string,
): Promise<void> {
  const remix = schema.modelRemixSources
  await db
    .update(remix)
    .set({ name })
    .where(and(eq(remix.sourceModelId, modelId), ne(remix.name, name)))
}
