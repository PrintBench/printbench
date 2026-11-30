// @covers PRINTER-002
import { describe, expect, it } from 'vitest'
import { readBambuReport, type BambuPrintStatus } from './bambu-status'

function status(fields: Record<string, unknown>, previous: BambuPrintStatus | null = null) {
  const payload = Buffer.from(JSON.stringify({ print: { command: 'push_status', ...fields } }))
  const report = readBambuReport(payload, previous)
  if (report?.type !== 'status') throw new Error('Expected a print report')
  return report
}

describe('Bambu print reports', () => {
  it('merges fresh progress after a reconnect while keeping the current job label', () => {
    const first = status({
      msg: 0,
      gcode_state: 'RUNNING',
      job_id: '41',
      subtask_name: 'Example model',
      mc_percent: '54',
      mc_remaining_time: 23,
    })
    const recovered = status({ msg: 1, mc_percent: 55, mc_remaining_time: '22' }, first.status)
    expect(recovered.status).toMatchObject({
      state: 'printing',
      subtaskName: 'Example model',
      progress: 55,
      minutesRemaining: 22,
    })
    expect(recovered.fields).toEqual({
      state: false,
      jobName: false,
      progress: true,
      minutesRemaining: true,
    })
  })

  it('never carries a previous job name, percent or ETA into a new job', () => {
    const first = status({
      msg: 0,
      gcode_state: 'FINISH',
      job_id: '41',
      subtask_name: 'Old part',
      mc_percent: 100,
      mc_remaining_time: 0,
    })
    const next = status({ msg: 1, gcode_state: 'PREPARE', job_id: '42' }, first.status)
    expect(next.status).toMatchObject({
      state: 'preparing',
      jobId: '42',
      subtaskName: null,
      progress: null,
      minutesRemaining: null,
    })
    const full = status(
      { msg: 0, gcode_state: 'RUNNING', gcode_file: '/cache/new part.3mf' },
      next.status,
    )
    expect(full.status).toMatchObject({
      state: 'printing',
      fileName: 'new part.3mf',
      subtaskName: null,
      progress: null,
    })
  })

  it('ignores malformed telemetry and recognises printer disconnect events', () => {
    expect(readBambuReport(Buffer.from('{'), null)).toBeNull()
    expect(
      readBambuReport(
        Buffer.from(JSON.stringify({ print: { command: 'push_status', mc_percent: -5 } })),
        null,
      ),
    ).toBeNull()
    expect(
      readBambuReport(
        Buffer.from(JSON.stringify({ event: { event: 'client.disconnected' } })),
        null,
      ),
    ).toEqual({ type: 'offline' })
  })
})
