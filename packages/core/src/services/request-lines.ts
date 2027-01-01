/**
 * The parts of the print queue that both sides need.
 *
 * Kept free of any database import so it can be reached from a client
 * component: the add form previews how a pasted message will be split before
 * it is saved, and it has to do that with the same parser the server uses. Two
 * implementations of these rules would drift, and the drift would show up as
 * the preview quietly lying about what was about to happen.
 *
 * Reachable as `@pb/core/requests`; the server-side service re-exports it, so
 * server callers still have a single import.
 */

export type PrintRequestStatus =
  'requested' | 'printing' | 'done' | 'cancelled' | 'failed' | 'reprint'
export type PrintRequestPriority = 'low' | 'normal' | 'high'

/**
 * What a request no longer agrees with its Shopify order about: nothing is
 * wanted any more, it has already been sent, or a different number is wanted.
 */
export type ShopifyChange = 'cancelled' | 'fulfilled' | 'quantity'

export const REQUEST_STATUSES: readonly PrintRequestStatus[] = [
  'requested',
  'printing',
  'failed',
  'reprint',
  'done',
  'cancelled',
]

/**
 * What still has to come off a printer. A failed print is open: whoever asked
 * for it is still waiting.
 */
export const OPEN_REQUEST_STATUSES: readonly PrintRequestStatus[] = [
  'requested',
  'printing',
  'failed',
  'reprint',
]

/** An open request due within this many days is "due soon". */
export const DUE_SOON_DAYS = 3
export const REQUEST_PRIORITIES: readonly PrintRequestPriority[] = ['low', 'normal', 'high']

export const MAX_TITLE = 200
export const MAX_NOTES = 5000
export const MAX_NAME = 120
export const MAX_QUANTITY = 999

/**
 * How many lines one submission may add.
 *
 * The bulk box exists for a message with a handful of things in it. A cap
 * keeps a stray paste of an entire document from becoming a thousand rows that
 * then have to be deleted one at a time.
 */
export const MAX_BULK_REQUESTS = 50

export interface ParsedRequestLine {
  title: string
  quantity: number
}

/*
 * Both spellings of a quantity, because both turn up: "cable clip x4" and
 * "4x cable clip".
 *
 * Whitespace is required on the side facing the title, which is what stops
 * "Gridfinity 2x2" being read as two of a bin called "Gridfinity 2". A
 * quantity is only ever a multiplier hanging off an end, never a dimension
 * inside the name.
 */
const TRAILING_QUANTITY = /\s+[x×]\s*(\d{1,3})$/i
const LEADING_QUANTITY = /^(\d{1,3})\s*[x×]\s+/i

/**
 * Reads a pasted message, one thing per line. The quantity is how many separate
 * requests that line will add.
 *
 * Blank lines are dropped, and so is the list punctuation that comes along
 * with the text — a leading "-", "*" or "1." is formatting, not part of what
 * someone wants printed.
 */
export function parseRequestLines(text: string): ParsedRequestLine[] {
  const lines: ParsedRequestLine[] = []

  for (const raw of text.split(/\r?\n/)) {
    const stripped = raw.trim().replace(/^(?:[-*•]|\d{1,3}[.)])\s+/, '')
    if (stripped.length === 0) continue

    let title = stripped
    let quantity = 1

    const trailing = title.match(TRAILING_QUANTITY)
    if (trailing) {
      quantity = Number(trailing[1])
      title = title.slice(0, trailing.index).trim()
    } else {
      const leading = title.match(LEADING_QUANTITY)
      if (leading) {
        quantity = Number(leading[1])
        title = title.slice(leading[0].length).trim()
      }
    }

    /*
     * A backstop, not a case seen in practice: the whitespace rules above
     * cannot strip a whole line. It is here so a blank title can never reach
     * the insert and trip the check constraint from inside a batch.
     */
    if (title.length === 0) continue

    lines.push({ title: title.slice(0, MAX_TITLE), quantity: clampQuantity(quantity) })
    if (lines.length >= MAX_BULK_REQUESTS) break
  }

  return lines
}

export function clampQuantity(value: number): number {
  if (!Number.isFinite(value)) return 1
  return Math.min(Math.max(Math.trunc(value), 1), MAX_QUANTITY)
}

/**
 * Names to offer for what has been typed so far, in the order given.
 *
 * Names containing it come first, then ones a slip or two away. Those matter
 * most: "Haley" is not found in "Hayley", and a list that goes empty there is
 * how one person ends up on it twice.
 */
export function matchNames(names: readonly string[], typed: string): string[] {
  const wanted = typed.trim().toLowerCase()
  if (!wanted) return [...names]
  // Nearly every short name is one letter from another, so those have to match.
  const slips = wanted.length < 4 ? 0 : wanted.length < 8 ? 1 : 2

  const containing: string[] = []
  const close: string[] = []
  for (const name of names) {
    const lower = name.toLowerCase()
    if (lower.includes(wanted)) containing.push(name)
    else if (slips > 0 && slipsFromStart(wanted, lower) <= slips) close.push(name)
  }
  return [...containing, ...close]
}

/** Edit distance from `typed` to whichever beginning of `name` is nearest, as it may be half typed. */
function slipsFromStart(typed: string, name: string): number {
  let row = Array.from({ length: name.length + 1 }, (_, column) => column)
  for (let i = 1; i <= typed.length; i++) {
    const next = [i]
    for (let j = 1; j <= name.length; j++) {
      const swap = row[j - 1]! + (typed[i - 1] === name[j - 1] ? 0 : 1)
      next.push(Math.min(swap, row[j]! + 1, next[j - 1]! + 1))
    }
    row = next
  }
  return Math.min(...row)
}
