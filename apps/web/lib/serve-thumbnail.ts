import { Readable } from 'node:stream'
import { eq } from 'drizzle-orm'
import { getPreviewStore } from '@pb/core'
import { getDb, schema } from '@pb/db'

/**
 * Serves a generated thumbnail. The caller has already decided the request
 * may see it: a session for the UI's route, a token for the API's.
 *
 * In production the bytes are handed to nginx via X-Accel-Redirect so they
 * never pass through Node, which matters when a grid of 48 tiles requests 48
 * images at once.
 */
export async function serveThumbnail(fileId: string): Promise<Response> {
  if (!/^[0-9a-f-]{36}$/i.test(fileId)) {
    return new Response('Not found', { status: 404 })
  }

  const rows = await getDb()
    .select({ thumbKey: schema.modelFiles.thumbKey, state: schema.modelFiles.thumbState })
    .from(schema.modelFiles)
    .where(eq(schema.modelFiles.id, fileId))
    .limit(1)

  const file = rows[0]
  if (!file?.thumbKey || file.state !== 'ok') {
    // 404 rather than a placeholder image: the grid renders its own placeholder,
    // and a fake image would be cached as though it were real.
    return new Response('No thumbnail', { status: 404 })
  }

  const store = getPreviewStore()

  /*
   * Content-addressed keys mean a given URL's bytes never change, so this can
   * be cached hard. A regenerated thumbnail gets a different key and therefore
   * a different URL.
   */
  const headers = {
    'content-type': 'image/webp',
    'cache-control': 'public, max-age=31536000, immutable',
  }

  if (process.env.FILE_DELIVERY === 'xaccel') {
    return new Response(null, {
      status: 200,
      headers: { ...headers, 'x-accel-redirect': store.internalPath(file.thumbKey) },
    })
  }

  const data = await store.read(file.thumbKey)
  if (!data) return new Response('No thumbnail', { status: 404 })

  return new Response(Readable.toWeb(Readable.from(data)) as ReadableStream, { headers })
}
