import type { IncomingMessage, ServerResponse } from 'node:http'
import { createReadStream } from 'node:fs'
import { mkdir, rename, rm, stat } from 'node:fs/promises'
import path from 'node:path'
import { eq } from 'drizzle-orm'
import { Server } from '@tus/server'
import { FileStore } from '@tus/file-store'
import { getDb, schema } from '@pb/db'
import {
  CombineError,
  addFileToModel,
  markApiUpload,
  openApiUpload,
  sanitizeUploadPath,
  verifyUploadToken,
  createStorageAdapter,
  dirname,
  extensionOf,
  resolveLibraryLocation,
  joinPath,
  stemOf,
  withLibraryScanLocks,
} from '@pb/core'
import { JOB, getQueue } from '@pb/jobs'
import { extractZipIntoLibrary, ZipIngestError } from './zip-ingest'
import { assertDemoQuota, DemoQuotaError, uploadMaxSize } from '../demo/quota'

/**
 * Resumable uploads, via the tus protocol.
 *
 * Resumability is not a luxury here. A single miniature can be several hundred
 * megabytes and a pack can be gigabytes; losing all of that to a dropped
 * connection at 90% is the difference between a usable feature and one nobody
 * trusts. tus resumes from the last confirmed byte.
 *
 * Runs in the worker for the same reason ZIP downloads do: a long upload should
 * not occupy the process that renders pages.
 *
 * Files land in a staging directory first and are moved into the library only
 * once complete, so a half-uploaded mesh is never visible to a scan.
 *
 * A .zip is the one exception to "moved as-is": it is extracted rather than
 * stored whole, via zip-ingest.ts. Everything else — resumability, the staging
 * directory, the scan trigger on completion — is identical either way.
 */

// Signing lives in core so the web tier and the API mint exactly what this verifies.
export { sanitizeUploadPath, signUploadToken, verifyUploadToken } from '@pb/core'

const UUID = /^[0-9a-f-]{36}$/i

/** The API upload record a request's ticket names, if it names one that is still open. */
async function apiUploadOf(requestUrl: string | undefined) {
  const url = new URL(requestUrl ?? '/', 'http://localhost')
  const id = url.searchParams.get('upload')
  const libraryId = url.searchParams.get('library')
  if (!id || !libraryId || !UUID.test(id)) return null
  return openApiUpload(getDb(), id, libraryId)
}

/** The model this upload joins, when the ticket names one. Its signature is checked on arrival. */
function modelOf(requestUrl: string | undefined): string | undefined {
  return new URL(requestUrl ?? '/', 'http://localhost').searchParams.get('model') ?? undefined
}

let server: Server | undefined

export function publicUploadBase(proto: string, host: string): string {
  const fallback = `${proto}://${host}`
  const configured = process.env.APP_URL?.trim()
  if (!configured) return fallback

  try {
    const url = new URL(configured)
    const configuredHost = url.hostname.toLowerCase()
    const requestHost = host.split(':')[0]?.toLowerCase()

    if (
      (configuredHost === 'localhost' || configuredHost === '127.0.0.1') &&
      requestHost !== configuredHost
    ) {
      return fallback
    }

    return configured.replace(/\/+$/, '')
  } catch {
    return fallback
  }
}

