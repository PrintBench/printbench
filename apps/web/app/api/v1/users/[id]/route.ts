import { ApiError, getUser } from '@pb/api'
import { getUserSummary } from '@pb/auth/users'
import { userView } from '@/lib/api/admin'
import { apiRoute } from '@/lib/api/handler'

export const GET = apiRoute(getUser, async ({ db, params }) => {
  const user = await getUserSummary(db, params.id)
  if (!user) throw new ApiError('not_found')
  return userView(user)
})
