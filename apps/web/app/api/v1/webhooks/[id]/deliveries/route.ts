import { decodeCursor, keysetPage, listWebhookDeliveries } from '@pb/api'
import { listDeliveries } from '@pb/core'
import { z } from 'zod'
import { apiRoute } from '@/lib/api/handler'
import { deliveryView, findWebhook } from '@/lib/api/webhooks'

const deliveryKey = z.tuple([z.iso.datetime(), z.uuid()])

export const GET = apiRoute(listWebhookDeliveries, async ({ db, params, query }) => {
  await findWebhook(db, params.id)
  const after = query.cursor ? decodeCursor(query.cursor, deliveryKey) : null
  const rows = await listDeliveries(db, params.id, {
    limit: query.limit + 1,
    before: after ? { at: new Date(after[0]), id: after[1] } : undefined,
  })
  return keysetPage(rows.map(deliveryView), query.limit, (delivery) => [
    delivery.createdAt,
    delivery.id,
  ])
})
