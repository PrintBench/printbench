import { sql } from 'drizzle-orm'
import type { Database } from '@pb/db'
import { emitEvent } from '../webhooks/emit'
import { getSetting } from '../settings/settings-service'
import { deletePrint, logPrint, type PrintStatus } from './print-service'
import { projectExists, setRequestProject } from './project-service'
import { resolveQueuePrinter, type QueuePrinter } from './request-printers'
import { rememberRequester } from './requester-service'
import {
  DUE_SOON_DAYS,
  MAX_BULK_REQUESTS,
  MAX_NAME,
  MAX_NOTES,
  MAX_QUANTITY,
  MAX_TITLE,
  OPEN_REQUEST_STATUSES,
  REQUEST_PRIORITIES,
  REQUEST_STATUSES,
  type PrintRequestPriority,
  type PrintRequestStatus,
  type ShopifyChange,
} from './request-lines'

/**
 * The print queue.
 *
 * People ask for prints in batches and in prose — "can you do the dragon, two
 * cable clips and something to hold the kitchen roll" — so the queue is built
 * around that rather than around the library. A request needs nothing but a
 * title; the link to a model is optional, added later if the file turns up.
 *
 * The queue is shared across the instance, unlike lists, which are private. A
 * request is addressed to whoever runs the printer, so a queue only its author
 * could see would be a note to self, not a request.
 */

/*
 * The pure half lives in request-lines.ts so client components can reach it
 * without dragging the database in, and is re-exported here so server callers
 * still have one import for the whole feature.
 */
export * from './request-lines'

/** Closed states. Drives the ordering and when `closed_at` is stamped. */
const CLOSED: readonly PrintRequestStatus[] = ['done', 'cancelled']

export interface RequestInput {
  title: string
  notes?: string | null
  requestedBy?: string | null
  requestedByUserId?: string | null
  modelId?: string | null
  modelFileId?: string | null
  quantity?: number | null
  priority?: PrintRequestPriority | null
  material?: string | null
  colorHex?: string | null
  dueAt?: Date | null
  /** Any printer on the list; see request-printers. */
  printerId?: string | null
  /** The project this is for. Whoever may not edit projects may not send it. */
  projectId?: string | null
}

export class RequestValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'RequestValidationError'
  }
}

export interface PrintRequest {
  id: string
  /** PB-001: what people quote. Never changes and is never reused. */
  reference: string
  title: string
  notes: string | null
  requestedBy: string | null
  /** Null when nobody was named, or once that person has been removed. */
  requesterId: string | null
  requestedByUserId: string | null

  modelId: string | null
  /** For linking onward: the model page addresses models by public id. */
  modelPublicId: string | null
  modelName: string | null
  /** The photo chosen as the model's thumbnail; it beats the file below. */
  previewPhotoId: string | null
  /** Whichever of the model's files has a thumbnail, for the row's image. */
  thumbFileId: string | null
  modelFileId: string | null
  filename: string | null
  /** True when the linked model has since gone missing from disk. */
  modelMissing: boolean

  quantity: number
  priority: PrintRequestPriority
  status: PrintRequestStatus
  material: string | null
  colorHex: string | null

  /** `id` is null when the printer has since been removed. */
  printer: { id: string | null; name: string } | null

  project: { id: string; name: string } | null

  dueAt: Date | null
  closedAt: Date | null
  /** The print history entry this created when it was marked printed or failed. */
  printRunId: string | null
  /** The Shopify order this came from, and how that has moved on without it. */
  shopify: { orderName: string; wanted: number; change: ShopifyChange | null } | null
  createdBy: string | null
  createdByName: string | null
  createdAt: Date
}

export interface QueueStats {
  /** Everything still to come off a printer. */
  open: number
  waiting: number
  printing: number
  failed: number
  reprint: number
  done: number
  cancelled: number
  /** Open requests whose due date has passed. */
  overdue: number
  /** Open requests due within DUE_SOON_DAYS, not counting the overdue ones. */
  dueSoon: number
}

/* ------------------------------------------------------------------ *
 * Validation
 * ------------------------------------------------------------------ */

function cleanTitle(value: string): string {
  const trimmed = value.trim()
  if (trimmed.length === 0) throw new RequestValidationError('A request needs a title.')
  return trimmed.slice(0, MAX_TITLE)
}

