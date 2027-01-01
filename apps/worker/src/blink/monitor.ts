import { setTimeout as delay } from 'node:timers/promises'
import { Client as PgClient } from 'pg'
import type { Database } from '@pb/db'
import { agentBlinkProvider, cleanAgentJobs } from '@pb/core/agent'
import { renderPhoto } from '@pb/mesh'
import { readBambuDashboard } from '@pb/core/bambu-monitor'
import {
  BlinkCloudError,
  readBlinkCameraOnBattery,
  refreshBlinkTokens,
  takeBlinkSnapshot,
  type BlinkSession,
  type BlinkTokens,
} from '@pb/core/blink-cloud'
import {
  readBlinkWorkerConfig,
  recordBlinkAttempt,
  saveBlinkTokens,
  setBlinkConnectionStatus,
  type BlinkWorkerConfig,
} from '@pb/core/blink-monitor'
import {
  isActivePrinterState,
  planCameraTick,
  type CameraPrinterState,
} from '@pb/core/blink-schedule'
import {
  closeCameraJob,
  closeUnwatchedCameraJobs,
  openCameraJob,
  readOpenCameraJob,
  storeCameraPicture,
} from '@pb/core/camera-pictures'

/*
 * Takes Blink pictures of Bambu prints.
 *
 * Every tick reads the Bambu monitor's latest status from Postgres and asks
 * planCameraTick what each camera should do. Most ticks make no Blink call at
 * all: Blink is only called when a picture is due, so an idle printer costs
 * nothing.
 */

const TICK_MS = 5_000
/** Refresh the access token this long before it expires. */
const REFRESH_EARLY_MS = 5 * 60_000
/** How often a camera's power source is checked, after a picture that worked. */
const POWER_CHECK_MS = 30 * 60_000
const FIRST_RETRY_MS = 30_000
const LAST_RETRY_MS = 300_000
const TIMING = { tickMs: TICK_MS, firstRetryMs: FIRST_RETRY_MS, retryJitterMs: 5_000 }

export const blinkCalls = { takeBlinkSnapshot, refreshBlinkTokens, readBlinkCameraOnBattery }
export type BlinkCalls = typeof blinkCalls
type Camera = BlinkWorkerConfig['cameras'][number]

interface PrinterView {
  state: CameraPrinterState
  progress: number | null
  jobKey: string | null
  jobName: string | null
}

/** What the Bambu monitor last said, reduced to what the cameras need. */
export async function readPrinterViews(db: Database): Promise<Map<string, PrinterView>> {
  const views = new Map<string, PrinterView>()
  for (const printer of await readBambuDashboard(db)) {
    const snapshot = printer.availability === 'online' ? printer.snapshot : null
    const state: CameraPrinterState =
      !snapshot || snapshot.state === 'unknown' ? null : snapshot.state
    const name = snapshot?.jobName?.trim() || null
    views.set(printer.id, {
      state,
      progress: snapshot?.progress ?? null,
      jobKey: snapshot?.jobId ? `bambu:${snapshot.jobId}` : name ? `name:${name}` : null,
      jobName: name,
    })
  }
  return views
}

function describe(error: unknown): string {
  if (error instanceof BlinkCloudError) return error.message
  if (!(error instanceof Error)) return String(error)
  const root = error.cause instanceof Error ? error.cause : error
  return root.message || root.name
}

/** Logs a problem when it starts or changes, not on every retry. */
function problemLog() {
  let current: string | undefined
  return {
    report(problem: string) {
      if (problem !== current) console.warn(`[worker] Blink cameras: ${problem}`)
      current = problem
    },
    recover(message: string) {
      if (current !== undefined) console.log(`[worker] Blink cameras: ${message}`)
      current = undefined
    },
  }
}

async function claimLease(databaseUrl: string, onLost: () => void) {
  // Two workers would wake the same camera twice and race to rotate the refresh token.
  const session = new PgClient({ connectionString: databaseUrl, connectionTimeoutMillis: 5_000 })
  session.on('error', onLost)
  try {
    await session.connect()
    const result = await session.query<{ acquired: boolean }>(
      "select pg_try_advisory_lock(hashtext('printbench:blink-worker')) as acquired",
    )
    if (result.rows[0]?.acquired) return session
  } catch (error) {
    await session.end().catch(() => {})
    throw error
  }
  await session.end()
}

