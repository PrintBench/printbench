// @covers PRINTER-002 PRINTER-006
import { randomUUID } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { setTimeout as delay } from 'node:timers/promises'
import { eq, sql } from 'drizzle-orm'
import type { MqttClient } from 'mqtt'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import {
  disconnectBambuMonitor,
  readBambuDashboard,
  readBambuMonitorSettings,
  setBambuPrinterSelection,
} from '@pb/core/bambu-monitor'
import { startBambuMonitorSignIn } from '@pb/core/bambu-monitor-sign-in'
import { forgetWebhookInterest } from '@pb/core'
import { createDb, schema } from '@pb/db'
import {
  claimSnapshot,
  handleReport,
  publishedSnapshot,
  startBambuMonitor,
  type Printer,
} from './monitor'

const START = Date.parse('2026-01-01T00:00:00Z')
const at = (seconds: number) => new Date(START + seconds * 1_000)

function printer(): Printer {
  return {
    id: 'printer',
    serial: 'SERIAL123',
    availability: 'waiting',
    status: null,
    reportAt: null,
    temperatures: null,
    temperaturesAt: null,
    snapshotDue: null,
    finished: null,
    changed: false,
    offline: false,
    job: null,
    events: [],
  }
}

function report(target: Printer, seconds: number, fields: Record<string, unknown>) {
  const payload = JSON.stringify({ print: { command: 'push_status', ...fields } })
  handleReport(target, Buffer.from(payload), at(seconds))
}

const printing = {
  msg: 0,
  gcode_state: 'RUNNING',
  subtask_name: 'Example part',
  mc_percent: 40,
  mc_remaining_time: 90,
}

