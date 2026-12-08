import { CONTRACTS, buildOpenApiDocument, getOpenApiDocument } from '@pb/api'
import { apiRoute } from '@/lib/api/handler'

export const GET = apiRoute(
  getOpenApiDocument,
  async () =>
    buildOpenApiDocument(CONTRACTS, { version: process.env.PB_VERSION ?? 'unknown' }) as {
      openapi: string
    },
)
