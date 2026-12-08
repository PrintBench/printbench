import { eq } from 'drizzle-orm'
import { ApiError, getFileContent } from '@pb/api'
import { fileContentLink } from '@pb/core'
import { schema } from '@pb/db'
import { apiRoute } from '@/lib/api/handler'
import { downloadSecret, redirectTo } from '@/lib/api/downloads'

/** nginx or S3 sends the bytes; the web tier only signs the way there. */
export const GET = apiRoute(getFileContent, async ({ db, params }) => {
  const [file] = await db
    .select({ missingAt: schema.modelFiles.missingAt })
    .from(schema.modelFiles)
    .where(eq(schema.modelFiles.id, params.id))
    .limit(1)
  if (!file || file.missingAt) throw new ApiError('not_found')
  return redirectTo(fileContentLink(downloadSecret(), params.id))
})
