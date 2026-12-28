import type { WebhookEventType } from '../webhooks/event-types'
import type { BambuSnapshot } from './bambu-monitor'
import { isActiveBambuState } from './bambu-status'

export interface BambuPrintEvent {
  type: Extract<WebhookEventType, `printer.print_${string}`>
  job: BambuSnapshot
}

/**
 * Whether two reports either side of a gap describe different prints. The ID
 * can be a job's or a subtask's and the name a job's or a file's, depending on
 * what the printer sent, so one of them changing alone proves nothing.
 */
function differentJob(last: BambuSnapshot, next: BambuSnapshot): boolean {
  return Boolean(
    last.jobId &&
    next.jobId &&
    last.jobId !== next.jobId &&
    last.jobName &&
    next.jobName &&
    last.jobName !== next.jobName,
  )
}

/**
 * What a printer did between two reports, and which report to compare the next
 * one with. Says nothing about what was not seen: a printer first heard from in
 * the middle of a print has not just started it, and one that was printing and
 * is now idle did not say how the print ended.
 *
 * @param following Whether nothing was missed between the two reports.
 */
export function readBambuPrintEvents(
  last: BambuSnapshot | null,
  next: BambuSnapshot,
  following: boolean,
): { job: BambuSnapshot | null; events: BambuPrintEvent[] } {
  // A print can be announced before its name is. Wait for the name, which the
  // monitor asks for, unless the print gets going without one.
  if (next.state === 'unknown' || (next.state === 'preparing' && !next.jobName))
    return { job: last, events: [] }
  if (!last || last.state === 'unknown') return { job: next, events: [] }

  const types: BambuPrintEvent['type'][] = []
  const wasActive = isActiveBambuState(last.state)
  if (isActiveBambuState(next.state)) {
    const started = !wasActive || (!following && differentJob(last, next))
    if (started) types.push('printer.print_started')
    if (next.state === 'paused' && (started || last.state !== 'paused'))
      types.push('printer.print_paused')
    if (next.state === 'printing' && !started && last.state === 'paused')
      types.push('printer.print_resumed')
  } else if (wasActive && next.state === 'finished') types.push('printer.print_completed')
  else if (wasActive && next.state === 'failed') types.push('printer.print_failed')
  return { job: next, events: types.map((type) => ({ type, job: next })) }
}