function cleanColor(value: string | null | undefined): string | null {
  if (!value) return null
  if (!/^#[0-9a-f]{6}$/i.test(value)) {
    throw new RequestValidationError('Colour must be a hex value like #1a2b3c.')
  }
  return value.toLowerCase()
}

function cleanPriority(value: PrintRequestPriority | null | undefined): PrintRequestPriority {
  if (!value) return 'normal'
  if (!REQUEST_PRIORITIES.includes(value)) {
    throw new RequestValidationError('That is not a priority.')
  }
  return value
}

function cleanStatus(value: PrintRequestStatus): PrintRequestStatus {
  if (!REQUEST_STATUSES.includes(value)) {
    throw new RequestValidationError('That is not a status.')
  }
  return value
}

function cleanQuantity(value: number | null | undefined): number {
  if (value == null) return 1
  if (!Number.isFinite(value) || value < 1) {
    throw new RequestValidationError('Quantity must be at least 1.')
  }
  if (value > MAX_QUANTITY) {
    throw new RequestValidationError(`Quantity cannot be more than ${MAX_QUANTITY}.`)
  }
  return Math.trunc(value)
}

function trimTo(value: string | null | undefined, max: number): string | null {
  const trimmed = value?.trim()
  return trimmed ? trimmed.slice(0, max) : null
}

/* ------------------------------------------------------------------ *
 * Linking to the library
 * ------------------------------------------------------------------ */

/**
 * The one model this title can only mean, or null.
 *
 * Deliberately an exact, case-insensitive name match and nothing cleverer. A
 * fuzzy match would attach "Dragon" to whichever of eleven dragons ranked
 * highest, and a wrong link is worse than no link — it sends someone to print
 * the wrong thing, and nobody re-checks a field that is already filled in.
 * Anything less certain than this is left to the picker.
 */
export async function findExactModelMatch(db: Database, title: string): Promise<string | null> {
  const trimmed = title.trim()
  if (trimmed.length === 0) return null

  const rows = await db.execute<{ id: string }>(sql`
    SELECT id FROM models
    WHERE missing_at IS NULL AND lower(name) = lower(${trimmed})
    LIMIT 2`)

  // Two matches means the name is ambiguous, so it is not an answer.
  return rows.rows.length === 1 ? rows.rows[0]!.id : null
}

/** Confirms a file belongs to the model it is being filed under. */
export async function fileBelongsToModel(
  db: Database,
  modelId: string,
  modelFileId: string,
): Promise<boolean> {
  const rows = await db.execute<{ id: string }>(sql`
    SELECT id FROM model_files WHERE id = ${modelFileId} AND model_id = ${modelId} LIMIT 1`)
  return rows.rows.length > 0
}

/* ------------------------------------------------------------------ *
 * Writes
 * ------------------------------------------------------------------ */

/**
 * Creates exactly one request, holding its quantity as a number.
 *
 * For a caller that has to keep one request per thing it is following, as a
 * Shopify order line does. Anyone adding to the queue wants
 * `createIndividualRequests`.
 */
export async function createRequest(
  db: Database,
  input: RequestInput,
  createdBy: string | null,
): Promise<{ id: string; reference: string; autoLinked: boolean }> {
  const { requests, autoLinked } = await insertRequests(db, input, createdBy, 1)
  return { ...requests[0]!, autoLinked }
}

/**
 * Adds `quantity` separate requests for one of the thing each.
 *
 * Every copy is printed on its own: one of four can be on the printer while
 * another has failed, and a single request for four has only one status to say
 * that with. So each gets its own reference, status, printer and print history.
 */
export async function createIndividualRequests(
  db: Database,
  input: RequestInput,
  createdBy: string | null,
): Promise<{ requests: { id: string; reference: string }[]; autoLinked: boolean }> {
  const copies = cleanQuantity(input.quantity)
  return insertRequests(db, { ...input, quantity: 1 }, createdBy, copies)
}

