// @covers PRINTER-003
import { randomUUID } from 'node:crypto'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { eq } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { createDb, schema } from '@pb/db'
import {
  disconnectBambuMonitor,
  readBambuMonitorSettings,
  setBambuPrinterSelection,
  writeBambuWorkerStatus,
} from '@pb/core/bambu-monitor'
import { startBambuMonitorSignIn } from '@pb/core/bambu-monitor-sign-in'
import { inviteAgent, pairAgent, revokeAgent } from '@pb/core/agent'
import { BlinkCloudError, type BlinkTokens } from '@pb/core/blink-cloud'
import {
  disconnectBlink,
  linkBlinkCamera,
  readBlinkSettings,
  readBlinkWorkerConfig,
} from '@pb/core/blink-monitor'
import { startBlinkSignIn } from '@pb/core/blink-monitor-sign-in'
import { startBlinkMonitor, type BlinkCalls } from './monitor'

/** A real JPEG, small enough to inline, so the picture goes through the real renderer. */
const JPEG = Buffer.from(
  '/9j/2wBDAA0JCgsKCA0LCgsODg0PEyAVExISEyccHhcgLikxMC4pLSwzOko+MzZGNywtQFdBRkxOUlNSMj5aYVpQYEpRUk//2wBDAQ4ODhMREyYVFSZPNS01T09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT09PT0//wAARCAAkAEADASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFgEBAQEAAAAAAAAAAAAAAAAAAAQF/8QAFBEBAAAAAAAAAAAAAAAAAAAAAP/aAAwDAQACEQMRAD8AjgJWWAAAAAAAAAAAAAAAAAAAAAA//9k=',
  'base64',
)

