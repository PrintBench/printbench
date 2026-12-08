import { positionOf, positionPage, searchFilamentCatalog } from '@pb/api'
import { searchCatalog } from '@pb/core'
import { apiRoute } from '@/lib/api/handler'

export const GET = apiRoute(searchFilamentCatalog, async ({ db, query }) => {
  const offset = positionOf(query)
  const { items } = await searchCatalog(db, {
    query: query.q,
    material: query.material,
    diameterMm: query.diameterMm,
    includeDiscontinued: query.discontinued,
    // One extra row says whether another page follows.
    limit: query.limit + 1,
    offset,
  })
  const page = positionPage(items, offset, query.limit)
  return {
    data: page.data.map((item) => ({
      uuid: item.uuid,
      name: item.name,
      material: item.material,
      brand: { uuid: item.brand.uuid, name: item.brand.name },
      minPrintTempC: item.minPrintTempC,
      maxPrintTempC: item.maxPrintTempC,
      minBedTempC: item.minBedTempC,
      maxBedTempC: item.maxBedTempC,
      discontinued: item.discontinued,
      colors: item.swatches.map((swatch) => ({
        uuid: swatch.uuid,
        name: swatch.name,
        colorHex: swatch.colorHex,
        discontinued: swatch.discontinued,
      })),
      totalColors: item.totalVariants,
    })),
    nextCursor: page.nextCursor,
  }
})
