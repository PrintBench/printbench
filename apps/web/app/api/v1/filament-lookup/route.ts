import { lookupFilament } from '@pb/api'
import { lookupFilamentCode, prefillFromCatalog } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'
import { filamentResponse } from '@/lib/api/filaments'
import { spoolView } from '@/lib/api/serialise'

export const GET = apiRoute(lookupFilament, async ({ db, query }) => {
  const found = await lookupFilamentCode(db, query.code)
  const spool = 'spool' in found ? found.spool : null
  return {
    kind: found.kind,
    code: 'code' in found ? found.code : null,
    barcode: 'barcode' in found ? found.barcode : null,
    spool: spool && spoolView(spool),
    filament: spool && (await filamentResponse(db, spool.filamentId)),
    matches: (found.kind === 'product' ? found.matches : []).map((match) => {
      const { filament, spool: size } = prefillFromCatalog(match.pick, match.sizeUuid)
      return {
        filamentId: match.filamentId,
        catalogVariantUuid: match.pick.variantUuid,
        catalogSizeUuid: match.sizeUuid,
        name: filament.name,
        brand: match.pick.brandName,
        material: filament.material,
        colorName: match.pick.variantName,
        colorHex: match.pick.colorHex,
        diameterMm: filament.diameterMm ?? 1.75,
        nozzleTempC: filament.nozzleTempC ?? null,
        bedTempC: filament.bedTempC ?? null,
        nominalWeight: size.nominalWeightG ?? null,
        emptyWeight: size.emptyWeightG ?? null,
        discontinued: match.pick.discontinued,
      }
    }),
  }
})
