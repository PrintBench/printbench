const states = {
  IDLE: 'idle',
  SLICING: 'preparing',
  PREPARE: 'preparing',
  RUNNING: 'printing',
  PAUSE: 'paused',
  FINISH: 'finished',
  FAILED: 'failed',
} as const

type PrintState = (typeof states)[keyof typeof states] | 'unknown'

export interface BambuPrintStatus {
  state: PrintState | null
  jobId: string | null
  subtaskId: string | null
  subtaskName: string | null
  fileName: string | null
  progress: number | null
  minutesRemaining: number | null
}

type ReportedFields = {
  state: boolean
  jobName: boolean
  progress: boolean
  minutesRemaining: boolean
}

const emptyStatus: BambuPrintStatus = {
  state: null,
  jobId: null,
  subtaskId: null,
  subtaskName: null,
  fileName: null,
  progress: null,
  minutesRemaining: null,
}

function object(value: unknown): Record<string, unknown> | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : null
}

function textField(value: unknown): string | null | undefined {
  if (value === null) return null
  if (typeof value === 'string') return value.trim().slice(0, 512) || null
}

function countField(value: unknown, max = Number.MAX_SAFE_INTEGER): number | null | undefined {
  if (value === null) return null
  const number = typeof value === 'string' && /^\d+$/.test(value) ? Number(value) : value
  if (typeof number === 'number' && Number.isSafeInteger(number) && number >= 0 && number <= max) {
    return number
  }
}

function idField(value: unknown): string | null | undefined {
  const id = typeof value === 'number' ? countField(value)?.toString() : textField(value)
  if (value === null || id === '0' || id === null) return null
  if (id && /^[A-Za-z0-9_-]{1,64}$/.test(id)) return id
}

function isActive(state: PrintState | null): boolean {
  return state === 'preparing' || state === 'printing' || state === 'paused'
}

function newJob(last: BambuPrintStatus, patch: Partial<BambuPrintStatus>): boolean {
  if (patch.state && isActive(patch.state) && !isActive(last.state) && last.state !== null) {
    return true
  }
  const hasJobId = Boolean(last.jobId && patch.jobId)
  const hasSubtaskId = Boolean(last.subtaskId && patch.subtaskId)
  if (hasJobId || hasSubtaskId) {
    return (
      (hasJobId && last.jobId !== patch.jobId) ||
      (hasSubtaskId && last.subtaskId !== patch.subtaskId)
    )
  }
  if (last.fileName && patch.fileName) return last.fileName !== patch.fileName
  return Boolean(last.subtaskName && patch.subtaskName && last.subtaskName !== patch.subtaskName)
}

/** Cloud status reports can carry a full state or only fields that changed. */
export function readBambuReport(
  payload: Buffer,
  last: BambuPrintStatus | null,
):
  | { type: 'status'; status: BambuPrintStatus; fields: ReportedFields }
  | { type: 'online' | 'offline' }
  | null {
  if (payload.length > 256 * 1024) return null
  let report: Record<string, unknown> | null
  try {
    report = object(JSON.parse(payload.toString('utf8')))
  } catch {
    return null
  }

  const event = object(report?.event)?.event
  if (event === 'client.connected') return { type: 'online' }
  if (event === 'client.disconnected') return { type: 'offline' }

  const print = object(report?.print)
  if (!print || (print.command !== undefined && print.command !== 'push_status')) return null
  const full = print.msg === 0 || print.msg === '0'
  if (!full && print.msg != null && print.msg !== 1 && print.msg !== '1') return null

  const patch: Partial<BambuPrintStatus> = {}
  if (typeof print.gcode_state === 'string') {
    const key = print.gcode_state
    patch.state = Object.hasOwn(states, key) ? states[key as keyof typeof states] : 'unknown'
  }
  const jobId = idField(print.job_id)
  if (jobId !== undefined) patch.jobId = jobId
  const subtaskId = idField(print.subtask_id)
  if (subtaskId !== undefined) patch.subtaskId = subtaskId
  const subtaskName = textField(print.subtask_name)
  if (subtaskName !== undefined) patch.subtaskName = subtaskName
  const file = textField(print.gcode_file)
  if (file !== undefined) patch.fileName = file?.split(/[/\\]/).at(-1) || null
  const progress = countField(print.mc_percent, 100)
  if (progress !== undefined) patch.progress = progress
  const minutes = countField(print.mc_remaining_time)
  if (minutes !== undefined) patch.minutesRemaining = minutes

  if (Object.keys(patch).length === 0) return null
  const base =
    full || !last ? emptyStatus : newJob(last, patch) ? { ...emptyStatus, state: last.state } : last
  const status = { ...base, ...patch }
  return {
    type: 'status',
    status: status.state === 'idle' ? { ...emptyStatus, state: 'idle' } : status,
    fields: {
      state: patch.state !== undefined && patch.state !== 'unknown',
      jobName: Boolean(patch.subtaskName || patch.fileName),
      progress: typeof patch.progress === 'number',
      minutesRemaining: typeof patch.minutesRemaining === 'number',
    },
  }
}
