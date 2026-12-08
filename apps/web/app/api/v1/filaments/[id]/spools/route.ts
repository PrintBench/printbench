import { eq } from 'drizzle-orm'
import { ApiError, listFilamentSpools } from '@pb/api'
import { listSpools } from '@pb/core'
import { schema } from '@pb/db'
import { apiRoute } from '@/lib/api/handler'
import { spoolView } from '@/lib/api/serialise'

export const GET = apiRoute(listFilamentSpools, async ({ db, params, query }) => {
  const [filament] = await db
    .select({ id: schema.filaments.id })
    .from(schema.filaments)
    .where(eq(schema.filaments.id, params.id))
    .limit(1)
  if (!filament) throw new ApiError('not_found')
  const spools = (await listSpools(db)).filter((spool) => spool.filamentId === params.id)
  return {
    data: spools.filter((spool) => query.archived || !spool.archived).map(spoolView),
  }
})
