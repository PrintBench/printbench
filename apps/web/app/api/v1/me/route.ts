import { getMe } from '@pb/api'
import { apiRoute } from '@/lib/api/handler'
import { tokenView } from '@/lib/api/serialise'

export const GET = apiRoute(getMe, async ({ user, token }) => ({
  user: { id: user!.id, name: user!.name, role: (user!.role ?? 'viewer') as 'viewer' },
  token: tokenView(token!),
}))
