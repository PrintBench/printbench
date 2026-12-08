import { ignoreProblems } from '@pb/api'
import { ignoreKind, ignoreProblems as ignore } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { recordProblemChange } from '@/lib/api/problems'

export const POST = apiRoute(ignoreProblems, async ({ db, body, audit }) => {
  const changed = 'kind' in body ? await ignoreKind(db, body.kind) : await ignore(db, body.ids)
  await recordProblemChange(audit, 'ignored', changed, 'kind' in body ? { kind: body.kind } : {})
  return { changed }
})
