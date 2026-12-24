import { sql } from 'drizzle-orm'
import {
  boolean,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from 'drizzle-orm/pg-core'
import { models } from './models'
import { printRequests } from './requests'

/**
 * The Shopify shop whose orders fill the print queue. One per instance.
 *
 * See packages/core/src/services/shopify-orders.ts for how they are used.
 */
export const shopifyConnection = pgTable('shopify_connection', {
  id: text('id').primaryKey(),
  /** Changes whenever the shop is connected or its options change, so a worker notices. */
  generation: uuid('generation').notNull().defaultRandom(),
  /** `example.myshopify.com`, which is also the only host PrintBench calls. */
  shopDomain: text('shop_domain').notNull(),
  shopName: text('shop_name').notNull(),
  clientId: text('client_id').notNull(),
  /**
   * Encrypted at rest. Access tokens are not stored: they last a day, and the
   * worker asks for another. A backup without a passphrase leaves this empty.
   */
  clientSecret: text('client_secret'),
  /** Off until an admin says so: everyone signed in can read names on the queue. */
  importNames: boolean('import_names').notNull().default(false),
  /** Why names are missing although they were asked for. */
  namesProblem: text('names_problem', { enum: ['scope', 'redacted'] }),
  status: text('status', { enum: ['ok', 'sign-in-required', 'unreachable'] })
    .notNull()
    .default('ok'),
  lastError: text('last_error'),
  /** Orders changed up to here have been read. Null reads everything Shopify offers. */
  syncedThrough: timestamp('synced_through', { withTimezone: true }),
  lastSyncAt: timestamp('last_sync_at', { withTimezone: true }),
  /** Someone pressed Check now. The worker clears it once it has tried. */
  syncRequestedAt: timestamp('sync_requested_at', { withTimezone: true }),
})

/** What to do with a product the next time it is ordered, decided once in the review list. */
export const shopifyProductRules = pgTable(
  'shopify_product_rules',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    productId: text('product_id').notNull(),
    /** Empty for every variant of the product. A rule naming a variant wins over that one. */
    variantId: text('variant_id').notNull().default(''),
    /** As ordered when the choice was made, to recognise it by. */
    title: text('title').notNull(),
    variantTitle: text('variant_title'),
    decision: text('decision', { enum: ['print', 'ignore'] }).notNull(),
    modelId: uuid('model_id').references(() => models.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('shopify_product_rules_product_idx').on(t.productId, t.variantId),
    index('shopify_product_rules_model_idx').on(t.modelId),
  ],
)

/**
 * One line of an order: what was bought, and the print request it became.
 *
 * Kept after the shop is disconnected and after the request is deleted, because
 * this row is what stops the same line being imported a second time.
 */
export const shopifyOrderLines = pgTable(
  'shopify_order_lines',
  {
    id: uuid('id').primaryKey().defaultRandom(),
    /** Shopify's own ids, which are unique across every shop. */
    lineId: text('line_id').notNull(),
    orderId: text('order_id').notNull(),
    /** What the shop and its customer call the order, such as #1001. */
    orderName: text('order_name').notNull(),
    orderedAt: timestamp('ordered_at', { withTimezone: true }).notNull(),
    /** Null for a custom item, or a product deleted since. */
    productId: text('product_id'),
    variantId: text('variant_id'),
    title: text('title').notNull(),
    variantTitle: text('variant_title'),
    sku: text('sku'),
    /** What the customer typed or chose for this item, one "Name: value" to a line. */
    details: text('details'),
    /**
     * Only while the line waits for review. Afterwards the request has it, and a
     * second copy here would outlive "remove this person and erase their name".
     */
    customerName: text('customer_name'),
    /** How many are still owed: not cancelled, refunded or fulfilled. */
    wanted: integer('wanted').notNull(),
    /** `wanted` when the request last agreed with the order. */
    synced: integer('synced').notNull().default(0),
    /** Nothing is owed because the order or line was cancelled or refunded, not sent. */
    cancelled: boolean('cancelled').notNull().default(false),
    state: text('state', { enum: ['review', 'queued', 'ignored'] })
      .notNull()
      .default('review'),
    requestId: uuid('request_id').references(() => printRequests.id, { onDelete: 'set null' }),
    createdAt: timestamp('created_at', { withTimezone: true }).notNull().defaultNow(),
  },
  (t) => [
    uniqueIndex('shopify_order_lines_line_idx').on(t.lineId),
    uniqueIndex('shopify_order_lines_request_idx').on(t.requestId),
    index('shopify_order_lines_review_idx')
      .on(t.productId, t.variantId)
      .where(sql`${t.state} = 'review'`),
  ],
)
