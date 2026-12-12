'use server'

import { eq } from 'drizzle-orm'
import {
  MoveError,
  PolicyError,
  assertCan,
  assertMoveAllowed,
  assertMoveLibraries,
  createStorageAdapter,
  listUploadTargets,
  resolveLibraryLocation,
} from '@pb/core'
import { MOVE_PATH_LIMIT } from '@pb/jobs'
import { requireUser } from '@pb/auth'
import { getDb, schema } from '@pb/db'
import { queueModelMove } from '../queue-model-move'

type Result = { ok: true; message: string } | { ok: false; error: string }

export interface MoveTarget {
  id: string
  name: string
  backend: 'local' | 's3'
  /** A model already sits at the path this one would take. */
  occupied: boolean
}

async function locate(publicId: string) {
  const rows = await getDb()
    .select({ model: schema.models, library: schema.libraries })
    .from(schema.models)
    .innerJoin(schema.libraries, eq(schema.libraries.id, schema.models.libraryId))
    .where(eq(schema.models.publicId, publicId))
    .limit(1)

  return rows[0]
}

/**
 * Libraries this model could move into.
 *
 * The same rule uploads use — managed always, in-place only where writes were
 * explicitly enabled — because a move is a write, and the promise that this
 * application does not touch folders it did not create holds either way.
 *
 * A library whose backend is not actually configured is left out rather than
 * offered and then failed at the last step.
 */
export async function listMoveTargets(publicId: string): Promise<MoveTarget[]> {
  try {
    const user = await requireUser()
    assertCan({ id: user.id, role: user.role ?? null, banned: user.banned ?? false }, 'model:edit')
  } catch {
    return []
  }

  const found = await locate(publicId)
  if (!found) return []

  const db = getDb()
  const candidates = (await listUploadTargets(db)).filter((row) => row.id !== found.model.libraryId)

  if (candidates.length === 0) return []

  /*
   * Which of them already have something at this model's path.
   *
   * Shown on the option rather than discovered after choosing it: the answer
   * is a rename, and finding that out from an error message after picking a
   * library is a worse way to be told.
   */
  const taken = await db
    .select({ libraryId: schema.models.libraryId })
    .from(schema.models)
    .where(eq(schema.models.path, found.model.path))

  const occupied = new Set(taken.map((row) => row.libraryId))

  return candidates.map((row) => ({
    id: row.id,
    name: row.name,
    backend: row.backend,
    occupied: occupied.has(row.id),
  }))
}

/** Check storage for the individual move before reserving its destination. */
export async function moveToLibrary(
  publicId: string,
  destinationLibraryId: string,
  destinationPath?: string,
): Promise<Result> {
  try {
    const user = await requireUser()
    assertCan({ id: user.id, role: user.role ?? null, banned: user.banned ?? false }, 'model:edit')

    const db = getDb()
    const found = await locate(publicId)
    if (!found) return { ok: false, error: 'That model no longer exists.' }

    const destinationRows = await db
      .select()
      .from(schema.libraries)
      .where(eq(schema.libraries.id, destinationLibraryId))
      .limit(1)

    const destinationRow = destinationRows[0]
    if (!destinationRow) return { ok: false, error: 'That library no longer exists.' }

    assertMoveLibraries(found.library, destinationRow)

    if (destinationPath && destinationPath.length > MOVE_PATH_LIMIT)
      return { ok: false, error: 'That destination path is too long.' }

    const checked = await assertMoveAllowed(
      db,
      createStorageAdapter(await resolveLibraryLocation(getDb(), found.library)),
      createStorageAdapter(await resolveLibraryLocation(getDb(), destinationRow)),
      found.model.id,
      { destinationPath },
    )

    const result = await queueModelMove(
      user,
      found.model,
      found.library,
      destinationRow,
      checked.destinationPath,
    )
    if (!result.ok) return result

    return {
      ok: true,
      message:
        `Moving "${found.model.name}" to ${destinationRow.name}. ` +
        'Its tags, notes and share link come with it.',
    }
  } catch (error) {
    if (error instanceof MoveError) return { ok: false, error: error.message }
    if (error instanceof PolicyError) return { ok: false, error: 'Not permitted.' }
    console.error('[move]', error)
    return { ok: false, error: 'Could not start that move.' }
  }
}