export function startBlinkMonitor(
  db: Database,
  databaseUrl: string,
  directCalls: BlinkCalls = blinkCalls,
  timing = TIMING,
) {
  const controller = new AbortController()
  const { signal } = controller
  let lease: PgClient | undefined
  let leaseLost = false
  let calls = directCalls
  let generation: string | undefined
  let tokens: BlinkTokens | null = null
  let retryAt = 0
  let backoff = timing.firstRetryMs
  /* Kept in memory: losing them on a restart only delays a picture. */
  const printingSince = new Map<string, number>()
  const failures = new Map<string, number>()
  const powerCheckedAt = new Map<string, number>()
  const log = problemLog()
  const tickLog = problemLog()

  function backOff(problem: string) {
    log.report(`${problem} Retrying.`)
    retryAt = Date.now() + backoff + Math.floor(Math.random() * timing.retryJitterMs)
    backoff = Math.min(backoff * 2, LAST_RETRY_MS)
  }

  /** A usable access token, refreshed first if it is about to expire. Null if signed out. */
  async function session(config: BlinkWorkerConfig): Promise<BlinkSession | null> {
    if (!tokens) return null
    if (tokens.expiresAt - Date.now() < REFRESH_EARLY_MS) {
      const fresh = await calls.refreshBlinkTokens(tokens.refreshToken, config.hardwareId)
      // Saved before use: Blink may have retired the old refresh token.
      if (!(await saveBlinkTokens(db, config.generation, fresh))) return null
      tokens = fresh
    }
    return { accessToken: tokens.accessToken, accountId: config.accountId, tier: config.tier }
  }

  async function snap(
    config: BlinkWorkerConfig,
    camera: Camera,
    moment: Parameters<typeof storeCameraPicture>[1]['moment'],
    jobId: string | null,
    progress: number | null,
  ) {
    const at = new Date()
    const answeredRequest = Boolean(camera.snapRequestedAt)
    try {
      const current = await session(config)
      if (!current) return
      const { jpeg, camera: seen } = await calls.takeBlinkSnapshot(current, camera, {
        wait: (ms) => delay(ms, undefined, { signal }),
      })
      const rendition = await renderPhoto(jpeg)
      if (!rendition) throw new Error('Blink sent a picture that could not be read.')
      await storeCameraPicture(db, {
        cameraId: camera.id,
        jobId,
        moment,
        progress,
        rendition,
        takenAt: at,
      })
      let onBattery: boolean | null | undefined
      if (Date.now() - (powerCheckedAt.get(camera.id) ?? 0) > POWER_CHECK_MS) {
        onBattery = await calls.readBlinkCameraOnBattery(current, camera).catch(() => undefined)
        powerCheckedAt.set(camera.id, Date.now())
      }
      await recordBlinkAttempt(db, camera.id, {
        at,
        error: null,
        onBattery,
        battery: seen.battery,
        answeredRequest,
      })
      failures.delete(camera.id)
      backoff = timing.firstRetryMs
      await setBlinkConnectionStatus(db, config.generation, 'ok', null)
      log.recover('pictures are working again.')
    } catch (error) {
      if (signal.aborted) throw error
      const problem = describe(error)
      await recordBlinkAttempt(db, camera.id, { at, error: problem, answeredRequest })
      if (error instanceof BlinkCloudError && error.code === 'signed-out') {
        tokens = null
        log.report(`${problem} Sign in again under Admin → Printers.`)
        await setBlinkConnectionStatus(db, config.generation, 'sign-in-required', problem)
        return
      }
      if (
        error instanceof BlinkCloudError &&
        (error.code === 'unavailable' || error.code === 'blocked')
      ) {
        backOff(problem)
        await setBlinkConnectionStatus(db, config.generation, 'unreachable', problem)
        return
      }
      // The camera itself failed; the schedule allows one retry before it waits.
      failures.set(camera.id, (failures.get(camera.id) ?? 0) + 1)
      log.report(`${camera.blinkId}: ${problem}`)
    }
  }

  async function tickCamera(
    config: BlinkWorkerConfig,
    camera: Camera,
    printer: PrinterView | undefined,
    now: number,
  ) {
    const printerId = camera.printerId
    const state = printer?.state ?? null
    if (printerId && state === 'printing') {
      if (!printingSince.has(printerId)) printingSince.set(printerId, now)
    } else if (printerId) printingSince.delete(printerId)

    let job = printerId ? await readOpenCameraJob(db, printerId) : null
    if (printerId && printer && isActivePrinterState(state)) {
      // A job Bambu gives neither an id nor a name for carries on as whatever job is open.
      const jobKey = printer.jobKey ?? job?.jobKey ?? `started:${new Date(now).toISOString()}`
      job = await openCameraJob(db, {
        printerId,
        printerName: camera.printerName ?? 'Bambu printer',
        jobKey,
        jobName: printer.jobName,
      })
    }

    const plan = planCameraTick({
      now,
      state,
      printingSince: printerId ? (printingSince.get(printerId) ?? null) : null,
      intervalMin: camera.intervalMin,
      job: job && {
        startedAt: job.startedAt.getTime(),
        moments: job.moments,
        lastMoment: job.lastMoment,
        lastTakenAt: job.lastTakenAt?.getTime() ?? null,
      },
      lastAttemptAt: camera.lastAttemptAt?.getTime() ?? null,
      failures: failures.get(camera.id) ?? 0,
      requested: Boolean(camera.snapRequestedAt),
    })
    if (plan.close && job) {
      await closeCameraJob(db, job.id, plan.close)
      failures.delete(camera.id)
      return
    }
    // Blink is backing off: pictures wait, but jobs above still open and close.
    if (plan.snap && now >= retryAt && tokens) {
      await snap(config, camera, plan.snap, job?.id ?? null, printer?.progress ?? null)
    }
  }

  let cleanupAt = 0
  async function tick() {
    if (Date.now() >= cleanupAt) {
      await cleanAgentJobs(db)
      cleanupAt = Date.now() + 60000
    }
    if (leaseLost) {
      await lease?.end().catch(() => {})
      lease = undefined
      leaseLost = false
    }
    const config = await readBlinkWorkerConfig(db)
    if (!config) {
      await lease?.end()
      lease = undefined
      generation = undefined
      tokens = null
      return
    }
    if (!lease)
      lease = await claimLease(databaseUrl, () => {
        leaseLost = true
      })
    if (!lease || signal.aborted) return

    if (generation !== config.generation) {
      calls = config.agentId ? agentBlinkProvider(db, config.agentId, signal) : directCalls
      generation = config.generation
      tokens = config.tokens
      failures.clear()
      retryAt = 0
      backoff = timing.firstRetryMs
      if (!tokens && !config.signInRequired) {
        await setBlinkConnectionStatus(
          db,
          config.generation,
          'sign-in-required',
          'The saved sign-in cannot be read.',
        )
      }
    }
    if (config.signInRequired) tokens = null

    await closeUnwatchedCameraJobs(db)
    if (!config.cameras.length) return
    const printers = await readPrinterViews(db)
    const now = Date.now()
    for (const camera of config.cameras) {
      if (signal.aborted) return
      await tickCamera(
        config,
        camera,
        camera.printerId ? printers.get(camera.printerId) : undefined,
        now,
      )
    }
  }

  const running = (async () => {
    try {
      while (!signal.aborted) {
        await tick().then(
          () => tickLog.recover('updates have resumed.'),
          (error: unknown) => {
            if (!signal.aborted) tickLog.report(`could not update. ${describe(error)}`)
          },
        )
        await delay(timing.tickMs, undefined, { signal, ref: false })
      }
    } catch (error) {
      if (!signal.aborted) throw error
    } finally {
      await lease?.end().catch(() => {})
    }
  })()

  return async () => {
    controller.abort()
    await running
  }
}
