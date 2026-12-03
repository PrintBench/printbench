// @covers DEMO-001
import { describe, expect, it } from 'vitest'
import { demoPrinterStatus } from './demo-printer-status'

describe('simulated demo print', () => {
  it('counts down from three hours through zero and starts the next print', () => {
    const snapshotAt = (minute: number) => demoPrinterStatus(minute * 60_000).snapshot

    expect(snapshotAt(0)).toMatchObject({ minutesRemaining: 180, progress: 0 })
    expect(snapshotAt(90)).toMatchObject({ minutesRemaining: 90, progress: 50 })
    expect(snapshotAt(180)).toMatchObject({ minutesRemaining: 0, progress: 100 })
    expect(snapshotAt(181)).toMatchObject({ minutesRemaining: 180, progress: 0 })
    expect(snapshotAt(182)).toMatchObject({ minutesRemaining: 179 })
  })
})