async function insertRequests(
  db: Database,
  input: RequestInput,
  createdBy: string | null,
  copies: number,
): Promise<{ requests: { id: string; reference: string }[]; autoLinked: boolean }> {
  const title = cleanTitle(input.title)

  /*
   * Only reach for a match when the caller has not supplied one. Coming from
   * the model page the link is already known, and searching for it again could
   * only ever disagree with the model the user was looking at.
   */
  let modelId = input.modelId ?? null
  let autoLinked = false
  if (modelId == null) {
    modelId = await findExactModelMatch(db, title)
    autoLinked = modelId != null
  }

  const modelFileId = input.modelFileId ?? null
  if (modelFileId && (!modelId || !(await fileBelongsToModel(db, modelId, modelFileId)))) {
    throw new RequestValidationError('That file does not belong to the linked model.')
  }

  // Everything that can be refused is checked before the person is remembered.
  const quantity = cleanQuantity(input.quantity)
  const priority = cleanPriority(input.priority)
  const colorHex = cleanColor(input.colorHex)
  const printer = await printerFor(db, input.printerId)
  await assertProject(db, input.projectId)
  const prefix = await getSetting(db, 'queueReferencePrefix')
  const requester = await rememberRequester(db, trimTo(input.requestedBy, MAX_NAME))

  // One statement, so asking for ten can never leave seven behind.
  const { rows } = await db.execute<{ id: string; reference: string }>(sql`
    INSERT INTO print_requests AS r
      (reference_prefix, title, notes, requester_id, requested_by, requested_by_user_id,
       model_id, model_file_id, quantity, priority, material, color_hex, due_at,
       print_host_id, printer_name, project_id, created_by)
    SELECT ${prefix}, ${title}, ${trimTo(input.notes, MAX_NOTES)},
            ${requester?.id ?? null}, ${requester?.name ?? null},
            ${input.requestedByUserId ?? null}, ${modelId}, ${modelFileId},
            ${quantity}, ${priority}::print_request_priority,
            ${trimTo(input.material, MAX_NAME)}, ${colorHex},
            ${input.dueAt ?? null},
            ${printer?.id ?? null}, ${printer?.name ?? null}, ${input.projectId ?? null}, ${createdBy}
    FROM generate_series(1, ${copies}::int)
    RETURNING id, ${REFERENCE} AS reference`)

  for (const { id, reference } of rows) {
    await emitEvent(db, 'queue.created', { id, href: queueHref(id), title, reference })
  }
  return { requests: rows, autoLinked }
}

/**
 * Creates a batch in one go, which is the case this feature exists for.
 *
 * Each line is inserted on its own rather than as one multi-row statement:
 * every title needs its own auto-link lookup anyway, and one bad line should
 * not cost the person the other nine. The counts returned are of requests, so
 * a line asking for four adds four.
 */
export async function createRequests(
  db: Database,
  inputs: RequestInput[],
  createdBy: string | null,
): Promise<{ created: number; autoLinked: number; failed: { title: string; error: string }[] }> {
  if (inputs.length === 0) throw new RequestValidationError('Nothing to add.')
  if (inputs.length > MAX_BULK_REQUESTS) {
    throw new RequestValidationError(`Add at most ${MAX_BULK_REQUESTS} requests at a time.`)
  }
  // Fifty lines of x999 is the thousand-row accident the cap above is there to stop.
  if (inputs.reduce((total, input) => total + (input.quantity ?? 1), 0) > MAX_QUANTITY) {
    throw new RequestValidationError(`Add at most ${MAX_QUANTITY} prints at a time.`)
  }

  let created = 0
  let autoLinked = 0
  const failed: { title: string; error: string }[] = []

  for (const input of inputs) {
    try {
      const result = await createIndividualRequests(db, input, createdBy)
      created += result.requests.length
      if (result.autoLinked) autoLinked += result.requests.length
    } catch (error) {
      failed.push({
        title: input.title,
        error: error instanceof RequestValidationError ? error.message : 'Could not add this one.',
      })
    }
  }

  return { created, autoLinked, failed }
}

/**
 * A partial edit. Every field is optional and `undefined` means "leave alone",
 * which is what lets a caller change one thing without restating the rest —
 * and is why `null` has to stay meaningful as "clear this".
 */
export type RequestPatch = Partial<
  Pick<
    RequestInput,
    | 'title'
    | 'notes'
    | 'requestedBy'
    | 'quantity'
    | 'priority'
    | 'material'
    | 'colorHex'
    | 'dueAt'
    | 'printerId'
    | 'projectId'
  >
>

