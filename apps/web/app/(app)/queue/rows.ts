import { DUE_SOON_DAYS, OPEN_REQUEST_STATUSES, type PrintRequest } from '@pb/core'
import type { QueueRow } from './request-row'

const DAY_MS = 24 * 60 * 60 * 1000

/** A request as its row shows it, to the person with this id. */
export function toQueueRow(request: PrintRequest, userId: string, now: Date): QueueRow {
  const open = OPEN_REQUEST_STATUSES.includes(request.status)
  const left = open && request.dueAt ? request.dueAt.getTime() - now.getTime() : null
  return {
    id: request.id,
    reference: request.reference,
    title: request.title,
    notes: request.notes,
    requestedBy: request.requestedBy,
    requesterId: request.requesterId,
    quantity: request.quantity,
    priority: request.priority,
    status: request.status,
    material: request.material,
    colorHex: request.colorHex,
    printer: request.printer,
    project: request.project,
    dueAt: request.dueAt?.toISOString() ?? null,
    overdue: left !== null && left < 0,
    dueSoon: left !== null && left >= 0 && left < DUE_SOON_DAYS * DAY_MS,
    createdAt: request.createdAt.toISOString(),
    printRunId: request.printRunId,
    shopify: request.shopify,
    model: request.modelId
      ? { id: request.modelId, name: request.modelName ?? request.title, libraryName: null }
      : null,
    modelPublicId: request.modelPublicId,
    modelMissing: request.modelMissing,
    previewPhotoId: request.previewPhotoId,
    thumbFileId: request.thumbFileId,
    filename: request.filename,
    mine: request.createdBy === userId,
  }
}
