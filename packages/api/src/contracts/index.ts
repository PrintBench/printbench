import type { RouteContract } from '../contract'
import {
  getDebugReport,
  getProblemSummary,
  getSettings,
  getUser,
  ignoreProblems,
  listAuditEvents,
  listLogs,
  listProblems,
  listUsers,
  resetSetting,
  resolveProblems,
  unignoreProblems,
  updateSettings,
} from './admin'
import { getCollection, getCreator, listCollections, listCreators, listTags } from './browse'
import {
  archiveFilament,
  archiveSpool,
  createFilament,
  createSpool,
  getFilament,
  measureSpool,
  updateFilament,
  updateSpool,
  getSpoolHistory,
  listFilamentSpools,
  listFilaments,
  searchFilamentCatalog,
} from './filaments'
import {
  getApiIndex,
  getMe,
  getOpenApiDocument,
  getSystemInfo,
  listMyTokens,
  revokeMyToken,
} from './identity'
import {
  browseFolders,
  createLibrary,
  deleteLibrary,
  getLibrary,
  getLibraryRemovalPreview,
  getScan,
  listLibraries,
  listLibraryScans,
  startLibraryScan,
  updateLibrary,
} from './libraries'
import {
  addModelToCollection,
  deleteModel,
  getFileContent,
  getFileThumbnail,
  getModel,
  getModelArchive,
  listModelFiles,
  listModels,
  likeModel,
  listMyLikes,
  quickSearch,
  searchModels,
  moveModel,
  removeModelFromCollection,
  unlikeModel,
  updateModel,
} from './models'
import { createImport, createUpload, getImport, getUpload } from './uploads'
import {
  createWebhook,
  deleteWebhook,
  getWebhook,
  listWebhookDeliveries,
  listWebhookEvents,
  listWebhooks,
  pingWebhook,
  retryWebhookDelivery,
  updateWebhook,
} from './webhooks'
import { listMaintenance, recordMaintenance, undoMaintenance } from './maintenance'
import { getPrinter, getPrinterStatus, listPrinters, sendToPrinter } from './printers'
import {
  createPrint,
  deletePrint,
  getPrint,
  getPrintStats,
  listPrints,
  updatePrint,
} from './prints'
import {
  createQueueItem,
  deleteQueueItem,
  getQueueItem,
  getQueueStats,
  listQueue,
  listQueuePrinters,
  listQueueRequesters,
  updateQueueItem,
} from './queue'

export * from './admin'
export * from './browse'
export * from './common'
export * from './filaments'
export * from './identity'
export * from './libraries'
export * from './maintenance'
export * from './models'
export * from './printers'
export * from './prints'
export * from './queue'
export * from './uploads'
export * from './webhooks'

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
  likeModel,
  unlikeModel,
  getSystemInfo,
  getOpenApiDocument,
  getApiIndex,
  listLibraries,
  getLibrary,
  createLibrary,
  updateLibrary,
  getLibraryRemovalPreview,
  deleteLibrary,
  startLibraryScan,
  listLibraryScans,
  getScan,
  browseFolders,
  listModels,
  getModel,
  updateModel,
  deleteModel,
  addModelToCollection,
  moveModel,
  removeModelFromCollection,
  listModelFiles,
  getModelArchive,
  createUpload,
  getUpload,
  createImport,
  getImport,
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
  listQueueRequesters,
  listQueuePrinters,
  getQueueItem,
  createQueueItem,
  updateQueueItem,
  deleteQueueItem,
  listPrints,
  getPrintStats,
  getPrint,
  createPrint,
  updatePrint,
  deletePrint,
  listFilaments,
  getFilament,
  listFilamentSpools,
  getSpoolHistory,
  searchFilamentCatalog,
  createFilament,
  updateFilament,
  archiveFilament,
  createSpool,
  updateSpool,
  archiveSpool,
  measureSpool,
  listPrinters,
  getPrinter,
  getPrinterStatus,
  sendToPrinter,
  listMaintenance,
  recordMaintenance,
  undoMaintenance,
  listUsers,
  getUser,
  getSettings,
  updateSettings,
  resetSetting,
  listProblems,
  getProblemSummary,
  ignoreProblems,
  unignoreProblems,
  resolveProblems,
  listAuditEvents,
  listLogs,
  getDebugReport,
  listWebhooks,
  createWebhook,
  getWebhook,
  updateWebhook,
  deleteWebhook,
  pingWebhook,
  listWebhookDeliveries,
  retryWebhookDelivery,
  listWebhookEvents,
]
