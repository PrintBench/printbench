import { ApiError, browseFolders } from '@pb/api'
import { RootError, browseDirectories } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'

export const GET = apiRoute(browseFolders, async ({ query }) => {
  try {
    // Reads one directory listing; the roots the server was started with bound where it may look.
    return await browseDirectories(query.path)
  } catch (error) {
    if (error instanceof RootError) throw new ApiError('validation_failed', error.message)
    throw error
  }
})