describe('following a Bambu print', () => {
  it('keeps a paused print current while only temperatures are reported', () => {
    const target = printer()
    report(target, 0, printing)
    report(target, 1, { msg: 1, gcode_state: 'PAUSE' })
    for (let seconds = 60; seconds <= 600; seconds += 60) {
      report(target, seconds, { msg: 1, nozzle_temper: 200 })
    }

    expect(target.reportAt).toEqual(at(600))
    expect(target.availability).toBe('online')
    expect(target.status).toMatchObject({ state: 'paused', subtaskName: 'Example part' })
  })

  it('keeps each temperature until a report changes it, and forgets them after a silence', () => {
    const target = printer()
    report(target, 0, {
      ...printing,
      nozzle_temper: 218,
      nozzle_target_temper: 220,
      bed_temper: 65,
      bed_target_temper: 65,
    })
    report(target, 1, { msg: 1, nozzle_temper: 220 })
    expect(target.temperatures).toEqual({ nozzle: 220, nozzleTarget: 220, bed: 65, bedTarget: 65 })

    // A target may have changed unheard, so only what this report says is known.
    report(target, 600, { msg: 1, bed_temper: 40 })
    expect(target.temperatures).toEqual({
      nozzle: null,
      nozzleTarget: null,
      bed: 40,
      bedTarget: null,
    })

    const offline = JSON.stringify({ event: { event: 'client.disconnected' } })
    handleReport(target, Buffer.from(offline), at(601))
    expect(target.temperatures).toBeNull()
  })

  it('asks for a snapshot when a long silence leaves only part of the status', () => {
    const target = printer()
    const asked = new Map<string, number>()
    report(target, 0, printing)
    report(target, 600, { msg: 1, mc_percent: 41 })

    expect(claimSnapshot(target, asked, at(615).getTime())).toBe(true)
    report(target, 616, { ...printing, mc_percent: 41 })
    expect(target.availability).toBe('online')
    expect(target.status).toMatchObject({ state: 'printing', subtaskName: 'Example part' })
    expect(claimSnapshot(target, asked, at(2_000).getTime())).toBe(false)
  })

  it('asks again, at a gentle pace, when a snapshot goes unanswered', () => {
    const target = printer()
    const asked = new Map<string, number>()
    report(target, 0, { msg: 1, mc_percent: 41 })

    expect(claimSnapshot(target, asked, at(15).getTime())).toBe(true)
    report(target, 30, { msg: 1, mc_percent: 42 })
    expect(claimSnapshot(target, asked, at(200).getTime())).toBe(false)
    expect(claimSnapshot(target, asked, at(315).getTime())).toBe(true)
  })

  it('leaves five minutes between requests, even when the printer reconnects', () => {
    const target = printer()
    const asked = new Map<string, number>()
    report(target, 0, { msg: 1, mc_percent: 41 })
    expect(claimSnapshot(target, asked, at(15).getTime())).toBe(true)
    report(target, 20, printing)
    const reconnected = JSON.stringify({ event: { event: 'client.connected' } })
    handleReport(target, Buffer.from(reconnected), at(100))

    expect(claimSnapshot(target, asked, at(314).getTime())).toBe(false)
    expect(claimSnapshot(target, asked, at(315).getTime())).toBe(true)
  })

  it('asks for a snapshot when only temperatures arrive and nothing is known', () => {
    const target = printer()
    report(target, 0, { msg: 1, nozzle_temper: 25 })

    expect(claimSnapshot(target, new Map(), at(15).getTime())).toBe(true)
    expect(target.availability).toBe('waiting')
  })

  it('does not bring back old job details after a long silence', () => {
    const target = printer()
    report(target, 0, printing)
    report(target, 600, { msg: 1, nozzle_temper: 200 })

    expect(target.availability).toBe('waiting')
    expect(target.status).toBeNull()
    expect(claimSnapshot(target, new Map(), at(615).getTime())).toBe(true)
  })

  it('stops calling a printer offline once it sends temperatures again', () => {
    const target = printer()
    const disconnected = JSON.stringify({ event: { event: 'client.disconnected' } })
    handleReport(target, Buffer.from(disconnected), at(0))
    report(target, 60, { msg: 1, nozzle_temper: 25 })

    expect(target.availability).toBe('waiting')
    expect(claimSnapshot(target, new Map(), at(75).getTime())).toBe(true)
  })

  it('asks for the job name when a print starts preparing without one', () => {
    const target = printer()
    report(target, 0, { msg: 0, gcode_state: 'PREPARE' })

    expect(claimSnapshot(target, new Map(), at(15).getTime())).toBe(true)
  })

  const finished = {
    msg: 0,
    gcode_state: 'FINISH',
    subtask_id: '1',
    subtask_name: 'Example part',
    mc_percent: 100,
  }

  it('checks a finished printer again after half an hour, then calls it idle', () => {
    const target = printer()
    const asked = new Map<string, number>()
    report(target, 0, finished)
    for (let seconds = 60; seconds < 1_800; seconds += 60) {
      report(target, seconds, { msg: 1, nozzle_temper: 25 })
      expect(claimSnapshot(target, asked, at(seconds).getTime())).toBe(false)
    }
    expect(claimSnapshot(target, asked, at(1_800).getTime())).toBe(true)
    expect(publishedSnapshot(target)).toMatchObject({ state: 'finished', progress: 100 })

    report(target, 1_801, finished)
    expect(publishedSnapshot(target)).toMatchObject({
      state: 'idle',
      jobName: null,
      progress: null,
    })
    // Neither another check nor a return to finished follows.
    report(target, 4_000, finished)
    expect(publishedSnapshot(target)).toMatchObject({ state: 'idle' })
    expect(claimSnapshot(target, asked, at(4_000).getTime())).toBe(false)
  })

  it('shows the next print, and its own finish, after calling the printer idle', () => {
    const target = printer()
    report(target, 0, finished)
    report(target, 1_800, finished)
    report(target, 1_810, { msg: 1, subtask_id: '2', subtask_name: 'Next part' })
    expect(publishedSnapshot(target)).toMatchObject({ state: 'idle' })
    report(target, 1_820, { msg: 1, gcode_state: 'RUNNING' })
    expect(publishedSnapshot(target)).toMatchObject({ state: 'printing', jobName: 'Next part' })
    report(target, 1_900, { msg: 1, gcode_state: 'FINISH' })
    expect(publishedSnapshot(target)).toMatchObject({ state: 'finished', jobName: 'Next part' })
  })

  it('shows a finish it only heard about after missing the whole print', () => {
    const target = printer()
    report(target, 0, finished)
    report(target, 1_800, finished)
    report(target, 9_000, { ...finished, subtask_id: '2', subtask_name: 'Missed part' })

    expect(publishedSnapshot(target)).toMatchObject({ state: 'finished', jobName: 'Missed part' })
  })
})

