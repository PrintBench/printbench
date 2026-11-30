import { setTimeout as delay } from 'node:timers/promises'
import { Client as PgClient } from 'pg'
import type { MqttClient } from 'mqtt'
import type { Database } from '@pb/db'
import { readBambuReport, type BambuPrintStatus } from '@pb/core/bambu-cloud'
import {
  readBambuWorkerConfig,
  writeBambuWorkerStatus,
  type BambuAvailability,
} from '@pb/core/bambu-monitor'
import {
  bambuReportTopic,
  BambuBrokerAuthError,
  createBambuClient,
  requestBambuSnapshot,
  startBambuConnection,
  subscribeBambuReports,
} from './cloud-status'

const TICK_MS = 5_000
const HEARTBEAT_MS = 30_000
const FIRST_REPORT_WAIT_MS = 15_000
const SNAPSHOT_INTERVAL_MS = 120_000
const FIRST_RETRY_MS = 30_000
const LAST_RETRY_MS = 300_000

type Config = NonNullable<Awaited<ReturnType<typeof readBambuWorkerConfig>>>
type Printer = Config['printers'][number] & {
  availability: BambuAvailability
  status: BambuPrintStatus | null
  reportAt: Date | null
  snapshotDue: number | null
  changed: boolean
}

function markConnectionLost(printers: Iterable<Printer>) {
  for (const printer of printers) {
    if (printer.availability === 'sign-in-required') continue
    printer.availability = printer.reportAt ? 'stale' : 'waiting'
    printer.changed = true
    printer.snapshotDue = null
  }
}

function completeBaseline(status: BambuPrintStatus | null) {
  if (!status?.state) return false
  if (status.state === 'printing' || status.state === 'paused') {
    return (
      status.progress !== null &&
      status.minutesRemaining !== null &&
      Boolean(status.subtaskName || status.fileName)
    )
  }
  return true
}

function handleReport(printer: Printer, payload: Buffer) {
  const now = new Date()
  // A report after a long gap needs a new baseline. A short reconnect can
  // recover immediately from progress-only deltas for the same job.
  const last =
    printer.reportAt && now.getTime() - printer.reportAt.getTime() < SNAPSHOT_INTERVAL_MS
      ? printer.status
      : null
  const report = readBambuReport(payload, last)
  if (!report) return
  printer.changed = true
  if (report.type === 'status') {
    printer.status = report.status
    printer.reportAt = now
    printer.availability = report.status.state ? 'online' : 'waiting'
    if (completeBaseline(report.status)) printer.snapshotDue = null
    return
  }
  printer.status = null
  printer.availability = report.type === 'offline' ? 'offline' : 'waiting'
  printer.snapshotDue = report.type === 'online' ? now.getTime() + FIRST_REPORT_WAIT_MS : null
}

async function claimLease(databaseUrl: string, onLost: () => void) {
  // A dedicated session owns the advisory lock even if the app's DB pool has a single slot.
  const session = new PgClient({ connectionString: databaseUrl, connectionTimeoutMillis: 5_000 })
  session.on('error', onLost)
  try {
    await session.connect()
    const result = await session.query<{ acquired: boolean }>(
      "select pg_try_advisory_lock(hashtext('printbench:bambu-cloud-worker')) as acquired",
    )
    if (result.rows[0]?.acquired) return session
  } catch (error) {
    await session.end().catch(() => {})
    throw error
  }
  await session.end()
}

