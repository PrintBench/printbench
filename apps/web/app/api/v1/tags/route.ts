import { listTags, namePage } from '@pb/api'
import { listTags as readTags } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'

export const GET = apiRoute(listTags, async ({ db, query }) =>
  namePage(
    (await readTags(db)).map(({ id, name, slug, color, modelCount }) => ({
      id,
      name,
      slug,
      color,
      modelCount,
    })),
    query,
  ),
)
