import { listMyTokens } from '@pb/api'
import { listApiTokens } from '@pb/auth/api-tokens'
import { isScope } from '@pb/api'
import { apiRoute } from '@/lib/api/handler'
import { tokenView } from '@/lib/api/serialise'

// A person holds a handful of tokens, so this is always one page.
export const GET = apiRoute(listMyTokens, async ({ db, user }) => {
  const tokens = await listApiTokens(db, user!.id)
  return {
    data: tokens.map((token) => tokenView({ ...token, scopes: token.scopes.filter(isScope) })),
    nextCursor: null,
  }
})
