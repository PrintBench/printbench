import { setTimeout as delay } from 'node:timers/promises'
import { BambuCloudError, readBambuReport } from '@pb/core/bambu-cloud'
import { connect } from 'mqtt'
import {
  bambuReportTopic,
  createBambuClient,
  requestBambuSnapshot,
  startBambuConnection,
  subscribeBambuReports,
} from './cloud-status'
import { handleReport, type Printer } from './monitor'

/*
 * A long look at one real printer, to answer what a fake broker cannot: how
 * often it reports while paused, and whether it copes with being asked for
 * snapshots. Everything printed is safe to share: states, counts, timings and
 * the names of report fields, never their values.
 */

/** The Dashboard calls an active print stale after this long without a report. */
const STALE_AFTER_MS = 120_000
const REPLY_WITHIN_MS = 60_000
const FIRST_SNAPSHOT_MS = 15_000
/** Less paused time than this says too little to pass or fail on. */
const ENOUGH_PAUSED_MS = 5 * 60_000

type Phase = {
  observedMs: number
  full: number
  changes: number
  temperatureOnly: number
  longestQuietMs: number
  longestUnrefreshedMs: number
  fields: Map<string, number>
}

const seconds = (ms: number) => `${Math.round(ms / 1_000)}s`

function printBlock(payload: Buffer): Record<string, unknown> {
  try {
    const print = (JSON.parse(payload.toString('utf8')) as { print?: unknown } | null)?.print
    return print && typeof print === 'object' ? (print as Record<string, unknown>) : {}
  } catch {
    return {}
  }
}

export function createBambuWatch(startedAt: number, write: (line: string) => void) {
  // Followed with the worker's own code, so this tests what actually ships.
  const printer: Printer = {
    id: 'watch',
    serial: 'watch',
    availability: 'waiting',
    status: null,
    reportAt: null,
    temperatures: null,
    temperaturesAt: null,
    snapshotDue: null,
    finished: null,
    job: null,
    events: [],
    changed: false,
    offline: false,
  }
  const phases = new Map<string, Phase>()
  let state = 'unknown'
  let stateSince = startedAt
  let lastTick = startedAt
  let lastOwnReport = startedAt
  let waitingSince: number | null = null
  let requests = 0
  let replies = 0
  let slowestReplyMs = 0
  let offlineEvents = 0
  let incomplete = 0
  let warnedQuiet = false
  const messageKinds = new Set<string>()

  const log = (now: number, line: string) => {
    const elapsed = Math.round((now - startedAt) / 1_000)
    const clock = `${Math.floor(elapsed / 60)}:${String(elapsed % 60).padStart(2, '0')}`
    write(`[${clock}] ${line}`)
  }

  function phase(): Phase {
    let current = phases.get(state)
    if (!current) {
      current = {
        observedMs: 0,
        full: 0,
        changes: 0,
        temperatureOnly: 0,
        longestQuietMs: 0,
        longestUnrefreshedMs: 0,
        fields: new Map(),
      }
      phases.set(state, current)
    }
    return current
  }

  function tick(now: number) {
    const current = phase()
    current.observedMs += now - lastTick
    lastTick = now
    const quiet = now - Math.max(lastOwnReport, stateSince)
    current.longestQuietMs = Math.max(current.longestQuietMs, quiet)
    if (printer.reportAt) {
      const unrefreshed = now - Math.max(printer.reportAt.getTime(), stateSince)
      current.longestUnrefreshedMs = Math.max(current.longestUnrefreshedMs, unrefreshed)
    }
    if (quiet > STALE_AFTER_MS && !warnedQuiet) {
      log(now, `nothing from the printer for ${seconds(quiet)} while ${state}`)
      warnedQuiet = true
    }
  }

  return {
    tick,
    requested(now: number) {
      requests++
      waitingSince = now
      log(now, `snapshot ${requests} requested`)
    },
    report(payload: Buffer, now: number) {
      tick(now)
      const wasComplete = printer.snapshotDue === null
      handleReport(printer, payload, new Date(now))
      if (wasComplete && printer.snapshotDue !== null) incomplete++

      const report = readBambuReport(payload, null)
      if (!report) return
      if (report.type === 'online' || report.type === 'offline') {
        if (report.type === 'offline') offlineEvents++
        log(now, `Bambu says the printer is ${report.type}`)
        return
      }

      const print = printBlock(payload)
      const kind = /^\d$/.test(String(print.msg)) ? String(print.msg) : 'none'
      messageKinds.add(kind)
      const full = kind === '0'
      const reply = full && waitingSince !== null && now - waitingSince <= REPLY_WITHIN_MS
      if (reply) {
        replies++
        slowestReplyMs = Math.max(slowestReplyMs, now - waitingSince!)
        log(now, `snapshot answered after ${seconds(now - waitingSince!)}`)
        waitingSince = null
      }

      const next = report.type === 'status' ? report.status.state : null
      if (next && next !== state) {
        log(now, `printer is ${next}`)
        state = next
        stateSince = now
      }
      const current = phase()
      // Replies to our own requests would hide how quiet the printer really is.
      if (!reply) {
        lastOwnReport = now
        warnedQuiet = false
      }
      if (full) current.full++
      else if (report.type === 'status') current.changes++
      else {
        current.temperatureOnly++
        for (const key of Object.keys(print)) {
          if (key === 'command' || key === 'msg' || key === 'sequence_id') continue
          current.fields.set(key, (current.fields.get(key) ?? 0) + 1)
        }
      }
    },
    summary(now: number, connectionClosed: boolean): string[] {
      tick(now)
      const lines = ['', `Watched for ${seconds(now - startedAt)}`]
      for (const [name, stats] of phases) {
        if (stats.observedMs < 1_000) continue
        const common = [...stats.fields]
          .sort((a, b) => b[1] - a[1])
          .slice(0, 8)
          .map(([key, count]) => `${key} (${count})`)
        lines.push(
          `${name}: ${seconds(stats.observedMs)}`,
          `  reports: ${stats.temperatureOnly} temperature or other only, ${stats.changes} with job changes, ${stats.full} full`,
          `  longest quiet spell, not counting snapshot replies: ${seconds(stats.longestQuietMs)}`,
          `  longest PrintBench went without a refresh: ${seconds(stats.longestUnrefreshedMs)}`,
          ...(common.length ? [`  fields in the other reports: ${common.join(', ')}`] : []),
        )
      }
      lines.push(
        `snapshots: ${replies} of ${requests} answered, slowest ${seconds(slowestReplyMs)}`,
        `offline notices: ${offlineEvents}; connection closed: ${connectionClosed ? 'yes' : 'no'}`,
        `times PrintBench found its details incomplete: ${incomplete}`,
        `msg values seen: ${[...messageKinds].sort().join(', ') || 'no reports'}`,
      )

      const paused = phases.get('paused')
      if (!paused || paused.observedMs < ENOUGH_PAUSED_MS) {
        lines.push(
          `PAUSED: not judged. Needs 5 minutes paused, saw ${seconds(paused?.observedMs ?? 0)}.`,
        )
      } else {
        const { longestQuietMs: quiet, longestUnrefreshedMs: unrefreshed } = paused
        const passed = Math.max(quiet, unrefreshed) <= STALE_AFTER_MS
        lines.push(
          `PAUSED: ${passed ? 'PASS' : 'FAIL'}. Longest quiet spell ${seconds(quiet)}, longest without a refresh ${seconds(unrefreshed)}; the Dashboard calls a print stale after ${seconds(STALE_AFTER_MS)}.`,
        )
      }
      // A request made as the watch ended has not had its chance to be answered.
      const overdue =
        requests - replies - (waitingSince && now - waitingSince < REPLY_WITHIN_MS ? 1 : 0)
      lines.push(
        overdue > 0 || offlineEvents > 0 || connectionClosed
          ? 'SNAPSHOTS: FAIL. A request went unanswered or the printer or connection dropped.'
          : replies < 2
            ? 'SNAPSHOTS: not judged. Needs at least 2 answered requests.'
            : 'SNAPSHOTS: PASS from this side. Also confirm the print itself did not stutter or stop.',
      )
      return lines
    },
  }
}

