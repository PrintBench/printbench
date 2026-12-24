import { randomUUID } from 'node:crypto'
import { and, asc, desc, eq, inArray, isNull, or, sql } from 'drizzle-orm'
import { schema, type Database } from '@pb/db'
import { assertCan, type PolicyUser } from '../policy/policy'
import { decryptSecret, encryptSecret } from '../security/secret-box'
import { workerSeenRecently } from './bambu-monitor'
import { MAX_QUANTITY } from './request-lines'
import {
  createRequest,
  findExactModelMatch,
  setRequestStatus,
  updateRequest,
} from './request-service'
import {
  ShopifyError,
  SHOPIFY_NAMES_SCOPE,
  SHOPIFY_ORDER_WINDOW_DAYS,
  parseShopDomain,
  readShopifyOrders,
  readShopifyShop,
  signInToShopify,
  type ShopifyCallOptions,
  type ShopifyOrder,
  type ShopifyOrderLine,
  type ShopifySession,
} from './shopify-api'

/*
 * Shopify orders in the print queue.
 *
 * Each line of a paid order becomes one print request. A shop may sell things
 * that are not printed, so a product nobody has decided about waits for review,
 * and the answer is remembered for the next order. After that the queue follows
 * the order only while nobody has started: PrintBench does not take a print off
 * somebody's printer because an order changed, it says so on the request.
 *
 * Nothing is ever written to Shopify.
 */

const CONNECTION_ID = 'instance'
/** Read again on every check, because an order can reach Shopify's search a little late. */
const OVERLAP_MS = 10 * 60_000
const REVIEW_LIMIT = 100

/**
 * Payment states an order is worth printing in. Authorised counts: many shops
 * only take the money when they post the parcel.
 */
const PAYABLE = new Set(['PAID', 'PARTIALLY_REFUNDED', 'AUTHORIZED'])
const REPAID = new Set(['REFUNDED', 'VOIDED'])

const {
  shopifyConnection: connection,
  shopifyOrderLines: lines,
  shopifyProductRules: rules,
  printRequests,
  models,
} = schema

type OrderLine = typeof lines.$inferSelect
type ProductRule = typeof rules.$inferSelect

/** A message meant for the person who caused it. */
export class ShopifySettingsError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ShopifySettingsError'
  }
}

/**
 * Runs `work` with nothing else touching orders. The worker placing a line and a
 * person deciding about its product would otherwise miss each other, and the
 * line would wait for a review that had already happened.
 */
async function exclusively<T>(db: Database, work: (tx: Database) => Promise<T>): Promise<T> {
  return db.transaction(async (transaction) => {
    // The queue's own functions take a Database, and must join this transaction.
    const tx = transaction as unknown as Database
    await tx.execute(sql`select pg_advisory_xact_lock(hashtext('printbench:shopify-orders'))`)
    return work(tx)
  })
}

/* ------------------------------------------------------------------ *
 * The connection
 * ------------------------------------------------------------------ */

/** Signs in and reads the shop's name before saving anything, so a typing mistake shows at once. */
export async function connectShopify(
  db: Database,
  actor: PolicyUser,
  input: { shop: string; clientId: string; clientSecret: string },
  options: ShopifyCallOptions = {},
): Promise<{ shopName: string }> {
  assertCan(actor, 'shopify:manage')
  const app = {
    shopDomain: parseShopDomain(input.shop),
    clientId: input.clientId.trim(),
    clientSecret: input.clientSecret.trim(),
  }
  if (!app.clientId || !app.clientSecret) {
    throw new ShopifySettingsError('Enter the client ID and the client secret.')
  }
  const session = await signInToShopify(app, options)
  const shop = await readShopifyShop(session, options)

  await exclusively(db, async (tx) => {
    const [previous] = await tx.select().from(connection).where(eq(connection.id, CONNECTION_ID))
    const sameShop = previous?.shopDomain === app.shopDomain
    // Another shop's undecided orders are not this one's to review.
    if (!sameShop) await tx.delete(lines).where(eq(lines.state, 'review'))
    const importNames = sameShop && previous.importNames
    const values = {
      generation: randomUUID(),
      shopDomain: app.shopDomain,
      shopName: shop.name,
      clientId: app.clientId,
      clientSecret: encryptSecret(app.clientSecret),
      importNames,
      namesProblem: importNames && !session.mayReadNames ? ('scope' as const) : null,
      status: 'ok' as const,
      lastError: null,
      syncedThrough: sameShop ? previous.syncedThrough : null,
      lastSyncAt: sameShop ? previous.lastSyncAt : null,
      syncRequestedAt: new Date(),
    }
    await tx
      .insert(connection)
      .values({ id: CONNECTION_ID, ...values })
      .onConflictDoUpdate({ target: connection.id, set: values })
  })
  return { shopName: shop.name }
}

