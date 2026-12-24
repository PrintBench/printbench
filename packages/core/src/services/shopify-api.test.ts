// @contract core/shopify-api
import { describe, expect, it } from 'vitest'
import {
  ShopifyError,
  parseShopDomain,
  readShopifyOrders,
  signInToShopify,
  type ShopifyFetch,
  type ShopifyOrder,
  type ShopifySession,
} from './shopify-api'

/*
 * The replies are shaped on Shopify's documentation for 2026-10, not on a real
 * shop: nobody working on this had one.
 */

const app = { shopDomain: 'sample.myshopify.com', clientId: 'id', clientSecret: 'secret' }
const session: ShopifySession = {
  shopDomain: 'sample.myshopify.com',
  accessToken: 'token',
  expiresAt: Date.now() + 86_400_000,
  mayReadNames: true,
}

/** Answers each request with the next reply, and keeps what was asked. */
function shopify(...replies: { status?: number; body: unknown }[]) {
  const seen: { url: string; init: RequestInit; body: string }[] = []
  const fetchImpl: ShopifyFetch = async (input, init = {}) => {
    seen.push({ url: String(input), init, body: String(init.body) })
    const { status = 200, body } = replies.shift() ?? { status: 599, body: null }
    return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
  }
  return { fetchImpl, seen }
}

const code = (work: Promise<unknown>) =>
  work.then(
    () => 'no error',
    (error: unknown) => (error instanceof ShopifyError ? error.code : error),
  )

const line = (id: string, more: object = {}) => ({
  id,
  title: 'Dragon',
  variantTitle: 'Red',
  sku: 'DR-1',
  currentQuantity: 2,
  unfulfilledQuantity: 2,
  customAttributes: [],
  product: { id: 'p1' },
  variant: { id: 'v1' },
  ...more,
})
const order = (more: object = {}) => ({
  id: 'o1',
  name: '#1001',
  createdAt: '2026-12-01T10:00:00Z',
  updatedAt: '2026-12-01T11:00:00Z',
  cancelledAt: null,
  displayFinancialStatus: 'PAID',
  lineItems: { pageInfo: { hasNextPage: false, endCursor: null }, nodes: [line('l1')] },
  ...more,
})
const page = (nodes: object[], endCursor: string | null = null) => ({
  data: { orders: { pageInfo: { hasNextPage: endCursor !== null, endCursor }, nodes } },
})

async function read(fetchImpl: ShopifyFetch, names = false) {
  const orders: ShopifyOrder[] = []
  let redacted = false
  const pages = readShopifyOrders(
    session,
    { since: new Date('2026-12-01T00:00:00Z'), names },
    { fetchImpl, wait: async () => {} },
  )
  for await (const each of pages) {
    orders.push(...each.orders)
    redacted ||= each.namesRedacted
  }
  return { orders, redacted }
}

describe('the shop address', () => {
  it.each([
    ['sample.myshopify.com', 'sample.myshopify.com'],
    [' https://Sample.myshopify.com/admin ', 'sample.myshopify.com'],
    ['sample', 'sample.myshopify.com'],
    ['https://admin.shopify.com/store/sample/orders?x=1', 'sample.myshopify.com'],
  ])('reads %s', (input, domain) => {
    expect(parseShopDomain(input)).toBe(domain)
  })

  // The client secret is sent to whatever this returns.
  it.each([
    'example.com',
    'sample.myshopify.com.example.com',
    'https://example.com/sample.myshopify.com',
    'sample.myshopify.com@example.com',
    'localhost:3000',
    '',
  ])('refuses %j', (input) => {
    expect(() => parseShopDomain(input)).toThrow(ShopifyError)
  })
})

describe('signing in', () => {
  const token = (scope: string) => ({ body: { access_token: 't', scope, expires_in: 86399 } })

  it('exchanges the app’s id and secret for a token without following redirects', async () => {
    const { fetchImpl, seen } = shopify(token('read_orders,read_products'))
    const result = await signInToShopify(app, { fetchImpl })
    expect(result).toMatchObject({ accessToken: 't', mayReadNames: false })
    expect(seen[0]!.url).toBe('https://sample.myshopify.com/admin/oauth/access_token')
    expect(seen[0]!.init.redirect).toBe('manual')
    expect(Object.fromEntries(new URLSearchParams(seen[0]!.body))).toEqual({
      grant_type: 'client_credentials',
      client_id: 'id',
      client_secret: 'secret',
    })
  })

  it('takes a write permission as including the read one', async () => {
    const { fetchImpl } = shopify(token('write_orders,read_products,read_customers'))
    expect((await signInToShopify(app, { fetchImpl })).mayReadNames).toBe(true)
  })

  it.each([
    ['scope', token('read_orders')],
    ['not-installed', { status: 400, body: { error: 'shop_not_permitted' } }],
    ['rejected', { status: 401, body: { error: 'invalid_client' } }],
    ['no-shop', { status: 404, body: '<html>' }],
    ['no-shop', { status: 302, body: '' }],
    ['unavailable', { status: 503, body: '' }],
  ])('reports %s', async (expected, reply) => {
    expect(await code(signInToShopify(app, { fetchImpl: shopify(reply).fetchImpl }))).toBe(expected)
  })
})

