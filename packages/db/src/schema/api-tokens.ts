import {
  bigint,
  index,
  integer,
  jsonb,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from 'drizzle-orm/pg-core'
import { user } from './auth'
import { libraries } from './libraries'

/**
 * Bearer tokens for the public API and the browser clipper.
 *
 * A token acts as the user who made it, narrowed by its scopes: it can never do
 * more than that user's role allows, and a role change applies to every token
 * at once because the role is read per request, not stored here.
 *
 * Only a SHA-256 of the token is kept; the plaintext is shown once, at
 * creation. `display_prefix` is the start of the token in clear, so a list can
 * say which one is which without holding anything usable.
 */
export const apiTokens = pgTable(
  'api_tokens',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    name: text('name').notNull(),
    displayPrefix: text('display_prefix').notNull(),
    tokenHash: text('token_hash').notNull().unique(),
    scopes: text('scopes').array().notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    /** Null means it never expires, which the admin policy may forbid. */
    expiresAt: timestamp('expires_at', { withTimezone: true }),
    lastUsedAt: timestamp('last_used_at', { withTimezone: true }),
    lastUsedIp: text('last_used_ip'),
    /** Revoked rows are kept so the audit trail still names the token. */
    revokedAt: timestamp('revoked_at', { withTimezone: true }),
    /** 'ui', 'clipper', or 'migration:clipper' for tokens carried over. */
    createdVia: text('created_via').notNull().default('ui'),
  },
  (t) => [index('api_tokens_user_idx').on(t.userId)],
)

/**
 * Answers to `POST` calls that carried an `Idempotency-Key`, so a client that
 * retries after a timeout gets the first answer back instead of a second print
 * logged or a second job sent to a printer.
 *
 * Keyed by token, not user: two integrations a person runs must not collide on
 * the keys they happen to pick. A row with no `status` is a call still in
 * flight. Rows older than a day are pruned by the worker.
 */
export const apiIdempotencyKeys = pgTable(
  'api_idempotency_keys',
  {
    tokenId: uuid('token_id')
      .notNull()
      .references(() => apiTokens.id, { onDelete: 'cascade' }),
    key: text('key').notNull(),
    /** The route contract's id, so one key cannot replay another endpoint's answer. */
    operation: text('operation').notNull(),
    /** SHA-256 of the path and body: the same key with a different request is a client bug. */
    requestHash: text('request_hash').notNull(),
    status: integer('status'),
    responseBody: jsonb('response_body'),
    location: text('location'),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    primaryKey({ columns: [t.tokenId, t.key] }),
    index('api_idempotency_keys_created_idx').on(t.createdAt),
  ],
)

/**
 * Files sent through the API's upload tickets, so a client can ask how its
 * upload went. The worker's upload endpoint moves the row along: `pending`
 * (ticket issued), `uploading`, `processing` (stored, waiting for the scan),
 * then `failed` with a reason. "Done" is not stored: it is the moment a scan
 * has indexed a model at `stored_path`, which is looked up when asked.
 */
export const apiUploads = pgTable(
  'api_uploads',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    userId: text('user_id')
      .notNull()
      .references(() => user.id, { onDelete: 'cascade' }),
    tokenId: uuid('token_id').references(() => apiTokens.id, { onDelete: 'set null' }),
    libraryId: uuid('library_id')
      .notNull()
      .references(() => libraries.id, { onDelete: 'cascade' }),
    /** Where the client asked for the file to go, within the library. */
    relativePath: text('relative_path').notNull(),
    size: bigint('size', { mode: 'number' }).notNull(),
    state: text('state', { enum: ['pending', 'uploading', 'processing', 'failed'] })
      .notNull()
      .default('pending'),
    /** The file, or for a ZIP the folder it was unpacked into, once stored. */
    storedPath: text('stored_path'),
    uploadMetadata: jsonb('upload_metadata'),
    error: text('error'),
    expiresAt: timestamp('expires_at', { withTimezone: true }).notNull(),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp('updated_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [index('api_uploads_user_idx').on(t.userId, t.createdAt)],
)
