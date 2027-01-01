import type { ApiTokenSummary } from '@pb/auth/api-tokens'
import type { schema } from '@pb/db'
import {
  SENDABLE_EXTENSIONS,
  can,
  type CollectionSummary,
  type CreatorSummary,
  type Filament,
  type LibraryOverview,
  type ModelDetail,
  type ModelFileRow,
  type ModelListRow,
  type PrintRequest,
  type PrintRun,
  type PolicyUser,
  type PrinterMaintenance,
  type PrinterSummary,
  type Spool,
} from '@pb/core'
import { spellItem } from '@/lib/maintenance-items'
import { iso } from './handler'

/*
 * Domain rows as the API shows them. Each mapping names every field it sends,
 * so a column added to a query does not leak out unseen, and the contract's
 * schema strips anything else on the way out anyway.
 */

/** A token as the API shows it: no hash, no IP, timestamps as strings. */
export function tokenView(token: ApiTokenSummary) {
  return {
    id: token.id,
    name: token.name,
    displayPrefix: token.displayPrefix,
    scopes: token.scopes,
    createdAt: iso(token.createdAt)!,
    expiresAt: iso(token.expiresAt),
    lastUsedAt: iso(token.lastUsedAt),
  }
}

/**
 * A `date` column as YYYY-MM-DD. Raw queries type it as a string, but the
 * driver hands back a Date at local midnight, so read it with local getters.
 */
function calendarDate(value: string | Date | null): string | null {
  if (value === null || typeof value === 'string') return value
  const pad = (n: number) => String(n).padStart(2, '0')
  return `${value.getFullYear()}-${pad(value.getMonth() + 1)}-${pad(value.getDate())}`
}

function box(x: unknown, y: unknown, z: unknown) {
  return x === null || y === null || z === null || x === undefined
    ? null
    : { x: Number(x), y: Number(y), z: Number(z) }
}

/** The fields every model list shares, from the camelCase rows search and likes return. */
export function modelSummaryView(row: {
  publicId: string
  name: string
  path: string
  libraryId: string
  libraryName: string
  creatorId: string | null
  fileCount: number
  totalSize: number
  isPackage: boolean
  thumbFileId: string | null
  bboxX: number | null
  bboxY: number | null
  bboxZ: number | null
}) {
  return {
    publicId: row.publicId,
    name: row.name,
    path: row.path,
    libraryId: row.libraryId,
    libraryName: row.libraryName,
    creatorId: row.creatorId,
    fileCount: row.fileCount,
    totalSize: row.totalSize,
    isPackage: row.isPackage,
    thumbnailFileId: row.thumbFileId,
    boundingBox: box(row.bboxX, row.bboxY, row.bboxZ),
  }
}

export function libraryView(
  library: LibraryOverview,
  options: { acceptsUploads: boolean; showConfig: boolean },
) {
  return {
    id: library.id,
    name: library.name,
    kind: library.kind,
    backend: library.backend,
    modelCount: library.modelCount,
    fileCount: library.fileCount,
    totalSize: library.totalSize,
    acceptsUploads: options.acceptsUploads,
    removing: library.removalMode !== null,
    createdAt: iso(library.createdAt)!,
    ...(options.showConfig && {
      config: {
        path: library.backend === 'local' ? library.path : null,
        s3:
          library.backend === 's3'
            ? {
                connectionName: library.s3ConnectionName,
                bucket: library.s3Bucket,
                prefix: library.s3Prefix,
              }
            : null,
        groupingMode: library.groupingMode,
        scanEnabled: library.scanEnabled,
        scanCron: library.scanCron,
        watchEnabled: library.watchEnabled,
        writeSidecar: library.writeSidecar,
        removalError: library.removalError,
        lastScan: library.lastScan
          ? { ...library.lastScan, finishedAt: iso(library.lastScan.finishedAt) }
          : null,
      },
    }),
  }
}

export function printerView(printer: PrinterSummary) {
  return {
    id: printer.id,
    name: printer.name,
    manufacturer: printer.manufacturer,
    model: printer.model,
    kind: printer.kind,
    // Not null: v1 promised a string here before a printer could be without one.
    protocol: printer.protocol ?? ('none' as const),
    acceptedExtensions: printer.kind === 'network' ? [...SENDABLE_EXTENSIONS] : [],
    lastSeenAt: iso(printer.lastSeenOk),
  }
}

