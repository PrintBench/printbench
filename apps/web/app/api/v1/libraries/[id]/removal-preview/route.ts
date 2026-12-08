import { ApiError, getLibraryRemovalPreview } from '@pb/api'
import { libraryRemovalOptions, previewLibraryDeletion } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { libraryResponse } from '@/lib/api/libraries'

export const GET = apiRoute(
  getLibraryRemovalPreview,
  async ({ db, params, query, user, token }) => {
    await libraryResponse(db, user!, token!, params.id)
    const options = await libraryRemovalOptions(db, params.id)

    // Counting walks the whole library, so it is only done when asked for.
    let deletion = null
    if (query.countFiles && options.canDeleteFiles) {
      const preview = await previewLibraryDeletion(db, params.id)
      if (!preview.ok) throw new ApiError('unavailable', preview.error)
      deletion = preview.data
    }
    return { ...options, deletion }
  },
)
