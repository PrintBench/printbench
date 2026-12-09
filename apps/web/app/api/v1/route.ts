import { getApiIndex } from '@pb/api'
import { apiRoute } from '@/lib/api/handler'

// Opening /api/v1 used to answer the app's HTML 404, which read as "the API is not installed".
export const GET = apiRoute(getApiIndex, async () => ({
  product: 'PrintBench' as const,
  apiVersion: '1' as const,
  version: process.env.PB_VERSION ?? 'unknown',
  links: {
    openapi: '/api/v1/openapi.json',
    me: '/api/v1/me',
    docs: 'https://docs.printbench.app/api/',
  },
}))
