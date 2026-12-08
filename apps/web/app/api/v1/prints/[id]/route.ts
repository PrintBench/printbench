import { ApiError, getPrint } from '@pb/api'
import { listPrints } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { printView } from '@/lib/api/serialise'

export const GET = apiRoute(getPrint, async ({ db, params }) => {
  const [print] = await listPrints(db, { id: params.id, limit: 1 })
  if (!print) throw new ApiError('not_found')
  return printView(print)
})
