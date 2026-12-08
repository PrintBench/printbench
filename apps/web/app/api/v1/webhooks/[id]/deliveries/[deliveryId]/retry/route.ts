import { ApiError, retryWebhookDelivery } from '@pb/api'
import { retryDelivery } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'

export const POST = apiRoute(retryWebhookDelivery, async ({ db, params, setLocation }) => {
  if (!(await retryDelivery(db, params.id, params.deliveryId))) throw new ApiError('not_found')
  setLocation(`/api/v1/webhooks/${params.id}/deliveries`)
  return { deliveryId: params.deliveryId }
})
