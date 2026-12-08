import { ApiError, pingWebhook } from '@pb/api'
import { pingWebhook as ping } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'

export const POST = apiRoute(pingWebhook, async ({ db, params, setLocation }) => {
  const sent = await ping(db, params.id)
  if (!sent) throw new ApiError('not_found')
  setLocation(`/api/v1/webhooks/${params.id}/deliveries`)
  return sent
})
