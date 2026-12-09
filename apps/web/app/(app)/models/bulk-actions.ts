'use server'

import { eq, inArray } from 'drizzle-orm'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { requireUser } from '@pb/auth'
import {
  can,
  moveDestinationPath,
  MoveError,
  setCollectionMembershipForModels,
  setLiked,
} from '@pb/core'
import { getDb, schema } from '@pb/db'
import { removeFromLibrary } from './[publicId]/delete-actions'
import { queueModelMove } from './queue-model-move'
import { MODELS_PER_PAGE } from './pagination'

const operation = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('move'), libraryId: z.uuid() }),
  z.object({ kind: z.literal('collection'), collectionId: z.uuid(), member: z.boolean() }),
  z.object({ kind: z.literal('remove') }),
  z.object({ kind: z.literal('love') }),
])

export type BulkOperation = z.infer<typeof operation>
const selection = z.array(z.string().min(1).max(128)).min(1).max(MODELS_PER_PAGE)

const permissions = {
  move: 'model:edit',
  collection: 'collection:edit',
  remove: 'model:delete',
  love: 'like:toggle',
} as const

export async function applyModelAction(publicIds: string[], input: BulkOperation) {
  const user = await requireUser()
  const ids = selection.safeParse(publicIds)
  const parsed = operation.safeParse(input)
  if (!ids.success || !parsed.success) return { error: 'Choose models on this page and an action.' }
  const action = parsed.data
  if (!can(user, permissions[action.kind])) return { error: 'Not permitted.' }

  const db = getDb()
  const publicSelection = [...new Set(ids.data)]
  if (action.kind === 'collection') {
    const result = await setCollectionMembershipForModels(
      db,
      action.collectionId,
      publicSelection,
      action.member,
    )
    if (result.error) {
      revalidatePath('/models')
      return { error: result.error }
    }
    revalidatePath('/collections', 'layout')
    for (const id of publicSelection) revalidatePath(`/models/${id}`)
    return {
      alreadyThere: 0,
      failures: result.missing.map((publicId) => ({
        publicId,
        error: 'That model no longer exists.',
      })),
    }
  }
  const rows = await db
    .select({
      id: schema.models.id,
      name: schema.models.name,
      isPackage: schema.models.isPackage,
      publicId: schema.models.publicId,
      path: schema.models.path,
      libraryId: schema.models.libraryId,
      library: schema.libraries,
    })
    .from(schema.models)
    .innerJoin(schema.libraries, eq(schema.libraries.id, schema.models.libraryId))
    .where(inArray(schema.models.publicId, publicSelection))
  const byId = new Map(rows.map((row) => [row.publicId, row]))
  const [destination] =
    action.kind === 'move'
      ? await db.select().from(schema.libraries).where(eq(schema.libraries.id, action.libraryId))
      : []
  if (action.kind === 'move' && !destination) return { error: 'That library no longer exists.' }

  let alreadyThere = 0
  const failures: { publicId: string; error: string }[] = []
  for (const publicId of publicSelection) {
    const model = byId.get(publicId)
    if (!model) {
      failures.push({ publicId, error: 'That model no longer exists.' })
      continue
    }
    try {
      switch (action.kind) {
        case 'move': {
          if (model.libraryId === action.libraryId) {
            alreadyThere++
            break
          }
          const source = model.library
          if (!destination) throw new MoveError('That library no longer exists.')
          if (model.isPackage) throw new MoveError('Packages cannot be moved.')
          if (source.removalMode || destination.removalMode)
            throw new MoveError('One of those libraries is being removed.')
          if (
            [source, destination].some(
              (lib) => !(lib.backend === 's3' ? lib.s3ConnectionId : lib.path),
            )
          ) {
            throw new MoveError('One of those libraries has no storage configured.')
          }
          const path = moveDestinationPath(source, destination, model)
          const moved = await queueModelMove(user, model, source, destination, path)
          if (!moved.ok) failures.push({ publicId, error: moved.error })
          break
        }
        case 'remove': {
          const removed = await removeFromLibrary(publicId)
          if (!removed.ok) failures.push({ publicId, error: removed.error })
          break
        }
        case 'love':
          await setLiked(db, user.id, model.id, true)
          revalidatePath(`/models/${publicId}`)
          break
      }
    } catch (error) {
      if (!(error instanceof MoveError))
        console.error('[bulk models]', action.kind, publicId, error)
      failures.push({
        publicId,
        error: error instanceof MoveError ? error.message : 'Could not update this model.',
      })
    }
  }

  if (action.kind === 'love') revalidatePath('/lists')
  return { failures, alreadyThere }
}
