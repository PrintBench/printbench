/**
 * Schemas several resources share.
 */

import { z } from 'zod'

export const uuidParam = z.object({ id: z.uuid() })

/** Model public ids are short URL-safe strings, not UUIDs. */
export const publicIdParam = z.object({ publicId: z.string().min(1).max(64) })

/** Booleans in a query string: `true` / `false`, also `1` / `0`. */
export const queryBoolean = z
  .enum(['true', 'false', '1', '0'])
  .transform((value) => value === 'true' || value === '1')

/** A comma-separated list in a query string, e.g. `?status=requested,printing`. */
export function queryList<T extends z.ZodType<string, string>>(item: T) {
  return z
    .string()
    .max(500)
    .transform((value) =>
      value
        .split(',')
        .map((part) => part.trim())
        .filter(Boolean),
    )
    .pipe(z.array(item).max(20))
}

/** Bounding box in millimetres, when the geometry has been measured. */
export const boundingBoxSchema = z
  .object({ x: z.number(), y: z.number(), z: z.number() })
  .nullable()
  .meta({ id: 'BoundingBox' })

export const modelSummarySchema = z
  .object({
    publicId: z.string(),
    name: z.string(),
    /** Folder within its library. */
    path: z.string(),
    libraryId: z.uuid(),
    libraryName: z.string(),
    creatorId: z.uuid().nullable(),
    fileCount: z.number().int(),
    /** Bytes. */
    totalSize: z.number(),
    isPackage: z.boolean(),
    /** Fetch the image from `/files/{thumbnailFileId}/thumbnail`. */
    thumbnailFileId: z.uuid().nullable(),
    boundingBox: boundingBoxSchema,
  })
  .meta({ id: 'ModelSummary' })
