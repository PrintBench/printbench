import { getMe, getOpenApiDocument, getSystemInfo, listMyTokens, revokeMyToken } from './identity'
import type { RouteContract } from '../contract'

export * from './identity'

/**
 * Every route the API serves. A route file under apps/web/app/api/v1 must use
 * exactly one of these, and every one of these must have a route file; a test
 * holds both directions.
 */
export const CONTRACTS: readonly RouteContract[] = [
  getMe,
  listMyTokens,
  revokeMyToken,
  getSystemInfo,
  getOpenApiDocument,
]
