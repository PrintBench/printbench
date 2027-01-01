/**
 * What a print will cost, worked out before it is started.
 *
 * Its own `@pb/core/print-cost` export, because the estimate recalculates as
 * someone types and so runs in the browser. Nothing here may import anything
 * that touches node or the database.
 */

export interface CostEstimateInput {
  /** One entry per filament the print uses. */
  filaments: { grams: number | null; pricePerKg: number | null }[]
  durationMin: number | null
  /** Average draw over the whole print, not the heaters' peak. */
  powerWatts: number | null
  /** Zero means nobody has set a price, not that electricity is free. */
  electricityPricePerKwh: number | null
}

/**
 * Bare numbers, like every other cost here: an instance has one currency.
 *
 * Null is unknown. A missing price must not read as costing nothing, so one
 * unknown part leaves the total unknown too.
 */
export interface CostEstimate {
  filamentCost: number | null
  electricityKwh: number | null
  electricityCost: number | null
  total: number | null
}

export function estimatePrintCost(input: CostEstimateInput): CostEstimate {
  const filaments = input.filaments.map(({ grams, pricePerKg }) =>
    isPositive(grams) && isAmount(pricePerKg) ? (grams / 1000) * pricePerKg : null,
  )
  const filamentCost =
    filaments.length > 0 && filaments.every((cost) => cost !== null)
      ? toCents(filaments.reduce((sum, cost) => sum + cost, 0))
      : null

  const electricityKwh =
    isPositive(input.durationMin) && isPositive(input.powerWatts)
      ? (input.powerWatts / 1000) * (input.durationMin / 60)
      : null
  const electricityCost =
    electricityKwh !== null && isPositive(input.electricityPricePerKwh)
      ? toCents(electricityKwh * input.electricityPricePerKwh)
      : null

  return {
    filamentCost,
    electricityKwh,
    electricityCost,
    // Added from the rounded parts, so the total matches the lines above it.
    total:
      filamentCost !== null && electricityCost !== null
        ? toCents(filamentCost + electricityCost)
        : null,
  }
}

/** A spool's price by the kilogram, or null when nobody recorded what it cost. */
export function spoolPricePerKg(spool: {
  purchaseCost: number | null
  nominalWeightG: number
}): number | null {
  return spool.purchaseCost === null || !isPositive(spool.nominalWeightG)
    ? null
    : (spool.purchaseCost / spool.nominalWeightG) * 1000
}

const isAmount = (value: number | null): value is number =>
  value !== null && Number.isFinite(value) && value >= 0
const isPositive = (value: number | null): value is number => isAmount(value) && value > 0
const toCents = (value: number) => Math.round(value * 100) / 100
