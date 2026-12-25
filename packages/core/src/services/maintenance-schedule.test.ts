// @covers PRINTER-005
import type { MaintenanceInterval } from '@pb/printer-catalog/maintenance'
import { describe, expect, it } from 'vitest'
import { describeInterval, filamentClasses, maintenanceDue } from './maintenance-schedule'

const NOW = new Date('2026-06-15T12:00:00Z')

/** The state of a task last done on `since`, after this much printing. */
const after = (
  since: string,
  intervals: MaintenanceInterval[],
  used: { filament?: Record<string, number>; hours?: number; hoursPerDay?: number } = {},
) =>
  maintenanceDue(
    { intervals },
    {
      since: new Date(`${since}T12:00:00Z`),
      now: NOW,
      usage: {
        prints: 1,
        minutes: (used.hours ?? 0) * 60,
        filament: Object.entries(used.filament ?? {}).map(([material, grams]) => ({
          material,
          grams,
        })),
      },
      hoursPerDay: used.hoursPerDay ?? 0,
    },
  )

describe('when maintenance is due', () => {
  it('counts days, weeks and calendar months', () => {
    expect(after('2026-06-08', [{ every: 1, unit: 'week' }]).status).toBe('due')
    expect(after('2026-06-09', [{ every: 1, unit: 'week' }]).status).toBe('soon')
    expect(after('2026-05-16', [{ every: 1, unit: 'month' }])).toMatchObject({
      status: 'soon',
      reason: 'Due 16 Jun',
    })
    // A month after 31 January is the end of February.
    expect(after('2026-01-31', [{ every: 1, unit: 'month' }]).reason).toBe('Due since 28 Feb')
  })

  it('counts filament by kind, and goes by whichever interval runs out first', () => {
    const cutter: MaintenanceInterval[] = [
      { every: 3, everyMax: 5, unit: 'spool', condition: { filament: 'standard' } },
      { every: 1, everyMax: 2, unit: 'spool', condition: { filament: 'abrasive' } },
      { every: 5000, unit: 'filament_cut' },
    ]
    expect(after('2026-01-01', cutter)).toMatchObject({ status: 'ok', reason: '0 of 3 spools' })
    expect(after('2026-01-01', cutter, { filament: { PLA: 2000 } })).toMatchObject({
      status: 'ok',
      reason: '2 of 3 spools',
    })
    expect(after('2026-01-01', cutter, { filament: { PLA: 2990 } }).reason).toBe('2.9 of 3 spools')
    expect(after('2026-01-01', cutter, { filament: { PLA: 1500, PETG: 1500 } }).status).toBe('due')
    expect(after('2026-01-01', cutter, { filament: { PLA: 500, 'PLA-CF': 1000 } })).toMatchObject({
      status: 'due',
      reason: '1 of 1 spool',
    })
  })

  it('applies a condition only to a printer it describes', () => {
    const lens: MaintenanceInterval[] = [
      { every: 1, unit: 'week', condition: { filament: 'volatile' } },
    ]
    expect(after('2026-01-01', lens, { filament: { PLA: 900 } }).status).toBe('ok')
    expect(after('2026-01-01', lens, { filament: { ABS: 5 } }).status).toBe('due')

    const byUse: MaintenanceInterval[] = [
      { every: 1, unit: 'month', condition: { dailyPrintHours: { min: 5 } } },
      { every: 2, unit: 'month', condition: { dailyPrintHours: { min: 1, below: 5 } } },
      { every: 3, unit: 'month', condition: { dailyPrintHours: { below: 1 } } },
    ]
    const due = (hoursPerDay: number) => after('2026-04-20', byUse, { hoursPerDay }).reason
    expect([due(0), due(1), due(4.9), due(5)]).toEqual([
      'Due 20 Jul',
      'Due 20 Jun',
      'Due 20 Jun',
      'Due since 20 May',
    ])
  })

  it('never nags about what it cannot count', () => {
    expect(after('2020-01-01', []).status).toBe('as-needed')
    expect(after('2020-01-01', [{ every: 5000, unit: 'filament_cut' }]).status).toBe('as-needed')
    expect(after('2020-01-01', [{ every: 1, unit: 'print' }]).status).toBe('as-needed')
    expect(after('2026-06-01', [{ every: 200, unit: 'print_hour' }], { hours: 200 }).status).toBe(
      'due',
    )
  })
})

it.each([
  ['PLA', ['standard']],
  ['', ['standard']],
  ['PETG-CF', ['abrasive']],
  ['PLA Wood', ['abrasive']],
  ['PLA Carbon Black', ['standard']],
  ['ABS', ['standard', 'volatile']],
  ['ASA-CF', ['abrasive', 'volatile']],
  ['PA6-GF', ['abrasive', 'high_temperature']],
  ['PC-ABS', ['standard', 'volatile', 'high_temperature']],
])('sorts %s as the schedules do', (material, expected) => {
  expect(filamentClasses(material)).toEqual(expected)
})

it.each<[MaintenanceInterval, string]>([
  [{ every: 1, unit: 'month' }, 'Every month'],
  [
    { every: 3, everyMax: 5, unit: 'spool', condition: { filament: 'standard' } },
    'Every 3–5 spools of ordinary filament',
  ],
  [
    { every: 3, unit: 'month', condition: { dailyPrintHours: { below: 1 } } },
    'Every 3 months when printing less than 1 hour a day',
  ],
])('describes %j', (interval, expected) => {
  expect(describeInterval(interval)).toBe(expected)
})
