import { listUsers, namePage } from '@pb/api'
import { listUsers as allUsers } from '@pb/auth/users'
import { userView } from '@/lib/api/admin'
import { apiRoute } from '@/lib/api/handler'

// An instance has a household or a club of accounts, not thousands.
export const GET = apiRoute(listUsers, async ({ db, query }) =>
  namePage((await allUsers(db)).map(userView), query),
)