/**
 * Forgets the shop and whatever was still waiting for review. What was decided
 * and imported stays, so connecting the shop again does not queue it twice.
 */
export async function disconnectShopify(db: Database, actor: PolicyUser): Promise<void> {
  assertCan(actor, 'shopify:manage')
  await exclusively(db, async (tx) => {
    await tx.delete(lines).where(eq(lines.state, 'review'))
    await tx.delete(connection).where(eq(connection.id, CONNECTION_ID))
  })
}

/** Turning names on checks with Shopify first, since a missing permission is the usual snag. */
export async function setShopifyNames(
  db: Database,
  actor: PolicyUser,
  importNames: boolean,
  options: ShopifyCallOptions = {},
): Promise<void> {
  assertCan(actor, 'shopify:manage')
  if (importNames) {
    const config = await readShopifyWorkerConfig(db)
    if (!config) throw new ShopifySettingsError('Connect a shop first.')
    if (!config.app) throw new ShopifyError('rejected')
    const session = await signInToShopify(config.app, options)
    if (!session.mayReadNames) {
      throw new ShopifySettingsError(
        `The Shopify app also needs the ${SHOPIFY_NAMES_SCOPE} permission to read names. Add it in a new version of the app, approve it in the shop, then try again.`,
      )
    }
  }
  await exclusively(db, async (tx) => {
    await tx
      .update(connection)
      .set({
        importNames,
        namesProblem: null,
        generation: randomUUID(),
        // Read everything again, so orders already waiting for review get their names.
        ...(importNames ? { syncedThrough: null, syncRequestedAt: new Date() } : {}),
      })
      .where(eq(connection.id, CONNECTION_ID))
    if (!importNames) await tx.update(lines).set({ customerName: null })
  })
}

export async function requestShopifySync(db: Database, actor: PolicyUser): Promise<void> {
  assertCan(actor, 'request:manage')
  await db
    .update(connection)
    .set({ syncRequestedAt: new Date() })
    .where(and(eq(connection.id, CONNECTION_ID), isNull(connection.syncRequestedAt)))
}

export type ShopifyStatus = 'ok' | 'sign-in-required' | 'unreachable' | 'worker-stopped'

/** What the Shopify page shows about the shop. Never the secret. Null when none is connected. */
export async function readShopifySettings(db: Database) {
  const [row] = await db.select().from(connection).where(eq(connection.id, CONNECTION_ID))
  if (!row) return null
  let status: ShopifyStatus = row.status
  if (!decryptSecret(row.clientSecret)) status = 'sign-in-required'
  else if (!(await workerSeenRecently(db))) status = 'worker-stopped'
  return {
    shopDomain: row.shopDomain,
    shopName: row.shopName,
    clientId: row.clientId,
    importNames: row.importNames,
    namesProblem: row.namesProblem,
    status,
    lastError: row.lastError,
    lastSyncAt: row.lastSyncAt?.toISOString() ?? null,
    checking: row.syncRequestedAt !== null,
  }
}

export type ShopifySettings = NonNullable<Awaited<ReturnType<typeof readShopifySettings>>>

/* ------------------------------------------------------------------ *
 * Review
 * ------------------------------------------------------------------ */

const AWAITING = and(eq(lines.state, 'review'), sql`${lines.wanted} > 0`)

/** How many ordered items nobody has decided about yet. */
export async function countShopifyReview(db: Database): Promise<number> {
  return db.$count(lines, AWAITING)
}

export interface ShopifyReviewItem {
  /** One of the lines, which stands for all of them when deciding. */
  lineId: string
  title: string
  variantTitle: string | null
  sku: string | null
  /** False for a custom item, which has no product to remember a choice for. */
  remembered: boolean
  quantity: number
  orders: { name: string; customerName: string | null; details: string | null; quantity: number }[]
}