export async function updateRequest(
  db: Database,
  requestId: string,
  patch: RequestPatch,
): Promise<void> {
  const sets: ReturnType<typeof sql>[] = []

  await assertProject(db, patch.projectId)

  if (patch.title !== undefined) sets.push(sql`title = ${cleanTitle(patch.title)}`)
  if (patch.notes !== undefined) sets.push(sql`notes = ${trimTo(patch.notes, MAX_NOTES)}`)
  if (patch.quantity !== undefined) sets.push(sql`quantity = ${cleanQuantity(patch.quantity)}`)
  if (patch.priority !== undefined) {
    sets.push(sql`priority = ${cleanPriority(patch.priority)}::print_request_priority`)
  }
  if (patch.material !== undefined) sets.push(sql`material = ${trimTo(patch.material, MAX_NAME)}`)
  if (patch.colorHex !== undefined) sets.push(sql`color_hex = ${cleanColor(patch.colorHex)}`)
  if (patch.dueAt !== undefined) sets.push(sql`due_at = ${patch.dueAt ?? null}`)
  if (patch.printerId !== undefined) {
    const printer = await printerFor(db, patch.printerId)
    sets.push(...assignPrinter(printer))
    /*
     * The print this request logged said which printer it came from. Correcting
     * the request corrects that too, unless somebody has edited the print since.
     */
    await db.execute(sql`
      UPDATE print_runs SET print_host_id = ${printer?.id ?? null},
        printer_name = ${printer?.name ?? null}, updated_at = now()
      FROM print_requests r
      WHERE r.id = ${requestId} AND print_runs.id = r.print_run_id
        AND print_runs.printer_name IS NOT DISTINCT FROM r.printer_name`)
  }
  // Last, so a patch refused above does not leave a new name on the list of people.
  if (patch.requestedBy !== undefined) {
    const requester = await rememberRequester(db, trimTo(patch.requestedBy, MAX_NAME))
    sets.push(sql`requester_id = ${requester?.id ?? null}`)
    sets.push(sql`requested_by = ${requester?.name ?? null}`)
  }

  if (patch.projectId !== undefined) await setRequestProject(db, requestId, patch.projectId)

  // Nothing to change is not an error — it is a form submitted untouched.
  if (sets.length === 0) return

  sets.push(sql`updated_at = now()`)
  await db.execute(sql`
    UPDATE print_requests SET ${sql.join(sets, sql`, `)} WHERE id = ${requestId}`)
  await emitEvent(db, 'queue.updated', { id: requestId, href: queueHref(requestId) })
}

/**
 * Moves a request through the queue.
 *
 * `closed_at` is derived here rather than asked for, so reopening something
 * marked done by mistake clears it again and a row cannot end up claiming to
 * be both open and closed.
 *
 * Marking a linked request printed also writes it to the print history. The
 * two would otherwise disagree: a model could have been printed on the
 * strength of a queue entry and still report "never printed", and that is not
 * cosmetic — the never-printed facet and the per-model success rate are both
 * built on print_runs. A request with no model linked logs nothing, because
 * print history is per-model and there is nothing to file it under.
 *
 * Marking one failed logs a failed print, for the same reason. What happens to
 * a logged print afterwards depends on what the next status claims. Going back
 * to pending says the last step was a mistake, so the entry is withdrawn.
 * Moving on from it (another attempt, or a re-print of something already
 * printed) leaves it standing, because that print did happen, and the next one
 * gets an entry of its own.
 */