export function startBambuMonitor(
  db: Database,
  databaseUrl: string,
  connectClient = createBambuClient,
) {
  const controller = new AbortController()
  const { signal } = controller
  const printers = new Map<string, Printer>()
  // Keep the last request across socket reconnects and selection edits.
  const lastSnapshotBySerial = new Map<string, number>()
  let generation: string | undefined
  let selection: string | undefined
  let lease: PgClient | undefined
  let leaseLost = false
  let client: MqttClient | undefined
  let retryAt = 0
  let backoff = FIRST_RETRY_MS
  let authBlocked = false
  let lastWrite = 0
  let sequence = 0

  async function closeClient() {
    const previous = client
    client = undefined
    await previous?.endAsync(true)
  }

  async function flush(force = false) {
    if (!generation) return
    const now = new Date()
    const heartbeat = now.getTime() - lastWrite >= HEARTBEAT_MS
    const updates = Array.from(printers.values()).filter(
      (printer) => heartbeat || force || printer.changed,
    )
    if (!updates.length) return
    // Clear before awaiting Postgres so MQTT messages arriving mid-write remain dirty.
    for (const printer of updates) printer.changed = false
    try {
      await writeBambuWorkerStatus(
        db,
        generation,
        updates.map((printer) => ({
          printerId: printer.id,
          connectionGeneration: generation!,
          availability: printer.availability,
          snapshot: printer.status?.state
            ? {
                state: printer.status.state,
                jobName: printer.status.subtaskName ?? printer.status.fileName,
                progress: printer.status.progress,
                minutesRemaining: printer.status.minutesRemaining,
              }
            : null,
          reportAt: printer.reportAt,
          updatedAt: now,
        })),
      )
      if (heartbeat || force) lastWrite = now.getTime()
    } catch (error) {
      for (const printer of updates) printer.changed = true
      throw error
    }
  }

  function scheduleRetry() {
    retryAt = Date.now() + backoff + Math.floor(Math.random() * 5_000)
    backoff = Math.min(backoff * 2, LAST_RETRY_MS)
    markConnectionLost(printers.values())
  }

  function requireSignIn() {
    authBlocked = true
    for (const printer of printers.values()) {
      printer.availability = 'sign-in-required'
      printer.changed = true
    }
  }

  async function openClient(token: string, username: string) {
    const next = connectClient(token, username)
    client = next
    const topics = new Map(
      Array.from(printers.values(), (printer) => [bambuReportTopic(printer.serial), printer]),
    )
    next.on('message', (topic, payload, packet) => {
      const printer = topics.get(topic)
      if (client !== next || !printer || packet.retain) return
      handleReport(printer, payload)
    })
    try {
      await startBambuConnection(next, signal)
      const granted = await subscribeBambuReports(next, [...topics.keys()], signal)
      if (granted.size === 0)
        throw new BambuBrokerAuthError('Bambu refused the report subscriptions.')
      const due = Date.now() + FIRST_REPORT_WAIT_MS
      for (const [topic, printer] of topics) {
        if (!granted.has(topic)) {
          printer.availability = 'sign-in-required'
          printer.changed = true
          continue
        }
        if (
          printer.availability !== 'offline' &&
          (printer.availability !== 'online' || !completeBaseline(printer.status))
        )
          printer.snapshotDue = due
      }
      next.once('close', () => {
        if (client === next) scheduleRetry()
      })
    } catch (error) {
      await closeClient()
      if (signal.aborted) throw error
      if (error instanceof BambuBrokerAuthError) requireSignIn()
      else scheduleRetry()
    }
  }

  async function requestDueSnapshots() {
    if (!client?.connected) return
    const now = Date.now()
    for (const [serial, last] of lastSnapshotBySerial) {
      if (now - last >= SNAPSHOT_INTERVAL_MS) lastSnapshotBySerial.delete(serial)
    }
    for (const printer of printers.values()) {
      if (signal.aborted || !client.connected) return
      if (printer.snapshotDue === null || printer.snapshotDue > now) continue
      if (lastSnapshotBySerial.has(printer.serial)) continue
      printer.snapshotDue = null
      lastSnapshotBySerial.set(printer.serial, now)
      // A failed snapshot can recover via normal reports or a later reconnect.
      await requestBambuSnapshot(client, printer.serial, String(++sequence)).catch(() => {})
    }
  }

  async function tick() {
    if (leaseLost) {
      await closeClient()
      await lease?.end().catch(() => {})
      lease = undefined
      leaseLost = false
      markConnectionLost(printers.values())
    }
    const config = await readBambuWorkerConfig(db)
    if (!config) {
      await closeClient()
      await lease?.end()
      lease = undefined
      printers.clear()
      selection = undefined
      return
    }
    if (!lease)
      lease = await claimLease(databaseUrl, () => {
        leaseLost = true
        void closeClient().catch(() => {})
      })
    if (!lease || signal.aborted) return

    const key = config.printers.map(({ id }) => id).join(',')
    if (generation !== config.generation || selection !== key) {
      await closeClient()
      if (generation !== config.generation) {
        generation = config.generation
        printers.clear()
        authBlocked = false
        backoff = FIRST_RETRY_MS
        retryAt = 0
      }
      selection = key
      const selected = new Set(config.printers.map(({ serial }) => serial))
      for (const serial of printers.keys()) if (!selected.has(serial)) printers.delete(serial)
      for (const printer of config.printers) {
        if (!printers.has(printer.serial))
          printers.set(printer.serial, {
            ...printer,
            availability: 'waiting',
            status: null,
            reportAt: null,
            snapshotDue: null,
            changed: true,
          })
      }
      markConnectionLost(printers.values())
      if (authBlocked) requireSignIn()
      await flush()
    }
    if (!config.token && !authBlocked) requireSignIn()
    if (config.token && !authBlocked && !client?.connected && Date.now() >= retryAt) {
      await closeClient()
      await openClient(config.token, config.username)
    }
    if (Array.from(printers.values()).some((printer) => printer.availability === 'online')) {
      backoff = FIRST_RETRY_MS
      retryAt = 0
    }
    await requestDueSnapshots()
    await flush()
  }

  const running = (async () => {
    try {
      while (!signal.aborted) {
        await tick().catch(() => {
          if (!signal.aborted) console.warn('[worker] could not update Bambu Cloud status')
        })
        await delay(TICK_MS, undefined, { signal, ref: false })
      }
    } catch (error) {
      if (!signal.aborted) throw error
    } finally {
      await closeClient().catch(() => {})
      if (lease && !leaseLost) {
        markConnectionLost(printers.values())
        await flush(true).catch(() => {})
      }
      await lease?.end().catch(() => {})
    }
  })()

  return async () => {
    controller.abort()
    await running
  }
}
