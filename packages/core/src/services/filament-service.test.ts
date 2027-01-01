// @covers FILAMENT-001 FILAMENT-002 FILAMENT-003
// @bug 7ee3ec9
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { createDb } from '@pb/db'
import {
  archiveFilament,
  archiveSpool,
  attachSpoolLabel,
  blankSpoolCodes,
  countEmptySpools,
  createSpool,
  editFilament,
  editSpool,
  getPrintUsage,
  listFilamentsOnHand,
  listSpools,
  matchFilaments,
  materialLabel,
  measureSpool,
  spoolHistory,
  spoolLabelCodes,
  spoolPrints,
  remainingFromMeasurement,
  combineUsage,
  newSpoolCode,
  normaliseBarcode,
  scannedSpoolCode,
} from './filament-service'
import { lookupFilamentCode } from './filament-lookup'
import { deletePrint, listPrints, logPrint, updatePrint } from './print-service'
import { exportFilamentInventory, restoreFilamentInventory } from './filament-backup'
import { setRequestStatus } from './request-service'
import { can } from '../policy/policy'

const url = process.env.DATABASE_URL
const LIB = 'fa000000-0000-4000-8000-000000000001'
const MODEL = 'fa000000-0000-4000-8000-000000000002'
const REQUEST = 'fa000000-0000-4000-8000-000000000003'

describe('filament input and permissions', () => {
  it('subtracts tare and rejects invalid weights', () => {
    expect(remainingFromMeasurement(620.25, 190)).toBe(430.25)
    expect(() => remainingFromMeasurement(10, 20)).toThrow('Remaining filament')
    expect(() => remainingFromMeasurement(NaN, 20)).toThrow()
    expect(() => remainingFromMeasurement(Infinity, 20)).toThrow()
  })
  it('combines repeat selections without losing decimals', () => {
    expect(
      combineUsage([
        { spoolId: LIB, grams: 0.1 },
        { spoolId: LIB, grams: 0.2 },
      ]),
    ).toEqual([{ spoolId: LIB, grams: 0.3 }])
    expect(() => combineUsage([{ spoolId: LIB, grams: -1 }])).toThrow()
    expect(() => combineUsage([{ spoolId: 'bad', grams: 1 }])).toThrow()
  })
  it('finds a filament by any words that describe it and names it without repeats', () => {
    const base = { colorName: null, colorHex: '#111111' }
    const esun = { ...base, brand: 'eSUN', name: 'PLA+', material: 'PLA', colorName: 'Black' }
    const prusa = { ...base, brand: 'Prusament', name: 'Prusament PLA', material: 'PLA' }
    const silk = { ...base, brand: null, name: 'Silk', material: 'PLA', colorName: 'Gold' }
    const all = [esun, prusa, silk]
    expect(matchFilaments(all, 'esun pla+')).toEqual([esun])
    expect(matchFilaments(all, ' BLACK  esun')).toEqual([esun])
    expect(matchFilaments(all, 'pla')).toEqual(all)
    expect(matchFilaments(all, 'esun petg')).toEqual([])
    expect(all.map(materialLabel)).toEqual(['eSUN PLA+', 'Prusament PLA', 'Silk PLA'])
    expect(materialLabel({ ...silk, colorHex: null })).toBe('Silk PLA Gold')
  })
  it('reads a label as a link, as typed, or not at all', () => {
    const code = newSpoolCode()
    const typed = `${code.slice(0, 3)}-${code.slice(3)}`.toLowerCase()
    for (const input of [
      code,
      ` ${typed} `,
      code.replaceAll('0', 'O').replaceAll('1', 'l'),
      `https://prints.example.com/s/${code}`,
      `http://192.168.1.4:3000/base/s/${code}/?from=camera`,
    ])
      expect(scannedSpoolCode(input), input).toBe(code)
    // Any one wrong character is caught, so it is not taken for an unused label.
    for (let i = 0; i < code.length; i++) {
      const wrong = code[i] === '7' ? '8' : '7'
      expect(scannedSpoolCode(code.slice(0, i) + wrong + code.slice(i + 1))).toBeNull()
    }
    expect(scannedSpoolCode(`https://prints.example.com/models/${code}`)).toBeNull()
    expect(scannedSpoolCode('8594173675889')).toBeNull()
  })
  it.each([
    ['an EAN-13', '8594173675889', '8594173675889'],
    ['one typed with spaces', '8 594173 675889', '8594173675889'],
    ['a UPC-A', '012345678905', '012345678905'],
    ['the same UPC-A from an iPhone', '0012345678905', '012345678905'],
    ['the same UPC-A as a GTIN-14', '00012345678905', '012345678905'],
    ['an EAN-8', '96385074', '96385074'],
    ['a code that is not a retail barcode', 'SKU-10/A', 'SKU-10/A'],
    ['a link', 'https://example.com/spool/1', null],
    ['too little to mean anything', '12', null],
  ])('stores %s in one form', (_, input, stored) => {
    expect(normaliseBarcode(input)).toBe(stored)
  })
  it('allows shared browsing and member management', () => {
    expect(can({ id: 'v', role: 'viewer' }, 'filament:view')).toBe(true)
    expect(can({ id: 'v', role: 'viewer' }, 'filament:manage')).toBe(false)
    expect(can({ id: 'm', role: 'member' }, 'filament:manage')).toBe(true)
    expect(can({ id: 'a', role: 'admin', banned: true }, 'filament:view')).toBe(false)
    expect(can(null, 'filament:view')).toBe(false)
  })
})

