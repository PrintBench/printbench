// @covers COST-001
import { describe, expect, it } from 'vitest'
import { estimatePrintCost, spoolPricePerKg, type CostEstimateInput } from './print-cost'

const PRINT: CostEstimateInput = {
  filaments: [{ grams: 85, pricePerKg: 20 }],
  durationMin: 300,
  powerWatts: 120,
  electricityPricePerKwh: 0.25,
}

describe('estimating what a print will cost', () => {
  it('adds filament and electricity', () => {
    // 85 g at 20 a kilo, and 120 W for five hours at 0.25 a unit.
    expect(estimatePrintCost(PRINT)).toEqual({
      filamentCost: 1.7,
      electricityKwh: 0.6,
      electricityCost: 0.15,
      total: 1.85,
    })
  })

  it('prices each filament at its own rate', () => {
    const filaments = [
      { grams: 100, pricePerKg: 20 },
      { grams: 50, pricePerKg: 40 },
    ]
    expect(estimatePrintCost({ ...PRINT, filaments }).filamentCost).toBe(4)
  })

  it('gives a total that matches the rounded lines above it', () => {
    // 1.004 and 0.004: unrounded they would make 1.01 out of 1.00 and 0.00.
    const estimate = estimatePrintCost({
      filaments: [{ grams: 50.2, pricePerKg: 20 }],
      durationMin: 60,
      powerWatts: 16,
      electricityPricePerKwh: 0.25,
    })
    expect(estimate).toMatchObject({ filamentCost: 1, electricityCost: 0, total: 1 })
  })

  it.each<[string, Partial<CostEstimateInput>, 'filamentCost' | 'electricityCost']>([
    ['no filament', { filaments: [] }, 'filamentCost'],
    ['no weight', { filaments: [{ grams: null, pricePerKg: 20 }] }, 'filamentCost'],
    [
      'one of two filaments unpriced',
      {
        filaments: [
          { grams: 85, pricePerKg: 20 },
          { grams: 5, pricePerKg: null },
        ],
      },
      'filamentCost',
    ],
    ['no print time', { durationMin: null }, 'electricityCost'],
    ['no electricity price set', { electricityPricePerKwh: 0 }, 'electricityCost'],
    ['a negative power', { powerWatts: -120 }, 'electricityCost'],
  ])('leaves the cost unknown with %s, rather than calling it free', (_, change, part) => {
    const estimate = estimatePrintCost({ ...PRINT, ...change })
    expect(estimate[part]).toBeNull()
    expect(estimate.total).toBeNull()
  })

  it('reads a price per kilogram from what a spool cost', () => {
    expect(spoolPricePerKg({ purchaseCost: 15, nominalWeightG: 750 })).toBe(20)
    expect(spoolPricePerKg({ purchaseCost: null, nominalWeightG: 1000 })).toBeNull()
  })
})