export async function setRequestStatus(
  db: Database,
  requestId: string,
  status: PrintRequestStatus,
  /** `printerId` assigns it at the same time, as Start does. Left out, it is unchanged. */
  options: { userId?: string | null; printerId?: string | null } = {},
): Promise<void> {
  const next = cleanStatus(status)
  const closed = CLOSED.includes(next)
  const assigned =
    options.printerId === undefined ? undefined : await printerFor(db, options.printerId)

  const rows = await db.execute<{
    reference: string
    status: PrintRequestStatus
    model_id: string | null
    model_file_id: string | null
    material: string | null
    color_hex: string | null
    quantity: number
    requested_by: string | null
    notes: string | null
    print_host_id: string | null
    printer_name: string | null
    print_run_id: string | null
    project_id: string | null
  }>(sql`
    SELECT ${REFERENCE} AS reference, r.status, r.model_id, r.model_file_id, r.material,
           r.color_hex, r.quantity, coalesce(p.name, r.requested_by) AS requested_by,
           r.notes, r.print_host_id, r.printer_name, r.print_run_id, r.project_id
    FROM print_requests r LEFT JOIN requesters p ON p.id = r.requester_id
    WHERE r.id = ${requestId} LIMIT 1`)

  const current = rows.rows[0]
  if (!current) throw new RequestValidationError('That request is no longer in the queue.')

  let printRunId = current.print_run_id
  const printer =
    assigned === undefined
      ? { id: current.print_host_id, name: current.printer_name }
      : { id: assigned?.id ?? null, name: assigned?.name ?? null }

  if (next !== current.status) {
    const was = LOGGED_AS[current.status]
    const becomes = LOGGED_AS[next]

    if (was && printRunId && !keepsLoggedPrint(current.status, next)) {
      /*
       * Withdrawn, unless someone has since filled it in. A run carrying a
       * rating or a filament weight has been adopted as a real record of a real
       * print, and deleting it would throw away work the queue never owned.
       */
      if (await isUntouchedRun(db, printRunId, was, current.printer_name)) {
        await deletePrint(db, printRunId)
      }
      printRunId = null
    } else if (was) {
      // It stays in the history, but this request may go on to log another.
      printRunId = null
    }

    // Only with a model linked: print history is per-model.
    if (becomes && current.model_id) {
      const run = await logPrint(db, {
        modelId: current.model_id,
        modelFileId: current.model_file_id,
        userId: options.userId ?? null,
        projectId: current.project_id,
        // By id where there is one: the name alone may be shared or since reused.
        ...(printer.id ? { printerId: printer.id } : { printerName: printer.name }),
        material: current.material,
        colorHex: current.color_hex,
        status: becomes,
        /*
         * Finished now, started unknown. Guessing a start time would invent a
         * duration, and an invented duration pollutes the totals the print
         * history exists to report.
         */
        finishedAt: new Date(),
        notes: historyNote(next, current),
      })
      printRunId = run.id
    }
  }

  await db.execute(sql`
    UPDATE print_requests
    SET status = ${next}::print_request_status,
        closed_at = ${closed ? sql`coalesce(closed_at, now())` : sql`NULL`},
        print_run_id = ${printRunId},
        ${assigned === undefined ? sql`` : sql`${sql.join(assignPrinter(assigned), sql`, `)},`}
        updated_at = now()
    WHERE id = ${requestId}`)
  if (next !== current.status) {
    await emitEvent(db, 'queue.status_changed', {
      id: requestId,
      href: queueHref(requestId),
      reference: current.reference,
      from: current.status,
      to: next,
    })
  }
}

/** The print history status a request logs when it reaches this state, if it logs one. */
const LOGGED_AS: Partial<Record<PrintRequestStatus, PrintStatus>> = {
  done: 'success',
  failed: 'failed',
}

/**
 * Whether a print the request logged still happened, given where it went next.
 *
 * A re-print means there was a first print. Leaving `failed` for anything but
 * pending means the failure was real and something was done about it.
 */
function keepsLoggedPrint(from: PrintRequestStatus, to: PrintRequestStatus): boolean {
  return from === 'failed' ? to !== 'requested' : to === 'reprint'
}

/**
 * The note on an auto-created history entry.
 *
 * Enough for the row to explain itself months later: a bare print against a
 * model, with no settings, is otherwise a mystery.
 */
function historyNote(
  status: PrintRequestStatus,
  request: {
    reference: string
    requested_by: string | null
    quantity: number
    notes: string | null
  },
): string | null {
  const provenance = [
    status === 'failed' ? 'Marked failed in the queue' : 'Marked printed from the queue',
    request.reference,
    request.requested_by ? `requested by ${request.requested_by}` : null,
    // One run, not one per copy: four clips on a plate is a single print.
    request.quantity > 1 ? `×${request.quantity}` : null,
  ]
    .filter(Boolean)
    .join(' · ')

  return [provenance, request.notes].filter(Boolean).join('\n')
}

/**
 * True when a print run still looks exactly as the queue created it.
 *
 * Checks the fields only a person would fill in. Material and colour are
 * excluded deliberately: the queue sets those itself from the request, so
 * their presence says nothing about whether anyone has been here since. The
 * printer and the outcome are the queue's too, so they only count once they
 * differ from what it wrote.
 */
