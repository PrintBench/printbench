import { eq } from 'drizzle-orm'
import { ApiError, getScan } from '@pb/api'
import { schema } from '@pb/db'
import { apiRoute } from '@/lib/api/handler'
import { scanRunView } from '@/lib/api/serialise'

export const GET = apiRoute(getScan, async ({ db, params }) => {
  const [run] = await db
    .select()
    .from(schema.scanRuns)
    .where(eq(schema.scanRuns.id, params.id))
    .limit(1)
  if (!run) throw new ApiError('not_found')
  return scanRunView(run)
})
