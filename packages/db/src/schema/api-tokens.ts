import { index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core'
import { user } from './auth'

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