async function isUntouchedRun(
  db: Database,
  printRunId: string,
  status: PrintStatus,
  printerName: string | null,
): Promise<boolean> {
  const rows = await db.execute<{ untouched: boolean }>(sql`
    SELECT (rating IS NULL AND filament_used_g IS NULL AND duration_min IS NULL
            AND printer_name IS NOT DISTINCT FROM ${printerName}::text
            AND layer_height_mm IS NULL AND nozzle_mm IS NULL
            AND photo_key IS NULL AND started_at IS NULL AND status = ${status}::print_status
            AND NOT EXISTS (SELECT 1 FROM print_filament_usage WHERE print_run_id = print_runs.id)) AS untouched
    FROM print_runs WHERE id = ${printRunId} LIMIT 1`)

  // Already gone: deleted from the model page. Nothing to withdraw.
  return rows.rows[0]?.untouched === true
}

/* ------------------------------------------------------------------ *
 * Printers
 * ------------------------------------------------------------------ */

async function printerFor(
  db: Database,
  printerId: string | null | undefined,
): Promise<QueuePrinter | null> {
  if (!printerId) return null
  const printer = await resolveQueuePrinter(db, printerId)
  if (!printer) throw new RequestValidationError('That printer is no longer set up.')
  return printer
}

function assignPrinter(printer: QueuePrinter | null): ReturnType<typeof sql>[] {
  return [sql`print_host_id = ${printer?.id ?? null}`, sql`printer_name = ${printer?.name ?? null}`]
}

async function assertProject(db: Database, projectId: string | null | undefined): Promise<void> {
  if (projectId && !(await projectExists(db, projectId))) {
    throw new RequestValidationError('That project no longer exists.')
  }
}

/** Attaches the request to a model, or clears the link when modelId is null. */
export async function linkRequest(
  db: Database,
  requestId: string,
  modelId: string | null,
  modelFileId: string | null = null,
): Promise<void> {
  if (modelId && modelFileId && !(await fileBelongsToModel(db, modelId, modelFileId))) {
    throw new RequestValidationError('That file does not belong to that model.')
  }

  await db.execute(sql`
    UPDATE print_requests
    SET model_id = ${modelId},
        -- Clearing the model clears the file with it, or the row keeps a file
        -- id that the check constraint would reject on the next write.
        model_file_id = ${modelId ? modelFileId : null},
        updated_at = now()
    WHERE id = ${requestId}`)
  await emitEvent(db, 'queue.updated', { id: requestId, href: queueHref(requestId) })
}

export async function deleteRequest(db: Database, requestId: string): Promise<void> {
  const removed = await db.execute(
    sql`DELETE FROM print_requests WHERE id = ${requestId} RETURNING id`,
  )
  if (removed.rows.length > 0) await emitEvent(db, 'queue.deleted', { id: requestId })
}

function queueHref(id: string): string {
  return `/api/v1/queue/${id}`
}

/* ------------------------------------------------------------------ *
 * Reads
 * ------------------------------------------------------------------ */

/** PB-001. Three digits at least, and as many as it takes after 999. */
const REFERENCE = sql.raw(
  `r.reference_prefix || '-' || lpad(r.number::text, greatest(3, length(r.number::text)), '0')`,
)

type Row = {
  id: string
  reference: string
  title: string
  notes: string | null
  requested_by: string | null
  requester_id: string | null
  requested_by_user_id: string | null
  model_id: string | null
  model_public_id: string | null
  model_name: string | null
  model_missing: boolean | null
  preview_photo_id: string | null
  thumb_file_id: string | null
  model_file_id: string | null
  filename: string | null
  quantity: number
  priority: PrintRequestPriority
  status: PrintRequestStatus
  material: string | null
  color_hex: string | null
  printer_id: string | null
  printer_name: string | null
  project_id: string | null
  project_name: string | null
  due_at: string | null
  closed_at: string | null
  print_run_id: string | null
  shopify_order: string | null
  shopify_wanted: number | null
  shopify_change: ShopifyChange | null
  created_by: string | null
  created_by_name: string | null
  created_at: string
}

/*
 * Worked out rather than stored, so it clears itself once someone acts on it. A
 * quantity changed by hand is not a difference: only the order moving since the
 * two last agreed (`synced`) is.
 */
