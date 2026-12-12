/**
 * Storage abstraction.
 *
 * Libraries live on local disk, on a NAS mount (which is just a local path), or
 * in S3. Everything above this interface is unaware of which.
 *
 * This is the ONLY place allowed to touch `fs` or an S3 client. Two guarantees
 * are enforced here and nowhere else:
 *
 *   1. Path containment — a resolved path must stay inside its library root.
 *   2. Read-only in-place libraries — the promise that we never move, rename or
 *      delete the user's own files.
 */

import type { Readable } from 'node:stream'

export interface StorageEntry {
  /** POSIX, Unicode-preserving, relative to the library root. */
  path: string
  isDirectory: boolean
  size: number
  mtimeMs: number
  /** S3 ETag, where available. Used for change detection when mtime is not. */
  etag?: string
}

export interface ByteRange {
  start: number
  /** Inclusive, as in HTTP Range. */
  end: number
}

/** How a download should be served, decided by the adapter. */
export type Delivery =
  | { kind: 'redirect'; url: string }
  /** Absolute path for nginx X-Accel-Redirect, plus the library-relative path. */
  | { kind: 'sendfile'; absolutePath: string; relativePath: string }
  | { kind: 'stream' }

export interface LibraryLocation {
  id: string
  kind: 'in_place' | 'managed'
  backend: 'local' | 's3'
  allowWrites: boolean
  /** Local backend. */
  path?: string | null
  /** S3 backend. */
  s3Bucket?: string | null
  s3Prefix?: string | null
  s3Endpoint?: string | null
  s3Region?: string | null
  s3AccessKeyId?: string | null
  s3SecretAccessKey?: string | null
  s3ForcePathStyle?: boolean | null
}

export interface StorageListOptions {
  /** Skip metadata lookup for names the caller does not need. */
  ignoreName?: (name: string) => boolean
}

export interface StorageAdapter {
  readonly library: LibraryLocation

  /** Direct children of a directory. Not recursive. */
  list(relativeDir: string, options?: StorageListOptions): Promise<StorageEntry[]>

  stat(relativePath: string): Promise<StorageEntry | null>

  createReadStream(relativePath: string, range?: ByteRange): Promise<Readable>

  /** Rejects unless the library is writable. */
  write(relativePath: string, data: Readable | Buffer | string): Promise<void>

  /** Rejects unless the library is writable. */
  remove(relativePath: string): Promise<void>

  /**
   * Moves one file to another path in the SAME library.
   *
   * File-level rather than folder-level on purpose. A local rename would move
   * a whole directory in one call, but S3 has no directories to move — the
   * "folder" is a shared key prefix — so a folder-level API would mean two
   * genuinely different operations wearing one name. Callers that move a model
   * already iterate its `model_files` rows, exactly as `deleteModelFiles`
   * does, and get identical behaviour from both backends by doing so.
   *
   * Refuses to overwrite: a move onto an occupied path destroys whatever was
   * there, and silently is not how that should happen.
   *
   * Rejects unless the library is writable.
   */
  move(from: string, to: string): Promise<void>

  /**
   * Fast-path a move from another library into this one.
   *
   * Both libraries can turn out to share a filesystem or a bucket, in which
   * case the bytes never need to travel: a rename across two local roots on
   * one volume is instant however large the file, and an S3 copy between two
   * buckets on the same endpoint happens server-side. Neither is something
   * `moveFile` can spot from outside, because doing so would mean reaching
   * into an `fs` path or an S3 client from above this layer.
   *
   * Returns false when no fast path applies, leaving the caller to stream the
   * bytes through this process. Implementing it is optional for that reason —
   * an adapter without one is slower, never wrong.
   */
  adoptFrom?(source: StorageAdapter, from: string, to: string): Promise<boolean>

  downloadUrl(relativePath: string, filename?: string): Promise<Delivery>

  /** Root exists and is readable. Checked before every scan. */
  healthCheck(): Promise<{ ok: boolean; reason?: string; entryCount?: number }>
}

/** Thrown when a path escapes its library root. */
export class PathEscapeError extends Error {
  constructor(path: string) {
    super(`Path escapes the library root: ${path}`)
    this.name = 'PathEscapeError'
  }
}

/** Thrown when something tries to write to a read-only library. */
export class ReadOnlyLibraryError extends Error {
  constructor(libraryId: string) {
    super(
      `Library ${libraryId} is read-only. In-place libraries are never modified; ` +
        `enable writes explicitly if that is really intended.`,
    )
    this.name = 'ReadOnlyLibraryError'
  }
}

/**
 * Thrown when a move would land on a path that is already occupied.
 *
 * Overwriting is never the right default here: the destination is somebody
 * else's model, and a move that quietly replaced it would be indistinguishable
 * from data loss.
 */
export class DestinationExistsError extends Error {
  constructor(path: string) {
    super(`Something is already at ${path}`)
    this.name = 'DestinationExistsError'
  }
}

export class StorageUnavailableError extends Error {
  constructor(reason: string) {
    super(`Library storage unavailable: ${reason}`)
    this.name = 'StorageUnavailableError'
  }
}
