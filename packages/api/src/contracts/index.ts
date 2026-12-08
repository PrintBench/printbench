import type { RouteContract } from '../contract'
import { getCollection, getCreator, listCollections, listCreators, listTags } from './browse'
import {
  getFilament,
  getSpoolHistory,
  listFilamentSpools,
  listFilaments,
  searchFilamentCatalog,
} from './filaments'
import { getMe, getOpenApiDocument, getSystemInfo, listMyTokens, revokeMyToken } from './identity'
import { getLibrary, listLibraries } from './libraries'
import {
  getFileContent,
  getFileThumbnail,
  getModel,
  getModelArchive,
  listModelFiles,
  listModels,
  listMyLikes,
  quickSearch,
  searchModels,
} from './models'
import { getPrinter, listPrinters } from './printers'
import { getPrint, getPrintStats, listPrints } from './prints'
import { getQueueItem, getQueueStats, listQueue } from './queue'

export * from './browse'
export * from './common'
export * from './filaments'
export * from './identity'
export * from './libraries'
export * from './models'
export * from './printers'
export * from './prints'
export * from './queue'

/**
 * Every route the API serves. A route file under apps/web/app/api/v1 must use
 * exactly one of these, and every one of these must have a route file; a test
 * holds both directions.
 */
export const CONTRACTS: readonly RouteContract[] = [
  getMe,
  listMyTokens,
  revokeMyToken,
  listMyLikes,
  getSystemInfo,
  getOpenApiDocument,
  listLibraries,
  getLibrary,
  listModels,
  getModel,
  listModelFiles,
  getModelArchive,
  getFileContent,
  getFileThumbnail,
  searchModels,
  quickSearch,
  listCreators,
  getCreator,
  listCollections,
  getCollection,
  listTags,
  listQueue,
  getQueueStats,
  getQueueItem,
  listPrints,
  getPrintStats,
  getPrint,
  listFilaments,
  getFilament,
  listFilamentSpools,
  getSpoolHistory,
  searchFilamentCatalog,
  listPrinters,
  getPrinter,
]
