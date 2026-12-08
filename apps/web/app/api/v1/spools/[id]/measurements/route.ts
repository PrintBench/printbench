import { ApiError, measureSpool } from '@pb/api'
import { measureSpool as correctSpool, remainingFromMeasurement } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { findSpool, spoolResponse, spoolTarget } from '@/lib/api/filaments'

export const POST = apiRoute(measureSpool, async ({ db, params, body, user, audit }) => {
  const spool = await findSpool(db, params.id)
  let remaining = body.remaining
  if (body.grossWeight !== undefined) {
    const empty = body.emptyWeight ?? spool.emptyWeightG
    if (empty == null) {
      throw new ApiError('validation_failed', 'Send emptyWeight: this spool has none stored.')
    }
    remaining = remainingFromMeasurement(body.grossWeight, empty)
  }
  await correctSpool(db, spool.id, remaining!, body.reason, user!.id)
  await audit('spool.measured', spoolTarget(spool), { from: spool.remainingG, to: remaining })
  return spoolResponse(db, spool.id)
})
