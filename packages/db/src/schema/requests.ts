import { sql } from 'drizzle-orm'
import {
  index,
  integer,
  pgTable,
  serial,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import { printRequestPriority, printRequestStatus } from './enums'
import { user } from './auth'
import { modelFiles, models } from './models'
import { printHosts, printRuns } from './prints'
import { projects } from './projects'

/**
 * People who have asked for prints.
 *
 * Separate from `user` because most of them have no account: a customer, a
 * neighbour, somebody's nan. A row appears the first time a name is typed, so
 * the same person can be picked next time and their requests counted together.
 */
export const requesters = pgTable(
  'requesters',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    name: text('name').notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  // "sam" and "Sam" are one person, whoever is typing.
  (t) => [uniqueIndex('requesters_name_idx').on(sql`lower(${t.name})`)],
)

/**
 * The print queue — things people have asked to have printed.
 *
 * Shared across the instance rather than per-user, unlike lists. A request is
 * addressed *to* whoever runs the printer, so a queue only one person can see
 * is the wrong shape: the housemate raises it, the owner works through it.
 *
 * `title` is free text and is the only required field, because the request
 * usually arrives before the file does — "something to hold the kitchen roll"
 * is a legitimate queue entry. `modelId` is the link to the library when one
 * exists, and stays null when it does not.
 */
export const printRequests = pgTable(
  'print_requests',
  {
    id: uuid('id').primaryKey().defaultRandom(),

    /**
     * The reference people quote, shown as PB-001. From a sequence so that a
     * deleted request's number is never handed to somebody else.
     */
    number: serial('number').notNull(),
    /**
     * Copied from the settings when the request is made. Changing the prefix
     * later must not rename a reference a customer has already been given.
     */
    referencePrefix: text('reference_prefix').notNull().default('PB'),

    /** What was asked for, in the asker's words. */
    title: text('title').notNull(),
    notes: text('notes'),

    /**
     * Who asked. The person's current name comes from `requesters`; the text is
     * what a request keeps once that person has been removed from the list.
     * `requestedByUserId` is set as well when the asker did sign in and raise it
     * themselves.
     */
    requesterId: uuid('requester_id').references(() => requesters.id, { onDelete: 'set null' }),
    requestedBy: text('requested_by'),
    requestedByUserId: text('requested_by_user_id').references(() => user.id, {
      onDelete: 'set null',
    }),

    /**
     * The library link. `set null` rather than cascade: if the model is
     * removed the request is still outstanding, it just has nothing to point
     * at any more.
     */
    modelId: uuid('model_id').references(() => models.id, { onDelete: 'set null' }),
    /** The specific file to print, when the model has more than one. */
    modelFileId: uuid('model_file_id').references(() => modelFiles.id, { onDelete: 'set null' }),

    /** The one project this is for; see projects. */
    projectId: uuid('project_id').references(() => projects.id, { onDelete: 'set null' }),

    quantity: integer('quantity').notNull().default(1),
    priority: printRequestPriority('priority').notNull().default('normal'),
    status: printRequestStatus('status').notNull().default('requested'),

    /** Asked-for material and colour — "in red PLA" is half of most requests. */
    material: text('material'),
    colorHex: text('color_hex'),

    /**
     * The printer this is assigned to. The name is kept beside it so a request
     * still says where it was printed after the printer has been removed.
     */
    printHostId: uuid('print_host_id').references(() => printHosts.id, { onDelete: 'set null' }),
    printerName: text('printer_name'),

    /**
     * The print history entry created when this was marked printed
     * or failed.
     *
     * Kept so the entry can be withdrawn again if the request is reopened.
     * `set null` because deleting the run by hand from the model page is
     * legitimate and should not take the request with it.
     */
    printRunId: uuid('print_run_id').references(() => printRuns.id, { onDelete: 'set null' }),

    dueAt: timestamp('due_at', { withTimezone: true }),
    /** Set when the request reaches `done` or `cancelled`. */
    closedAt: timestamp('closed_at', { withTimezone: true }),

    createdBy: text('created_by').references(() => user.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    // The queue view: open requests, most urgent first. Descending on priority
    // because the enum sorts low -> high and the urgent end is the one read.
    index('print_requests_status_idx').on(t.status, t.priority.desc(), t.dueAt),
    // "What is queued for this model", shown on the model page. Partial: most
    // requests never name a model, and those rows are never looked up this way.
    index('print_requests_model_idx')
      .on(t.modelId)
      .where(sql`${t.modelId} IS NOT NULL`),
    uniqueIndex('print_requests_number_idx').on(t.number),
    index('print_requests_project_idx')
      .on(t.projectId)
      .where(sql`${t.projectId} IS NOT NULL`),
    index('print_requests_requester_idx').on(t.requesterId),
    index('print_requests_creator_idx').on(t.createdBy),
    // Only ever looked up from a request that has one, and most never will.
    index('print_requests_print_run_idx')
      .on(t.printRunId)
      .where(sql`${t.printRunId} IS NOT NULL`),
  ],
)
