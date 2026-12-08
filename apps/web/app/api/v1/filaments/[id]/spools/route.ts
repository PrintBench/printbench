import { eq } from 'drizzle-orm'
import { ApiError, createSpool, listFilamentSpools } from '@pb/api'
import { createSpool as addSpool, listSpools } from '@pb/core'
import {
  findFilament,
  spoolInput,
  spoolResponse,
  spoolTarget,
  findSpool,
} from '@/lib/api/filaments'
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

export const POST = apiRoute(
  createSpool,
  async ({ db, params, body, user, audit, setLocation }) => {
    await findFilament(db, params.id)
    const id = await addSpool(
      db,
      { ...spoolInput(null, body), filamentId: params.id, remainingG: body.remaining },
      user!.id,
    )
    await audit('spool.created', spoolTarget(await findSpool(db, id)))
    setLocation(`/spools/${id}/history`)
    return spoolResponse(db, id)
  },
)