const SHOPIFY_CHANGE = sql.raw(`CASE
    WHEN so.id IS NULL OR r.status = 'cancelled' THEN NULL
    WHEN so.cancelled THEN 'cancelled'
    WHEN r.status = 'done' THEN NULL
    WHEN so.wanted = 0 THEN 'fulfilled'
    WHEN so.wanted <> so.synced AND so.wanted <> r.quantity THEN 'quantity'
  END`)

const SELECT_REQUEST = sql`
  SELECT r.id, ${REFERENCE} AS reference, r.title, r.notes,
         r.requester_id, coalesce(p.name, r.requested_by) AS requested_by, r.requested_by_user_id,
         r.model_id, m.public_id AS model_public_id, m.name AS model_name,
         (m.missing_at IS NOT NULL) AS model_missing,
         cover.id AS preview_photo_id,
         (SELECT f.id FROM model_files f
           WHERE f.model_id = m.id AND f.thumb_state = 'ok' AND f.missing_at IS NULL
           ORDER BY f.size DESC, f.filename COLLATE "C", f.id LIMIT 1) AS thumb_file_id,
         r.model_file_id, mf.filename,
         r.quantity, r.priority, r.status, r.material, r.color_hex,
         r.print_host_id AS printer_id, coalesce(ph.name, r.printer_name) AS printer_name,
         r.project_id, pr.name AS project_name,
         r.due_at, r.closed_at, r.print_run_id,
         so.order_name AS shopify_order, so.wanted AS shopify_wanted,
         ${SHOPIFY_CHANGE} AS shopify_change,
         r.created_by, u.name AS created_by_name, r.created_at
  FROM print_requests r
  LEFT JOIN requesters p ON p.id = r.requester_id
  LEFT JOIN print_hosts ph ON ph.id = r.print_host_id
  LEFT JOIN projects pr ON pr.id = r.project_id
  LEFT JOIN models m ON m.id = r.model_id
  LEFT JOIN model_photos cover ON cover.model_id = m.id AND cover.is_cover
  LEFT JOIN model_files mf ON mf.id = r.model_file_id
  LEFT JOIN shopify_order_lines so ON so.request_id = r.id
  LEFT JOIN "user" u ON u.id = r.created_by`

function toRequest(row: Row): PrintRequest {
  return {
    id: row.id,
    reference: row.reference,
    title: row.title,
    notes: row.notes,
    requestedBy: row.requested_by,
    requesterId: row.requester_id,
    requestedByUserId: row.requested_by_user_id,
    modelId: row.model_id,
    modelPublicId: row.model_public_id,
    modelName: row.model_name,
    previewPhotoId: row.preview_photo_id,
    thumbFileId: row.thumb_file_id,
    modelFileId: row.model_file_id,
    filename: row.filename,
    modelMissing: row.model_missing === true,
    quantity: row.quantity,
    priority: row.priority,
    status: row.status,
    material: row.material,
    colorHex: row.color_hex,
    printer: row.printer_name ? { id: row.printer_id, name: row.printer_name } : null,
    project: row.project_id ? { id: row.project_id, name: row.project_name! } : null,
    dueAt: row.due_at ? new Date(row.due_at) : null,
    closedAt: row.closed_at ? new Date(row.closed_at) : null,
    printRunId: row.print_run_id,
    shopify: row.shopify_order
      ? {
          orderName: row.shopify_order,
          wanted: row.shopify_wanted ?? 0,
          change: row.shopify_change,
        }
      : null,
    createdBy: row.created_by,
    createdByName: row.created_by_name,
    createdAt: new Date(row.created_at),
  }
}

const OPEN = sql.raw(`r.status NOT IN ('done', 'cancelled')`)
const OVERDUE = sql`(${OPEN} AND r.due_at < now())`
const DUE_SOON = sql`(${OPEN} AND r.due_at >= now()
  AND r.due_at < now() + make_interval(days => ${DUE_SOON_DAYS}::int))`

export async function getRequest(db: Database, requestId: string): Promise<PrintRequest | null> {
  const rows = await db.execute<Row>(sql`${SELECT_REQUEST} WHERE r.id = ${requestId} LIMIT 1`)
  return rows.rows[0] ? toRequest(rows.rows[0]) : null
}

