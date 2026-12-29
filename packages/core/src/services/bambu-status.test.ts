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

  it.each([
    [
      'the new ID and name arrive together before the state changes',
      [{ subtask_id: '2', subtask_name: 'New part' }, { gcode_state: 'PREPARE' }],
    ],
    [
      'the name arrives first, then the ID',
      [{ subtask_name: 'New part' }, { subtask_id: '2' }, { gcode_state: 'PREPARE' }],
    ],
    [
      'the ID arrives first, then the name',
      [{ subtask_id: '2' }, { subtask_name: 'New part' }, { gcode_state: 'PREPARE' }],
    ],
    [
      'an unrecognised state appears mid-print',
      [
        { gcode_state: 'PREPARE', subtask_id: '2', subtask_name: 'New part' },
        { gcode_state: 'SOMETHING_ELSE' },
      ],
    ],
  ])('keeps the new job name when %s', (_case, deltas) => {
    for (const ended of ['FINISH', 'FAILED', 'IDLE']) {
      let current = status({
        msg: 0,
        gcode_state: ended,
        subtask_id: '1',
        subtask_name: 'Old part',
        mc_percent: 100,
      }).status
      for (const delta of [...deltas, { gcode_state: 'RUNNING' }]) {
        current = status({ msg: 1, ...delta }, current).status
      }

      expect(current).toMatchObject({
        state: 'printing',
        subtaskName: 'New part',
        progress: null,
      })
    }
  })

  it('drops the finished job name when the next print starts without saying which', () => {
    const first = status({ msg: 0, gcode_state: 'FINISH', subtask_name: 'Old part' })
    const unrecognised = status({ msg: 1, gcode_state: 'SOMETHING_ELSE' }, first.status)
    const next = status({ msg: 1, gcode_state: 'RUNNING' }, unrecognised.status)

    expect(next.status).toMatchObject({ state: 'printing', subtaskName: null })
  })

  it.each([
    ['whole degrees', { nozzle_temper: 220, bed_temper: 65 }, { nozzle: 220, bed: 65 }],
    [
      'fractions, rounded to a tenth',
      { nozzle_temper: 219.6875, nozzle_target_temper: 220.0 },
      { nozzle: 219.7, nozzleTarget: 220 },
    ],
    [
      'numbers sent as text',
      { bed_temper: '64.5', bed_target_temper: '0' },
      { bed: 64.5, bedTarget: 0 },
    ],
    [
      'misread values, which are left out',
      {
        nozzle_temper: 9_999,
        bed_temper: 'hot',
        nozzle_target_temper: null,
        bed_target_temper: '',
      },
      {},
    ],
  ])('reads temperatures given as %s', (_name, fields, expected) => {
    const payload = Buffer.from(
      JSON.stringify({ print: { command: 'push_status', msg: 1, ...fields } }),
    )
    expect(readBambuReport(payload, null)).toEqual({ type: 'heartbeat', temperatures: expected })
  })

  it('reads temperatures that arrive alongside print status', () => {
    const report = status({ msg: 1, gcode_state: 'RUNNING', nozzle_temper: 215 })
    expect(report.status.state).toBe('printing')
    expect(report.temperatures).toEqual({ nozzle: 215 })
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
