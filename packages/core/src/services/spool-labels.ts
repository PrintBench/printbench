import { normaliseSpoolCode } from './filament-fields'

/** Everything is in millimetres, measured from the top left of the page. */
export interface LabelPaper {
  id: string
  name: string
  page: { width: number; height: number }
  label: { width: number; height: number }
  columns: number
  rows: number
  /** Where the first label starts, and the distance from one label's start to the next. */
  left: number
  top: number
  across: number
  down: number
}

/** A label printer takes one label at a time, so its page is the label. */
function roll(id: string, name: string, width: number, height: number): LabelPaper {
  const size = { width, height }
  return {
    ...{ id, name, page: size, label: size },
    ...{ columns: 1, rows: 1, left: 0, top: 0, across: width, down: height },
  }
}

/** Sizes sold by most label makers, whose sheets share the same measurements. */
export const LABEL_PAPERS: LabelPaper[] = [
  {
    id: 'a4-21',
    name: 'A4 sheet, 21 labels (63.5 × 38.1 mm)',
    page: { width: 210, height: 297 },
    label: { width: 63.5, height: 38.1 },
    ...{ columns: 3, rows: 7, left: 7.25, top: 15.15, across: 66, down: 38.1 },
  },
  {
    id: 'letter-30',
    name: 'US Letter sheet, 30 labels (2⅝ × 1 in)',
    page: { width: 215.9, height: 279.4 },
    label: { width: 66.675, height: 25.4 },
    ...{ columns: 3, rows: 10, left: 4.7625, top: 12.7, across: 69.85, down: 25.4 },
  },
  roll('roll-50x30', 'Label printer, 50 × 30 mm', 50, 30),
  roll('roll-57x32', 'Label printer, 57 × 32 mm', 57, 32),
  roll('roll-62x29', 'Label printer, 62 × 29 mm', 62, 29),
]

/** Smaller than this, a phone cannot read the code. */
export const LABEL_MIN = { width: 30, height: 20 }
export const LABEL_MAX = { width: 110, height: 110 }

/** A label printer loaded with another size; null when the code would not fit on it. */
export function customLabelPaper(width: number, height: number): LabelPaper | null {
  const fits = (value: number, side: 'width' | 'height') =>
    value >= LABEL_MIN[side] && value <= LABEL_MAX[side]
  // The code is square and the writing goes beside it.
  if (!fits(width, 'width') || !fits(height, 'height') || width < height) return null
  return roll('custom', 'Label printer, another size', width, height)
}

/**
 * Where each label goes. `start` is the first free place on a part-used sheet,
 * counted from 1 along the rows; a label printer has no places to skip.
 */
export function layOutLabels<T>(
  items: T[],
  paper: LabelPaper,
  start = 1,
): { item: T; left: number; top: number }[][] {
  const perPage = paper.columns * paper.rows
  const skip = Math.min(Math.max(Math.trunc(start) || 1, 1), perPage) - 1
  const pages: { item: T; left: number; top: number }[][] = []
  for (const [i, item] of items.entries()) {
    const place = (skip + i) % perPage
    const page = Math.floor((skip + i) / perPage)
    ;(pages[page] ??= []).push({
      item,
      left: paper.left + (place % paper.columns) * paper.across,
      top: paper.top + Math.floor(place / paper.columns) * paper.down,
    })
  }
  return pages
}

/** What a label's QR code holds. Short, because more writing makes smaller squares. */
export function spoolLabelUrl(origin: string, code: string): string {
  return new URL(`/s/${code}`, origin).toString()
}

/** An address only this computer can open, so a phone could not follow the label. */
export function isLocalOnly(origin: string): boolean {
  const host = new URL(origin).hostname
  return host === 'localhost' || host.endsWith('.localhost') || /^(127\.|\[::1\]$|0\.)/.test(host)
}

/**
 * Where to go after signing in. Only a label is allowed, rebuilt from its code,
 * so that a link to the sign-in page cannot send anyone to another site.
 */
export function labelReturnPath(next: unknown): string | null {
  const match = typeof next === 'string' ? /^\/s\/([0-9A-Za-z-]+)$/.exec(next) : null
  const code = match && normaliseSpoolCode(match[1]!)
  return code ? `/s/${code}` : null
}