describe('noticing what a Bambu print did', () => {
  const idle = { msg: 0, gcode_state: 'IDLE' }
  const first = { msg: 0, gcode_state: 'RUNNING', job_id: '1', subtask_name: 'First part' }
  const second = { ...first, job_id: '2', subtask_name: 'Second part' }
  const state = (gcode_state: string) => ({ msg: 1, gcode_state })
  type Step = [seconds: number, fields: Record<string, unknown>]

  it.each<[string, Step[], string[]]>([
    [
      'a print that is paused and resumed on its way to finishing',
      [
        [0, idle],
        [1, { ...first, gcode_state: 'PREPARE' }],
        [2, state('RUNNING')],
        [3, state('PAUSE')],
        [4, { msg: 1, mc_percent: 50 }],
        [5, state('RUNNING')],
        [6, state('FINISH')],
        [7, state('FINISH')],
        [8, state('IDLE')],
      ],
      ['started', 'paused', 'resumed', 'completed'],
    ],
    [
      'a failure, then the same file printed again',
      [
        [0, first],
        [1, state('FAILED')],
        [2, state('RUNNING')],
      ],
      ['failed', 'started'],
    ],
    [
      'an unrecognised state in the middle of a print',
      [
        [0, first],
        [1, state('SOMETHING_ELSE')],
        [2, state('RUNNING')],
        [3, state('FINISH')],
      ],
      ['completed'],
    ],
    ['a printer first heard from in the middle of a print', [[0, first]], []],
    ['a printer first heard from after a print', [[0, { ...first, gcode_state: 'FINISH' }]], []],
    [
      'a print that is over with no word of how it ended',
      [
        [0, first],
        [1, idle],
      ],
      [],
    ],
    [
      'a print whose ID and full name arrive after it starts',
      [
        [0, idle],
        [1, { msg: 1, gcode_state: 'PREPARE', subtask_id: '9', gcode_file: 'part.3mf' }],
        [2, { msg: 1, job_id: '1', subtask_name: 'First part' }],
      ],
      ['started'],
    ],
    [
      'the same print after a long silence',
      [
        [0, first],
        [600, first],
      ],
      [],
    ],
    [
      'another print after a long silence',
      [
        [0, first],
        [600, second],
      ],
      ['started'],
    ],
  ])('handles %s', (_case, steps, expected) => {
    const target = printer()
    for (const [seconds, fields] of steps) report(target, seconds, fields)

    expect(target.events.map(({ type }) => type.replace('printer.print_', ''))).toEqual(expected)
  })

  it('waits for the name of a print that starts preparing without one', () => {
    const target = printer()
    report(target, 0, idle)
    report(target, 1, state('PREPARE'))
    report(target, 2, { msg: 1, subtask_name: 'First part' })

    expect(target.events).toMatchObject([
      { type: 'printer.print_started', job: { jobName: 'First part' } },
    ])
  })
})

