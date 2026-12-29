import { setTimeout as delay } from 'node:timers/promises'
import { Client as PgClient } from 'pg'
import type { MqttClient } from 'mqtt'
import type { Database } from '@pb/db'
import {
  BAMBU_MQTT_HOST,
  BAMBU_MQTT_PORT,
  BambuCloudError,
  isActiveBambuState,
  readBambuReport,
  type BambuPrintStatus,
} from '@pb/core/bambu-cloud'
import {
  readBambuWorkerConfig,
  writeBambuWorkerStatus,
  type BambuAvailability,
  type BambuSnapshot,
  type BambuTemperatures,
} from '@pb/core/bambu-monitor'
import { readBambuPrintEvents, type BambuPrintEvent } from '@pb/core/bambu-print-events'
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
// The least time between snapshot requests to one printer. Asking a P1P more often
// than this can make it lag: https://github.com/Doridian/OpenBambuAPI/blob/main/mqtt.md
const SNAPSHOT_INTERVAL_MS = 300_000
const BASELINE_MAX_AGE_MS = 120_000
// How long a finished print stays on show before the printer counts as idle.
const FINISHED_SHOWN_MS = 30 * 60_000
const FIRST_RETRY_MS = 30_000
const LAST_RETRY_MS = 300_000
// The jitter keeps installations that were cut off together from returning together.
const TIMING = { tickMs: TICK_MS, firstRetryMs: FIRST_RETRY_MS, retryJitterMs: 5_000 }

type Config = NonNullable<Awaited<ReturnType<typeof readBambuWorkerConfig>>>
/** Why there is no broker connection, until an attempt to restore it succeeds. */
type BrokerFailure = Extract<BambuAvailability, 'broker-unreachable' | 'broker-disconnected'>
export type Printer = Config['printers'][number] & {
  availability: BambuAvailability
  status: BambuPrintStatus | null
  reportAt: Date | null
  temperatures: BambuTemperatures | null
  /** When a report last carried a temperature. */
  temperaturesAt: Date | null
  snapshotDue: number | null
  /** The finished print being shown, until a later check confirms nothing has followed it. */
  finished: { at: number; jobId: string | null; subtaskId: string | null; settled: boolean } | null
  changed: boolean
  /** Print events not yet recorded. */
  events: BambuPrintEvent[]
}

function snapshotOf(status: BambuPrintStatus | null): BambuSnapshot | null {
  if (!status?.state) return null
  return {
    state: status.state,
    jobName: status.subtaskName ?? status.fileName,
    jobId: status.jobId ?? status.subtaskId,
    progress: status.progress,
    minutesRemaining: status.minutesRemaining,
  }
}

/**
 * What to show for a printer until it is heard from again. One that said it was
 * offline sends nothing more, so a reconnect must not forget that it did.
 */
function unheardAvailability(printer: Printer): BambuAvailability {
  if (printer.offline) return 'offline'
  return printer.reportAt ? 'stale' : 'waiting'
}

function markConnectionLost(printers: Iterable<Printer>, failure?: BrokerFailure) {
  for (const printer of printers) {
    if (printer.availability === 'sign-in-required') continue
    printer.availability = failure ?? unheardAvailability(printer)
    printer.changed = true
    printer.snapshotDue = null
  }
}

function completeBaseline(status: BambuPrintStatus | null) {
  if (!status?.state) return false
  if (!isActiveBambuState(status.state)) return true
  if (!status.subtaskName && !status.fileName) return false
  // A print still being prepared has no progress or time remaining to wait for.
  return (
    status.state === 'preparing' || (status.progress !== null && status.minutesRemaining !== null)
  )
}

/** Reports usually carry only changes, so missing details have to be asked for. */
function requestSnapshotSoon(printer: Printer, now: Date) {
  printer.snapshotDue ??= now.getTime() + FIRST_REPORT_WAIT_MS
}

/**
 * A Bambu printer goes on reporting its last print as finished until the next one
 * starts or it is switched off, so it never says that it has become idle. One that
 * still says so well after the finish is taken to be.
 */