describe('the Blink camera worker', { tags: ['integration'] }, () => {
  let db: ReturnType<typeof createDb>['db']
  let pool: ReturnType<typeof createDb>['pool']
  let dataDir: string
  let fixtureCreated = false
  let stop: (() => Promise<void>) | undefined
  const admin = randomUUID()
  const patience = { timeout: 5_000, interval: 25 }
  const snaps: string[] = []
  const refreshes: string[] = []
  let cameraFails = false

  const calls: BlinkCalls = {
    takeBlinkSnapshot: async (session, camera) => {
      snaps.push(session.accessToken)
      if (cameraFails) throw new BlinkCloudError('camera-failed', 'Thumbnail failed', 524)
      return {
        jpeg: JPEG,
        camera: {
          ...camera,
          productType: 'catalina_indoor',
          name: 'Cam',
          thumbnail: '1',
          battery: 'ok',
        },
      }
    },
    refreshBlinkTokens: async (refreshToken) => {
      refreshes.push(refreshToken)
      return {
        accessToken: 'fresh-access',
        refreshToken: 'rotated-refresh',
        expiresAt: Date.now() + 4 * 3_600_000,
      }
    },
    readBlinkCameraOnBattery: async () => false,
  }

  let printerId = ''
  let generation = ''
  async function report(state: 'printing' | 'paused' | 'finished' | 'idle', jobId = 'job-1') {
    const now = new Date()
    await writeBambuWorkerStatus(db, generation, [
      {
        printerId,
        connectionGeneration: generation,
        availability: 'online',
        snapshot: { state, jobName: 'Benchy.gcode.3mf', jobId, progress: 40, minutesRemaining: 30 },
        reportAt: now,
        offline: false,
        updatedAt: now,
      },
    ])
  }
  /** Lets the next picture through the minimum gap between attempts. */
  const rest = () =>
    db.update(schema.blinkCameras).set({ lastAttemptAt: new Date(Date.now() - 5 * 60_000) })
  /**
   * Waits for the worker to write down its latest attempt, which it does after
   * calling the camera and storing the picture. Seeing either of those is not
   * enough: the record may still be on its way, and would undo a rest().
   */
  const attemptRecorded = () =>
    vi.waitFor(async () => {
      const [camera] = await db.select().from(schema.blinkCameras)
      expect(camera?.lastAttemptAt?.getTime() ?? 0).toBeGreaterThan(Date.now() - 60_000)
    }, patience)
  const jobs = () =>
    db
      .select()
      .from(schema.printCameraJobs)
      .where(eq(schema.printCameraJobs.bambuPrinterId, printerId))
  const pictures = async () => {
    const [job] = await jobs()
    if (!job) return []
    return db
      .select()
      .from(schema.printCameraSnapshots)
      .where(eq(schema.printCameraSnapshots.jobId, job.id))
  }

  beforeAll(async () => {
    dataDir = await mkdtemp(path.join(tmpdir(), 'pb-blink-worker-'))
    process.env.DATA_DIR = dataDir
    ;({ db, pool } = createDb())
    const configured = await db
      .select({ id: schema.blinkConnection.id })
      .from(schema.blinkConnection)
      .limit(1)
    if (configured.length) throw new Error('Use a disposable database without a Blink account.')
    vi.stubEnv('BETTER_AUTH_SECRET', 'blink-worker-only-test-secret')
    await db.insert(schema.user).values({
      id: admin,
      name: 'Camera worker fixture',
      email: `${admin}@example.test`,
      role: 'admin',
    })
    fixtureCreated = true

    await startBambuMonitorSignIn(db, admin, 'printer-user@example.test', 'password', {
      beginBambuSignIn: async () => ({ state: 'authenticated', token: 'example-fixture-token' }),
      finishBambuSignIn: async () => 'example-fixture-token',
      bambuMqttUsername: async () => 'u_373',
      listBambuCloudPrinters: async () => [
        { serial: 'CAMWORKER01', name: 'A1 mini', model: 'A1 mini', online: true },
      ],
    })
    const { devices } = await readBambuMonitorSettings(db)
    printerId = devices[0]!.id
    await setBambuPrinterSelection(db, admin, printerId, true)
    generation = (await db.select().from(schema.bambuCloudConnection))[0]!.generation

    // An access token about to expire, so the first picture has to refresh it.
    const nearlyExpired: BlinkTokens = {
      accessToken: 'old-access',
      refreshToken: 'old-refresh',
      expiresAt: Date.now() + 60_000,
    }
    await startBlinkSignIn(db, admin, 'camera-owner@example.test', 'pw', {
      beginBlinkSignIn: async () => ({ state: 'authenticated', tokens: nearlyExpired }),
      finishBlinkSignIn: async () => nearlyExpired,
      readBlinkAccount: async () => ({ accountId: 1, tier: 'e011' }),
      listBlinkCameras: async () => [
        {
          blinkId: 7,
          networkId: 8,
          kind: 'default',
          productType: 'catalina_indoor',
          name: 'Cam',
          thumbnail: null,
          battery: 'ok',
        },
      ],
      readBlinkCameraOnBattery: async () => true,
    })
    const [camera] = (await readBlinkSettings(db)).cameras
    await linkBlinkCamera(db, admin, camera!.id, printerId)
    await report('paused')
    stop = startBlinkMonitor(db, process.env.DATABASE_URL!, calls, {
      tickMs: 20,
      firstRetryMs: 200,
      retryJitterMs: 0,
    })
  })

  afterAll(async () => {
    await stop?.()
    if (fixtureCreated) {
      await db
        .delete(schema.printCameraJobs)
        .where(eq(schema.printCameraJobs.printerName, 'A1 mini'))
      await disconnectBlink(db, admin)
      await disconnectBambuMonitor(db, admin)
      await db.delete(schema.user).where(eq(schema.user.id, admin))
      await db
        .delete(schema.verification)
        .where(eq(schema.verification.identifier, `printbench:blink:attempts:${admin}`))
      await db
        .delete(schema.verification)
        .where(eq(schema.verification.identifier, `printbench:makerworld:attempt:${admin}`))
    }
    await pool?.end()
    await rm(dataDir, { recursive: true, force: true })
    vi.unstubAllEnvs()
  })

  it('photographs a paused print, saving the rotated refresh token before using the new access token', async () => {
    await vi.waitFor(
      async () => expect((await pictures()).map((p) => p.moment)).toEqual(['paused']),
      patience,
    )
    await attemptRecorded()
    expect(refreshes).toEqual(['old-refresh'])
    expect(snaps).toEqual(['fresh-access'])
    expect((await readBlinkWorkerConfig(db))?.tokens?.refreshToken).toBe('rotated-refresh')
    expect((await readBlinkSettings(db)).cameras[0]).toMatchObject({
      hasPicture: true,
      onBattery: false,
      lastError: null,
    })
  })

  it('takes an end picture when the print finishes, then closes the job', async () => {
    await rest()
    await report('finished')
    await vi.waitFor(async () => {
      const [job] = await jobs()
      expect(job).toMatchObject({ endState: 'finished', jobKey: 'bambu:job-1' })
    }, patience)
    expect((await pictures()).map((p) => p.moment)).toEqual(['paused', 'end'])
  })

  it('retries a camera that failed once, then leaves it alone until its next picture is due', async () => {
    await db
      .delete(schema.printCameraJobs)
      .where(eq(schema.printCameraJobs.bambuPrinterId, printerId))
    cameraFails = true
    snaps.length = 0
    await rest()
    await report('paused', 'job-2')
    await vi.waitFor(() => expect(snaps).toHaveLength(1), patience)
    await attemptRecorded()
    await rest()
    await vi.waitFor(() => expect(snaps).toHaveLength(2), patience)
    await attemptRecorded()
    await rest()
    await new Promise((resolve) => setTimeout(resolve, 300))
    expect(snaps).toHaveLength(2)
    expect((await readBlinkSettings(db)).cameras[0]?.lastError).toMatch(/Thumbnail failed/)
  })

  it('cancels an unclaimed agent picture on shutdown without using the direct client', async () => {
    await stop?.()
    const invite = await inviteAgent(db, admin)
    try {
      await pairAgent(db, invite.secret, randomUUID())
      await db.update(schema.blinkConnection).set({ agentId: invite.id, generation: randomUUID() })
      await db.update(schema.blinkCameras).set({ lastAttemptAt: null, snapRequestedAt: new Date() })
      snaps.length = 0
      stop = startBlinkMonitor(db, process.env.DATABASE_URL!, calls, {
        tickMs: 30,
        firstRetryMs: 200,
        retryJitterMs: 0,
      })
      await vi.waitFor(
        async () => expect(await db.select().from(schema.agentJobs)).toHaveLength(1),
        patience,
      )
      await stop()
      expect(await db.select().from(schema.agentJobs)).toHaveLength(0)
      expect(snaps).toHaveLength(0)
    } finally {
      await revokeAgent(db, admin, invite.id)
    }
  })
})
