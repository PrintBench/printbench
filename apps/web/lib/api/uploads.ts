import type { ApiUploadStatus } from '@pb/core'
import { iso } from './handler'

export function uploadView(upload: ApiUploadStatus) {
  return {
    id: upload.id,
    libraryId: upload.libraryId,
    path: upload.path,
    size: upload.size,
    state: upload.state,
    error: upload.error,
    modelPublicId: upload.modelPublicId,
    expiresAt: iso(upload.expiresAt)!,
    createdAt: iso(upload.createdAt)!,
  }
}

/**
 * The address clients reach this server at, for links they must follow
 * themselves. APP_URL when it is configured; otherwise what the proxy says
 * the request came in on, which is what makes a LAN address nobody set work.
 */
export function publicOrigin(request: Request): string {
  const configured = process.env.APP_URL?.trim()
  if (configured) return configured.replace(/\/+$/, '')
  const host = request.headers.get('x-forwarded-host') ?? request.headers.get('host')
  if (!host) return new URL(request.url).origin
  const proto =
    request.headers.get('x-forwarded-proto') ?? new URL(request.url).protocol.replace(':', '')
  return `${proto}://${host}`
}
