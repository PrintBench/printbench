import { ApiError } from '@pb/api'

/** The secret download links are signed with; without it there is no safe way to hand out bytes. */
export function downloadSecret(): string {
  const secret = process.env.BETTER_AUTH_SECRET
  if (!secret) throw new ApiError('unavailable', 'Downloads are not configured on this server.')
  return secret
}

/**
 * A redirect to a signed link. The Location is relative to this server, which
 * every HTTP client resolves against the URL it asked for.
 */
export function redirectTo(location: string): Response {
  return new Response(null, { status: 302, headers: { Location: location } })
}