export async function listRequests(
  db: Database,
  options: {
    /** Empty or absent means every status. */
    status?: PrintRequestStatus[]
    modelId?: string
    requesterId?: string
    printerId?: string
    /** Null finds the requests that are in no project. */
    projectId?: string | null
    /** Open requests past their due date, or due within DUE_SOON_DAYS. */
    due?: 'overdue' | 'soon'
    /** Matches the reference, what was asked for, the linked model, who asked or the Shopify order. */
    query?: string
    limit?: number
    offset?: number
  } = {},
): Promise<PrintRequest[]> {
  const search = options.query?.trim().toLowerCase()
  const limit = Math.min(Math.max(options.limit ?? 100, 1), 200)

  const conditions = [
    /*
     * sql.param() rather than a bare array: Drizzle spreads a plain array into
     * separate placeholders, turning `= ANY($1)` into `= ANY($1,$2)`.
     */
    options.status?.length
      ? sql`r.status = ANY(${sql.param(options.status)}::print_request_status[])`
      : null,
    options.modelId ? sql`r.model_id = ${options.modelId}` : null,
    options.requesterId ? sql`r.requester_id = ${options.requesterId}` : null,
    options.printerId ? sql`r.print_host_id = ${options.printerId}` : null,
    options.projectId ? sql`r.project_id = ${options.projectId}` : null,
    options.projectId === null ? sql`r.project_id IS NULL` : null,
    options.due === 'overdue' ? OVERDUE : options.due === 'soon' ? DUE_SOON : null,
    // strpos rather than LIKE, so a % or _ in the search means itself.
    search
      ? sql`strpos(lower(concat_ws(' ', ${REFERENCE}, r.title, m.name,
              coalesce(p.name, r.requested_by), so.order_name)), ${search}) > 0`
      : null,
  ].filter(Boolean) as ReturnType<typeof sql>[]

  const where = conditions.length > 0 ? sql`WHERE ${sql.join(conditions, sql` AND `)}` : sql``

  /*
   * Two orderings, because the two halves of the queue are read for different
   * reasons. An open list is a work queue — most urgent first, and among
   * equals whatever has been waiting longest. A closed list is a record, and a
   * record is read newest first. The number settles ties: copies added together
   * share a creation time, and pages have to agree on their order.
   */
  const closedOnly =
    options.status != null &&
    options.status.length > 0 &&
    options.status.every((status) => CLOSED.includes(status))

  const order = closedOnly
    ? sql`ORDER BY r.closed_at DESC NULLS LAST, r.created_at DESC, r.number DESC`
    : sql`ORDER BY (r.status IN ('done', 'cancelled')) ASC,
                   r.priority DESC,
                   r.due_at ASC NULLS LAST,
                   r.created_at ASC,
                   r.number ASC`

  const rows = await db.execute<Row>(sql`
    ${SELECT_REQUEST}
    ${where}
    ${order}
    LIMIT ${limit} OFFSET ${Math.max(options.offset ?? 0, 0)}`)

  return rows.rows.map(toRequest)
}

/** Open requests against one model, for the "someone is waiting for this" note. */
export async function openRequestsForModel(db: Database, modelId: string): Promise<PrintRequest[]> {
  return listRequests(db, { modelId, status: [...OPEN_REQUEST_STATUSES], limit: 200 })
}

export async function queueStats(db: Database): Promise<QueueStats> {
  const result = await db.execute<{ [K in keyof QueueStats]: number }>(sql`
    SELECT count(*) FILTER (WHERE ${OPEN})::int                 AS open,
           count(*) FILTER (WHERE r.status = 'requested')::int AS waiting,
           count(*) FILTER (WHERE r.status = 'printing')::int  AS printing,
           count(*) FILTER (WHERE r.status = 'failed')::int    AS failed,
           count(*) FILTER (WHERE r.status = 'reprint')::int   AS reprint,
           count(*) FILTER (WHERE r.status = 'done')::int      AS done,
           count(*) FILTER (WHERE r.status = 'cancelled')::int AS cancelled,
           count(*) FILTER (WHERE ${OVERDUE})::int             AS overdue,
           count(*) FILTER (WHERE ${DUE_SOON})::int            AS "dueSoon"
    FROM print_requests r`)

  // An aggregate with no GROUP BY always returns its one row.
  return result.rows[0]!
}
