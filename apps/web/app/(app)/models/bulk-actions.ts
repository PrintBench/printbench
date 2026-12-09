'use server'

import { inArray } from 'drizzle-orm'
import { revalidatePath } from 'next/cache'
import { z } from 'zod'
import { requireUser } from '@pb/auth'
import { addModelToCollection, can, removeModelFromCollection, setLiked } from '@pb/core'
import { getDb, schema } from '@pb/db'
import { removeFromLibrary } from './[publicId]/delete-actions'
import { moveToLibrary } from './[publicId]/move-actions'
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
  const rows = await db
    .select({
      id: schema.models.id,
      publicId: schema.models.publicId,
      path: schema.models.path,
      libraryId: schema.models.libraryId,
    })
    .from(schema.models)
    .where(inArray(schema.models.publicId, ids.data))
  const byId = new Map(rows.map((row) => [row.publicId, row]))
  // Two queued moves could both pass preflight before either takes the path.
  const paths = new Set<string>()
  const conflictingPaths = new Set<string>()
  if (action.kind === 'move') {
    for (const { path } of rows) {
      if (paths.has(path)) conflictingPaths.add(path)
      paths.add(path)
    }
  }

  let alreadyThere = 0
  const failures: { publicId: string; error: string }[] = []
  for (const publicId of new Set(ids.data)) {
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
          if (conflictingPaths.has(model.path)) {
            failures.push({
              publicId,
              error: 'Another selected model has the same destination path.',
            })
            break
          }
          const moved = await moveToLibrary(publicId, action.libraryId)
          if (!moved.ok) failures.push({ publicId, error: moved.error })
          break
        }
        case 'remove': {
          const removed = await removeFromLibrary(publicId)
          if (!removed.ok) failures.push({ publicId, error: removed.error })
          break
        }
        case 'collection':
          if (action.member) await addModelToCollection(db, action.collectionId, model.id)
          else await removeModelFromCollection(db, action.collectionId, model.id)
          revalidatePath(`/models/${publicId}`)
          break
        case 'love':
          await setLiked(db, user.id, model.id, true)
          revalidatePath(`/models/${publicId}`)
          break
      }
    } catch (error) {
      console.error('[bulk models]', action.kind, publicId, error)
      failures.push({ publicId, error: 'Could not update this model.' })
    }
  }

  if (action.kind === 'love') revalidatePath('/lists')
  if (action.kind === 'collection') revalidatePath('/collections', 'layout')
  return { failures, alreadyThere }
}
