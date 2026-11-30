import { randomBytes } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import {
  BAMBU_MQTT_HOST,
  BAMBU_MQTT_PORT,
  BambuCloudError,
  readBambuReport,
  type BambuPrintStatus,
} from '@pb/core/bambu-cloud'
import { connect, ErrorWithSubackPacket, type IClientOptions, type MqttClient } from 'mqtt'

const MQTT_TIMEOUT_MS = 15_000
const PASSIVE_WAIT_MS = 30_000
const RECONNECT_WAIT_MS = 60_000
const PUSH_WAIT_MS = 20_000

export class BambuBrokerAuthError extends BambuCloudError {}

function describeMqttFailure(error: unknown): BambuCloudError {
  if (error instanceof BambuCloudError) return error
  const code = error instanceof Error && 'code' in error ? error.code : undefined
  if (code === 4 || code === 5)
    return new BambuBrokerAuthError('Bambu’s MQTT broker rejected the account credentials.')
  if (typeof code === 'string' && /^[A-Z][A-Z0-9_]{0,39}$/.test(code)) {
    return new BambuCloudError(`Could not connect to Bambu’s MQTT broker (${code}).`)
  }
  return new BambuCloudError(
    'Could not connect to Bambu’s MQTT broker before the connection timed out.',
  )
}

function usableStatus(status: BambuPrintStatus | null): boolean {
  return (
    status?.state === 'printing' &&
    status.progress !== null &&
    status.minutesRemaining !== null &&
    (status.subtaskName !== null || status.fileName !== null)
  )
}

export async function startBambuConnection(client: MqttClient, signal: AbortSignal): Promise<void> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(MQTT_TIMEOUT_MS)])
  let cleanup = () => {}
  try {
    deadline.throwIfAborted()
    await new Promise<void>((resolve, reject) => {
      const connected = () => resolve()
      const closed = () => reject(new BambuCloudError('Bambu closed the MQTT connection.'))
      const aborted = () => reject(deadline.reason)
      cleanup = () => {
        client.off('connect', connected)
        client.off('error', reject)
        client.off('close', closed)
        deadline.removeEventListener('abort', aborted)
      }
      client.once('connect', connected)
      client.once('error', reject)
      client.once('close', closed)
      deadline.addEventListener('abort', aborted, { once: true })
      client.connect()
    })
  } catch (error) {
    signal.throwIfAborted()
    throw describeMqttFailure(error)
  } finally {
    cleanup()
  }
}

export function createBambuClient(
  token: string,
  username: string,
  connectMqtt: (options: IClientOptions) => MqttClient = connect,
) {
  const client = connectMqtt({
    protocol: 'mqtts',
    host: BAMBU_MQTT_HOST,
    port: BAMBU_MQTT_PORT,
    clientId: `printbench-${randomBytes(6).toString('hex')}`,
    username,
    password: token,
    protocolVersion: 4,
    clean: true,
    manualConnect: true,
    reconnectPeriod: 0,
    queueQoSZero: false,
    connectTimeout: MQTT_TIMEOUT_MS,
    rejectUnauthorized: true,
    log: () => {},
  })
  client.on('error', () => {})
  return client
}

export function bambuReportTopic(serial: string) {
  if (!/^[A-Za-z0-9]{6,32}$/.test(serial)) throw new BambuCloudError('Invalid Bambu printer ID.')
  return `device/${serial}/report`
}

export async function subscribeBambuReports(
  client: MqttClient,
  topics: string[],
  signal: AbortSignal,
) {
  const grants = await Promise.race([
    client.subscribeAsync(topics, { qos: 0 }),
    delay(MQTT_TIMEOUT_MS, null, { signal, ref: false }),
  ]).catch((error: unknown) => {
    signal.throwIfAborted()
    if (error instanceof ErrorWithSubackPacket && error.packet.granted.length === topics.length) {
      return topics.flatMap((topic, index) =>
        error.packet.granted[index] === 0 ? [{ topic, qos: 0 }] : [],
      )
    }
    throw new BambuCloudError('Could not subscribe to the printer’s MQTT reports.', {
      cause: error,
    })
  })
  if (!grants) throw new BambuCloudError('Bambu did not acknowledge the report subscription.')
  return new Set(grants.filter((entry) => entry.qos === 0).map((entry) => entry.topic))
}

