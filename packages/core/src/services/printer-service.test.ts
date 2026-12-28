// @covers PRINTER-001 PRINTER-004 DEMO-001
import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDb, schema } from '@pb/db'
import { readBambuPrinterReport, setBambuPrinterSelection } from './bambu-monitor'
import { listPrints, logPrint, printSuggestions, updatePrint } from './print-service'
import { listPrinterChoices, probePrinter, sendModelFileToPrinter } from './printer-send-service'
import {
  PrinterValidationError,
  createPrinters,
  deletePrinter,
  listManagedPrinters,
  mergeMonitoredPrinter,
  updatePrinter,
} from './printer-service'
import { createRequest, getRequest, setRequestStatus } from './request-service'

const admin = randomUUID()
const library = randomUUID()
const model = randomUUID()
const SERIALS = ['printer-test-1', 'printer-test-2']

describe('the printer list', { tags: ['integration'] }, () => {
  let pool: ReturnType<typeof createDb>['pool']
  let db: ReturnType<typeof createDb>['db']

  async function clear() {
    await db.delete(schema.printRequests).where(eq(schema.printRequests.createdBy, admin))
    await db.delete(schema.printRuns).where(eq(schema.printRuns.modelId, model))
    await db.delete(schema.printHosts)
    await db.delete(schema.bambuCloudConnection)
    for (const serial of SERIALS) {
      await db.delete(schema.bambuCloudPrinters).where(eq(schema.bambuCloudPrinters.serial, serial))
    }
  }

  beforeAll(async () => {
    ;({ pool, db } = createDb(process.env.DATABASE_URL))
    await db
      .insert(schema.user)
      .values({ id: admin, name: 'Farmer', email: `${admin}@example.test`, role: 'admin' })
    await db.insert(schema.libraries).values({ id: library, name: library, path: '/printers' })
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
    await db.delete(schema.user).where(eq(schema.user.id, admin))
    await pool.end()
  })

  const add = async (name: string) => (await createPrinters(db, { name }))[0]!.id
  const named = async (name: string) =>
    (await listManagedPrinters(db)).find((printer) => printer.name === name)
  const prints = () => listPrints(db, { modelId: model })

  /** A printer on the Bambu account, chosen to be shown on the Dashboard. */
  async function follow(serial: string, name: string) {
    await db
      .insert(schema.bambuCloudConnection)
      .values({ id: 'instance', mqttUsername: 'printer-test' })
      .onConflictDoNothing()
    const [device] = await db
      .insert(schema.bambuCloudPrinters)
      .values({ serial, name, model: 'Bambu Lab A1 mini' })
      .returning()
    await setBambuPrinterSelection(db, admin, device!.id, true)
    return device!.id
  }

  it('takes a printer with no address, and never offers to send it a file', async () => {
    const [printer] = await createPrinters(db, {
      name: ' Garage ',
      manufacturer: 'Creality',
      model: 'Ender 3',
      endpoint: ' ',
    })
    await createPrinters(db, {
      name: 'Voron',
      endpoint: 'http://v.invalid/',
      protocol: 'moonraker',
    })

    expect(await named('Garage')).toMatchObject({
      manufacturer: 'Creality',
      model: 'Ender 3',
      kind: 'reference',
      endpoint: null,
    })
    expect((await listPrinterChoices(db)).map(({ name }) => name)).toEqual(['Voron'])
    expect(await probePrinter(db, printer!.id)).toBe('no-connection')
    expect(
      await sendModelFileToPrinter(db, {
        fileId: randomUUID(),
        hostId: printer!.id,
        startPrint: false,
      }),
    ).toMatchObject({ attempted: false, error: expect.stringContaining('no network address') })
  })

  it('adds several of one model, numbering past names already in use', async () => {
    await add('p1s 2')
    const added = await createPrinters(db, { name: 'P1S', model: 'P1S' }, 3)
    expect(added.map(({ name }) => name)).toEqual(['P1S 1', 'P1S 3', 'P1S 4'])

    await createPrinters(db, { name: 'P1S' }, 8)
    // As a person would order them, not "P1S 1, P1S 10, P1S 2".
    const order = (await listManagedPrinters(db)).map(({ name }) => name)
    expect(order.slice(0, 3)).toEqual(['P1S 1', 'p1s 2', 'P1S 3'])
    expect(order.at(-1)).toBe('P1S 12')

    const connected = { name: 'X', endpoint: 'http://x.invalid', protocol: 'octoprint' } as const
    await expect(createPrinters(db, connected, 2)).rejects.toThrow(/one at a time/)
  })

  it('refuses a second printer of the same name, and an address it could not use', async () => {
    const id = await add('Workshop')
    const other = await add('Garage')
    await expect(add('workshop ')).rejects.toBeInstanceOf(PrinterValidationError)
    await expect(updatePrinter(db, other, { name: 'WORKSHOP' })).rejects.toThrow(/already have/)
    expect(await updatePrinter(db, id, { name: 'workshop' })).toBe(true)
    await expect(
      createPrinters(db, { name: 'Y', endpoint: 'ftp://y', protocol: 'octoprint' }),
    ).rejects.toThrow(/http/)
  })

  it('lets a demo visitor list printers, but never give one an address', async () => {
    vi.stubEnv('PRINTBENCH_DEMO', '1')
    try {
      const address = { endpoint: 'http://192.168.1.42', protocol: 'octoprint' } as const
      const created = await createPrinters(db, { name: 'P1S', model: 'P1S' }, 3)
      const { id } = created[0]!
      expect(await updatePrinter(db, id, { name: 'Front P1S' })).toBe(true)

      await expect(createPrinters(db, { name: 'Probe', ...address })).rejects.toThrow(
        PrinterValidationError,
      )
      await expect(updatePrinter(db, id, { name: 'Front P1S', ...address })).rejects.toThrow(
        PrinterValidationError,
      )

      const listed = await listManagedPrinters(db)
      expect(listed.map(({ name, endpoint }) => [name, endpoint])).toEqual([
        ['Front P1S', null],
        ['P1S 2', null],
        ['P1S 3', null],
      ])
      expect(await deletePrinter(db, id)).toEqual({ name: 'Front P1S' })
    } finally {
      vi.unstubAllEnvs()
    }
  })

  it('forgets the key and when it last answered once the address is taken away', async () => {
    const [printer] = await createPrinters(db, {
      name: 'Pi',
      endpoint: 'http://pi.invalid',
      protocol: 'octoprint',
    })
    await db
      .update(schema.printHosts)
      .set({ credentials: 'stored', lastSeenOk: new Date() })
      .where(eq(schema.printHosts.id, printer!.id))

    await updatePrinter(db, printer!.id, {
      name: 'Pi 4',
      endpoint: 'http://pi.invalid',
      protocol: 'octoprint',
    })
    expect(await named('Pi 4')).toMatchObject({ hasApiKey: true, lastSeenOk: expect.any(Date) })
    await updatePrinter(db, printer!.id, { name: 'Pi 4' })
    expect(await named('Pi 4')).toMatchObject({
      kind: 'reference',
      hasApiKey: false,
      protocol: null,
      lastSeenOk: null,
    })
  })

  it('claims prints logged under its name before it was added, and those logged after', async () => {
    await logPrint(db, { modelId: model, printerName: 'garage' })
    await logPrint(db, { modelId: model, printerName: 'Somewhere else' })
    const id = await add('Garage')
    await logPrint(db, { modelId: model, printerName: ' GARAGE ' })
    const { id: picked } = await logPrint(db, { modelId: model, printerId: id })
    expect(await named('Garage')).toMatchObject({ prints: 3 })
    expect(await listPrints(db, { printerId: id })).toHaveLength(3)

    // Editing something else leaves the printer be; naming another one moves it.
    await updatePrint(db, picked, { rating: 4 })
    expect((await listPrints(db, { id: picked }))[0]).toMatchObject({ printerId: id })
    await updatePrint(db, picked, { printerName: 'Borrowed' })
    expect((await listPrints(db, { id: picked }))[0]).toMatchObject({
      printerId: null,
      printerName: 'Borrowed',
    })
    await expect(logPrint(db, { modelId: model, printerId: randomUUID() })).rejects.toThrow(
      /no longer set up/,
    )
  })

  it('carries a new name into the queue and history, and leaves it there when removed', async () => {
    const id = await add('Old name')
    const { id: request } = await createRequest(
      db,
      { title: 'Thing', modelId: model, printerId: id },
      admin,
    )
    await setRequestStatus(db, request, 'printing')
    expect(await named('Old name')).toMatchObject({ openRequests: 1, prints: 0 })
    await setRequestStatus(db, request, 'done')

    await updatePrinter(db, id, { name: 'New name' })
    expect(await named('New name')).toMatchObject({ openRequests: 0, prints: 1 })
    expect(await prints()).toMatchObject([{ printerId: id, printerName: 'New name' }])

    expect(await deletePrinter(db, id)).toEqual({ name: 'New name' })
    expect(await prints()).toMatchObject([{ printerId: null, printerName: 'New name' }])
    expect((await getRequest(db, request))?.printer).toEqual({ id: null, name: 'New name' })

    // The rename must not make the queue think somebody edited the print it logged.
    await setRequestStatus(db, request, 'requested')
    expect(await prints()).toEqual([])
  })

  it('suggests every printer, but only fills in one that has been used', async () => {
    await add('Alpha')
    await add('Beta')
    const before = await printSuggestions(db)
    expect(before.printers).toEqual(expect.arrayContaining(['Alpha', 'Beta']))
    await logPrint(db, { modelId: model, printerName: 'Beta' })
    const { printers } = await printSuggestions(db)
    expect(printers.indexOf('Beta')).toBeLessThan(printers.indexOf('Alpha'))
  })

  it('lists a followed Bambu printer once, however often it is hidden and shown', async () => {
    const mine = await add('Desk mini')
    const device = await follow(SERIALS[0]!, 'desk mini')
    await follow(SERIALS[1]!, 'Shelf mini')

    expect(await named('Desk mini')).toMatchObject({ id: mine, kind: 'bambu', model: 'A1 Mini' })
    expect(await named('Shelf mini')).toMatchObject({ kind: 'bambu', manufacturer: 'Bambu Lab' })
    await expect(deletePrinter(db, mine)).rejects.toThrow(/Bambu Cloud/)
    expect(await readBambuPrinterReport(db, mine)).toMatchObject({ id: device })

    await setBambuPrinterSelection(db, admin, device, false)
    expect(await named('Desk mini')).toMatchObject({ id: mine, kind: 'reference' })
    expect(await readBambuPrinterReport(db, mine)).toBeNull()
    await setBambuPrinterSelection(db, admin, device, true)
    expect(await listManagedPrinters(db)).toHaveLength(2)
  })

  it('combines a printer added by hand with its Bambu Cloud entry', async () => {
    const mine = await add('Workshop mini')
    await follow(SERIALS[0]!, '3DP-030-123')
    const cloud = (await named('3DP-030-123'))!.id
    await logPrint(db, { modelId: model, printerId: cloud })
    const { id: request } = await createRequest(db, { title: 'Clip', printerId: cloud }, admin)

    await expect(mergeMonitoredPrinter(db, cloud, mine)).rejects.toThrow(/followed through/)
    await mergeMonitoredPrinter(db, mine, cloud)

    expect(await listManagedPrinters(db)).toMatchObject([
      { id: mine, name: 'Workshop mini', kind: 'bambu', openRequests: 1, prints: 1 },
    ])
    expect(await prints()).toMatchObject([{ printerName: 'Workshop mini' }])
    expect((await getRequest(db, request))?.printer).toEqual({ id: mine, name: 'Workshop mini' })
  })
})