/** Undecided products, each with the orders waiting on it, longest wait first. */
export async function listShopifyReview(db: Database): Promise<ShopifyReviewItem[]> {
  const waiting = await db
    .select()
    .from(lines)
    .where(AWAITING)
    .orderBy(asc(lines.orderedAt), asc(lines.lineId))
  const items = new Map<string, ShopifyReviewItem>()
  for (const line of waiting) {
    const key = line.productId ? `${line.productId} ${line.variantId ?? ''}` : line.id
    let item = items.get(key)
    if (!item) {
      if (items.size >= REVIEW_LIMIT) continue
      item = {
        lineId: line.id,
        title: line.title,
        variantTitle: line.variantTitle,
        sku: line.sku,
        remembered: line.productId !== null,
        quantity: 0,
        orders: [],
      }
      items.set(key, item)
    }
    item.quantity += line.wanted
    item.orders.push({
      name: line.orderName,
      customerName: line.customerName,
      details: line.details,
      quantity: line.wanted,
    })
  }
  return [...items.values()]
}

/** Decides what happens to a product, now and whenever it is ordered again. */
export async function decideShopifyProduct(
  db: Database,
  actor: PolicyUser,
  lineId: string,
  choice: { decision: 'print' | 'ignore'; modelId?: string | null; allVariants?: boolean },
): Promise<{ title: string; placed: number }> {
  assertCan(actor, 'request:manage')
  return exclusively(db, async (tx) => {
    const [line] = await tx.select().from(lines).where(eq(lines.id, lineId))
    if (!line || line.state !== 'review') {
      throw new ShopifySettingsError('Someone has already decided about that one.')
    }
    const modelId = choice.decision === 'print' ? (choice.modelId ?? null) : null
    if (modelId) {
      const [model] = await tx.select({ id: models.id }).from(models).where(eq(models.id, modelId))
      if (!model) throw new ShopifySettingsError('That model is no longer in the library.')
    }
    if (!line.productId) {
      await place(tx, line, { decision: choice.decision, modelId })
      return { title: line.title, placed: 1 }
    }

    const values = {
      title: line.title,
      variantTitle: choice.allVariants ? null : line.variantTitle,
      decision: choice.decision,
      modelId,
    }
    await tx
      .insert(rules)
      .values({
        productId: line.productId,
        variantId: choice.allVariants ? '' : (line.variantId ?? ''),
        ...values,
      })
      .onConflictDoUpdate({ target: [rules.productId, rules.variantId], set: values })

    const waiting = await tx
      .select()
      .from(lines)
      .where(and(AWAITING, eq(lines.productId, line.productId)))
      .orderBy(asc(lines.orderedAt), asc(lines.lineId))
    let placed = 0
    for (const each of waiting) {
      const rule = await ruleFor(tx, each)
      if (!rule) continue
      await place(tx, each, rule)
      placed += 1
    }
    return { title: line.title, placed }
  })
}

export async function listShopifyRules(db: Database) {
  return db
    .select({
      id: rules.id,
      title: rules.title,
      variantTitle: rules.variantTitle,
      allVariants: sql<boolean>`${rules.variantId} = ''`,
      decision: rules.decision,
      modelName: models.name,
      modelPublicId: models.publicId,
    })
    .from(rules)
    .leftJoin(models, eq(models.id, rules.modelId))
    .orderBy(asc(sql`lower(${rules.title})`), asc(rules.variantTitle), desc(rules.createdAt))
}

export type ShopifyRule = Awaited<ReturnType<typeof listShopifyRules>>[number]

/**
 * Forgets a choice, so the product is asked about again. Orders skipped because
 * of it come back for review; anything already in the queue stays there.
 */
export async function forgetShopifyRule(
  db: Database,
  actor: PolicyUser,
  ruleId: string,
): Promise<{ title: string }> {
  assertCan(actor, 'request:manage')
  return exclusively(db, async (tx) => {
    const [rule] = await tx.delete(rules).where(eq(rules.id, ruleId)).returning()
    if (!rule) throw new ShopifySettingsError('That choice has already been forgotten.')
    if (rule.decision === 'ignore') {
      const skipped = await tx
        .select()
        .from(lines)
        .where(
          and(
            eq(lines.state, 'ignored'),
            eq(lines.productId, rule.productId),
            rule.variantId ? eq(lines.variantId, rule.variantId) : undefined,
          ),
        )
      const undecided: string[] = []
      // Another rule may still cover it: one for the variant, or for the whole product.
      for (const line of skipped) if (!(await ruleFor(tx, line))) undecided.push(line.id)
      if (undecided.length > 0) {
        await tx.update(lines).set({ state: 'review' }).where(inArray(lines.id, undecided))
      }
    }
    return { title: rule.title }
  })
}

