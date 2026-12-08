import { unignoreProblems } from '@pb/api'
import { unignoreProblems as unignore } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { recordProblemChange } from '@/lib/api/problems'

export const POST = apiRoute(unignoreProblems, async ({ db, body, audit }) => {
  const changed = await unignore(db, body.ids)
  await recordProblemChange(audit, 'unignored', changed)
  return { changed }
})