/** What a printer is due, and which records `viewer` may take back. */
export function maintenanceView(printer: PrinterMaintenance, viewer: PolicyUser) {
  const undoAny = can(viewer, 'printer:manage')
  return {
    id: printer.id,
    name: printer.name,
    manufacturer: printer.manufacturer,
    model: printer.model,
    since: iso(printer.since)!,
    schedule: printer.schedule && {
      publisher: printer.schedule.publisher,
      sourceUrl: printer.schedule.sourceUrl,
      notes: printer.schedule.notes,
    },
    due: printer.due,
    soon: printer.soon,
    usageUnknown: printer.usageUnknown,
    tasks: printer.tasks.map((task) => ({
      id: task.id,
      name: task.name,
      status: task.status,
      progress: task.progress,
      reason: task.reason,
      intervals: task.intervals,
      triggers: task.triggers,
      requires: task.requires.map(spellItem),
      power: task.power ?? null,
      tools: task.tools.map(spellItem),
      supplies: task.supplies.map(spellItem),
      warnings: task.warnings,
      instructions: task.instructions,
      guideUrl: task.guideUrl ?? null,
      lastDone: task.lastDone && {
        id: task.lastDone.id,
        at: iso(task.lastDone.at)!,
        userName: task.lastDone.userName,
        canUndo: undoAny || task.lastDone.userId === viewer.id,
      },
      skipped: task.skipped,
    })),
  }
}

/** A row of the keyset model list, which keeps database column names. */
export function modelRowView(row: ModelListRow) {
  return {
    publicId: row.public_id,
    name: row.name,
    path: row.path,
    libraryId: row.library_id,
    libraryName: row.library_name,
    creatorId: row.creator_id,
    fileCount: row.file_count,
    // bigint arrives as a string; no model approaches 2^53 bytes.
    totalSize: Number(row.total_size),
    isPackage: row.is_package,
    thumbnailFileId: row.thumb_file_id,
    boundingBox: box(row.bbox_x, row.bbox_y, row.bbox_z),
  }
}

export function modelFileView(file: ModelFileRow) {
  return {
    id: file.id,
    filename: file.filename,
    extension: file.extension,
    category: file.category,
    size: Number(file.size),
    presupported: file.presupported,
    missing: file.missing_at !== null,
    triangleCount: file.triangle_count,
    boundingBox: box(file.bbox_x, file.bbox_y, file.bbox_z),
    hasThumbnail: file.thumb_state === 'ok' && file.thumb_key !== null,
  }
}

export function modelDetailView(
  detail: ModelDetail,
  extra: { collections: { id: string; name: string }[]; liked: boolean; printCount: number },
) {
  const { model } = detail
  const hasLicense =
    model.license || model.license_url || model.commercial_use !== null || model.license_notes
  return {
    publicId: model.public_id,
    name: model.name,
    path: model.path,
    libraryId: model.library_id,
    libraryName: model.library_name,
    creatorId: model.creator_id,
    fileCount: model.file_count,
    totalSize: Number(model.total_size),
    isPackage: model.is_package,
    thumbnailFileId: model.thumb_file_id,
    boundingBox: box(model.bbox_x, model.bbox_y, model.bbox_z),
    notes: model.notes,
    missing: model.missing_at !== null,
    creator: detail.creatorId ? { id: detail.creatorId, name: detail.creator ?? '' } : null,
    tags: detail.tags,
    collections: extra.collections.map(({ id, name }) => ({ id, name })),
    links: detail.links.map((link) => ({ url: link.url, title: link.title })),
    remixOf: detail.remixOf,
    license: hasLicense
      ? {
          name: model.license,
          url: model.license_url,
          commercialUse: model.commercial_use,
          expiresAt: calendarDate(model.license_expires_at),
          notes: model.license_notes,
        }
      : null,
    parentPackage: detail.parentPackage
      ? { publicId: detail.parentPackage.public_id, name: detail.parentPackage.name }
      : null,
    liked: extra.liked,
    printCount: extra.printCount,
    files: detail.files.map(modelFileView),
  }
}

export function creatorView(creator: CreatorSummary) {
  return {
    id: creator.id,
    name: creator.name,
    slug: creator.slug,
    notes: creator.notes,
    modelCount: creator.modelCount,
    packageCount: creator.packageCount,
  }
}

export function collectionView(collection: CollectionSummary) {
  return {
    id: collection.id,
    name: collection.name,
    slug: collection.slug,
    caption: collection.caption,
    parentId: collection.parentId,
    modelCount: collection.modelCount,
  }
}

