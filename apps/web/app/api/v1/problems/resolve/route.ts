import { resolveProblems } from '@pb/api'
import { resolveProblems as resolve } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { recordProblemChange } from '@/lib/api/problems'

export const POST = apiRoute(resolveProblems, async ({ db, body, audit }) => {
  const changed = await resolve(db, body.ids)
  await recordProblemChange(audit, 'resolved', changed)
  return { changed }
})