/** Stands in for Bambu's broker, as far as the monitor can tell. */
function fakeBroker() {
  let client: FakeClient | undefined
  const broker = {
    reachable: true,
    refusesSignIn: false,
    refusesSubscription: false,
    attempts: [] as number[],
    connect: () => (client = new FakeClient()) as unknown as MqttClient,
    send(serial: string, message: object) {
      const payload = Buffer.from(JSON.stringify(message))
      client!.emit('message', `device/${serial}/report`, payload, { retain: false })
    },
    drop() {
      client!.connected = false
      client!.emit('close')
    },
  }
  class FakeClient extends EventEmitter {
    connected = false
    constructor() {
      super()
      this.on('error', () => {})
    }
    connect() {
      broker.attempts.push(Date.now())
      queueMicrotask(() => {
        if (broker.refusesSignIn)
          return this.emit('error', Object.assign(new Error('refused'), { code: 5 }))
        if (!broker.reachable)
          return this.emit('error', Object.assign(new Error('down'), { code: 'ECONNREFUSED' }))
        this.connected = true
        this.emit('connect')
      })
    }
    async subscribeAsync(topics: string[]) {
      if (broker.refusesSubscription) throw new Error('subscription failed')
      return topics.map((topic) => ({ topic, qos: 0 }))
    }
    async publishAsync() {}
    async endAsync() {
      this.connected = false
    }
  }
  return broker
}

