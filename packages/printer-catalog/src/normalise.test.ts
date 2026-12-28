// @contract printer-catalog/normalise
import { describe, expect, it } from 'vitest'
import { PRINTER_CATALOG, findCatalogPrinter } from './index'
import { findMaintenanceSchedule } from './maintenance'
import {
  PrinterCatalogError,
  catalogKey,
  normaliseMaintenance,
  normalisePrinters,
} from './normalise'

const names = (records: Parameters<typeof normalisePrinters>[0]) =>
  normalisePrinters(records).map(({ manufacturer, model }) => `${manufacturer} | ${model}`)

describe('normalisePrinters', () => {
  it.each([
    ['an empty model', 'Creality K1', '', 'Creality K1C', 'Creality | K1C'],
    ['a range for a model', 'Creality', 'HALOT', 'Creality Halot Ray', 'Creality | Halot Ray'],
    [
      'a range for a maker',
      'Elegoo Neptune',
      '4 Pro',
      'Elegoo Neptune 4 Pro',
      'Elegoo | Neptune 4 Pro',
    ],
    ['a longer maker name', 'Voron Design', '2.4 250', 'Voron 2.4 250', 'Voron | 2.4 250'],
    [
      'the project it came from',
      'UVtools',
      'SL1S',
      'UVtools Prusa SL1S SPEED',
      'Prusa | SL1S SPEED',
    ],
    ['no full name', 'TwoTrees', 'Sapphire Plus', undefined, 'TwoTrees | Sapphire Plus'],
  ])('names a printer recorded with %s', (_case, manufacturer, model, full_name, expected) => {
    expect(names([{ manufacturer, model, full_name, technology: 'FDM' }])).toEqual([expected])
  })

  it('merges spellings of one printer, keeping a size only one of them has', () => {
    const printers = normalisePrinters([
      { manufacturer: 'QIDI', model: 'Shadow 6.0 Pro', technology: 'SLA' },
      {
        manufacturer: 'Qidi',
        model: 'Shadow6.0 Pro',
        technology: 'SLA',
        specs: { build_volume_mm: { x: 130, y: 70, z: 150 } },
      },
      // Not a spelling of the same thing.
      { manufacturer: 'Prusa', model: 'MK3S', technology: 'FDM' },
      { manufacturer: 'Prusa', model: 'MK3S+', technology: 'FDM' },
    ])
    expect(printers.map(({ model }) => model)).toEqual(['MK3S', 'MK3S+', 'Shadow 6.0 Pro'])
    expect(printers[2]?.buildVolumeMm).toEqual([130, 70, 150])
  })

  it('stops on a record it cannot use', () => {
    expect(() => normalisePrinters([{ manufacturer: 'Acme', technology: 'FDM' }])).toThrow(
      PrinterCatalogError,
    )
    expect(() =>
      normalisePrinters([{ manufacturer: 'Acme', model: 'One', technology: 'CNC' }]),
    ).toThrow(PrinterCatalogError)
  })
})

describe('normaliseMaintenance', () => {
  const schedule = (task: object) =>
    normaliseMaintenance([
      { manufacturer: 'Acme', model: 'None', technology: 'FDM' },
      {
        manufacturer: 'Acme',
        model: 'One',
        maintenance: {
          source: { publisher: 'Acme', url: 'https://acme.test', checked_on: '2026-12-23' },
          tasks: [{ id: 'oil', name: 'Oil it', instructions: ['Oil it.'], ...task }],
        },
      },
    ])

  it('keeps every part of an interval', () => {
    const condition = { daily_print_hours: { min: 1, below: 5 } }
    const [printer, ...others] = schedule({
      intervals: [{ every: 2, every_max: 4, unit: 'month', condition }],
    })
    expect(others).toEqual([])
    expect(printer?.tasks[0]?.intervals).toEqual([
      {
        every: 2,
        everyMax: 4,
        unit: 'month',
        condition: { dailyPrintHours: { min: 1, below: 5 } },
      },
    ])
  })

  it.each([
    ['a unit', { intervals: [{ every: 1, unit: 'fortnight' }] }],
    ['a condition', { intervals: [{ every: 1, unit: 'week', condition: { humidity: 80 } }] }],
    [
      'a kind of filament',
      { intervals: [{ every: 1, unit: 'week', condition: { filament: 'x' } }] },
    ],
    ['a link', { guide_url: 'javascript:alert(1)' }],
  ])('stops on %s it does not understand', (_case, task) => {
    expect(() => schedule(task)).toThrow(PrinterCatalogError)
  })
})

describe('the bundled catalogue', () => {
  it('lists each printer once, under a usable name', () => {
    expect(new Set(PRINTER_CATALOG.map(catalogKey)).size).toBe(PRINTER_CATALOG.length)
    expect(PRINTER_CATALOG.filter(({ manufacturer, model }) => !manufacturer || !model)).toEqual([])
  })

  it('recognises the names Bambu Cloud uses', () => {
    expect(findCatalogPrinter('Bambu Lab', 'A1 mini')?.model).toBe('A1 Mini')
    expect(findCatalogPrinter('Bambu Lab', 'Something new')).toBeNull()
  })

  it('has a schedule under the names Bambu Cloud uses', () => {
    expect(findMaintenanceSchedule('Bambu Lab', 'A1 mini')?.tasks.length).toBeGreaterThan(0)
    expect(findMaintenanceSchedule('Creality', 'Ender 3')).toBeNull()
  })
})
