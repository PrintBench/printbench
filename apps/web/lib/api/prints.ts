import type { createPrint, ContractInput } from '@pb/api'
import { fileBelongsToModel, listPrints, type PrintRun, type PrintEntry } from '@pb/core'
import { ApiError } from '@pb/api'
import type { Database } from '@pb/db'

type PrintBody = Omit<ContractInput<typeof createPrint, 'body'>, 'modelPublicId'>

/**
 * A print body in the API's shape as the print service's entry. Fields the
 * client left out stay undefined, which the service reads as "leave alone";
 * `null` clears.
 */
export function printEntryFromBody(body: PrintBody): Partial<PrintEntry> {
  const settings = body.settings ?? {}
  return {
    status: body.status,
    modelFileId: body.fileId,
    printerId: body.printerId,
    printerName: body.printerName,
    startedAt: date(body.startedAt),
    finishedAt: date(body.finishedAt),
    durationMin: body.durationMinutes,
    filamentUsedG: body.filamentUsed,
    filamentCost: body.filamentCost,
    filamentUsage: body.filamentUsage,
    rating: body.rating,
    notes: body.notes,
    material: settings.material,
    colorHex: settings.colorHex,
    colorName: settings.colorName,
    filamentBrand: settings.filamentBrand,
    layerHeightMm: settings.layerHeightMm,
    nozzleMm: settings.nozzleMm,
    nozzleType: settings.nozzleType,
    infillPercent: settings.infillPercent,
    wallCount: settings.wallCount,
    supports: settings.supports,
    adhesion: settings.adhesion,
    nozzleTempC: settings.nozzleTempC,
    bedTempC: settings.bedTempC,
    slicerName: settings.slicerName,
    slicerVersion: settings.slicerVersion,
    slicerProfile: settings.slicerProfile,
  }
}

function date(value: string | null | undefined): Date | null | undefined {
  return value === undefined ? undefined : value === null ? null : new Date(value)
}

/** A file named in a print must be one of that print's model's files. */
export async function assertFileOfModel(
  db: Database,
  modelId: string,
  fileId: string | null | undefined,
): Promise<void> {
  if (fileId && !(await fileBelongsToModel(db, modelId, fileId))) {
    throw new ApiError('validation_failed', 'That file does not belong to this model.')
  }
}

export async function findPrint(db: Database, id: string): Promise<PrintRun> {
  const [print] = await listPrints(db, { id, limit: 1 })
  if (!print) throw new ApiError('not_found')
  return print
}
