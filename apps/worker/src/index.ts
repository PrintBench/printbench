/**
 * Worker process. Runs everything that must not block page rendering:
 * library scanning, geometry analysis, thumbnail rendering, resumable uploads
 * and streaming ZIP downloads.
 *
 * Shares packages/db|core|mesh|jobs with the web app, and imports neither React
 * nor Next. Auth is a web-tier concern and is deliberately absent here; the demo
 * reset borrows only its password hashing (@pb/auth/password-hash).
 */
import { createServer } from 'node:http'
import path from 'node:path'
import { mkdirSync, readFileSync } from 'node:fs'
import { sql } from 'drizzle-orm'
import { DEMO_UNAVAILABLE, installLogCapture, isDemoMode, loadRootEnv } from '@pb/core'
import { createDb } from '@pb/db'
import { JOB, getQueue, type JobHandler, type JobName } from '@pb/jobs'
import { withMemoryDiagnostics } from './memory-diagnostics'
import { handleLibraryScan } from './jobs/scan'
import { handleModelMove } from './jobs/move'
import { handleModelMerge } from './jobs/merge'
import { handleLibraryRemove } from './jobs/remove-library'
import { handleMakerWorldImport } from './jobs/import'
import { handleFileAnalyze, handleFileDigest, handleFileThumbnail } from './jobs/analyze'
import { handleHealthDetect } from './jobs/health'
import { handleMaintArchive, handleMaintReconcile } from './jobs/maintenance'
import { handleScheduleSweep } from './jobs/schedule'
import { handleFilamentCatalogSync } from './jobs/filament-catalog'
import { handleZipRequest } from './http/zip'
import { handleUploadRequest } from './http/upload'
import { createBackupHandler } from './backup/http'
import { runBucketBackup } from './backup/scheduled'
import { activeWatchCount, startWatchReconciler } from './watch/watcher'
import { startWebhookSender } from './webhooks/sender'
import { createDemoScheduler } from './demo/schedule'
import { startBambuMonitor } from './bambu/monitor'
import { startBlinkMonitor } from './blink/monitor'
import { startShopifyMonitor } from './shopify/monitor'

// Must run before anything reads DATABASE_URL.
loadRootEnv()

/*
 * From here on, everything written to the console is also kept in Postgres,
 * where the web UI can show it. Installed before anything else logs.
 */
const logs = installLogCapture({ role: 'worker', version: appVersion() })

function appVersion(): string | undefined {
  try {
    const manifest = new URL('../../../package.json', import.meta.url)
    return (JSON.parse(readFileSync(manifest, 'utf8')) as { version?: string }).version
  } catch {
    return undefined
  }
}

const PORT = Number(process.env.WORKER_PORT ?? 3001)

/*
 * Uploads land here first and move into the library only once complete, so a
 * scan never sees a half-written mesh.
 */
const STAGING_DIR = path.resolve(process.env.DATA_DIR ?? './data', 'uploads')
mkdirSync(STAGING_DIR, { recursive: true })

const { pool, db } = createDb()

/** True while a demo reset is swapping the database and files out from under uploads. */
let demoResetting = false

/*
 * The shared singleton, NOT a fresh JobQueue.
 *
 * Job handlers reach the queue through getQueue() to fan out follow-up work.
 * If this process started a different instance, that call would return an
 * unstarted queue and every enqueue from inside a handler would throw — which
 * is exactly what happened when the scan tried to queue thumbnail work.
 */
const queue = getQueue()

/*
 * Backup and restore. A restore replaces the database underneath everything
 * else in this process, so it gets to stop the job handlers and the watchers
 * first and start them again afterwards.
 */
const backup = createBackupHandler({
  directory: path.resolve(process.env.DATA_DIR ?? './data', 'backups'),
  appVersion: appVersion(),
  pause: pauseWork,
  resume: resumeWork,
})

