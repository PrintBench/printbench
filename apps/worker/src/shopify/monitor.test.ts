// @covers QUEUE-003
import { randomUUID } from 'node:crypto'
import { eq, sql } from 'drizzle-orm'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'
import { createDb, schema } from '@pb/db'
import { PolicyError, listRequests, setRequestStatus, updateRequest } from '@pb/core'
import {
  connectShopify,
  decideShopifyProduct,
  disconnectShopify,
  forgetShopifyRule,
  listShopifyReview,
  listShopifyRules,
  readShopifySettings,
  requestShopifySync,
  setShopifyNames,
} from '@pb/core/shopify-orders'
import { startShopifyMonitor } from './monitor'

interface FakeLine {
  id: string
  title: string
  variantTitle: string | null
  product: string | null
  variant: string | null
  current: number
  unfulfilled: number
  attributes?: { key: string; value: string }[]
}
interface FakeOrder {
  id: string
  name: string
  createdAt: number
  updatedAt: number
  cancelledAt: string | null
  financial: string
  customer: { firstName: string | null; lastName: string | null } | null
  lines: FakeLine[]
}

/*
 * The whole journey, through the real worker, core and database. Only Shopify is
 * a stand-in: it answers sign-ins and the orders query from the orders below.
 */
describe('Shopify orders', { tags: ['integration'] }, () => {
  let db: ReturnType<typeof createDb>['db']
  let pool: ReturnType<typeof createDb>['pool']
  const admin = { id: randomUUID(), role: 'admin' }
  const member = { id: randomUUID(), role: 'member' }
  const library = randomUUID()
  const dragon = randomUUID()
  const connection = {
    shop: 'sample.myshopify.com',
    clientId: 'client',
    clientSecret: 'the-secret',
  }
  const patience = { timeout: 5_000, interval: 25 }

  let orders: FakeOrder[] = []
  let scope = 'read_orders,read_products'
  let refuse = false
  let tokenVersion = 1
  let clock = Date.now()
  let stop: (() => Promise<void>) | undefined

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input)
    if (url.endsWith('/admin/oauth/access_token')) {
      return refuse
        ? Response.json({ error: 'invalid_client' }, { status: 401 })
        : Response.json({ access_token: `token-${tokenVersion}`, scope, expires_in: 86399 })
    }
    if (new Headers(init?.headers).get('x-shopify-access-token') !== `token-${tokenVersion}`) {
      return Response.json({ errors: 'Invalid API key or access token' }, { status: 401 })
    }
    const { query, variables } = JSON.parse(String(init?.body))
    if (query.includes('PrintBenchShop')) {
      const shop = { name: 'Sample Shop', myshopifyDomain: 'sample.myshopify.com' }
      return Response.json({ data: { shop } })
    }
    const since = Date.parse(/updated_at:>='(.+)'/.exec(variables.query)![1]!)
    const end = { hasNextPage: false, endCursor: null }
    const nodes = orders
      .filter((order) => order.updatedAt >= since)
      .sort((a, b) => a.updatedAt - b.updatedAt)
      .map((order) => ({
        id: order.id,
        name: order.name,
        createdAt: new Date(order.createdAt).toISOString(),
        updatedAt: new Date(order.updatedAt).toISOString(),
        cancelledAt: order.cancelledAt,
        displayFinancialStatus: order.financial,
        ...(query.includes('customer {') ? { customer: order.customer } : {}),
        lineItems: {
          pageInfo: end,
          nodes: order.lines.map((line) => ({
            id: line.id,
            title: line.title,
            variantTitle: line.variantTitle,
            sku: null,
            currentQuantity: line.current,
            unfulfilledQuantity: line.unfulfilled,
            customAttributes: line.attributes ?? [],
            product: line.product ? { id: line.product } : null,
            variant: line.variant ? { id: line.variant } : null,
          })),
        },
      }))
    return Response.json({ data: { orders: { pageInfo: end, nodes } } })
  }

  let count = 0
  function placeOrder(line: Partial<FakeLine> = {}, more: Partial<FakeOrder> = {}): FakeOrder {
    count += 1
    const order: FakeOrder = {
      id: `order-${count}`,
      name: `#${1000 + count}`,
      createdAt: (clock += 1000),
      updatedAt: clock,
      cancelledAt: null,
      financial: 'PAID',
      customer: { firstName: 'Ada', lastName: 'Lovelace' },
      lines: [
        {
          id: `line-${count}`,
          title: 'Dragon',
          variantTitle: 'Red',
          product: 'dragon',
          variant: 'red',
          current: 2,
          unfulfilled: 2,
          ...line,
        },
      ],
      ...more,
    }
    orders.push(order)
    return order
  }
  function change(order: FakeOrder, edit: (order: FakeOrder) => void) {
    edit(order)
    order.updatedAt = clock += 1000
  }

  /** Presses Check now and waits for the worker to have done it. */
  async function check() {
    await requestShopifySync(db, member)
    await vi.waitFor(async () => {
      expect((await readShopifySettings(db))!.checking).toBe(false)
    }, patience)
  }
  const connect = () => connectShopify(db, admin, connection, { fetchImpl })
  const queue = () => listRequests(db)
  const review = () => listShopifyReview(db)
  const print = async (options: { modelId?: string; allVariants?: boolean } = {}) =>
    decideShopifyProduct(db, member, (await review())[0]!.lineId, { decision: 'print', ...options })

  async function clear() {
    await db.delete(schema.shopifyConnection)
    await db.delete(schema.shopifyOrderLines)
    await db.delete(schema.shopifyProductRules)
    await db.delete(schema.printRequests)
    await db.delete(schema.requesters)
  }

  beforeAll(async () => {
    vi.stubEnv('BETTER_AUTH_SECRET', 'shopify-worker-only-test-secret')
    ;({ db, pool } = createDb())
    await clear()
    await db.insert(schema.libraries).values({ id: library, name: 'Shopify', path: `/${library}` })
    await db.execute(sql`
      INSERT INTO models (id, public_id, library_id, name, slug, path)
      VALUES (${dragon}, ${dragon.slice(0, 12)}, ${library}, 'Articulated Wyrm', 'wyrm', 'wyrm')`)
  })
  beforeEach(async () => {
    await clear()
    orders = []
    scope = 'read_orders,read_products'
    refuse = false
    tokenVersion = 1
    clock = Date.now()
    await connect()
    stop = startShopifyMonitor(db, process.env.DATABASE_URL!, fetchImpl, {
      tickMs: 20,
      // Only Check now, so each step sees exactly the check it asked for.
      everyMs: 3_600_000,
      firstRetryMs: 3_600_000,
      refusedRetryMs: 3_600_000,
    })
  })
  afterEach(async () => {
    await stop?.()
    stop = undefined
  })
  afterAll(async () => {
    await clear()
    await db.delete(schema.models).where(eq(schema.models.id, dragon))
    await db.delete(schema.libraries).where(eq(schema.libraries.id, library))
    await pool.end()
    vi.unstubAllEnvs()
  })

  it('asks about a product once, then queues it by itself and never twice', async () => {
    const first = placeOrder({ attributes: [{ key: 'Engraving', value: 'Rex' }] })
    placeOrder({ title: 'Gift card', variantTitle: null, product: 'card', variant: 'card' })
    await check()
    expect(await queue()).toHaveLength(0)
    expect((await review()).map(({ title }) => title)).toEqual(['Dragon', 'Gift card'])

    await print({ modelId: dragon })
    await decideShopifyProduct(db, member, (await review())[0]!.lineId, { decision: 'ignore' })
    expect(await queue()).toMatchObject([
      {
        title: 'Dragon – Red',
        quantity: 2,
        modelId: dragon,
        requestedBy: null,
        notes: `Shopify order ${first.name}\nEngraving: Rex`,
      },
    ])

    placeOrder({ current: 1, unfulfilled: 1 })
    placeOrder({ title: 'Gift card', variantTitle: null, product: 'card', variant: 'card' })
    // An order read twice is still one request, even one deleted from the queue since.
    change(first, () => {})
    await db.delete(schema.printRequests)
    await check()
    await check()
    expect((await queue()).map(({ quantity }) => quantity)).toEqual([1])
    expect(await review()).toEqual([])
  })

  it('asks again for another variant unless told the choice covers them all', async () => {
    placeOrder()
    placeOrder({ variantTitle: 'Blue', variant: 'blue' })
    await check()
    await print()
    expect((await review()).map(({ variantTitle }) => variantTitle)).toEqual(['Blue'])
    await print({ allVariants: true })
    placeOrder({ variantTitle: 'Green', variant: 'green' })
    await check()
    expect(await review()).toEqual([])
    expect(await queue()).toHaveLength(3)
  })

  it('imports only what is paid for and still to be sent', async () => {
    const unpaid = placeOrder({}, { financial: 'PENDING' })
    placeOrder({ unfulfilled: 0 })
    placeOrder({}, { cancelledAt: '2026-12-02T10:00:00Z' })
    placeOrder({ current: 3, unfulfilled: 1 })
    await check()
    expect((await review())[0]).toMatchObject({ quantity: 1, orders: [{ quantity: 1 }] })

    change(unpaid, (order) => (order.financial = 'PAID'))
    await check()
    expect((await review())[0]).toMatchObject({ quantity: 3 })
  })

  it('follows the order until printing starts, then only says what changed', async () => {
    const fewer = placeOrder({ current: 5, unfulfilled: 5 })
    const calledOff = placeOrder()
    const started = placeOrder()
    const finished = placeOrder()
    const edited = placeOrder()
    await check()
    await print()
    const id = async (order: FakeOrder) =>
      (await queue()).find(({ shopify }) => shopify?.orderName === order.name)!.id
    await setRequestStatus(db, await id(started), 'printing')
    await setRequestStatus(db, await id(finished), 'done')
    await updateRequest(db, await id(edited), { quantity: 7 })

    change(fewer, ({ lines }) => (lines[0]!.current = 3))
    for (const order of [calledOff, started])
      change(order, (each) => (each.cancelledAt = '2026-12-02T10:00:00Z'))
    // Posting what was printed is how every order ends, so it is nothing to report.
    change(finished, ({ lines }) => (lines[0]!.unfulfilled = 0))
    change(edited, ({ lines }) => (lines[0]!.current = 1))
    await check()

    const now = new Map((await queue()).map((request) => [request.shopify!.orderName, request]))
    expect(now.get(fewer.name)).toMatchObject({ status: 'requested', quantity: 3 })
    expect(now.get(fewer.name)!.shopify!.change).toBeNull()
    expect(now.get(calledOff.name)).toMatchObject({ status: 'cancelled' })
    expect(now.get(started.name)).toMatchObject({
      status: 'printing',
      shopify: { change: 'cancelled' },
    })
    expect(now.get(finished.name)).toMatchObject({ status: 'done', shopify: { change: null } })
    expect(now.get(edited.name)).toMatchObject({
      quantity: 7,
      shopify: { change: 'quantity', wanted: 1 },
    })
  })

  it('names customers only once an admin asks for it', async () => {
    placeOrder()
    await check()
    expect((await review())[0]!.orders[0]!.customerName).toBeNull()

    await expect(setShopifyNames(db, member, true, { fetchImpl })).rejects.toBeInstanceOf(
      PolicyError,
    )
    await expect(setShopifyNames(db, admin, true, { fetchImpl })).rejects.toThrow('read_customers')

    scope += ',read_customers'
    await setShopifyNames(db, admin, true, { fetchImpl })
    await check()
    expect((await review())[0]!.orders[0]!.customerName).toBe('Ada Lovelace')
    await print()
    expect((await queue())[0]!.requestedBy).toBe('Ada Lovelace')
    // The request has the name now; a second copy would survive erasing the person.
    const kept = await db.select().from(schema.shopifyOrderLines)
    expect(kept.map(({ customerName }) => customerName)).toEqual([null])
  })

  it('brings skipped orders back when a choice is forgotten', async () => {
    placeOrder()
    await check()
    await decideShopifyProduct(db, member, (await review())[0]!.lineId, { decision: 'ignore' })
    expect(await review()).toEqual([])
    await forgetShopifyRule(db, member, (await listShopifyRules(db))[0]!.id)
    expect(await review()).toHaveLength(1)
  })

  it('does not queue an order again after disconnecting and connecting the same shop', async () => {
    placeOrder()
    await check()
    await print()
    await expect(disconnectShopify(db, member)).rejects.toBeInstanceOf(PolicyError)
    await disconnectShopify(db, admin)
    await connect()
    await check()
    expect(await queue()).toHaveLength(1)
    expect(await review()).toEqual([])
  })

  it('signs in again when a token stops working, and says so when the app is refused', async () => {
    await check()
    tokenVersion = 2
    placeOrder()
    await check()
    expect(await review()).toHaveLength(1)

    refuse = true
    tokenVersion = 3
    await check()
    const [row] = await db.select().from(schema.shopifyConnection)
    expect(row).toMatchObject({ status: 'sign-in-required' })
    expect(row!.lastError).toContain('client ID and secret')
    expect(row!.clientSecret).not.toContain('the-secret')
  })
})