async function ruleFor(
  tx: Database,
  line: Pick<OrderLine, 'productId' | 'variantId'>,
): Promise<ProductRule | null> {
  if (!line.productId) return null
  const [rule] = await tx
    .select()
    .from(rules)
    .where(
      and(
        eq(rules.productId, line.productId),
        or(eq(rules.variantId, ''), eq(rules.variantId, line.variantId ?? '')),
      ),
    )
    // The variant's own choice before the whole product's.
    .orderBy(desc(rules.variantId))
    .limit(1)
  return rule ?? null
}

/* ------------------------------------------------------------------ *
 * Orders into the queue
 * ------------------------------------------------------------------ */

const asQuantity = (wanted: number) => Math.min(wanted, MAX_QUANTITY)

/** Acts on a decision: queues the line, or marks it as not one of ours to print. */
async function place(
  tx: Database,
  line: OrderLine,
  rule: Pick<ProductRule, 'decision' | 'modelId'>,
): Promise<void> {
  if (rule.decision === 'ignore') {
    await tx
      .update(lines)
      .set({ state: 'ignored', customerName: null })
      .where(eq(lines.id, line.id))
    return
  }
  const { id } = await createRequest(
    tx,
    {
      title: line.variantTitle ? `${line.title} – ${line.variantTitle}` : line.title,
      notes: [
        `Shopify order ${line.orderName}`,
        line.sku && `SKU: ${line.sku}`,
        line.details,
        line.wanted > MAX_QUANTITY &&
          `The order is for ${line.wanted}, more than one request can hold.`,
      ]
        .filter(Boolean)
        .join('\n'),
      // The variant is in the title, so the name to look for is the product's.
      modelId: rule.modelId ?? (await findExactModelMatch(tx, line.title)),
      quantity: asQuantity(line.wanted),
      requestedBy: line.customerName,
    },
    null,
  )
  await tx
    .update(lines)
    .set({ state: 'queued', requestId: id, synced: line.wanted, customerName: null })
    .where(eq(lines.id, line.id))
}

/**
 * Brings a request back in step with its order, if nobody has started on it.
 *
 * Whatever is not done here shows on the request instead; see shopifyChange in
 * request-service.
 */
async function reconcile(tx: Database, line: OrderLine): Promise<void> {
  if (!line.requestId || line.wanted === line.synced) return
  const [request] = await tx
    .select({ status: printRequests.status, quantity: printRequests.quantity })
    .from(printRequests)
    .where(eq(printRequests.id, line.requestId))
    .for('update')
  if (!request) return

  if (line.wanted === 0) {
    if (request.status !== 'requested') return
    await setRequestStatus(tx, line.requestId, 'cancelled')
  } else if (request.status === 'cancelled' && line.synced === 0) {
    // Called off here because nothing was owed, and now something is again.
    await updateRequest(tx, line.requestId, { quantity: asQuantity(line.wanted) })
    await setRequestStatus(tx, line.requestId, 'requested')
  } else if (request.status === 'requested' && request.quantity === asQuantity(line.synced)) {
    // Only while it still says what the order said: a quantity changed by hand was meant.
    await updateRequest(tx, line.requestId, { quantity: asQuantity(line.wanted) })
  } else {
    return
  }
  await tx.update(lines).set({ synced: line.wanted }).where(eq(lines.id, line.id))
}

function owed(order: ShopifyOrder, line: ShopifyOrderLine) {
  const cancelled = order.cancelled || REPAID.has(order.financialStatus ?? '') || line.current <= 0
  return {
    cancelled,
    wanted: cancelled ? 0 : Math.max(Math.min(line.current, line.unfulfilled), 0),
  }
}