export async function requestBambuSnapshot(client: MqttClient, serial: string, sequenceId = '0') {
  // This is the only request sent to the printer. It asks for telemetry without changing the job.
  const request = {
    pushing: { command: 'pushall', sequence_id: sequenceId, version: 1, push_target: 1 },
  }
  try {
    await Promise.race([
      client.publishAsync(`device/${serial}/request`, JSON.stringify(request), { qos: 0 }),
      delay(5_000, undefined, { ref: false }).then(() => {
        throw new Error('Snapshot request timed out')
      }),
    ])
  } catch {
    throw new BambuCloudError('Could not request a status snapshot from Bambu.')
  }
}

async function waitForStatus(
  status: () => BambuPrintStatus | null,
  client: MqttClient,
  waitMs: number,
  signal: AbortSignal,
): Promise<void> {
  const deadline = performance.now() + waitMs
  while (!usableStatus(status()) && performance.now() < deadline) {
    if (!client.connected)
      throw new BambuCloudError('Bambu’s MQTT connection closed during the trial.')
    await delay(200, undefined, { signal })
  }
}

export async function observeBambuCloudStatus(
  { token, username, serial }: { token: string; username: string; serial: string },
  {
    allowSnapshotRequest,
    baseline = null,
    signal,
  }: { allowSnapshotRequest: boolean; baseline?: BambuPrintStatus | null; signal: AbortSignal },
  connectMqtt = connect,
): Promise<{
  status: BambuPrintStatus | null
  usedSnapshotRequest: boolean
  offline: boolean
  receivedAt: string | null
  usedEarlierJobDetails: boolean
}> {
  signal.throwIfAborted()
  const reportTopic = bambuReportTopic(serial)
  const client = createBambuClient(token, username, connectMqtt)
  let status: BambuPrintStatus | null = baseline
  let receivedAt: string | null = null
  const reported = { state: false, jobName: false, progress: false, minutesRemaining: false }
  let offline = false
  let usedSnapshotRequest = false
  client.on('message', (topic, payload, packet) => {
    if (topic !== reportTopic || packet.retain) return
    const report = readBambuReport(payload, status)
    if (!report || report.type === 'heartbeat') return
    if (report.type === 'status') {
      status = report.status
      receivedAt = new Date().toISOString()
      reported.state ||= report.fields.state
      reported.jobName ||= report.fields.jobName
      reported.progress ||= report.fields.progress
      reported.minutesRemaining ||= report.fields.minutesRemaining
    } else {
      status = null
      receivedAt = null
      reported.state = reported.jobName = reported.progress = reported.minutesRemaining = false
    }
    offline = report.type === 'offline'
  })
  const freshStatus = () => (reported.progress && reported.minutesRemaining ? status : null)

  try {
    await startBambuConnection(client, signal)
    const granted = await subscribeBambuReports(client, [reportTopic], signal)
    if (!granted.has(reportTopic)) {
      throw new BambuCloudError('Bambu did not grant a subscription to the printer’s reports.')
    }

    await waitForStatus(
      freshStatus,
      client,
      baseline && !allowSnapshotRequest ? RECONNECT_WAIT_MS : PASSIVE_WAIT_MS,
      signal,
    )
    if (!usableStatus(freshStatus()) && allowSnapshotRequest && !offline) {
      usedSnapshotRequest = true
      await requestBambuSnapshot(client, serial)
      await waitForStatus(freshStatus, client, PUSH_WAIT_MS, signal)
    }
    return {
      status:
        status && receivedAt
          ? {
              ...status,
              progress: reported.progress ? status.progress : null,
              minutesRemaining: reported.minutesRemaining ? status.minutesRemaining : null,
            }
          : null,
      usedSnapshotRequest,
      offline,
      receivedAt,
      usedEarlierJobDetails: Boolean(
        baseline && receivedAt && (!reported.state || !reported.jobName),
      ),
    }
  } finally {
    await client.endAsync(true)
  }
}
