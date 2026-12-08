import { ApiError, revokeMyToken } from '@pb/api'
import { revokeApiToken } from '@pb/auth/api-tokens'
import { apiRoute } from '@/lib/api/handler'

export const DELETE = apiRoute(revokeMyToken, async ({ db, user, params, audit }) => {
  const revoked = await revokeApiToken(db, user!.id, params.id)
  if (!revoked) throw new ApiError('not_found', 'You hold no token with that id.')
  await audit('token.revoked', { type: 'token', id: params.id, label: revoked.name })
})