/** Takes in one order as Shopify has it now. Safe to repeat. */
async function takeOrder(tx: Database, order: ShopifyOrder): Promise<void> {
  if (order.lines.length === 0) return
  const known = new Map(
    (
      await tx
        .select()
        .from(lines)
        .where(
          inArray(
            lines.lineId,
            order.lines.map(({ id }) => id),
          ),
        )
    ).map((line) => [line.lineId, line]),
  )
  for (const ordered of order.lines) {
    const { wanted, cancelled } = owed(order, ordered)
    const seen = known.get(ordered.id)
    // Nothing to print yet, or already sent: not worth a row until it is.
    if (!seen && (wanted === 0 || !PAYABLE.has(order.financialStatus ?? ''))) continue

    const [line] = seen
      ? await tx
          .update(lines)
          .set({
            wanted,
            cancelled,
            ...(seen.state === 'review'
              ? { details: ordered.details, customerName: wanted > 0 ? order.customerName : null }
              : {}),
          })
          .where(eq(lines.id, seen.id))
          .returning()
      : await tx
          .insert(lines)
          .values({
            lineId: ordered.id,
            orderId: order.id,
            orderName: order.name,
            orderedAt: order.createdAt,
            productId: ordered.productId,
            variantId: ordered.variantId,
            title: ordered.title,
            variantTitle: ordered.variantTitle,
            sku: ordered.sku,
            details: ordered.details,
            customerName: order.customerName,
            wanted,
            cancelled,
          })
          .returning()

    if (line!.state === 'review' && wanted > 0) {
      const rule = await ruleFor(tx, line!)
      if (rule) await place(tx, line!, rule)
    } else if (line!.state === 'queued') {
      await reconcile(tx, line!)
    }
  }
}

/* ------------------------------------------------------------------ *
 * The worker's side
 * ------------------------------------------------------------------ */

export async function readShopifyWorkerConfig(db: Database) {
  const [row] = await db.select().from(connection).where(eq(connection.id, CONNECTION_ID))
  if (!row) return null
  const clientSecret = decryptSecret(row.clientSecret)
  return {
    generation: row.generation,
    app: clientSecret ? { shopDomain: row.shopDomain, clientId: row.clientId, clientSecret } : null,
    importNames: row.importNames,
    syncedThrough: row.syncedThrough,
    lastSyncAt: row.lastSyncAt,
    syncRequestedAt: row.syncRequestedAt,
  }
}

export type ShopifyWorkerConfig = NonNullable<Awaited<ReturnType<typeof readShopifyWorkerConfig>>>

/**
 * Reads every order changed since the last time and brings the queue up to date.
 *
 * Progress is saved after each page, so a first import cut short carries on from
 * there. Stops quietly if the shop is disconnected or reconnected meanwhile.
 */
export async function syncShopifyOrders(
  db: Database,
  config: ShopifyWorkerConfig,
  session: ShopifySession,
  options: ShopifyCallOptions = {},
): Promise<void> {
  const startedAt = new Date()
  const names = config.importNames && session.mayReadNames
  const since = config.syncedThrough
    ? new Date(config.syncedThrough.getTime() - OVERLAP_MS)
    : new Date(startedAt.getTime() - SHOPIFY_ORDER_WINDOW_DAYS * 86_400_000)
  const current = and(
    eq(connection.id, CONNECTION_ID),
    eq(connection.generation, config.generation),
  )
  let redacted = false

  for await (const page of readShopifyOrders(session, { since, names }, options)) {
    redacted ||= page.namesRedacted
    const live = await exclusively(db, async (tx) => {
      const [still] = await tx.select({ id: connection.id }).from(connection).where(current)
      if (!still) return false
      for (const order of page.orders) await takeOrder(tx, order)
      const last = page.orders.at(-1)
      if (last) await tx.update(connection).set({ syncedThrough: last.updatedAt }).where(current)
      return true
    })
    if (!live) return
    options.signal?.throwIfAborted()
  }

  await db
    .update(connection)
    .set({
      status: 'ok',
      lastError: null,
      lastSyncAt: startedAt,
      // Judged only on a check that read something: a quiet one proves nothing about names.
      ...(config.importNames && !session.mayReadNames
        ? { namesProblem: 'scope' as const }
        : redacted
          ? { namesProblem: 'redacted' as const }
          : {}),
      // One pressed during this check waits for the next.
      syncRequestedAt: sql`case when ${connection.syncRequestedAt} <= ${startedAt} then null else ${connection.syncRequestedAt} end`,
    })
    .where(current)
}

export async function recordShopifyFailure(
  db: Database,
  generation: string,
  status: 'sign-in-required' | 'unreachable',
  problem: string,
): Promise<void> {
  await db
    .update(connection)
    .set({ status, lastError: problem, syncRequestedAt: null })
    .where(and(eq(connection.id, CONNECTION_ID), eq(connection.generation, generation)))
}