export async function watchBambuPrinter(
  { token, username, serial }: { token: string; username: string; serial: string },
  {
    durationMs,
    snapshotEveryMs,
    signal,
    write,
  }: {
    durationMs: number
    snapshotEveryMs: number
    signal: AbortSignal
    write: (line: string) => void
  },
  connectMqtt = connect,
): Promise<void> {
  const topic = bambuReportTopic(serial)
  const client = createBambuClient(token, username, connectMqtt)
  const startedAt = Date.now()
  const watch = createBambuWatch(startedAt, write)
  client.on('message', (received, payload, packet) => {
    if (received === topic && !packet.retain) watch.report(payload, Date.now())
  })
  let closed: boolean
  try {
    await startBambuConnection(client, signal)
    const granted = await subscribeBambuReports(client, [topic], signal)
    if (!granted.has(topic)) {
      throw new BambuCloudError('Bambu did not grant a subscription to the printer’s reports.')
    }
    let nextSnapshot = Date.now() + FIRST_SNAPSHOT_MS
    let sequence = 0
    // Cancelling ends the watch early and still reports what was seen.
    while (!signal.aborted && client.connected && Date.now() - startedAt < durationMs) {
      if (Date.now() >= nextSnapshot) {
        nextSnapshot += snapshotEveryMs
        watch.requested(Date.now())
        await requestBambuSnapshot(client, serial, String(++sequence)).catch(() =>
          write('The snapshot request could not be sent.'),
        )
      }
      watch.tick(Date.now())
      await delay(1_000, undefined, { signal }).catch(() => {})
    }
    closed = !signal.aborted && !client.connected
  } finally {
    await client.endAsync(true)
  }
  for (const line of watch.summary(Date.now(), closed)) write(line)
}