function getServer(stagingDir: string): Server {
  server ??= new Server({
    path: '/api/upload',
    datastore: new FileStore({ directory: stagingDir }),
    // 8 GB. Larger than any single mesh anyone reasonably has, small enough
    // that a runaway client cannot fill the disk.
    maxSize: uploadMaxSize(8 * 1024 * 1024 * 1024),
    respectForwardedHeaders: true,

    /*
     * Carry the auth query string onto the per-upload URL.
     *
     * tus normally returns a bare `/api/upload/<id>` for subsequent chunks,
     * which drops the token that authorised the upload — so every PATCH after
     * the first would arrive unauthenticated. The alternative is to check the
     * token only at creation and treat the upload id as a bearer capability,
     * which is weaker: this keeps every request authorised.
     */
    generateUrl(request, { proto, host, path: basePath, id }) {
      const query = (request.url ?? '').split('?')[1]
      const url = `${publicUploadBase(proto, host)}${basePath}/${id}`
      return query ? `${url}?${query}` : url
    },

    /*
     * The id is the last path segment, ignoring the query string. Without this
     * the default extractor treats "abc123?library=..." as the id and no upload
     * is ever found.
     */
    getFileIdFromRequest(request, lastPath) {
      const candidate = lastPath ?? (request.url ?? '').split('/').pop() ?? ''
      const id = candidate.split('?')[0] ?? ''
      return id.length > 0 ? decodeURIComponent(id) : undefined
    },

    async onIncomingRequest(request) {
      // Authorisation happens once, before any bytes are accepted.
      const secret = process.env.BETTER_AUTH_SECRET
      if (!secret) throw { status_code: 500, body: 'Uploads are not configured' }

      const url = new URL(request.url ?? '/', 'http://localhost')
      const libraryId = url.searchParams.get('library') ?? ''
      const expires = Number(url.searchParams.get('expires') ?? 0)
      const token = url.searchParams.get('token') ?? ''
      // Present on tickets from the public API, which track the upload in a record.
      const apiUploadId = url.searchParams.get('upload') ?? undefined

      const modelId = modelOf(request.url)

      if (
        !UUID.test(libraryId) ||
        (apiUploadId !== undefined && !UUID.test(apiUploadId)) ||
        (modelId !== undefined && !UUID.test(modelId))
      ) {
        throw { status_code: 403, body: 'Invalid upload link' }
      }
      if (!verifyUploadToken(libraryId, expires, token, secret, apiUploadId, modelId)) {
        throw { status_code: 403, body: 'Invalid or expired upload link' }
      }
      // A finished or failed record cannot be uploaded to again: one ticket, one file.
      if (apiUploadId && !(await openApiUpload(getDb(), apiUploadId, libraryId))) {
        throw { status_code: 410, body: 'This upload has already finished' }
      }
    },

    async onUploadCreate(request, upload) {
      try {
        await assertDemoQuota(upload.size ?? 0, stagingDir)
      } catch (error) {
        if (error instanceof DemoQuotaError)
          throw { status_code: error.status, body: error.message }
        throw error
      }
      const record = await apiUploadOf(request.url)
      if (record) {
        if (record.state !== 'pending') {
          throw { status_code: 409, body: 'This ticket has already started an upload' }
        }
        // The client said how big the file was when it asked for the ticket.
        if (upload.size !== undefined && upload.size !== record.size) {
          throw { status_code: 400, body: `Expected ${record.size} bytes, as the ticket says` }
        }
        await markApiUpload(getDb(), record.id, { state: 'uploading' })
      }
      return {}
    },

    async onUploadFinish(request, upload) {
      const modelId = modelOf(request.url)
      if (modelId) {
        await ingestIntoModel(upload.id, modelId, upload.metadata ?? {}, stagingDir)
        return {}
      }
      const record = await apiUploadOf(request.url)
      await ingest(
        upload.id,
        // An API upload goes where its record says, whatever the client's metadata claims.
        record
          ? { libraryId: record.libraryId, relativePath: record.relativePath }
          : (upload.metadata ?? {}),
        stagingDir,
        record?.id,
      )
      return {}
    },
  })
  return server
}

/**
 * How long a finished upload waits for a scan of its library to end. Well inside
 * the proxy's one-hour read timeout, which the browser is waiting behind.
 */
const MODEL_LOCK_WAIT_MS = 30 * 60 * 1000

/**
 * Moves a finished upload into a model that already exists.
 *
 * Under the library's scan lock, unlike an ordinary upload, because a loose
 * file has to become a folder first. Refusals are sent back to the browser:
 * the person is looking at the model and expects to see the file appear in it.
 */
