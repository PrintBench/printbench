import type { ApiTokenSummary } from '@pb/auth/api-tokens'
import { iso } from './handler'

/** A token as the API shows it: no hash, no IP, timestamps as strings. */
export function tokenView(token: ApiTokenSummary) {
  return {
    id: token.id,
    name: token.name,
    displayPrefix: token.displayPrefix,
    scopes: token.scopes,
    createdAt: iso(token.createdAt)!,
    expiresAt: iso(token.expiresAt),
    lastUsedAt: iso(token.lastUsedAt),
  }
}
