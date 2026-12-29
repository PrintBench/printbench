// @covers PRINTER-002
import { randomUUID } from 'node:crypto'
import { eq, inArray } from 'drizzle-orm'
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDb, schema } from '@pb/db'
import { installLogCapture } from '../diagnostics/log-capture'
import { can } from '../policy/policy'
import {
  disconnectBambuMonitor,
  readBambuDashboard,
  readBambuMonitorSettings,
  readBambuWorkerConfig,
  setBambuPrinterSelection,
  writeBambuWorkerStatus,
} from './bambu-monitor'
import { listBambuCloudPrinters } from './bambu-cloud'
import { startBambuMonitorSignIn, verifyBambuMonitorSignIn } from './bambu-monitor-sign-in'

describe('Bambu status access', () => {
  it('lets members and admins read status and only admins configure it', () => {
    const user = { id: 'user', role: 'viewer' }
    expect(can(user, 'printhost:view-status')).toBe(false)
    expect(can({ ...user, role: 'member' }, 'printhost:view-status')).toBe(true)
    expect(can({ ...user, role: 'admin' }, 'printhost:view-status')).toBe(true)
    expect(can({ ...user, role: 'member' }, 'printhost:manage')).toBe(false)
    expect(can({ ...user, role: 'admin', banned: true }, 'printhost:view-status')).toBe(false)
  })
})

describe('the Bambu printer list', () => {
  const answering = (devices: unknown[]) => async () => ({
    status: 200,
    body: Buffer.from(JSON.stringify({ devices })),
  })

  it('refuses a list in which no printer can be read', async () => {
    const unreadable = [{ dev_id: 'not a serial' }, { serial: 'TESTPRINTER01' }]

    await expect(listBambuCloudPrinters('token', answering(unreadable))).rejects.toThrow(
      /unrecognised printer list/,
    )
  })

  it('keeps the printers it can read and accepts an account with none', async () => {
    const mixed = [{ dev_id: 'not a serial' }, { dev_id: 'TESTPRINTER01' }]

    expect(await listBambuCloudPrinters('token', answering(mixed))).toMatchObject([
      { serial: 'TESTPRINTER01' },
    ])
    expect(await listBambuCloudPrinters('token', answering([]))).toEqual([])
  })
})