async function ingestIntoModel(
  uploadId: string,
  modelId: string,
  metadata: Record<string, string | null>,
  stagingDir: string,
): Promise<void> {
  const staged = path.join(stagingDir, uploadId)
  const db = getDb()
  try {
    const relativePath = sanitizeUploadPath(metadata.relativePath ?? metadata.filename ?? '')
    if (!relativePath) throw new CombineError('PrintBench cannot store that kind of file.')

    // Read now rather than taken from the ticket: the model may have moved since.
    const [found] = await db
      .select({ library: schema.libraries })
      .from(schema.models)
      .innerJoin(schema.libraries, eq(schema.libraries.id, schema.models.libraryId))
      .where(eq(schema.models.id, modelId))
      .limit(1)
    if (!found) throw new CombineError('That model no longer exists.')
    const { library } = found
    const storage = createStorageAdapter(await resolveLibraryLocation(db, library))

    const stored = await withLibraryScanLocks(
      db,
      [library.id],
      async () => {
        const [current] = await db
          .select({ libraryId: schema.models.libraryId })
          .from(schema.models)
          .where(eq(schema.models.id, modelId))
        if (current && current.libraryId !== library.id) {
          throw new CombineError('That model has just moved to another library. Try again.')
        }
        return addFileToModel(db, storage, modelId, relativePath, async (destination) => {
          if (library.backend === 'local' && library.path) {
            await moveIntoLocalLibrary(staged, library.path, destination)
          } else {
            await storage.write(destination, createReadStream(staged))
          }
        })
      },
      AbortSignal.timeout(MODEL_LOCK_WAIT_MS),
    )
    console.log(`[upload] added ${stored.path} to a model in "${library.name}"`)
    await getQueue().send(
      JOB.libraryScan,
      { libraryId: library.id, mode: 'fast', force: false },
      { singletonKey: `scan:${library.id}` },
    )
  } catch (error) {
    // 4xx on purpose: tus would retry a 5xx, find the upload complete and report success.
    if (error instanceof CombineError) throw { status_code: 422, body: error.message }
    console.error(`[upload] could not add ${uploadId} to model ${modelId}: ${String(error)}`)
    throw {
      status_code: 422,
      body:
        error instanceof Error && error.name === 'TimeoutError'
          ? 'The library stayed busy with a scan. Try again once it has finished.'
          : 'The file could not be stored. The server log has the reason.',
    }
  } finally {
    await rm(staged, { force: true })
    await rm(`${staged}.json`, { force: true })
  }
}

/**
 * Moves a finished upload into its library and queues it for indexing.
 *
 * Only reached once tus has the complete file, so a scan never sees a partial
 * mesh.
 */