describe('the Bambu Cloud monitor', { tags: ['integration'] }, () => {
  let db: ReturnType<typeof createDb>['db']
  let pool: ReturnType<typeof createDb>['pool']
  let fixtureCreated = false
  let running: (() => Promise<void>)[] = []
  const admin = randomUUID()
  const timing = { tickMs: 20, firstRetryMs: 200, retryJitterMs: 0 }
  const patience = { timeout: 5_000, interval: 20 }
  const first = 'MONITORTEST01'
  const second = 'MONITORTEST02'
  const idle = { print: { command: 'push_status', msg: 0, gcode_state: 'IDLE' } }
  const switchedOff = { event: { event: 'client.disconnected' } }

  function start(broker: ReturnType<typeof fakeBroker>, changes: Partial<typeof timing> = {}) {
    const stop = startBambuMonitor(db, process.env.DATABASE_URL!, broker.connect, {
      ...timing,
      ...changes,
    })
    running.push(stop)
    return stop
  }
  const brokerStatus = async () => (await readBambuMonitorSettings(db)).brokerStatus
  const shown = async () => (await readBambuDashboard(db)).map(({ availability }) => availability)
  async function select(index: number, selected: boolean) {
    const { devices } = await readBambuMonitorSettings(db)
    await setBambuPrinterSelection(db, admin, devices[index]!.id, selected)
  }

  beforeAll(async () => {
    ;({ db, pool } = createDb())
    const configured = await db
      .select({ id: schema.bambuCloudConnection.id })
      .from(schema.bambuCloudConnection)
      .limit(1)
    if (configured.length)
      throw new Error('Use a disposable database without a configured Bambu account.')
    vi.stubEnv('BETTER_AUTH_SECRET', 'bambu-worker-only-test-secret')
    await db
      .insert(schema.user)
      .values({ id: admin, name: 'Monitor fixture', email: `${admin}@example.test`, role: 'admin' })
    fixtureCreated = true
  })

  /** Sign-ins are rate limited, and these tests make more than one admin would. */
  const forgetSignInAttempts = () =>
    db
      .delete(schema.verification)
      .where(eq(schema.verification.identifier, `printbench:makerworld:attempt:${admin}`))

  beforeEach(async () => {
    await forgetSignInAttempts()
    await startBambuMonitorSignIn(db, admin, 'printer-user@example.test', 'password', {
      beginBambuSignIn: async () => ({ state: 'authenticated', token: 'example-fixture-token' }),
      finishBambuSignIn: async () => 'example-fixture-token',
      bambuMqttUsername: async () => 'u_372',
      listBambuCloudPrinters: async () =>
        [first, second].map((serial, index) => ({
          serial,
          name: `Printer ${index + 1}`,
          model: 'A1 mini',
          online: true,
        })),
    })
    await select(0, true)
    await select(1, true)
  })

  afterEach(async () => {
    await Promise.all(running.map((stop) => stop()))
    running = []
    await disconnectBambuMonitor(db, admin)
  })

  afterAll(async () => {
    if (fixtureCreated) {
      await db.delete(schema.user).where(eq(schema.user.id, admin))
      await forgetSignInAttempts()
    }
    await pool?.end()
    vi.unstubAllEnvs()
  })

  it('says the broker is unreachable, retries less often, and recovers', async () => {
    const broker = fakeBroker()
    broker.reachable = false
    start(broker)
    await expect.poll(brokerStatus, patience).toBe('unreachable')
    await expect.poll(() => broker.attempts.length, patience).toBeGreaterThanOrEqual(3)
    const [one, two, three] = broker.attempts as [number, number, number]
    expect(two - one).toBeGreaterThanOrEqual(timing.firstRetryMs)
    expect(three - two).toBeGreaterThanOrEqual(timing.firstRetryMs * 2)

    broker.reachable = true
    await expect.poll(brokerStatus, patience).toBe('waiting')
    broker.send(first, idle)
    await expect.poll(shown, patience).toEqual(['online', 'waiting'])
    expect(await brokerStatus()).toBe('connected')
  })

  it('keeps a switched-off printer offline through reconnects and outages', async () => {
    const broker = fakeBroker()
    start(broker)
    await expect.poll(() => broker.attempts.length, patience).toBe(1)
    await expect.poll(brokerStatus, patience).toBe('waiting')
    broker.send(first, switchedOff)
    broker.send(second, idle)
    await expect.poll(shown, patience).toEqual(['offline', 'online'])

    // Changing the selection reconnects.
    await select(1, false)
    await expect.poll(() => broker.attempts.length, patience).toBe(2)
    expect(await shown()).toEqual(['offline'])

    broker.reachable = false
    broker.drop()
    await expect.poll(brokerStatus, patience).toBe('unreachable')
    broker.reachable = true
    await expect.poll(brokerStatus, patience).not.toBe('unreachable')
    expect(await shown()).toEqual(['offline'])
  })

  it.each(['the connection drops', 'the subscription fails'])(
    'says it is reconnecting, not unreachable, when %s',
    async (problem) => {
      const broker = fakeBroker()
      broker.refusesSubscription = problem === 'the subscription fails'
      // Long enough to read the state before the next attempt replaces it.
      start(broker, { firstRetryMs: 60_000 })
      if (!broker.refusesSubscription) {
        await expect.poll(() => broker.attempts.length, patience).toBe(1)
        await expect.poll(brokerStatus, patience).toBe('waiting')
        broker.drop()
      }

      await expect.poll(brokerStatus, patience).toBe('reconnecting')
    },
  )

  it('says at once that it has stopped when it shuts down', async () => {
    const broker = fakeBroker()
    const stop = start(broker)
    await expect.poll(() => broker.attempts.length, patience).toBe(1)
    await expect.poll(brokerStatus, patience).toBe('waiting')
    broker.send(first, idle)
    await expect.poll(brokerStatus, patience).toBe('connected')

    await stop()

    expect(await brokerStatus()).toBe('worker-stopped')
    expect(await shown()).toEqual(['stale', 'stale'])
  })

  it('remembers after a restart that a printer was switched off', async () => {
    const broker = fakeBroker()
    const stop = start(broker, { firstRetryMs: 60_000 })
    await expect.poll(() => broker.attempts.length, patience).toBe(1)
    await expect.poll(brokerStatus, patience).toBe('waiting')
    broker.send(first, switchedOff)
    await expect.poll(shown, patience).toEqual(['offline', 'waiting'])
    // An outage hides the printer's own state, which must survive that too.
    broker.drop()
    await expect.poll(brokerStatus, patience).toBe('reconnecting')
    await stop()

    const restarted = fakeBroker()
    start(restarted)
    await expect.poll(() => restarted.attempts.length, patience).toBe(1)
    await delay(timing.tickMs * 10)

    expect(await shown()).toEqual(['offline', 'waiting'])
  })

  it('keeps saying the broker is unreachable if it loses its lease while waiting', async () => {
    const broker = fakeBroker()
    broker.reachable = false
    start(broker, { firstRetryMs: 60_000 })
    await expect.poll(brokerStatus, patience).toBe('unreachable')
    const lease = async () => {
      const { rows } = await db.execute<{ pid: number }>(
        sql`select pid from pg_stat_activity where datname = current_database()
          and pid <> pg_backend_pid() and query like '%printbench:bambu-cloud-worker%'`,
      )
      return rows[0]?.pid
    }
    const held = (await lease())!
    expect(held).toBeDefined()

    await db.execute(sql`select pg_terminate_backend(${held})`)
    await expect.poll(async () => ((await lease()) ?? held) !== held, patience).toBe(true)
    await delay(timing.tickMs * 10)

    expect(await brokerStatus()).toBe('unreachable')
    expect(broker.attempts).toHaveLength(1)
  })

  it('stops retrying when Bambu refuses the saved sign-in', async () => {
    const broker = fakeBroker()
    broker.refusesSignIn = true
    start(broker)
    await expect.poll(shown, patience).toEqual(['sign-in-required', 'sign-in-required'])
    await delay(timing.firstRetryMs * 3)

    expect(broker.attempts).toHaveLength(1)
  })

  it('tells webhooks what a print did once each, even if the worker restarts during it', async () => {
    const webhook = randomUUID()
    await db.insert(schema.webhooks).values({
      id: webhook,
      url: 'https://example.test/hook',
      secret: 'unused',
      events: ['printer.print_started', 'printer.print_completed'],
    })
    forgetWebhookInterest()
    const { rows: hosts } = await db.execute<{ id: string; name: string }>(
      sql`select id, name from print_hosts where bambu_serial = ${first}`,
    )
    const host = hosts[0]!
    const sent = async () =>
      (
        await db
          .select({ type: schema.domainEvents.type, data: schema.domainEvents.data })
          .from(schema.domainEvents)
          .where(sql`${schema.domainEvents.data} ->> 'id' = ${host.id}`)
          .orderBy(schema.domainEvents.occurredAt)
      ).map(({ type, data }) => ({ type, data }))
    const data = {
      id: host.id,
      href: `/api/v1/printers/${host.id}`,
      printerName: host.name,
      jobId: '7',
      jobName: 'Example part',
    }
    const job = { command: 'push_status', msg: 0, job_id: '7', subtask_name: 'Example part' }
    try {
      const broker = fakeBroker()
      const stop = start(broker)
      await expect.poll(brokerStatus, patience).toBe('waiting')
      await expect.poll(() => broker.attempts.length, patience).toBe(1)
      await delay(timing.tickMs * 5)
      broker.send(first, idle)
      broker.send(first, { print: { ...job, gcode_state: 'RUNNING' } })
      await expect.poll(sent, patience).toEqual([{ type: 'printer.print_started', data }])
      // Losing sight of the printer must not lose track of its print.
      broker.send(first, switchedOff)
      await expect.poll(shown, patience).toEqual(['offline', 'waiting'])
      await stop()

      const restarted = fakeBroker()
      start(restarted)
      await expect.poll(() => restarted.attempts.length, patience).toBe(1)
      await delay(timing.tickMs * 5)
      restarted.send(first, { print: { ...job, gcode_state: 'FINISH' } })
      await expect.poll(sent, patience).toEqual([
        { type: 'printer.print_started', data },
        { type: 'printer.print_completed', data },
      ])
    } finally {
      await db.delete(schema.webhooks).where(eq(schema.webhooks.id, webhook))
      await db
        .delete(schema.domainEvents)
        .where(sql`${schema.domainEvents.data} ->> 'id' = ${host.id}`)
      forgetWebhookInterest()
    }
  })

  it('lets one worker connect at a time and hands over when it stops', async () => {
    const holder = fakeBroker()
    const waiting = fakeBroker()
    const stopHolder = start(holder)
    await expect.poll(() => holder.attempts.length, patience).toBe(1)
    start(waiting)
    await delay(timing.tickMs * 10)
    expect(waiting.attempts).toHaveLength(0)

    await stopHolder()
    await expect.poll(() => waiting.attempts.length, patience).toBe(1)
  })
})
