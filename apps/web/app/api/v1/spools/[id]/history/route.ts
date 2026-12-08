import { ApiError, getSpoolHistory } from '@pb/api'
import { listSpools, spoolHistory, spoolPrints } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { spoolView } from '@/lib/api/serialise'

export const GET = apiRoute(getSpoolHistory, async ({ db, params }) => {
  const spool = (await listSpools(db)).find((entry) => entry.id === params.id)
  if (!spool) throw new ApiError('not_found')
  const [changes, prints] = await Promise.all([
    spoolHistory(db, params.id),
    spoolPrints(db, params.id),
  ])
  return {
    spool: spoolView(spool),
    changes: changes.map((change) => ({
      id: change.id,
      amount: change.amount_g,
      kind: change.kind,
      reason: change.reason,
      by: change.actor_name,
      printId: change.print_run_id,
      model:
        change.model_public_id && change.model_name
          ? { publicId: change.model_public_id, name: change.model_name }
          : null,
      at: change.created_at,
    })),
    prints: prints.map((print) => ({
      id: print.id,
      model: { publicId: print.model_public_id, name: print.model_name },
      status: print.status,
      grams: print.grams,
      at: print.created_at,
    })),
  }
})
