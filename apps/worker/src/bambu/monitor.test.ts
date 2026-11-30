// @covers PRINTER-002
import { describe, expect, it } from 'vitest'
import { claimSnapshot, handleReport, type Printer } from './monitor'

const START = Date.parse('2026-01-01T00:00:00Z')
const at = (seconds: number) => new Date(START + seconds * 1_000)

function printer(): Printer {
  return {
    id: 'printer',
    serial: 'SERIAL123',
    availability: 'waiting',
    status: null,
    reportAt: null,
    snapshotDue: null,
    changed: false,
  }
}

function report(target: Printer, seconds: number, fields: Record<string, unknown>) {
  const payload = JSON.stringify({ print: { command: 'push_status', ...fields } })
  handleReport(target, Buffer.from(payload), at(seconds))
}

const printing = {
  msg: 0,
  gcode_state: 'RUNNING',
  subtask_name: 'Example part',
  mc_percent: 40,
  mc_remaining_time: 90,
}

describe('following a Bambu print', () => {
  it('keeps a paused print current while only temperatures are reported', () => {
    const target = printer()
    report(target, 0, printing)
    report(target, 1, { msg: 1, gcode_state: 'PAUSE' })
    for (let seconds = 60; seconds <= 600; seconds += 60) {
      report(target, seconds, { msg: 1, nozzle_temper: 200 })
    }

    expect(target.reportAt).toEqual(at(600))
    expect(target.availability).toBe('online')
    expect(target.status).toMatchObject({ state: 'paused', subtaskName: 'Example part' })
  })

  it('asks for a snapshot when a long silence leaves only part of the status', () => {
    const target = printer()
    const asked = new Map<string, number>()
    report(target, 0, printing)
    report(target, 600, { msg: 1, mc_percent: 41 })

    expect(claimSnapshot(target, asked, at(615).getTime())).toBe(true)
    report(target, 616, { ...printing, mc_percent: 41 })
    expect(target.availability).toBe('online')
    expect(target.status).toMatchObject({ state: 'printing', subtaskName: 'Example part' })
    expect(claimSnapshot(target, asked, at(2_000).getTime())).toBe(false)
  })

  it('asks again, at a gentle pace, when a snapshot goes unanswered', () => {
    const target = printer()
    const asked = new Map<string, number>()
    report(target, 0, { msg: 1, mc_percent: 41 })

    expect(claimSnapshot(target, asked, at(15).getTime())).toBe(true)
    report(target, 30, { msg: 1, mc_percent: 42 })
    expect(claimSnapshot(target, asked, at(200).getTime())).toBe(false)
    expect(claimSnapshot(target, asked, at(315).getTime())).toBe(true)
  })

  it('leaves five minutes between requests, even when the printer reconnects', () => {
    const target = printer()
    const asked = new Map<string, number>()
    report(target, 0, { msg: 1, mc_percent: 41 })
    expect(claimSnapshot(target, asked, at(15).getTime())).toBe(true)
    report(target, 20, printing)
    const reconnected = JSON.stringify({ event: { event: 'client.connected' } })
    handleReport(target, Buffer.from(reconnected), at(100))

    expect(claimSnapshot(target, asked, at(314).getTime())).toBe(false)
    expect(claimSnapshot(target, asked, at(315).getTime())).toBe(true)
  })

  it('asks for a snapshot when only temperatures arrive and nothing is known', () => {
    const target = printer()
    report(target, 0, { msg: 1, nozzle_temper: 25 })

    expect(claimSnapshot(target, new Map(), at(15).getTime())).toBe(true)
    expect(target.availability).toBe('waiting')
  })

  it('does not bring back old job details after a long silence', () => {
    const target = printer()
    report(target, 0, printing)
    report(target, 600, { msg: 1, nozzle_temper: 200 })

    expect(target.availability).toBe('waiting')
    expect(target.status).toBeNull()
    expect(claimSnapshot(target, new Map(), at(615).getTime())).toBe(true)
  })

  it('asks for the job name when a print starts preparing without one', () => {
    const target = printer()
    report(target, 0, { msg: 0, gcode_state: 'PREPARE' })

    expect(claimSnapshot(target, new Map(), at(15).getTime())).toBe(true)
  })
})