describe('reading orders', () => {
  it('follows both kinds of page', async () => {
    const { fetchImpl, seen } = shopify(
      {
        body: page(
          [
            order({
              lineItems: {
                pageInfo: { hasNextPage: true, endCursor: 'more-lines' },
                nodes: [line('l1')],
              },
            }),
          ],
          'more-orders',
        ),
      },
      {
        body: {
          data: {
            order: {
              lineItems: {
                pageInfo: { hasNextPage: false, endCursor: null },
                nodes: [line('l2')],
              },
            },
          },
        },
      },
      { body: page([order({ id: 'o2' })]) },
    )
    const { orders } = await read(fetchImpl)
    expect(orders.map(({ id, lines }) => [id, lines.map((each) => each.id)])).toEqual([
      ['o1', ['l1', 'l2']],
      ['o2', ['l1']],
    ])
    expect(JSON.parse(seen[2]!.body).variables.after).toBe('more-orders')
  })

  it('keeps what the customer chose and drops what Shopify hides or has no value for', async () => {
    const { fetchImpl } = shopify({
      body: page([
        order({
          lineItems: {
            pageInfo: { hasNextPage: false, endCursor: null },
            nodes: [
              line('l1', {
                variantTitle: 'Default Title',
                product: null,
                variant: null,
                customAttributes: [
                  { key: 'Engraving', value: ' Rex ' },
                  { key: '_bundle', value: 'x' },
                  { key: 'Gift note', value: null },
                ],
              }),
            ],
          },
        }),
      ]),
    })
    const { orders } = await read(fetchImpl)
    expect(orders[0]!.lines[0]).toMatchObject({
      variantTitle: null,
      productId: null,
      details: 'Engraving: Rex',
    })
  })

  it('asks for a customer only when names are wanted, and never for contact details', async () => {
    const without = shopify({ body: page([order()]) })
    await read(without.fetchImpl)
    expect(without.seen[0]!.body).not.toContain('customer {')

    const named = shopify({
      body: page([order({ customer: { firstName: 'Ada', lastName: null } })]),
    })
    const { orders } = await read(named.fetchImpl, true)
    expect(orders[0]!.customerName).toBe('Ada')
    // displayName is the customer's email address when they left no name.
    expect(named.seen[0]!.body).not.toMatch(/displayName|email|phone|address/i)
  })

  it('imports the order without a name when Shopify withholds it', async () => {
    const { fetchImpl } = shopify({
      body: {
        ...page([order({ customer: null })]),
        errors: [
          {
            message: 'This app is not approved to use the firstName field.',
            path: ['orders', 'nodes', 0, 'customer', 'firstName'],
          },
        ],
      },
    })
    const { orders, redacted } = await read(fetchImpl, true)
    expect(orders).toHaveLength(1)
    expect(orders[0]!.customerName).toBeNull()
    expect(redacted).toBe(true)
  })

  it('waits when throttled, then carries on', async () => {
    const throttled = {
      body: { errors: [{ message: 'Throttled', extensions: { code: 'THROTTLED' } }] },
    }
    const { fetchImpl } = shopify(throttled, throttled, { body: page([order()]) })
    expect((await read(fetchImpl)).orders).toHaveLength(1)
  })

  it.each([
    ['signed-out', { status: 401, body: {} }],
    [
      'scope',
      {
        body: {
          data: null,
          errors: [{ message: 'Access denied', extensions: { code: 'ACCESS_DENIED' } }],
        },
      },
    ],
    [
      'protected-data',
      {
        body: {
          data: null,
          errors: [
            {
              message:
                'This app is not approved to access the Order object. See https://shopify.dev/docs/apps/launch/protected-customer-data for more details.',
              path: ['orders'],
              extensions: { code: 'ACCESS_DENIED' },
            },
          ],
        },
      },
    ],
    ['unsupported', { body: { data: { orders: 'surprise' } } }],
  ])('reports %s', async (expected, reply) => {
    expect(await code(read(shopify(reply).fetchImpl))).toBe(expected)
  })
})