describe('filament inventory with Postgres', { tags: ['integration'] }, () => {
  let db: ReturnType<typeof createDb>['db']
  let pool: ReturnType<typeof createDb>['pool']
  let ids: string[] = []
  let filamentIds: string[] = []
  async function add(input: Parameters<typeof createSpool>[1] = {}) {
    const id = await createSpool(db, {
      filament: {
        name: 'Fixture PETG',
        material: 'PETG',
        brand: 'Test',
        colorName: 'Black',
        colorHex: '#222222',
        nozzleTempC: 240,
        bedTempC: 80,
      },
      purchaseCost: 20,
      ...input,
    })
    ids.push(id)
    const spool = (await listSpools(db)).find((s) => s.id === id)!
    filamentIds.push(spool.filamentId)
    return spool
  }
  async function balance(id: string) {
    return (await listSpools(db)).find((s) => s.id === id)!.remainingG
  }
  async function cleanup() {
    await db.execute(sql`DELETE FROM print_requests WHERE id = ${REQUEST}`)
    await db.execute(sql`DELETE FROM print_runs WHERE model_id = ${MODEL}`)
    for (const id of ids) {
      await db.execute(sql`DELETE FROM filament_stock_changes WHERE spool_id = ${id}`)
      await db.execute(sql`DELETE FROM print_filament_usage WHERE spool_id = ${id}`)
      await db.execute(sql`DELETE FROM filament_spools WHERE id = ${id}`)
    }
    for (const id of new Set(filamentIds))
      await db.execute(sql`DELETE FROM filaments WHERE id = ${id}`)
    ids = []
    filamentIds = []
  }
  beforeAll(async () => {
    ;({ db, pool } = createDb(url))
    await db.execute(sql`DELETE FROM libraries WHERE id = ${LIB}`)
    await db.execute(
      sql`INSERT INTO libraries (id, name, kind, backend, path) VALUES (${LIB}, 'Filament Fixture', 'in_place', 'local', '/fixtures/filament')`,
    )
    await db.execute(
      sql`INSERT INTO models (id, library_id, path, name, slug, public_id, file_count, total_size) VALUES (${MODEL}, ${LIB}, 'filament', 'Test cube', 'filament-test', 'mdfilament01', 1, 100)`,
    )
  })
  beforeEach(cleanup)
  afterAll(async () => {
    await cleanup()
    await db.execute(sql`DELETE FROM libraries WHERE id = ${LIB}`)
    await pool.end()
  })
  it('starts partial spools, reuses specifications, and duplicates independently', async () => {
    const a = await add({ remainingG: 430, label: 'Roll 1', location: 'Dry box' })
    const b = await add({
      filament: undefined,
      filamentId: a.filamentId,
      remainingG: 1000,
      label: 'Roll 2',
    })
    expect(a.remainingG).toBe(430)
    expect(b.remainingG).toBe(1000)
    expect(b.lowStockG).toBe(100)
    expect(b.filamentId).toBe(a.filamentId)
    await measureSpool(db, a.id, 100, 'Measured')
    expect(await balance(b.id)).toBe(1000)
    const history = await spoolHistory(db, a.id)
    expect(history.map((h) => h.kind)).toContain('correction')
    expect(history.find((h) => h.kind === 'correction')!.amount_g).toBe(-330)
  })
  it('rejects invalid spool weights without leaving a new filament', async () => {
    await expect(
      createSpool(db, {
        filament: { name: 'Invalid fixture', material: 'PLA' },
        nominalWeightG: 0.001,
      }),
    ).rejects.toThrow('0.01')
    const result = await db.execute<{ count: number }>(
      sql`SELECT count(*)::int AS count FROM filaments WHERE name = 'Invalid fixture'`,
    )
    expect(result.rows[0]!.count).toBe(0)
  })
  it('keeps explicitly entered temperatures on a status-only edit', async () => {
    const a = await add()
    const { id } = await logPrint(db, {
      modelId: MODEL,
      nozzleTempC: 260,
      bedTempC: 90,
      filamentUsage: [{ spoolId: a.id, grams: 10 }],
    })
    await updatePrint(db, id, { status: 'partial' })
    const [print] = await listPrints(db, { modelId: MODEL })
    expect(print!.nozzleTempC).toBe(260)
    expect(print!.bedTempC).toBe(90)
  })
  it('records multiple spools, snapshots and automatic cost', async () => {
    const a = await add()
    const b = await add({ purchaseCost: 30 })
    const { id } = await logPrint(db, {
      modelId: MODEL,
      filamentUsage: [
        { spoolId: a.id, grams: 35 },
        { spoolId: b.id, grams: 8 },
        { spoolId: a.id, grams: 5 },
      ],
    })
    expect(await balance(a.id)).toBe(960)
    expect(await balance(b.id)).toBe(992)
    const [print] = await listPrints(db, { modelId: MODEL })
    expect(print!.filamentUsedG).toBe(48)
    expect(print!.filamentCost).toBe(1.04)
    expect(print!.filamentUsage).toHaveLength(2)
    await editFilament(db, a.filamentId, { name: 'Renamed', material: 'PLA' })
    await editSpool(db, a.id, { purchaseCost: 50 })
    const usage = (await getPrintUsage(db, [id])).get(id)!
    expect(usage.find((u) => u.spoolId === a.id)!.snapshot.name).toBe('Fixture PETG')
    await updatePrint(db, id, {
      filamentUsage: [
        { spoolId: a.id, grams: 50 },
        { spoolId: b.id, grams: 8 },
      ],
    })
    expect((await listPrints(db, { modelId: MODEL }))[0]!.filamentCost).toBe(1.24)
  })
  it.each(['success', 'partial', 'failed'] as const)(
    'deducts finished %s prints',
    async (status) => {
      const a = await add()
      await logPrint(db, { modelId: MODEL, status, filamentUsage: [{ spoolId: a.id, grams: 20 }] })
      expect(await balance(a.id)).toBe(980)
    },
  )
  it('only deducts an estimate on completion and reverses on reopening', async () => {
    const a = await add()
    const { id } = await logPrint(db, {
      modelId: MODEL,
      status: 'in_progress',
      filamentUsage: [{ spoolId: a.id, grams: 20 }],
    })
    expect(await balance(a.id)).toBe(1000)
    expect((await spoolPrints(db, a.id))[0]!.status).toBe('in_progress')
    await updatePrint(db, id, { status: 'failed' })
    expect(await balance(a.id)).toBe(980)
    await updatePrint(db, id, { status: 'failed' })
    expect(await balance(a.id)).toBe(980)
    await updatePrint(db, id, { status: 'in_progress' })
    expect(await balance(a.id)).toBe(1000)
  })
  it('preserves corrections across edits, reassignment and deletion', async () => {
    const a = await add()
    const b = await add()
    const { id } = await logPrint(db, {
      modelId: MODEL,
      filamentUsage: [{ spoolId: a.id, grams: 40 }],
    })
    await measureSpool(db, a.id, 900, 'Weighed')
    await updatePrint(db, id, { filamentUsage: [{ spoolId: a.id, grams: 50 }] })
    expect(await balance(a.id)).toBe(890)
    await updatePrint(db, id, { filamentUsage: [{ spoolId: b.id, grams: 30 }] })
    expect(await balance(a.id)).toBe(940)
    expect(await balance(b.id)).toBe(970)
    await deletePrint(db, id)
    expect(await balance(b.id)).toBe(1000)
    await deletePrint(db, id)
    expect(await balance(b.id)).toBe(1000)
  })
  it('rejects an overdraw without saving the print or deducting from its other spool', async () => {
    const a = await add({ remainingG: 10 })
    const b = await add({ remainingG: 50 })
    await expect(
      logPrint(db, {
        modelId: MODEL,
        filamentUsage: [
          { spoolId: b.id, grams: 5 },
          { spoolId: a.id, grams: 10.01 },
        ],
      }),
    ).rejects.toThrow('only 10 g remaining')
    expect(await listPrints(db, { modelId: MODEL })).toHaveLength(0)
    expect(await balance(a.id)).toBe(10)
    expect(await balance(b.id)).toBe(50)

    const print = await logPrint(db, {
      modelId: MODEL,
      filamentUsage: [{ spoolId: a.id, grams: 10 }],
    })
    expect(await balance(a.id)).toBe(0)
    await expect(
      updatePrint(db, print.id, { filamentUsage: [{ spoolId: a.id, grams: 10.01 }] }),
    ).rejects.toThrow('only 0 g remaining')
    expect(await balance(a.id)).toBe(0)
    expect((await getPrintUsage(db, [print.id])).get(print.id)?.[0]?.grams).toBe(10)
  })
  it('rejects concurrent ledger debits that together exceed the remaining stock', async () => {
    const spool = await add({ remainingG: 10 })
    const debit = () =>
      pool.query(
        `INSERT INTO filament_stock_changes (spool_id, amount_g, kind, reason)
         VALUES ($1, -6, 'correction', 'Fixture correction')`,
        [spool.id],
      )
    const results = await Promise.allSettled([debit(), debit()])
    expect(results).toContainEqual(
      expect.objectContaining({
        status: 'rejected',
        reason: expect.objectContaining({ constraint: 'filament_stock_balance_nonnegative' }),
      }),
    )
    expect(await balance(spool.id)).toBe(4)
  })
  it('shows the remaining grams when concurrent print logging would overdraw a spool', async () => {
    const spool = await add({ remainingG: 10 })
    const print = { modelId: MODEL, filamentUsage: [{ spoolId: spool.id, grams: 6 }] }
    const results = await Promise.allSettled([logPrint(db, print), logPrint(db, print)])
    expect(results).toContainEqual(
      expect.objectContaining({
        status: 'rejected',
        reason: expect.objectContaining({ message: expect.stringContaining('only 4 g remaining') }),
      }),
    )
    expect(await listPrints(db, { modelId: MODEL })).toHaveLength(1)
    expect(await balance(spool.id)).toBe(4)
  })
  it('counts empty active spools and clears the count after reweighing or archiving', async () => {
    const before = await countEmptySpools(db)
    const a = await add({ remainingG: 10 })
    const b = await add({ remainingG: 0 })
    const c = await add({ remainingG: 0 })
    const d = await add({ remainingG: 0 })
    await logPrint(db, { modelId: MODEL, filamentUsage: [{ spoolId: a.id, grams: 10 }] })
    expect(await countEmptySpools(db)).toBe(before + 4)
    await measureSpool(db, b.id, 50, 'Weighed')
    await archiveSpool(db, c.id, true)
    await archiveFilament(db, d.filamentId, true)
    expect(await countEmptySpools(db)).toBe(before + 1)
  })
  it('offers what is on hand once per filament, without empty or archived spools', async () => {
    const filament = { name: 'On Hand PLA+', brand: 'Test', material: 'PLA', colorHex: '#222222' }
    await add({ filament, remainingG: 300 })
    await add({ filament, remainingG: 450 })
    await add({ filament: { ...filament, colorHex: '#ffffff' }, remainingG: 0 })
    const spool = await add({ filament: { ...filament, colorHex: '#ff0000' } })
    await archiveSpool(db, spool.id, true)
    const retired = await add({ filament: { ...filament, colorHex: '#00ff00' } })
    await archiveFilament(db, retired.filamentId, true)
    const found = (await listFilamentsOnHand(db)).filter((f) => f.name === filament.name)
    expect(found).toEqual([{ ...filament, colorName: null, spools: 2, remainingG: 750 }])
  })
  it('handles missing prices, explicit costs and a return to automatic cost', async () => {
    const a = await add({ purchaseCost: null })
    const { id } = await logPrint(db, {
      modelId: MODEL,
      filamentUsage: [{ spoolId: a.id, grams: 20 }],
    })
    expect((await listPrints(db, { modelId: MODEL }))[0]!.filamentCost).toBeNull()
    await updatePrint(db, id, { filamentCost: 5, filamentCostManual: true })
    expect((await listPrints(db, { modelId: MODEL }))[0]!.filamentCost).toBe(5)
    await updatePrint(db, id, { filamentCostManual: false })
    expect((await listPrints(db, { modelId: MODEL }))[0]!.filamentCost).toBeNull()
  })
  it('rejects new use of archived spools but permits editing their existing usage', async () => {
    const a = await add()
    const run = await logPrint(db, {
      modelId: MODEL,
      filamentUsage: [{ spoolId: a.id, grams: 10 }],
    })
    await archiveSpool(db, a.id, true)
    await expect(
      logPrint(db, { modelId: MODEL, filamentUsage: [{ spoolId: a.id, grams: 5 }] }),
    ).rejects.toThrow('Archived')
    expect(await listPrints(db, { modelId: MODEL })).toHaveLength(1)
    await updatePrint(db, run.id, { filamentUsage: [{ spoolId: a.id, grams: 15 }] })
    expect(await balance(a.id)).toBe(985)
    await archiveSpool(db, a.id, false)
    await archiveFilament(db, a.filamentId, true)
    await expect(createSpool(db, { filamentId: a.filamentId })).rejects.toThrow('active filament')
  })
  it('serialises concurrent prints and concurrent retries of the same submission', async () => {
    const a = await add()
    const b = await add()
    const entries = [
      { spoolId: a.id, grams: 10 },
      { spoolId: b.id, grams: 20 },
    ]
    const key = crypto.randomUUID()
    const results = await Promise.all([
      logPrint(db, { modelId: MODEL, recordingKey: key, filamentUsage: entries }),
      logPrint(db, { modelId: MODEL, recordingKey: key, filamentUsage: entries }),
    ])
    expect(results[0]!.id).toBe(results[1]!.id)
    expect(await balance(a.id)).toBe(990)
    await Promise.all([
      logPrint(db, { modelId: MODEL, filamentUsage: entries }),
      logPrint(db, { modelId: MODEL, filamentUsage: [...entries].reverse() }),
    ])
    expect(await balance(a.id)).toBe(970)
    expect(await balance(b.id)).toBe(940)
    await Promise.all([
      updatePrint(db, results[0]!.id, { filamentUsage: [{ spoolId: a.id, grams: 30 }] }),
      updatePrint(db, results[0]!.id, { filamentUsage: [{ spoolId: a.id, grams: 30 }] }),
    ])
    expect(await balance(a.id)).toBe(950)
    expect(await balance(b.id)).toBe(960)
  })
  it('keeps spool-linked queue logs when reopening, even with zero grams', async () => {
    const a = await add()
    await db.execute(
      sql`INSERT INTO print_requests (id, model_id, title) VALUES (${REQUEST}, ${MODEL}, 'Cube')`,
    )
    await setRequestStatus(db, REQUEST, 'done')
    const [print] = await listPrints(db, { modelId: MODEL })
    await updatePrint(db, print!.id, { filamentUsage: [{ spoolId: a.id, grams: 0 }] })
    await setRequestStatus(db, REQUEST, 'requested')
    expect(await listPrints(db, { modelId: MODEL })).toHaveLength(1)
  })
  it('backs up and restores raw balances, links and snapshots without replay', async () => {
    const a = await add({ remainingG: 400 })
    const run = await logPrint(db, {
      modelId: MODEL,
      filamentUsage: [{ spoolId: a.id, grams: 30 }],
    })
    await measureSpool(db, a.id, 350, 'Weighed')
    const all = await db.transaction((tx) => exportFilamentInventory(tx), {
      isolationLevel: 'repeatable read',
    })
    const backup = {
      filaments: all.filaments.filter((f) => f.id === a.filamentId),
      spools: all.spools.filter((s) => s.id === a.id),
      changes: all.changes.filter((c) => c.spoolId === a.id),
      usage: all.usage.filter((u) => u.spoolId === a.id),
    }
    await db.execute(sql`DELETE FROM print_filament_usage WHERE spool_id = ${a.id}`)
    await db.execute(sql`DELETE FROM filament_stock_changes WHERE spool_id = ${a.id}`)
    await db.execute(sql`DELETE FROM filament_spools WHERE id = ${a.id}`)
    await db.execute(sql`DELETE FROM filaments WHERE id = ${a.filamentId}`)
    await restoreFilamentInventory(db, backup, new Map([[run.id, run.id]]))
    expect(await balance(a.id)).toBe(350)
    expect((await getPrintUsage(db, [run.id])).get(run.id)![0]!.snapshot.material).toBe('PETG')
    await measureSpool(db, a.id, 300, 'New measurement')
    await restoreFilamentInventory(db, backup, new Map([[run.id, run.id]]))
    expect(await balance(a.id)).toBe(300)
    await deletePrint(db, run.id)
    expect(await balance(a.id)).toBe(330)
  })
  it('restores a legacy negative balance to zero while keeping its history', async () => {
    const spool = await add({ remainingG: 10 })
    const all = await exportFilamentInventory(db)
    const [opening] = all.changes.filter((change) => change.spoolId === spool.id)
    await db.execute(sql`DELETE FROM filament_stock_changes WHERE spool_id = ${spool.id}`)
    await db.execute(sql`DELETE FROM filament_spools WHERE id = ${spool.id}`)
    await restoreFilamentInventory(db, {
      filaments: all.filaments.filter((f) => f.id === spool.filamentId),
      spools: all.spools.filter((s) => s.id === spool.id),
      changes: [
        {
          ...opening!,
          id: crypto.randomUUID(),
          amountG: '-16.25',
          kind: 'consumption',
          reason: 'Recorded print usage',
        },
        opening!,
      ],
      usage: [],
    })
    expect(await balance(spool.id)).toBe(0)
    expect((await spoolHistory(db, spool.id)).map((change) => change.amount_g)).toEqual(
      expect.arrayContaining([10, -16.25, 6.25]),
    )
  })
  it('remembers a barcode from the last roll that had it', async () => {
    const barcode = `T-${randomUUID()}`
    expect(await lookupFilamentCode(db, barcode)).toEqual({ kind: 'unknown', barcode })
    const first = await add({ barcode, purchaseCost: 20 })
    const second = await add({ filamentId: first.filamentId, barcode, purchaseCost: 25 })
    expect(await lookupFilamentCode(db, barcode)).toMatchObject({
      kind: 'product',
      spool: { id: second.id, purchaseCost: 25 },
    })

    // A newer roll of a filament no longer in use does not hide one that is.
    const retired = await add({ barcode })
    await archiveFilament(db, retired.filamentId, true)
    expect(await lookupFilamentCode(db, barcode)).toMatchObject({ spool: { id: second.id } })

    // Corrected on the spool, it stops being found there.
    await editSpool(db, second.id, { barcode: null })
    expect(await lookupFilamentCode(db, barcode)).toMatchObject({ spool: { id: first.id } })
  })
  it('puts a label on one spool only, and gives a spool one when it has none', async () => {
    const a = await add()
    expect(a.code).toBe(scannedSpoolCode(a.code!))
    const label = newSpoolCode()
    expect(await lookupFilamentCode(db, label)).toEqual({ kind: 'unused_label', code: label })
    const b = await add({ code: `https://prints.example.com/s/${label}` })
    expect(await lookupFilamentCode(db, label)).toMatchObject({
      kind: 'spool',
      spool: { id: b.id },
    })

    const before = (await listSpools(db)).length
    await expect(add({ code: label })).rejects.toThrow('already on another spool')
    await expect(editSpool(db, a.id, { code: label })).rejects.toThrow('already on another spool')
    await expect(editSpool(db, a.id, { code: 'nope' })).rejects.toThrow('not a PrintBench label')
    expect(await listSpools(db)).toHaveLength(before)

    // An edit that does not mention the code keeps it.
    await editSpool(db, a.id, { label: 'Renamed' })
    expect((await listSpools(db)).find((s) => s.id === a.id)!.code).toBe(a.code)
  })
  it('gives an old spool a code when its label is printed, and keeps it after that', async () => {
    const labelled = await add()
    const old = await add()
    await db.execute(sql`UPDATE filament_spools SET code = NULL WHERE id = ${old.id}`)
    const [one, two] = await Promise.all([
      spoolLabelCodes(db, [labelled.id, old.id]),
      spoolLabelCodes(db, [old.id]),
    ])
    expect(one[labelled.id]).toBe(labelled.code)
    expect(scannedSpoolCode(one[old.id]!)).toBe(one[old.id])
    expect(two[old.id]).toBe(one[old.id])
    expect(await spoolLabelCodes(db, [old.id])).toEqual(two)
  })
  it('puts a blank label on a spool you have, unless another has it', async () => {
    const [a, b] = [await add({ label: 'Kept', location: 'Shelf' }), await add()]
    const blanks = await blankSpoolCodes(db, 200)
    expect(new Set(blanks).size).toBe(200)
    await expect(blankSpoolCodes(db, 501)).rejects.toThrow('from 1 to 500')
    await attachSpoolLabel(db, a.id, blanks[0]!)
    expect(await lookupFilamentCode(db, blanks[0]!)).toMatchObject({
      spool: { id: a.id, label: 'Kept', location: 'Shelf', remainingG: 1000 },
    })
    await expect(attachSpoolLabel(db, b.id, blanks[0]!)).rejects.toThrow('already on another')
    await expect(attachSpoolLabel(db, b.id, '')).rejects.toThrow('Choose a label')
  })
  it('restores a spool whose label has since moved to another, without the label', async () => {
    const barcode = `T-${randomUUID()}`
    const a = await add({ barcode })
    const all = await db.transaction((tx) => exportFilamentInventory(tx), {
      isolationLevel: 'repeatable read',
    })
    const backup = {
      filaments: all.filaments.filter((f) => f.id === a.filamentId),
      spools: all.spools.filter((s) => s.id === a.id),
      changes: all.changes.filter((c) => c.spoolId === a.id),
      usage: [],
    }
    const remove = async () => {
      await db.execute(sql`DELETE FROM filament_stock_changes WHERE spool_id = ${a.id}`)
      await db.execute(sql`DELETE FROM filament_spools WHERE id = ${a.id}`)
    }
    const restored = async () => (await listSpools(db)).find((s) => s.id === a.id)
    await remove()
    await restoreFilamentInventory(db, backup)
    expect(await restored()).toMatchObject({ code: a.code, barcode })

    await remove()
    await add({ code: a.code })
    await restoreFilamentInventory(db, backup)
    expect(await restored()).toMatchObject({ code: null, barcode, remainingG: 1000 })
  })
  it('keeps catalogue links through edits and backups, and restores older backups', async () => {
    const VARIANT = 'ca7a0000-0000-4000-8000-0000000000aa'
    const SIZE = 'ca7a0000-0000-4000-8000-0000000000bb'
    const a = await add({
      filament: { name: 'Linked PETG', material: 'PETG', catalogVariantUuid: VARIANT },
      catalogSizeUuid: SIZE,
    })
    expect(a.filament.catalogVariantUuid).toBe(VARIANT)
    expect(a.catalogSizeUuid).toBe(SIZE)

    // A form that does not carry the link must not clear it.
    await editFilament(db, a.filamentId, { name: 'Renamed PETG', material: 'PETG' })
    await editSpool(db, a.id, { label: 'Relabelled' })
    let spool = (await listSpools(db)).find((s) => s.id === a.id)!
    expect(spool.filament.catalogVariantUuid).toBe(VARIANT)
    expect(spool.catalogSizeUuid).toBe(SIZE)
    // Clearing is explicit.
    await editFilament(db, a.filamentId, {
      name: 'Renamed PETG',
      material: 'PETG',
      catalogVariantUuid: null,
    })
    spool = (await listSpools(db)).find((s) => s.id === a.id)!
    expect(spool.filament.catalogVariantUuid).toBeNull()
    await expect(
      editFilament(db, a.filamentId, { name: 'X', material: 'PETG', catalogVariantUuid: 'nope' }),
    ).rejects.toThrow('catalogue entry')

    const all = await db.transaction((tx) => exportFilamentInventory(tx), {
      isolationLevel: 'repeatable read',
    })
    const backup = {
      filaments: all.filaments.filter((f) => f.id === a.filamentId),
      spools: all.spools.filter((s) => s.id === a.id),
      changes: all.changes.filter((c) => c.spoolId === a.id),
      usage: [],
    }
    expect(backup.spools[0]!.catalogSizeUuid).toBe(SIZE)
    // No catalogue row exists for these uuids, and none is needed: links are not foreign keys.
    for (const withLinks of [true, false]) {
      await db.execute(sql`DELETE FROM filament_stock_changes WHERE spool_id = ${a.id}`)
      await db.execute(sql`DELETE FROM filament_spools WHERE id = ${a.id}`)
      await db.execute(sql`DELETE FROM filaments WHERE id = ${a.filamentId}`)
      const input = withLinks
        ? backup
        : {
            ...backup,
            spools: backup.spools.map(({ catalogSizeUuid: _, ...rest }) => rest),
          }
      await restoreFilamentInventory(db, input)
      const restored = (await listSpools(db)).find((s) => s.id === a.id)!
      expect(restored.catalogSizeUuid).toBe(withLinks ? SIZE : null)
    }
  })
})