const server = createServer((req, res) => {
  // Named pathname, not path: `path` is the node module imported above.
  const pathname = (req.url ?? '').split('?')[0] ?? ''

  if (pathname === '/api/upload/health' || pathname === '/health') {
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ status: 'ok', role: 'worker' }))
    return
  }

  /*
   * Whole-model ZIPs are built here rather than in the web process: an 8 GB
   * archive occupies a thread for minutes, and doing that in the page-rendering
   * process makes the UI stutter for everyone.
   */
  if (pathname === '/api/download/model') {
    handleZipRequest(req, res).catch((error) => {
      console.error('[zip] unhandled failure:', error)
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'text/plain' })
        res.end('Download failed')
      } else {
        res.destroy()
      }
    })
    return
  }

  if (pathname.startsWith('/api/backup/')) {
    // The web tier never signs a backup ticket on a demo, but the first-run
    // restore route is unauthenticated by design, so refuse here as well.
    if (isDemoMode()) {
      res.writeHead(403, { 'content-type': 'application/json' })
      res.end(JSON.stringify({ error: DEMO_UNAVAILABLE }))
      return
    }
    void backup.handle(req, res)
    return
  }

  // Resumable uploads. tus owns everything under this prefix, including the
  // per-upload URLs it hands back.
  if (pathname.startsWith('/api/upload')) {
    if (backup.isRestoring() || demoResetting) {
      // An upload landing now would be indexed into a database about to vanish.
      res.writeHead(503, { 'content-type': 'text/plain', 'retry-after': '60' })
      res.end('A restore is in progress')
      return
    }
    handleUploadRequest(req, res, STAGING_DIR)
    return
  }

  res.writeHead(404, { 'content-type': 'application/json' })
  res.end(JSON.stringify({ error: 'not found' }))
})

/** Registers every job handler and schedule. Run at boot and again after a restore. */
async function startWork(): Promise<void> {
  await queue.start()
  console.log('[worker] job queue ready')

  const work = <N extends JobName>(name: N, handler: JobHandler<N>) =>
    queue.work(name, withMemoryDiagnostics(name, handler))
  await work(JOB.libraryScan, handleLibraryScan)
  await work(JOB.makerWorldImport, handleMakerWorldImport)
  await work(JOB.modelMove, handleModelMove)
  await work(JOB.modelMerge, handleModelMerge)
  await work(JOB.libraryRemove, handleLibraryRemove)
  await work(JOB.fileAnalyze, handleFileAnalyze)
  await work(JOB.fileThumbnail, handleFileThumbnail)
  await work(JOB.fileDigest, handleFileDigest)
  await work(JOB.healthDetect, handleHealthDetect)
  await work(JOB.maintReconcile, handleMaintReconcile)
  await work(JOB.maintArchive, handleMaintArchive)
  await work(JOB.scheduleSweep, handleScheduleSweep)
  await work(JOB.filamentCatalogSync, handleFilamentCatalogSync)
  await work(JOB.backupRun, async (payload) => {
    // Its own record and audit entry say how it went; a failed backup is not
    // retried by the queue, because the next scheduled one is the retry.
    await runBucketBackup({ pool, db, appVersion: appVersion(), ...payload })
  })
  console.log(
    '[worker] handlers: library.scan, library.remove, model.move, file.analyze, file.thumbnail, file.digest, ' +
      'health.detect, library.schedule, maint.reconcile, maint.archive, filament-catalog.sync, backup.run',
  )

  /*
   * Load the filament catalogue bundled with this release. Here rather than in
   * main() because startWork() also runs after a restore, which empties the
   * catalogue tables (they are not backed up). Usually a one-row no-op.
   */
  await queue.send(JOB.filamentCatalogSync, {}, { singletonKey: 'filament-catalog' })

  /*
   * Re-enqueues derived work that was lost — a worker killed mid-render leaves
   * a file pending forever otherwise, and the symptom is a thumbnail that
   * simply never appears.
   */
  await queue.schedule(JOB.maintReconcile, '*/15 * * * *', {})
  console.log('[worker] scheduled: maintenance sweep every 15 minutes')

  /*
   * Per-library scan schedules are evaluated here rather than registered with
   * pg-boss, which keeps only one schedule per queue name. Every five minutes
   * is fine granularity for a schedule measured in hours, and means a change
   * made in the UI takes effect almost at once.
   */
  await queue.schedule(JOB.scheduleSweep, '*/5 * * * *', {})
  console.log('[worker] scheduled: library schedule sweep every 5 minutes')

  /*
   * A nightly health pass, so problems that appear without a scan — a digest
   * finishing and revealing a duplicate, metadata edited away — are still
   * found. 03:20 rather than exactly 03:00: every self-hosted cron in the
   * world fires on the hour.
   */
  await queue.schedule(JOB.healthDetect, '20 3 * * *', { skipCosmetic: false })
  console.log('[worker] scheduled: library health nightly at 03:20')

  /*
   * The archive sweep, which is the only scheduled job that deletes anything.
   * Deliberately after the health pass: if health has just found every model in
   * a library missing, that is exactly the case prune() refuses to act on.
   */
  await queue.schedule(JOB.maintArchive, '45 3 * * *', {})
  console.log('[worker] scheduled: archive sweep nightly at 03:45')

  /*
   * Optional, per-library, off by default. Reconciled on the same "sweep and
   * compare to the database" pattern as the scan schedule above, rather than
   * reacting to library changes directly — see watch/watcher.ts.
   */
  stopWatching = startWatchReconciler()
  if (!isDemoMode() && process.env.DATABASE_URL) {
    stopBambu = startBambuMonitor(db, process.env.DATABASE_URL)
    stopBlink = startBlinkMonitor(db, process.env.DATABASE_URL)
    stopShopify = startShopifyMonitor(db, process.env.DATABASE_URL)
  }
  console.log('[worker] watch reconciler started, sweeping every 60s')

  /*
   * Webhooks run beside the job queue rather than on it: the deliveries table
   * is its own queue, with exact retry times a pg-boss retry policy cannot
   * express, and a NOTIFY wakes the sender the moment an event is recorded.
   */
  stopWebhooks = startWebhookSender({
    db,
    pool,
    userAgent: `PrintBench/${appVersion() ?? 'dev'} (webhooks)`,
  })
  console.log('[worker] webhook sender started')
}

