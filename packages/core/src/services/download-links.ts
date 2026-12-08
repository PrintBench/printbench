/**
 * Short-lived signed links to a file's bytes or a model's ZIP.
 *
 * Whoever mints one has already authorised the caller. The link is what lets
 * a client without our session cookie (the worker's ZIP endpoint, an API
 * client following a redirect) fetch the bytes, while the bytes themselves
 * still go through nginx, S3 or the worker and never through the web tier.
 * Each link names one file or model and dies in minutes, so a leaked one is
 * not a standing grant.
 */

import { createHmac } from 'node:crypto'
import { signToken } from '../security/signed-token'

/** Long enough to start a large download, short enough that a leaked URL dies. */
export const DOWNLOAD_LINK_TTL_MS = 10 * 60 * 1000

/** A relative link to one file's bytes, served by the web tier's raw route (which hands off to nginx or S3). */
export function fileContentLink(secret: string, fileId: string): string {
  const { token, expires } = signToken(secret, 'file', fileId, DOWNLOAD_LINK_TTL_MS)
  return `/api/files/${fileId}/raw?expires=${expires}&token=${token}`
}

/**
 * A relative link to the worker's whole-model ZIP. nginx (and the dev proxy)
 * route /api/download/ to the worker, so the client never needs its port.
 * The signature is the worker's own format: see apps/worker/src/http/zip.ts.
 */
export function modelArchiveLink(secret: string, modelId: string, now = Date.now()): string {
  const expires = now + DOWNLOAD_LINK_TTL_MS
  const token = createHmac('sha256', secret).update(`${modelId}:${expires}`).digest('hex')
  return `/api/download/model?model=${modelId}&expires=${expires}&token=${token}`
}