export function queueItemView(request: PrintRequest) {
  return {
    id: request.id,
    reference: request.reference,
    title: request.title,
    notes: request.notes,
    requestedBy: request.requestedBy,
    requesterId: request.requesterId,
    requestedByUserId: request.requestedByUserId,
    model:
      request.modelPublicId && request.modelName
        ? {
            publicId: request.modelPublicId,
            name: request.modelName,
            missing: request.modelMissing,
          }
        : null,
    file: request.modelFileId ? { id: request.modelFileId, filename: request.filename } : null,
    quantity: request.quantity,
    priority: request.priority,
    status: request.status,
    material: request.material,
    colorHex: request.colorHex,
    printer: request.printer,
    dueAt: iso(request.dueAt),
    closedAt: iso(request.closedAt),
    printId: request.printRunId,
    createdBy: request.createdBy ? { id: request.createdBy, name: request.createdByName } : null,
    createdAt: iso(request.createdAt)!,
  }
}

export function printView(print: PrintRun) {
  return {
    id: print.id,
    model: { publicId: print.modelPublicId, name: print.modelName },
    file: print.modelFileId ? { id: print.modelFileId, filename: print.filename } : null,
    status: print.status,
    printedBy: print.userName,
    printerId: print.printerId,
    printerName: print.printerName,
    startedAt: iso(print.startedAt),
    finishedAt: iso(print.finishedAt),
    durationMinutes: print.durationMin,
    filamentUsed: print.filamentUsedG,
    filamentCost: print.filamentCost,
    filamentUsage: print.filamentUsage.map((use) => ({
      spoolId: use.spoolId,
      grams: use.grams,
      costPerGram: use.costPerGram,
      filament: use.snapshot,
    })),
    rating: print.rating,
    notes: print.notes,
    settings: {
      material: print.material,
      colorHex: print.colorHex,
      colorName: print.colorName,
      filamentBrand: print.filamentBrand,
      layerHeightMm: print.layerHeightMm,
      nozzleMm: print.nozzleMm,
      nozzleType: print.nozzleType,
      infillPercent: print.infillPercent,
      wallCount: print.wallCount,
      supports: print.supports,
      adhesion: print.adhesion,
      nozzleTempC: print.nozzleTempC,
      bedTempC: print.bedTempC,
      slicerName: print.slicerName,
      slicerVersion: print.slicerVersion,
      slicerProfile: print.slicerProfile,
    },
    createdAt: iso(print.createdAt)!,
  }
}

export function spoolView(spool: Spool) {
  return {
    id: spool.id,
    filamentId: spool.filamentId,
    label: spool.label,
    nominalWeight: spool.nominalWeightG,
    remaining: spool.remainingG,
    emptyWeight: spool.emptyWeightG,
    purchaseCost: spool.purchaseCost,
    location: spool.location,
    notes: spool.notes,
    lowStockThreshold: spool.lowStockG,
    lowStock: spool.remainingG <= spool.lowStockG,
    catalogSizeUuid: spool.catalogSizeUuid,
    code: spool.code,
    barcode: spool.barcode,
    archived: spool.archived,
  }
}

/** A filament with the stock on its spools that are still in use. */
export function filamentView(filament: Filament, spools: readonly Spool[]) {
  const live = spools.filter((spool) => spool.filamentId === filament.id && !spool.archived)
  return {
    id: filament.id,
    name: filament.name,
    material: filament.material,
    brand: filament.brand ?? null,
    colorName: filament.colorName ?? null,
    colorHex: filament.colorHex ?? null,
    diameterMm: filament.diameterMm ?? 1.75,
    nozzleTempC: filament.nozzleTempC ?? null,
    bedTempC: filament.bedTempC ?? null,
    notes: filament.notes ?? null,
    catalogVariantUuid: filament.catalogVariantUuid ?? null,
    archived: filament.archived,
    remaining: live.reduce((sum, spool) => sum + spool.remainingG, 0),
    spoolCount: live.length,
  }
}

/** A scan run. Error details carry file paths, so only their number is shown. */
export function scanRunView(run: typeof schema.scanRuns.$inferSelect) {
  return {
    id: run.id,
    libraryId: run.libraryId,
    status: run.status,
    mode: run.mode,
    startedAt: iso(run.startedAt),
    finishedAt: iso(run.finishedAt),
    foldersWalked: run.dirsWalked,
    filesSeen: run.filesSeen,
    modelsCreated: run.modelsCreated,
    modelsUpdated: run.modelsUpdated,
    modelsMissing: run.modelsMissing,
    abortReason: run.abortReason,
    errorCount: Array.isArray(run.errors) ? run.errors.length : 0,
    createdAt: run.createdAt.toISOString(),
  }
}