/** Stops handlers and watchers, waiting for running jobs to finish. */
async function pauseWork(): Promise<void> {
  await stopBambu?.()
  stopBambu = undefined
  await stopBlink?.()
  stopBlink = undefined
  await stopShopify?.()
  stopShopify = undefined
  await stopWatching?.()
  stopWatching = undefined
  await stopWebhooks?.()
  stopWebhooks = undefined
  await queue.stop()
  console.log('[worker] job handlers paused')
}

async function resumeWork({ restored }: { restored: boolean }): Promise<void> {
  if (restored) {
    // Whatever was queued names files and libraries from the old database.
    await queue.start()
    await queue.discardPending()
  }
  await startWork()
}

async function main(): Promise<void> {
  await db.execute(sql`select 1`)
  console.log('[worker] database reachable')

  /*
   * A demo instance seeds itself: on first boot, after a missed midnight, and
   * then every night. The reset resumes work itself (even when it fails), so
   * startWork() runs here only when no reset was needed.
   */
  let started = false
  if (isDemoMode()) {
    const demo = createDemoScheduler({
      db,
      pool,
      dataDir: path.resolve(process.env.DATA_DIR ?? './data'),
      pauseWork,
      resumeWork,
      onResetting: (resetting) => {
        demoResetting = resetting
      },
    })
    try {
      started = await demo.catchUp()
    } catch {
      started = true
    }
    demo.arm()
  }
  if (!started) await startWork()

  await new Promise<void>((resolve) => server.listen(PORT, resolve))
  console.log(`[worker] listening on :${PORT}`)
  console.log('[worker] ready')
}

/**
 * Graceful shutdown. Docker sends SIGTERM and waits 10s before SIGKILL; a job
 * killed mid-write leaves a partially indexed library, so stop accepting work
 * and drain first.
 */
let shuttingDown = false
let stopWatching: (() => Promise<void>) | undefined
let stopWebhooks: (() => Promise<void>) | undefined
let stopBambu: (() => Promise<void>) | undefined
let stopBlink: (() => Promise<void>) | undefined
let stopShopify: (() => Promise<void>) | undefined
async function shutdown(signal: string): Promise<void> {
  if (shuttingDown) return
  shuttingDown = true
  console.log(`[worker] ${signal} received, shutting down`)

  const timer = setTimeout(() => {
    console.error('[worker] drain timed out, exiting anyway')
    process.exit(1)
  }, 40_000)
  timer.unref()

  try {
    console.log(`[worker] closing ${activeWatchCount()} filesystem watcher(s)`)
    await stopBambu?.()
    await stopBlink?.()
    await stopShopify?.()
    await stopWebhooks?.()
    await logs.retire()
    await stopWatching?.()
    await new Promise<void>((resolve) => server.close(() => resolve()))
    await queue.stop()
    console.log('[worker] clean shutdown')
    await logs.flush()
    await pool.end()
    process.exit(0)
  } catch (error) {
    console.error('[worker] error during shutdown:', error)
    process.exit(1)
  }
}

process.on('SIGTERM', () => void shutdown('SIGTERM'))
process.on('SIGINT', () => void shutdown('SIGINT'))

main().catch((error) => {
  console.error('[worker] failed to start:', error)
  process.exit(1)
})