function trackFinish(printer: Printer, status: BambuPrintStatus, now: Date) {
  if (status.state !== 'finished') {
    printer.finished = null
    return
  }
  const { jobId, subtaskId } = status
  const last = printer.finished
  // The monitor can miss a whole print while it is out of touch.
  const another =
    (last?.jobId && jobId && last.jobId !== jobId) ||
    (last?.subtaskId && subtaskId && last.subtaskId !== subtaskId)
  if (!last || another) {
    printer.finished = { at: now.getTime(), jobId, subtaskId, settled: false }
  } else if (now.getTime() - last.at >= FINISHED_SHOWN_MS) last.settled = true
}

function finishNeedsCheck({ availability, status, finished }: Printer, now: number) {
  return (
    availability === 'online' &&
    status?.state === 'finished' &&
    finished !== null &&
    !finished.settled &&
    now - finished.at >= FINISHED_SHOWN_MS
  )
}

/**
 * What everyone else is told the printer is doing. `status` itself stays finished,
 * because telling the next print from the last one depends on it.
 */
export function publishedSnapshot({ status, finished }: Printer): BambuSnapshot | null {
  if (!status?.state) return null
  if (status.state === 'finished' && finished?.settled)
    return { state: 'idle', jobName: null, jobId: null, progress: null, minutesRemaining: null }
  return snapshotOf(status)
}

const noTemperatures: BambuTemperatures = {
  nozzle: null,
  nozzleTarget: null,
  bed: null,
  bedTarget: null,
}

/**
 * Most reports name only the temperatures that changed. After a gap one may have
 * changed unheard, a target most of all, so the readings start again from nothing.
 */
function updateTemperatures(printer: Printer, temperatures: Partial<BambuTemperatures>, now: Date) {
  if (Object.keys(temperatures).length === 0) return
  const recent =
    printer.temperaturesAt && now.getTime() - printer.temperaturesAt.getTime() < BASELINE_MAX_AGE_MS
  printer.temperatures = {
    ...((recent && printer.temperatures) || noTemperatures),
    ...temperatures,
  }
  printer.temperaturesAt = now
}

export function handleReport(printer: Printer, payload: Buffer, now = new Date()) {
  // A report after a long gap needs a new baseline. A short reconnect can
  // recover immediately from progress-only deltas for the same job.
  const last =
    printer.reportAt && now.getTime() - printer.reportAt.getTime() < BASELINE_MAX_AGE_MS
      ? printer.status
      : null
  const report = readBambuReport(payload, last)
  if (!report) return
  printer.changed = true
  printer.offline = report.type === 'offline'
  if (report.type === 'status' || report.type === 'heartbeat')
    updateTemperatures(printer, report.temperatures, now)
  else {
    printer.temperatures = null
    printer.temperaturesAt = null
  }
  if (report.type === 'status') {
    printer.status = report.status
    // Only a state in this report counts, not one carried over from an earlier report.
    if (report.fields.state) trackFinish(printer, report.status, now)
    printer.reportAt = now
    const snapshot = snapshotOf(report.status)
    if (snapshot) {
      const { job, events } = readBambuPrintEvents(printer.job, snapshot, Boolean(last?.state))
      printer.job = job
      printer.events.push(...events)
    }
    printer.availability = report.status.state ? 'online' : 'waiting'
    if (completeBaseline(report.status)) printer.snapshotDue = null
    else requestSnapshotSoon(printer, now)
    return
  }
  if (report.type === 'heartbeat') {
    // A paused print can go a long time with nothing but temperatures to report.
    // That keeps known details current, but cannot restore ones already in doubt.
    const online = printer.availability === 'online'
    if (online && (last || !isActiveBambuState(printer.status?.state))) {
      printer.reportAt = now
      return
    }
    // Temperatures from an offline printer mean it is back.
    if (online || printer.availability === 'offline') {
      printer.status = null
      printer.availability = 'waiting'
    }
    requestSnapshotSoon(printer, now)
    return
  }
  printer.status = null
  printer.availability = report.type === 'offline' ? 'offline' : 'waiting'
  printer.snapshotDue = report.type === 'online' ? now.getTime() + FIRST_REPORT_WAIT_MS : null
}