describe('Bambu Cloud monitoring settings', { tags: ['integration'] }, () => {
  let db: ReturnType<typeof createDb>['db']
  let pool: ReturnType<typeof createDb>['pool']
  let fixturesCreated = false
  const admin = randomUUID()
  const member = randomUUID()
  const token = 'example-cloud-fixture-token'
  const serial = 'TESTPRINTER01'
  const provider = {
    beginBambuSignIn: async () =>
      ({
        state: 'verification',
        verification: { method: 'email', email: 'printer-user@example.test' },
      }) as const,
    finishBambuSignIn: async () => token,
    bambuMqttUsername: async () => 'u_371',
    listBambuCloudPrinters: async () => [
      { serial, name: 'Fixture printer', model: 'A1 mini', online: true },
    ],
  }

  /** Records that the worker process was last seen this long ago. */
  async function heartbeat(secondsAgo = 0) {
    const seenAt = new Date(Date.now() - secondsAgo * 1_000)
    await db
      .insert(schema.processStatus)
      .values({ source: 'worker', startedAt: seenAt, seenAt, info: {} })
      .onConflictDoUpdate({ target: schema.processStatus.source, set: { seenAt, info: {} } })
  }
  const forgetWorker = () =>
    db.delete(schema.processStatus).where(eq(schema.processStatus.source, 'worker'))

  /** Sign-ins are rate limited, and these tests make more than one admin would. */
  const forgetSignInAttempts = () =>
    db
      .delete(schema.verification)
      .where(eq(schema.verification.identifier, `printbench:makerworld:attempt:${admin}`))
  beforeEach(async () => {
    await forgetSignInAttempts()
  })

  beforeAll(async () => {
    ;({ db, pool } = createDb())
    const configured = await db
      .select({ id: schema.bambuCloudConnection.id })
      .from(schema.bambuCloudConnection)
      .limit(1)
    if (configured.length)
      throw new Error('Use a disposable database without a configured Bambu account.')
    vi.stubEnv('BETTER_AUTH_SECRET', 'bambu-monitor-only-test-secret')
    await db.insert(schema.user).values([
      { id: admin, name: 'Bambu admin fixture', email: `${admin}@example.test`, role: 'admin' },
      { id: member, name: 'Bambu member fixture', email: `${member}@example.test`, role: 'member' },
    ])
    fixturesCreated = true
    await heartbeat()
  })

  afterAll(async () => {
    if (fixturesCreated) {
      await disconnectBambuMonitor(db, admin)
      await forgetWorker()
      await db.delete(schema.user).where(inArray(schema.user.id, [admin, member]))
      await forgetSignInAttempts()
    }
    await pool?.end()
    vi.unstubAllEnvs()
  })

  it('opts in selected devices and keeps account credentials and serials server-side', async () => {
    await expect(
      startBambuMonitorSignIn(db, member, 'printer-user@example.test', 'password', provider),
    ).rejects.toThrow()
    const challenge = await startBambuMonitorSignIn(
      db,
      admin,
      'printer-user@example.test',
      'password',
      provider,
    )
    if (challenge.state !== 'verification') throw new Error('Expected a verification challenge')
    expect(JSON.stringify(challenge)).not.toContain('printer-user@example.test')
    await verifyBambuMonitorSignIn(db, admin, challenge.challengeId, '123456', provider)
    await expect(
      verifyBambuMonitorSignIn(db, admin, challenge.challengeId, '123456', provider),
    ).rejects.toThrow(/expired/)
    const settings = await readBambuMonitorSettings(db)
    expect(settings).toMatchObject({
      connected: true,
      devices: [{ name: 'Fixture printer', selected: false }],
    })
    expect(JSON.stringify(settings)).not.toContain(serial)
    expect(await readBambuDashboard(db)).toEqual([])
    const id = settings.devices[0]!.id
    await expect(setBambuPrinterSelection(db, member, id, true)).rejects.toThrow()
    await setBambuPrinterSelection(db, admin, id, true)
    const [account] = await db.select().from(schema.bambuCloudConnection)
    expect(account?.credentials).toMatch(/^v1\./)
    expect(account?.credentials).not.toContain(token)
    expect(await readBambuWorkerConfig(db)).toMatchObject({ token, printers: [{ id, serial }] })
    expect(await readBambuDashboard(db)).toMatchObject([
      { availability: 'waiting', snapshot: null },
    ])

    const reportAt = new Date()
    const snapshot = {
      state: 'printing',
      jobName: 'Current part',
      progress: 54,
      minutesRemaining: 23,
    } as const
    const temperatures = { nozzle: 219.7, nozzleTarget: 220, bed: 65, bedTarget: 65 }
    const row = {
      printerId: id,
      connectionGeneration: account!.generation,
      availability: 'online',
      snapshot,
      temperatures,
      reportAt,
      updatedAt: reportAt,
    } as const
    await writeBambuWorkerStatus(db, account!.generation, [
      { ...row, availability: 'broker-unreachable', snapshot: null, reportAt: null },
    ])
    expect(await readBambuMonitorSettings(db)).toMatchObject({
      brokerStatus: 'unreachable',
      signInRequired: false,
    })
    expect(settings.brokerStatus).toBe('inactive')
    await writeBambuWorkerStatus(db, randomUUID(), [row])
    expect(await readBambuDashboard(db)).toMatchObject([{ availability: 'waiting' }])
    await writeBambuWorkerStatus(db, account!.generation, [row])
    const dashboard = await readBambuDashboard(db)
    expect(dashboard).toMatchObject([{ availability: 'online', snapshot, temperatures }])
    expect((await readBambuMonitorSettings(db)).brokerStatus).toBe('connected')
    expect(JSON.stringify(dashboard)).not.toContain(serial)
    expect(JSON.stringify(dashboard)).not.toContain(token)
    // Readings from a printer no longer heard from are not current either.
    expect(await readBambuDashboard(db, new Date(reportAt.getTime() + 130_000))).toMatchObject([
      { availability: 'stale', snapshot: null, temperatures: null },
    ])
    await writeBambuWorkerStatus(db, account!.generation, [
      { ...row, availability: 'broker-unreachable' },
    ])
    expect(await readBambuDashboard(db)).toMatchObject([{ availability: 'stale', snapshot: null }])
    await writeBambuWorkerStatus(db, account!.generation, [
      { ...row, availability: 'broker-disconnected' },
    ])
    expect((await readBambuMonitorSettings(db)).brokerStatus).toBe('reconnecting')
    expect(await readBambuDashboard(db)).toMatchObject([{ availability: 'stale', snapshot: null }])
    // A worker that has stopped can no longer vouch for what it last recorded.
    await writeBambuWorkerStatus(db, account!.generation, [
      {
        ...row,
        availability: 'broker-unreachable',
        updatedAt: new Date(reportAt.getTime() - 100_000),
      },
    ])
    expect((await readBambuMonitorSettings(db)).brokerStatus).toBe('worker-stopped')
    await writeBambuWorkerStatus(db, account!.generation, [
      { ...row, availability: 'sign-in-required' },
    ])
    expect(await readBambuDashboard(db)).toMatchObject([
      { availability: 'sign-in-required', snapshot: null },
    ])
    expect((await readBambuMonitorSettings(db)).signInRequired).toBe(true)
    await disconnectBambuMonitor(db, admin)
    expect(await readBambuDashboard(db)).toEqual([])
    expect(await readBambuWorkerConfig(db)).toBeUndefined()
  })

  it('keeps printer selections when a reconnect lists none, but not across accounts', async () => {
    const signedIn = {
      ...provider,
      beginBambuSignIn: async () => ({ state: 'authenticated', token }) as const,
    }
    const connect = (changes: Partial<typeof signedIn> = {}) =>
      startBambuMonitorSignIn(db, admin, 'printer-user@example.test', 'password', {
        ...signedIn,
        ...changes,
      })
    await connect()
    const id = (await readBambuMonitorSettings(db)).devices[0]!.id
    await setBambuPrinterSelection(db, admin, id, true)

    await connect({ listBambuCloudPrinters: async () => [] })
    expect((await readBambuMonitorSettings(db)).devices).toMatchObject([{ id, selected: true }])

    await connect({
      bambuMqttUsername: async () => 'u_999',
      listBambuCloudPrinters: async () => [],
    })
    expect((await readBambuMonitorSettings(db)).devices).toEqual([])
  })

  it('relies on the worker heartbeat until the monitor has recorded a status', async () => {
    const status = async () => (await readBambuMonitorSettings(db)).brokerStatus
    await disconnectBambuMonitor(db, admin)
    // Before there is an account, so an admin learns this before signing in.
    await forgetWorker()
    expect(await status()).toBe('worker-stopped')
    await heartbeat(300)
    expect(await status()).toBe('worker-stopped')
    await heartbeat()
    expect(await status()).toBe('inactive')

    await startBambuMonitorSignIn(db, admin, 'printer-user@example.test', 'password', {
      ...provider,
      beginBambuSignIn: async () => ({ state: 'authenticated', token }),
    })
    const id = (await readBambuMonitorSettings(db)).devices[0]!.id
    await setBambuPrinterSelection(db, admin, id, true)
    expect(await status()).toBe('waiting')
    await heartbeat(300)
    expect(await status()).toBe('worker-stopped')

    // Once the monitor records a status, that says more than the process heartbeat.
    const [account] = await db.select().from(schema.bambuCloudConnection)
    await writeBambuWorkerStatus(db, account!.generation, [
      {
        printerId: id,
        connectionGeneration: account!.generation,
        availability: 'online',
        snapshot: null,
        reportAt: new Date(),
        updatedAt: new Date(),
      },
    ])
    expect(await status()).toBe('connected')
  })

  it('says so when a running worker records nothing for a selected printer', async () => {
    const later = new Date(Date.now() + 100_000)
    const status = async (now?: Date) => (await readBambuMonitorSettings(db, now)).brokerStatus
    await disconnectBambuMonitor(db, admin)
    await startBambuMonitorSignIn(db, admin, 'printer-user@example.test', 'password', {
      ...provider,
      beginBambuSignIn: async () => ({ state: 'authenticated', token }),
    })
    const id = (await readBambuMonitorSettings(db)).devices[0]!.id
    await heartbeat()
    await setBambuPrinterSelection(db, admin, id, true)
    expect(await status()).toBe('waiting')
    expect(await status(later)).toBe('not-reporting')
    await heartbeat(100)
    expect(await status(later)).toBe('worker-stopped')
  })

  it('sees at once that a worker has shut down', async () => {
    await disconnectBambuMonitor(db, admin)
    await forgetWorker()
    const capture = installLogCapture({ role: 'worker' })
    const status = async () => (await readBambuMonitorSettings(db)).brokerStatus
    await expect.poll(status).toBe('inactive')

    await capture.retire()

    expect(await status()).toBe('worker-stopped')
  })

  it('keeps a selected printer Bambu stops listing until an admin unticks it', async () => {
    const listed = (...serials: string[]) => ({
      ...provider,
      beginBambuSignIn: async () => ({ state: 'authenticated', token }) as const,
      listBambuCloudPrinters: async () =>
        serials.map((value) => ({ serial: value, name: value, model: 'A1 mini', online: true })),
    })
    const connect = (...serials: string[]) =>
      startBambuMonitorSignIn(
        db,
        admin,
        'printer-user@example.test',
        'password',
        listed(...serials),
      )
    const devices = async () => (await readBambuMonitorSettings(db)).devices
    await disconnectBambuMonitor(db, admin)
    await heartbeat()
    await connect('KEPTPRINTER1', 'OTHERPRINTER', 'SPAREPRINTER')
    const [kept, other] = await devices()
    await setBambuPrinterSelection(db, admin, kept!.id, true)
    await setBambuPrinterSelection(db, admin, other!.id, true)

    // Sold, or unreadable: either way its selection is not Bambu's to remove.
    await connect('OTHERPRINTER')
    expect(await devices()).toMatchObject([
      { name: 'KEPTPRINTER1', selected: true, missing: true },
      { name: 'OTHERPRINTER', selected: true, missing: false },
    ])

    // Bambu refuses reports for a printer that has left the account.
    const [account] = await db.select().from(schema.bambuCloudConnection)
    const row = { connectionGeneration: account!.generation, snapshot: null, reportAt: null }
    await writeBambuWorkerStatus(db, account!.generation, [
      { ...row, printerId: kept!.id, availability: 'sign-in-required', updatedAt: new Date() },
      { ...row, printerId: other!.id, availability: 'online', updatedAt: new Date() },
    ])
    expect(await readBambuMonitorSettings(db)).toMatchObject({
      signInRequired: false,
      brokerStatus: 'connected',
    })
    expect(await readBambuDashboard(db)).toMatchObject([
      { name: 'KEPTPRINTER1', availability: 'waiting' },
      { name: 'OTHERPRINTER', availability: 'online' },
    ])

    // With no listed printer left to vouch for the sign-in, it is in question.
    await setBambuPrinterSelection(db, admin, other!.id, false)
    expect((await readBambuMonitorSettings(db)).signInRequired).toBe(true)

    await connect('KEPTPRINTER1', 'OTHERPRINTER')
    expect(await devices()).toMatchObject([{ missing: false }, { missing: false }])

    await connect('OTHERPRINTER')
    await setBambuPrinterSelection(db, admin, kept!.id, false)
    expect(await devices()).toMatchObject([{ name: 'OTHERPRINTER' }])
  })
})
