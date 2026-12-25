// @covers PRINTER-005
import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { createDb, schema } from '@pb/db'
import {
  listPrinterMaintenance,
  recordMaintenance,
  setMaintenanceSkipped,
  undoMaintenance,
} from './maintenance-service'
import { logPrint, type PrintEntry } from './print-service'
import { createPrinters, mergeMonitoredPrinter, updatePrinter } from './printer-service'

const person = randomUUID()
const other = randomUUID()
const library = randomUUID()
const model = randomUUID()
const SERIAL = 'maintenance-test'
const DAY = 86_400_000
const P1S = { name: 'P1S', manufacturer: 'Bambu Lab', model: 'P1S' }

describe('printer maintenance', { tags: ['integration'] }, () => {
  let pool: ReturnType<typeof createDb>['pool']
  let db: ReturnType<typeof createDb>['db']
  const ago = (days: number) => new Date(Date.now() - days * DAY)

  async function clear() {
    await db.delete(schema.printRuns).where(eq(schema.printRuns.modelId, model))
    await db.delete(schema.printHosts)
    await db.delete(schema.bambuCloudPrinters).where(eq(schema.bambuCloudPrinters.serial, SERIAL))
  }

  beforeAll(async () => {
    ;({ pool, db } = createDb(process.env.DATABASE_URL))
    await db.insert(schema.user).values([
      { id: person, name: 'Sam', email: `${person}@example.test`, role: 'member' },
      { id: other, name: 'Priya', email: `${other}@example.test`, role: 'member' },
    ])
    await db.insert(schema.libraries).values({ id: library, name: library, path: '/upkeep' })
    await db.execute(sql`
      INSERT INTO models (id, library_id, path, name, slug, public_id, file_count, total_size)
      VALUES (${model}, ${library}, 'p', 'Printed thing', ${'p-' + model},
              ${'mdp' + model.slice(0, 8)}, 1, 1)`)
  })

  beforeEach(clear)

  afterAll(async () => {
    await clear()
    await db.delete(schema.models).where(eq(schema.models.id, model))
    await db.delete(schema.libraries).where(eq(schema.libraries.id, library))
    await db.delete(schema.user).where(eq(schema.user.id, person))
    await db.delete(schema.user).where(eq(schema.user.id, other))
    await pool.end()
  })

  /** A printer whose maintenance has been counted for this many days. */
  async function add(days: number, input: Parameters<typeof createPrinters>[1] = P1S) {
    const [printer] = await createPrinters(db, input)
    await db
      .update(schema.printHosts)
      .set({ maintenanceSince: ago(days) })
      .where(eq(schema.printHosts.id, printer!.id))
    return printer!.id
  }
  const print = (printerId: string, entry: Partial<PrintEntry>) =>
    logPrint(db, { modelId: model, printerId, finishedAt: ago(1), ...entry })
  const read = async (id: string) =>
    (await listPrinterMaintenance(db)).find((printer) => printer.id === id)!
  const task = async (id: string, taskId: string) =>
    (await read(id)).tasks.find((candidate) => candidate.id === taskId)!

  it('has nothing due on a new printer, and says when it knows no schedule', async () => {
    const id = await add(0)
    const unknown = await add(400, { name: 'Ender', manufacturer: 'Creality', model: 'Ender 3' })
    expect(await read(id)).toMatchObject({ due: 0, schedule: { publisher: 'Bambu Lab' } })
    expect((await read(id)).tasks.length).toBeGreaterThan(0)
    expect(await read(unknown)).toMatchObject({ due: 0, schedule: null, tasks: [] })
  })

  it('starts the count again when a task is recorded, and picks up again if that is undone', async () => {
    const id = await add(40)
    const before = await read(id)
    const due = before.tasks.find(({ status }) => status === 'due')!
    const { tasks } = await recordMaintenance(db, {
      printerId: id,
      taskIds: [due.id],
      userId: person,
    })
    expect(tasks).toEqual([due.name])

    const recorded = await task(id, due.id)
    expect(recorded).toMatchObject({ status: 'ok', lastDone: { userName: 'Sam' } })
    expect((await read(id)).due).toBe(before.due - 1)

    // Someone else's record is not theirs to take back.
    expect(await undoMaintenance(db, recorded.lastDone!.id, other)).toBeNull()
    expect(await undoMaintenance(db, recorded.lastDone!.id, person)).not.toBeNull()
    expect(await task(id, due.id)).toMatchObject({ status: 'due', lastDone: null })
  })

  it('goes by the date the work was done, not the date it was recorded', async () => {
    const id = await add(0)
    const weekly = (await read(id)).tasks.find(({ intervals }) => intervals.includes('Every week'))!
    const record = (doneAt: Date) =>
      recordMaintenance(db, { printerId: id, taskIds: [weekly.id], userId: person, doneAt })
    await record(ago(10))
    expect((await task(id, weekly.id)).status).toBe('due')
    await record(ago(2))
    expect((await task(id, weekly.id)).status).toBe('ok')
    await expect(record(ago(-1))).rejects.toThrow(/ahead of time/)
  })

  it('counts filament from the prints on that printer since the task was last done', async () => {
    const id = await add(20)
    const twin = await add(20, { ...P1S, name: 'P1S twin' })
    const cutter = 'filament-cutter-check'
    expect((await read(id)).usageUnknown).toBe(true)

    await print(id, { material: 'PLA', filamentUsedG: 9000, finishedAt: ago(25) })
    await print(id, { material: 'PLA', filamentUsedG: 9000, status: 'in_progress' })
    expect((await task(id, cutter)).status).toBe('ok')

    await print(id, { material: 'PLA', filamentUsedG: 4000 })
    await print(id, { material: 'PLA', filamentUsedG: 9000, status: 'failed' })
    expect((await task(id, cutter)).status).toBe('due')
    expect((await read(id)).usageUnknown).toBe(false)
    expect((await task(twin, cutter)).status).toBe('ok')

    await recordMaintenance(db, { printerId: id, taskIds: [cutter], userId: person })
    expect((await task(id, cutter)).status).toBe('ok')
  })

  it('leaves out a task the printer does not need, until it is wanted again', async () => {
    const id = await add(40)
    const { due, tasks } = await read(id)
    const first = tasks.find(({ status }) => status === 'due')!
    await setMaintenanceSkipped(db, id, first.id, true)
    expect(await read(id)).toMatchObject({ due: due - 1 })
    await setMaintenanceSkipped(db, id, first.id, false)
    expect(await read(id)).toMatchObject({ due })
    await expect(setMaintenanceSkipped(db, id, 'no-such-task', true)).rejects.toThrow(/any more/)
  })

  it('starts counting when a printer is given a model, not when it was listed', async () => {
    const id = await add(400, { name: 'Printer' })
    await updatePrinter(db, id, { ...P1S, name: 'Printer' })
    expect(await read(id)).toMatchObject({ due: 0, schedule: { publisher: 'Bambu Lab' } })

    // Renaming it changes nothing about its upkeep.
    const old = await add(400)
    const { due } = await read(old)
    expect(due).toBeGreaterThan(0)
    await updatePrinter(db, old, { ...P1S, name: 'Renamed' })
    expect((await read(old)).due).toBe(due)
  })

  it('keeps both records when two entries for one printer are combined', async () => {
    const keep = await add(5)
    const followed = await add(5, { ...P1S, name: 'From Bambu' })
    await db.insert(schema.bambuCloudPrinters).values({ serial: SERIAL, name: 'x', selected: true })
    await db
      .update(schema.printHosts)
      .set({ bambuSerial: SERIAL })
      .where(eq(schema.printHosts.id, followed))
    const taskId = (await read(keep)).tasks[0]!.id
    const skippedId = (await read(keep)).tasks[1]!.id
    await recordMaintenance(db, { printerId: followed, taskIds: [taskId], userId: person })
    await setMaintenanceSkipped(db, followed, skippedId, true)

    await mergeMonitoredPrinter(db, keep, followed)
    expect((await task(keep, taskId)).lastDone).toMatchObject({ userName: 'Sam' })
    expect((await task(keep, skippedId)).skipped).toBe(true)
  })
})