/** Whether to ask this printer for a snapshot now. Records the request if so. */
export function claimSnapshot(
  printer: Printer,
  lastSnapshotBySerial: Map<string, number>,
  now: number,
): boolean {
  const due = printer.snapshotDue ?? (finishNeedsCheck(printer, now) ? now : null)
  if (due === null || due > now) return false
  const last = lastSnapshotBySerial.get(printer.serial)
  if (last !== undefined && now - last < SNAPSHOT_INTERVAL_MS) return false
  // Ask again later unless a complete report arrives first. Either the request
  // or its answer can be lost.
  printer.snapshotDue = now + SNAPSHOT_INTERVAL_MS
  lastSnapshotBySerial.set(printer.serial, now)
  return true
}

function describeProblem(error: unknown): string {
  if (!(error instanceof Error)) return String(error)
  // A failed database query quotes itself in full; its cause says what went wrong.
  const root =
    !(error instanceof BambuCloudError) && error.cause instanceof Error ? error.cause : error
  return root.message || ('code' in root ? String(root.code) : root.name)
}

/** Logs a problem when it starts or changes, not on every retry. */
function problemLog() {
  let current: string | undefined
  return {
    report(problem: string) {
      if (problem !== current) console.warn(`[worker] Bambu Cloud: ${problem}`)
      current = problem
    },
    recover(message: string) {
      if (current !== undefined) console.log(`[worker] Bambu Cloud: ${message}`)
      current = undefined
    },
    reset() {
      current = undefined
    },
  }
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
  timing = TIMING,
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
  let backoff = timing.firstRetryMs
  let authBlocked = false
  let brokerFailure: BrokerFailure | undefined
  let lastWrite = 0
  let sequence = 0
  const connectionLog = problemLog()
  const updateLog = problemLog()

  async function closeClient() {
    const previous = client
    client = undefined
    await previous?.endAsync(true)
  }

  /** A stopping monitor dates its records as never updated, so no one waits to find out. */
  async function flush(force = false, stopping = false) {
    if (!generation) return
    const now = new Date()
    const heartbeat = now.getTime() - lastWrite >= HEARTBEAT_MS
    const updates = Array.from(printers.values()).filter(
      (printer) => heartbeat || force || printer.changed,
    )
    if (!updates.length) return
    // Clear before awaiting Postgres so MQTT messages arriving mid-write remain dirty.
    const events = updates.flatMap((printer) =>
      printer.events.splice(0).map((event) => ({ printer, event })),
    )
    for (const printer of updates) printer.changed = false
    try {
      await writeBambuWorkerStatus(
        db,
        generation,
        updates.map((printer) => ({
          printerId: printer.id,
          connectionGeneration: generation!,
          availability: printer.availability,
          // Only shown while the printer is online, so with no current status
          // it can hold the last known job for a restarted worker to go on from.
          snapshot: publishedSnapshot(printer) ?? printer.job,
          temperatures: printer.temperatures,
          reportAt: printer.reportAt,
          offline: printer.offline,
          updatedAt: stopping ? new Date(0) : now,
        })),
        events.map(({ printer, event }) => ({ printerId: printer.id, event })),
      )
      if (heartbeat || force) lastWrite = now.getTime()
    } catch (error) {
      for (const printer of updates) printer.changed = true
      for (const { printer, event } of events.reverse()) printer.events.unshift(event)
      throw error
    }
  }

  function scheduleRetry(problem: string, failure: BrokerFailure) {
    const advice =
      failure === 'broker-unreachable'
        ? ` The worker needs outbound TLS to ${BAMBU_MQTT_HOST}:${BAMBU_MQTT_PORT}.`
        : ''
    connectionLog.report(`${problem} Retrying.${advice}`)
    retryAt = Date.now() + backoff + Math.floor(Math.random() * timing.retryJitterMs)
    backoff = Math.min(backoff * 2, LAST_RETRY_MS)
    brokerFailure = failure
    markConnectionLost(printers.values(), brokerFailure)
  }

  /** Pass the problem when it is new, to have it logged. */
  function requireSignIn(problem?: string) {
    if (problem) connectionLog.report(`${problem} Sign in again under Admin → Printers.`)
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
    let reached = false
    try {
      await startBambuConnection(next, signal)
      reached = true
      const granted = await subscribeBambuReports(next, [...topics.keys()], signal)
      if (granted.size === 0)
        throw new BambuBrokerAuthError('Bambu refused the report subscriptions.')
      const due = Date.now() + FIRST_REPORT_WAIT_MS
      for (const [topic, printer] of topics) {
        if (!granted.has(topic)) {
          printer.availability = 'sign-in-required'
          printer.snapshotDue = null
          printer.changed = true
          continue
        }
        if (
          printer.availability === 'broker-unreachable' ||
          printer.availability === 'broker-disconnected'
        ) {
          printer.availability = unheardAvailability(printer)
          printer.changed = true
        }
        if (
          printer.availability !== 'offline' &&
          (printer.availability !== 'online' || !completeBaseline(printer.status))
        )
          printer.snapshotDue = due
      }
      next.once('close', () => {
        if (client === next)
          scheduleRetry('The MQTT broker connection closed.', 'broker-disconnected')
      })
      brokerFailure = undefined
      connectionLog.recover('connected to the MQTT broker.')
    } catch (error) {
      await closeClient()
      if (signal.aborted) throw error
      if (error instanceof BambuBrokerAuthError) requireSignIn(error.message)
      else {
        const failure = reached ? 'broker-disconnected' : 'broker-unreachable'
        scheduleRetry(describeProblem(error), failure)
      }
    }
  }

  async function requestDueSnapshots() {
    if (!client?.connected) return
    for (const printer of printers.values()) {
      if (signal.aborted || !client.connected) return
      if (!claimSnapshot(printer, lastSnapshotBySerial, Date.now())) continue
      // A failed request is retried once the printer's next snapshot is due.
      await requestBambuSnapshot(client, printer.serial, String(++sequence)).catch(() => {})
    }
  }

  async function tick() {
    if (leaseLost) {
      await closeClient()
      await lease?.end().catch(() => {})
      lease = undefined
      leaseLost = false
      markConnectionLost(printers.values(), brokerFailure)
    }
    let config = await readBambuWorkerConfig(db)
    if (!config) {
      await closeClient()
      await lease?.end()
      lease = undefined
      printers.clear()
      selection = undefined
      return
    }
    if (!lease) {
      lease = await claimLease(databaseUrl, () => {
        leaseLost = true
        void closeClient().catch(() => {})
      })
      if (!lease || signal.aborted) return
      // Another worker may have been following these printers until now. Go on
      // from what it recorded, or its events would be sent a second time.
      config = await readBambuWorkerConfig(db)
      if (!config) return
      for (const { serial, job } of config.printers) {
        const known = printers.get(serial)
        if (known) Object.assign(known, { job, events: [] })
      }
    }
    if (signal.aborted) return

    const key = config.printers.map(({ id }) => id).join(',')
    if (generation !== config.generation || selection !== key) {
      await closeClient()
      if (generation !== config.generation) {
        generation = config.generation
        printers.clear()
        authBlocked = false
        brokerFailure = undefined
        connectionLog.reset()
        backoff = timing.firstRetryMs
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
            temperatures: null,
            temperaturesAt: null,
            snapshotDue: null,
            finished: null,
            changed: true,
            events: [],
          })
      }
      markConnectionLost(printers.values(), brokerFailure)
      if (authBlocked) requireSignIn()
      await flush()
    }
    if (!config.token && !authBlocked) requireSignIn('The saved sign-in cannot be read.')
    if (config.token && !authBlocked && !client?.connected && Date.now() >= retryAt) {
      await closeClient()
      await openClient(config.token, config.username)
    }
    if (Array.from(printers.values()).some((printer) => printer.availability === 'online')) {
      backoff = timing.firstRetryMs
      retryAt = 0
    }
    await requestDueSnapshots()
    await flush()
  }

  const running = (async () => {
    try {
      while (!signal.aborted) {
        await tick().then(
          () => updateLog.recover('status updates have resumed.'),
          (error: unknown) => {
            if (!signal.aborted)
              updateLog.report(`could not update status. ${describeProblem(error)}`)
          },
        )
        await delay(timing.tickMs, undefined, { signal, ref: false })
      }
    } catch (error) {
      if (!signal.aborted) throw error
    } finally {
      await closeClient().catch(() => {})
      if (lease && !leaseLost) {
        markConnectionLost(printers.values())
        await flush(true, true).catch(() => {})
      }
      await lease?.end().catch(() => {})
    }
  })()

  return async () => {
    controller.abort()
    await running
  }
}
