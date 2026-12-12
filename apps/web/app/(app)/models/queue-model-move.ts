import { revalidatePath } from 'next/cache'
import { assertIndexedPathFree } from '@pb/core'
import { getDb } from '@pb/db'
import { getStartedQueue } from '@pb/jobs'
import { audit } from '@/lib/audit'

export async function queueModelMove(
  user: Parameters<typeof audit>[0],
  model: { id: string; publicId: string; name: string; path: string },
  source: { id: string; name: string },
  destination: { id: string; name: string },
  destinationPath: string,
) {
  const queue = await getStartedQueue()
  const queued = await queue.sendModelMove(
    {
      modelId: model.id,
      sourceLibraryId: source.id,
      destinationLibraryId: destination.id,
      ...(destinationPath === model.path ? { indexedPath: destinationPath } : { destinationPath }),
      requestedBy: user.id,
      modelName: model.name,
    },
    () => assertIndexedPathFree(getDb(), destination.id, destinationPath),
  )
  if (queued === 'model_busy')
    return { ok: false as const, error: 'A move is already queued for this model.' }
  if (queued === 'path_busy')
    return {
      ok: false as const,
      error: 'Another move is already queued for this destination path.',
    }
  await audit(
    user,
    'model.moved',
    { type: 'model', id: model.publicId, label: model.name },
    {
      from: source.name,
      to: destination.name,
    },
  )
  revalidatePath(`/models/${model.publicId}`)
  revalidatePath('/models')
  return { ok: true as const }
}
