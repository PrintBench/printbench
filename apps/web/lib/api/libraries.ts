import { can } from '@pb/core/policy'
import type { ApiContext } from './handler'
import type { RouteContract } from '@pb/api'

type Caller = NonNullable<ApiContext<RouteContract>['user']>
type Token = NonNullable<ApiContext<RouteContract>['token']>

/**
 * Where a library lives and how it is scanned is configuration, not content.
 * It is shown to an admin, and only through a token that may also change
 * libraries: a read-only token handed to a dashboard should not reveal
 * filesystem paths or bucket names, whoever made it.
 */
export function canSeeLibraryConfig(user: Caller, token: Token): boolean {
  return (
    token.scopes.includes('library:write') &&
    can({ id: user.id, role: user.role, banned: user.banned }, 'library:manage')
  )
}
