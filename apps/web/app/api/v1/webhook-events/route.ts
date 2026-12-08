import { listWebhookEvents, webhookEventCatalogue } from '@pb/api'
import { apiRoute } from '@/lib/api/handler'

export const GET = apiRoute(listWebhookEvents, async () => ({ data: webhookEventCatalogue() }))
