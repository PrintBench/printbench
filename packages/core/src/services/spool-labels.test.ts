// @covers FILAMENT-003
import { describe, expect, it } from 'vitest'
import { newSpoolCode, scannedSpoolCode } from './filament-service'
import {
  customLabelPaper,
  isLocalOnly,
  LABEL_PAPERS,
  labelReturnPath,
  layOutLabels,
  spoolLabelUrl,
} from './spool-labels'

describe('spool labels', () => {
  it.each(LABEL_PAPERS)('$name keeps every label on the page and off the next', (paper) => {
    const perPage = paper.columns * paper.rows
    const [page] = layOutLabels(
      Array.from({ length: perPage }, (_, i) => i),
      paper,
    )
    expect(page).toHaveLength(perPage)
    const slack = 0.001
    for (const a of page!) {
      expect(a.left + paper.label.width).toBeLessThanOrEqual(paper.page.width + slack)
      expect(a.top + paper.label.height).toBeLessThanOrEqual(paper.page.height + slack)
      for (const b of page!) {
        if (a === b) continue
        const apart =
          Math.abs(a.left - b.left) >= paper.label.width - slack ||
          Math.abs(a.top - b.top) >= paper.label.height - slack
        expect(apart, `labels ${a.item} and ${b.item}`).toBe(true)
      }
    }
  })
  it('starts part way down a used sheet and carries on to a full one', () => {
    const paper = LABEL_PAPERS[0]!
    const [first, second] = layOutLabels(['a', 'b', 'c'], paper, 20)
    expect(first!.map((l) => l.item)).toEqual(['a', 'b'])
    expect(first![0]).toMatchObject({ left: 73.25, top: 15.15 + 6 * 38.1 })
    expect(second).toEqual([{ item: 'c', left: 7.25, top: 15.15 }])
    // Past the end of the sheet, or not a number at all, is not a place to start.
    expect(layOutLabels(['a'], paper, 99)[0]![0]).toMatchObject({ left: 139.25 })
    expect(layOutLabels(['a'], paper, NaN)[0]![0]).toMatchObject({ left: 7.25 })
  })
  it('refuses a label too small to scan or too big for a label printer', () => {
    expect(customLabelPaper(70, 40)?.page).toEqual({ width: 70, height: 40 })
    for (const [width, height] of [
      [20, 20],
      [50, 10],
      [30, 50],
      [200, 100],
      [NaN, 30],
    ])
      expect(customLabelPaper(width!, height!)).toBeNull()
  })
  it('prints a link that scans back to the same code', () => {
    const code = newSpoolCode()
    expect(scannedSpoolCode(spoolLabelUrl('https://prints.example.com/', code))).toBe(code)
    expect(isLocalOnly('http://localhost:3000')).toBe(true)
    expect(isLocalOnly('http://127.0.0.1:3000')).toBe(true)
    expect(isLocalOnly('http://[::1]:3000')).toBe(true)
    expect(isLocalOnly('http://192.168.1.4:3000')).toBe(false)
  })
  it('only returns to a label after signing in, never to another site', () => {
    const code = newSpoolCode()
    expect(labelReturnPath(`/s/${code}`)).toBe(`/s/${code}`)
    for (const next of [
      undefined,
      '/admin',
      '/s/nope',
      `//evil.example/s/${code}`,
      `https://evil.example/s/${code}`,
      `/s/${code}/../../admin`,
      `/\\evil.example/s/${code}`,
      [`/s/${code}`],
    ])
      expect(labelReturnPath(next)).toBeNull()
  })
})
