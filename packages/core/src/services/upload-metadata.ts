import { and, eq, inArray, isNotNull, sql } from 'drizzle-orm'
import { z } from 'zod'
import { schema, type Database } from '@pb/db'
import type { ScanOutcome } from '../scan/scan-service'
import { createCollection } from './browse-service'
import { bulkUpdateModels, syncSidecar } from './model-service'
import { addRemixSources, remixSourcesSchema } from './remix-service'

export const uploadMetadataSchema = z.object({
  creator: z.string().trim().min(1).max(225).optional(),
  tags: z.array(z.string().trim().min(1).max(120)).max(200),
  collections: z
    .array(
      z.object({
        id: z.uuid().optional(),
        name: z.string().trim().min(1).max(200),
      }),
    )
    .max(50),
  /** Optional: uploads begun before an upgrade are stored without it. */
  remixOf: remixSourcesSchema.optional(),
})
export type UploadMetadata = z.infer<typeof uploadMetadataSchema>

export async function uploadOptions(db: Database) {
  const { creators, collections, tags } = schema
  const [creatorNames, groups, tagNames] = await Promise.all([
    db.select({ name: creators.name }).from(creators).orderBy(creators.name),
    db
      .select({ id: collections.id, name: collections.name, slug: collections.slug })
      .from(collections)
      .orderBy(collections.name),
    db.select({ name: tags.name }).from(tags).orderBy(tags.name),
  ])
  return {
    creators: creatorNames.map((c) => c.name),
    collections: groups,
    tags: tagNames.map((t) => t.name),
  }
}

// Called inside the transaction that claims the upload or commits the source link.
export async function applyUploadMetadata(db: Database, ids: string[], metadata: UploadMetadata) {
  const { collections, collectionModels } = schema
  const groups = new Set<string>()
  for (const group of [...metadata.collections].sort((a, b) => a.name.localeCompare(b.name))) {
    if (group.id) {
      const [existing] = await db
        .select({ id: collections.id })
        .from(collections)
        .where(eq(collections.id, group.id))
        .for('key share')
      if (existing) groups.add(existing.id)
    } else {
      // Files in a batch may be indexed by different scans. Collection names
      // aren't unique, so serialize creation and reuse the first batch's row.
      await db.execute(sql`select pg_advisory_xact_lock(hashtextextended(lower(${group.name}), 0))`)
      const [existing] = await db
        .select({ id: collections.id })
        .from(collections)
        .where(sql`lower(${collections.name}) = lower(${group.name})`)
        .limit(1)
      groups.add((existing ?? (await createCollection(db, group))).id)
    }
  }
  for (let i = 0; i < ids.length; i += 1000) {
    const batch = ids.slice(i, i + 1000)
    if (metadata.creator || metadata.tags.length) {
      await bulkUpdateModels(
        db,
        batch,
        { creator: metadata.creator, addTags: metadata.tags },
        { upload: true },
      )
    }
    if (metadata.remixOf?.length) await addRemixSources(db, batch, metadata.remixOf)
    for (const collectionId of groups) {
      await db
        .insert(collectionModels)
        .values(batch.map((modelId) => ({ collectionId, modelId })))
        .onConflictDoNothing()
    }
  }
}

// Only consume files already stored when this scan began. Later uploads belong
// to the next scan, even if the same folder already has an indexed model.
export async function pendingUploadIds(db: Database, libraryId: string) {
  const u = schema.apiUploads
  const pending = and(
    eq(u.libraryId, libraryId),
    eq(u.state, 'processing'),
    isNotNull(u.uploadMetadata),
  )
  // Processing starts when storage finishes. A failed scan may retry for a day,
  // even if a long transfer used up most of its ticket lifetime.
  await db
    .update(u)
    .set({ uploadMetadata: null })
    .where(and(pending, sql`${u.updatedAt} <= now() - interval '24 hours'`))
  const rows = await db.select({ id: u.id }).from(u).where(pending).orderBy(u.createdAt)
  return rows.map((row) => row.id)
}

export async function finishUploadMetadata(
  db: Database,
  uploadIds: string[],
  outcome: Pick<ScanOutcome, 'status'>,
) {
  // An aborted inventory says nothing about whether the upload contains a model.
  if (outcome.status !== 'succeeded') return
  const u = schema.apiUploads
  for (const id of uploadIds) {
    const changed = await db.transaction(async (transaction) => {
      const tx = transaction as unknown as Database
      const [upload] = await tx.select().from(u).where(eq(u.id, id)).for('update')
      if (!upload?.uploadMetadata || !upload.storedPath) return []
      const zip = upload.relativePath.toLowerCase().endsWith('.zip')
      const matches = await tx.execute<{ id: string }>(sql`
        SELECT DISTINCT m.id FROM models m JOIN model_files f ON f.model_id = m.id
        WHERE m.library_id = ${upload.libraryId} AND m.missing_at IS NULL AND f.missing_at IS NULL
        AND ${
          zip
            ? sql`starts_with(CASE WHEN m.is_file_model THEN m.path ELSE m.path || '/' || f.filename END, ${upload.storedPath + '/'})`
            : sql`(CASE WHEN m.is_file_model THEN m.path ELSE m.path || '/' || f.filename END) = ${upload.storedPath}`
        }`)
      const ids = matches.rows.map((row) => row.id)
      // A completed scan is authoritative even for an image-only ZIP. Consume
      // the selection now so future files under this path cannot inherit it.
      await tx.update(u).set({ uploadMetadata: null }).where(eq(u.id, id))
      if (!ids.length) return []
      const metadata = uploadMetadataSchema.parse(upload.uploadMetadata)
      await applyUploadMetadata(tx, ids, metadata)
      return metadata.creator || metadata.tags.length || metadata.remixOf?.length ? ids : []
    })
    if (!changed.length) continue
    // A sidecar written before 3MF analysis would suppress embedded details.
    const models = await db
      .select({ id: schema.models.id })
      .from(schema.models)
      .where(
        and(
          inArray(schema.models.id, changed),
          sql`(embedded_metadata_state = 'done' OR NOT EXISTS (
        SELECT 1 FROM model_files WHERE model_id = models.id AND lower(extension) = '3mf' AND missing_at IS NULL))`,
        ),
      )
    for (const model of models) await syncSidecar(db, model.id)
  }
}