async function ingest(
  uploadId: string,
  metadata: Record<string, string | null>,
  stagingDir: string,
  apiUploadId?: string,
): Promise<void> {
  // Each way an ingest can end is reported on the API's record, when there is one.
  const fail = async (error: string) => {
    if (apiUploadId) await markApiUpload(getDb(), apiUploadId, { state: 'failed', error })
  }
  const stored = async (storedPath: string) => {
    if (apiUploadId) await markApiUpload(getDb(), apiUploadId, { state: 'processing', storedPath })
  }

  const libraryId = metadata.libraryId ?? ''
  const relativePath = sanitizeUploadPath(metadata.relativePath ?? metadata.filename ?? '')

  if (!relativePath) {
    console.warn(`[upload] rejecting ${uploadId}: unusable path`)
    await fail('That file name or path cannot be stored.')
    await rm(path.join(stagingDir, uploadId), { force: true })
    return
  }

  const db = getDb()
  const rows = await db
    .select()
    .from(schema.libraries)
    .where(eq(schema.libraries.id, libraryId))
    .limit(1)

  const library = rows[0]
  if (!library) {
    console.warn(`[upload] library ${libraryId} cannot receive uploads`)
    await fail('That library no longer exists.')
    return
  }
  if (library.removalMode) {
    // Its files are being deleted or moved away; anything written now would
    // be deleted with them, or stranded once the library is gone.
    console.warn(`[upload] refusing to write into ${library.name}, which is being removed`)
    await fail('That library is being removed.')
    await rm(path.join(stagingDir, uploadId), { force: true })
    return
  }
  if (library.kind !== 'managed' && !library.allowWrites) {
    // The promise that in-place libraries are read-only holds for uploads too.
    console.warn(`[upload] refusing to write into read-only library ${library.name}`)
    await fail('That library is read-only.')
    await rm(path.join(stagingDir, uploadId), { force: true })
    return
  }

  const storage = createStorageAdapter(await resolveLibraryLocation(getDb(), library))
  const staged = path.join(stagingDir, uploadId)

  /*
   * A zip is unpacked, never stored whole — nobody can browse into an opaque
   * archive sitting in their library, and this is the only way to bulk-upload
   * a Thingiverse-style download or an existing collection without unzipping
   * it locally first. The extractor owns its own zip-slip guard; this call
   * site only decides WHERE the result goes.
   */
  if (extensionOf(relativePath) === 'zip') {
    const destRelativePath = joinPath(dirname(relativePath), stemOf(relativePath))
    try {
      const result = await extractZipIntoLibrary(staged, storage, destRelativePath)
      console.log(
        `[upload] extracted ${result.filesExtracted} file(s) from ${relativePath} into "${library.name}"`,
      )
    } catch (error) {
      const reason = error instanceof ZipIngestError ? error.message : String(error)
      console.warn(`[upload] could not extract ${relativePath}: ${reason}`)
      // Only the extractor's own refusals are worded for the client; anything else stays in the log.
      await fail(
        error instanceof ZipIngestError
          ? `Could not unpack the ZIP: ${reason}`
          : 'Could not unpack the ZIP. The server log has the reason.',
      )
      return
    } finally {
      await rm(staged, { force: true })
      await rm(`${staged}.json`, { force: true })
    }

    await stored(destRelativePath)
    await getQueue().send(
      JOB.libraryScan,
      { libraryId: library.id, mode: 'fast', force: false },
      { singletonKey: `scan:${library.id}` },
    )
    return
  }

  const size = (await stat(staged).catch(() => null))?.size ?? 0

  try {
    if (library.backend === 'local' && library.path) {
      await moveIntoLocalLibrary(staged, library.path, relativePath)
    } else {
      /*
       * Streamed through the adapter, which does a multipart upload for S3 —
       * so a multi-gigabyte mesh never has to be held in memory, and a failure
       * aborts the upload rather than leaving orphaned parts in the bucket.
       */
      await storage.write(relativePath, createReadStream(staged))
      await rm(staged, { force: true })
    }
  } catch (error) {
    console.error(`[upload] could not store ${relativePath}: ${String(error)}`)
    await fail('The file could not be stored. The server log has the reason.')
    await rm(staged, { force: true })
    await rm(`${staged}.json`, { force: true })
    return
  }

  // tus keeps a .json alongside the payload.
  await rm(`${staged}.json`, { force: true })

  console.log(`[upload] stored ${relativePath} (${size} bytes) in "${library.name}"`)
  await stored(relativePath)

  /*
   * A scan rather than a direct insert. The scan already knows how to group
   * folders into models, pick a preview and queue thumbnails — duplicating any
   * of that here would be a second implementation to keep in step.
   */
  await getQueue().send(
    JOB.libraryScan,
    { libraryId: library.id, mode: 'fast', force: false },
    { singletonKey: `scan:${library.id}` },
  )
}

/**
 * Moves a staged upload into a local library.
 *
 * Kept as a rename rather than routed through the storage adapter, which
 * would work but would copy every byte. Staging and the library are normally
 * the same filesystem, where a rename is instant however large the file —
 * turning that into a full copy of a 6 GB mesh would be a real regression for
 * the case that matters most.
 */
async function moveIntoLocalLibrary(
  staged: string,
  libraryPath: string,
  relativePath: string,
): Promise<void> {
  const resolved = path.resolve(path.join(libraryPath, relativePath))
  const root = path.resolve(libraryPath)
  // Belt and braces alongside sanitizeUploadPath: this is the last point
  // before a write, and the cost of being wrong is writing outside the
  // library. (The adapter applies the same check on the S3 path.)
  if (resolved !== root && !resolved.startsWith(root + path.sep)) {
    throw new Error(`path escapes the library: ${relativePath}`)
  }

  await mkdir(path.dirname(resolved), { recursive: true })

  try {
    await rename(staged, resolved)
  } catch (error) {
    // rename fails across filesystems; fall back to a copy.
    if ((error as NodeJS.ErrnoException).code === 'EXDEV') {
      const { copyFile } = await import('node:fs/promises')
      await copyFile(staged, resolved)
      await rm(staged, { force: true })
    } else {
      throw error
    }
  }
}

export function handleUploadRequest(
  request: IncomingMessage,
  response: ServerResponse,
  stagingDir: string,
): void {
  getServer(stagingDir).handle(request, response)
}
