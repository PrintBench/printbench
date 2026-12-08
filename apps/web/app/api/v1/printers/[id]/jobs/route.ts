import { ApiError, sendToPrinter } from '@pb/api'
import { isDemoMode, sendModelFileToPrinter } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'

export const POST = apiRoute(sendToPrinter, async ({ db, params, body, audit }) => {
  // A demo has no printers worth reaching; the wrapper refuses tokens there already.
  if (isDemoMode()) throw new ApiError('demo_unavailable')

  const result = await sendModelFileToPrinter(db, {
    fileId: body.fileId,
    hostId: params.id,
    startPrint: body.startPrint,
  })
  if (!result.attempted) {
    if (/no longer configured/i.test(result.error)) throw new ApiError('not_found')
    throw new ApiError('validation_failed', result.error)
  }

  await audit(
    'model.sent_to_printer',
    { type: 'model', id: result.model.publicId, label: result.model.name },
    {
      printer: result.printerName,
      file: result.filename,
      startPrint: body.startPrint,
      error: result.error,
    },
  )
  if (!result.ok) {
    throw new ApiError('conflict', result.error ?? 'The printer refused the file.')
  }
  return {
    printerName: result.printerName,
    filename: result.filename,
    model: result.model,
    started: body.startPrint,
  }
})
