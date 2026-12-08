import { can, DEMO_UNAVAILABLE, isDemoMode, MakerWorldImportError, PolicyError } from '@pb/core'
import { getDb, type Database } from '@pb/db'
import { readClipperTokenUser } from '@pb/auth/clipper-tokens'

/**
 * The clipper routes are kept for extensions released before the public API:
 * those call `/api/v1/clipper/*` and expect these response shapes. Current
 * extensions use `/libraries?acceptsUploads=true` and `/imports` instead.
 *
 * The extension is installed by hand from a release asset, so people update it
 * late. The window is therefore a date (RFC 8594 `Sunset`), not a number of
 * releases, which at the current pace would be about a week.
 */
export const CLIPPER_DEPRECATION = {
  /** RFC 9745: when these routes were deprecated, as `@` and Unix seconds. */
  deprecation: '@' + Date.UTC(2026, 11, 8) / 1000,
  sunset: new Date(Date.UTC(2027, 5, 30)).toUTCString(),
  link: '<https://docs.printbench.app/api/clipper>; rel="deprecation"; type="text/html"',
}

export function clipperJson(body: object, status = 200): Response {
  const headers = new Headers({
    'Cache-Control': 'private, no-store',
    Deprecation: CLIPPER_DEPRECATION.deprecation,
    Sunset: CLIPPER_DEPRECATION.sunset,
    Link: CLIPPER_DEPRECATION.link,
  })
  if (status === 401) headers.set('WWW-Authenticate', 'Bearer realm="PrintBench clipper"')
  return Response.json(body, { status, headers })
}

type ClipperUser = NonNullable<Awaited<ReturnType<typeof readClipperTokenUser>>>

export async function withClipperUser(
  request: Request,
  execute: (db: Database, user: ClipperUser) => Promise<Response>,
): Promise<Response> {
  // Tokens cannot be issued on the demo; refuse here too in case one predates the switch.
  if (isDemoMode()) return clipperJson({ error: DEMO_UNAVAILABLE }, 403)
  try {
    const db = getDb()
    const user = await readClipperTokenUser(db, request.headers.get('Authorization'))
    if (!user) return clipperJson({ error: 'Enter a valid PrintBench connection token.' }, 401)
    if (!can(user, 'file:upload')) return clipperJson({ error: 'Upload access is required.' }, 403)
    return await execute(db, user)
  } catch (error) {
    if (error instanceof PolicyError)
      return clipperJson({ error: 'Upload access is required.' }, 403)
    if (error instanceof MakerWorldImportError) return clipperJson({ error: error.message }, 400)
    return clipperJson({ error: 'PrintBench could not complete this request. Try again.' }, 503)
  }
}
