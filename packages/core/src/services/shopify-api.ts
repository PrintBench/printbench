import { z } from 'zod'

/*
 * A client for the parts of Shopify's Admin GraphQL API that importing orders
 * needs. Every Shopify call lives in this file.
 *
 * It only reads. Each shop owner makes their own app in Shopify's Dev Dashboard
 * and PrintBench signs in with that app's id and secret (the client credentials
 * grant), because a self-hosted instance has no fixed address for Shopify to
 * send anyone back to.
 *
 * Emails, phone numbers, addresses and prices are never asked for. A customer's
 * name is first and last name rather than `displayName`, which becomes their
 * email address or phone number when they gave no name.
 */

/** Supported by Shopify until October 2027; it then answers as the oldest version it still has. */
export const SHOPIFY_API_VERSION = '2026-10'
/** Shopify offers an app no older orders than this without a further permission. */
export const SHOPIFY_ORDER_WINDOW_DAYS = 60
export const SHOPIFY_SCOPES = ['read_orders', 'read_products'] as const
export const SHOPIFY_NAMES_SCOPE = 'read_customers'

const REQUEST_TIMEOUT_MS = 30_000
const MAX_BODY_BYTES = 8 * 1024 * 1024
/*
 * Small pages: Shopify refuses a query whose worst case costs over 1,000
 * points, and every order multiplies the cost of its lines.
 */
const ORDERS_PER_PAGE = 10
const LINES_PER_ORDER = 20
const LINES_PER_PAGE = 50
const THROTTLE_RETRIES = 5
const THROTTLE_WAIT_MS = 5_000

export type ShopifyErrorCode =
  /** Not a shop address, or no shop answers there. */
  | 'no-shop'
  /** Shopify refused the client id or secret. */
  | 'rejected'
  /** The app belongs to a different Shopify organisation, or is not installed. */
  | 'not-installed'
  /** The app lacks a permission PrintBench cannot work without. */
  | 'scope'
  /** The app has its permissions, but was not granted protected customer data. */
  | 'protected-data'
  /** The access token stopped working. */
  | 'signed-out'
  /** Shopify could not be reached, is busy, or had a fault. */
  | 'unavailable'
  /** Shopify answered in a way this client does not understand. */
  | 'unsupported'

const MESSAGES: Record<ShopifyErrorCode, string> = {
  'no-shop': 'No Shopify shop answers at that address. It looks like your-shop.myshopify.com.',
  rejected: 'Shopify did not accept the client ID and secret. Copy both again from the app.',
  'not-installed':
    'Shopify will not let this app read this shop. Install the app on the shop, and check that both belong to the same Shopify organisation.',
  scope: `The Shopify app needs the ${SHOPIFY_SCOPES.join(' and ')} permissions. Add them in a new version of the app, then approve it in the shop.`,
  'protected-data':
    'Shopify counts orders as protected customer data, and this app has not been given access. In the Shopify Dev Dashboard, open the app and request it under Settings → Access requests → Protected customer data access.',
  'signed-out': 'Shopify no longer accepts this sign-in.',
  unavailable: 'Shopify could not be reached, or is busy.',
  unsupported: 'Shopify answered in a way PrintBench does not understand.',
}

export class ShopifyError extends Error {
  constructor(
    readonly code: ShopifyErrorCode,
    detail?: string,
  ) {
    super(detail ? `${MESSAGES[code]} (${detail.slice(0, 300)})` : MESSAGES[code])
    this.name = 'ShopifyError'
  }
}

export type ShopifyFetch = typeof fetch

export interface ShopifyApp {
  shopDomain: string
  clientId: string
  clientSecret: string
}

export interface ShopifySession {
  shopDomain: string
  accessToken: string
  /** Epoch milliseconds. */
  expiresAt: number
  /** Whether the app may read customers at all. Names can still be withheld by plan. */
  mayReadNames: boolean
}

export interface ShopifyOrderLine {
  id: string
  productId: string | null
  variantId: string | null
  title: string
  variantTitle: string | null
  sku: string | null
  details: string | null
  /** Ordered, less any removed or refunded. */
  current: number
  unfulfilled: number
}

export interface ShopifyOrder {
  id: string
  name: string
  createdAt: Date
  updatedAt: Date
  cancelled: boolean
  financialStatus: string | null
  customerName: string | null
  lines: ShopifyOrderLine[]
}

export interface ShopifyOrderPage {
  orders: ShopifyOrder[]
  /** Shopify withheld customer names although the app may read customers. */
  namesRedacted: boolean
}

/**
 * The shop's myshopify.com host from whatever was pasted: the host itself, its
 * URL, a bare handle, or an admin.shopify.com page.
 *
 * Nothing else is accepted, because the server is about to send a secret there.
 */
export function parseShopDomain(input: string): string {
  const text = input.trim().toLowerCase()
  const admin = /^(?:https:\/\/)?admin\.shopify\.com\/store\/([a-z0-9][a-z0-9-]*)(?:[/?#]|$)/.exec(
    text,
  )
  const host = /^(?:https?:\/\/)?([a-z0-9][a-z0-9-]*)(?:\.myshopify\.com)?\/?(?:admin\/?)?$/.exec(
    text,
  )
  const handle = admin?.[1] ?? host?.[1]
  if (!handle) throw new ShopifyError('no-shop')
  return `${handle}.myshopify.com`
}

async function call(
  url: string,
  init: RequestInit,
  { fetchImpl, signal }: { fetchImpl: ShopifyFetch; signal?: AbortSignal },
): Promise<{ status: number; body: unknown }> {
  const timeout = AbortSignal.timeout(REQUEST_TIMEOUT_MS)
  let response: Response
  let text: string
  try {
    response = await fetchImpl(url, {
      ...init,
      // Followed, a redirect could carry the secret or token to another host.
      redirect: 'manual',
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
    })
    text = await readLimited(response)
  } catch (error) {
    if (signal?.aborted || error instanceof ShopifyError) throw error
    throw new ShopifyError('unavailable')
  }
  if (response.status === 429 || response.status >= 500) throw new ShopifyError('unavailable')
  try {
    return { status: response.status, body: JSON.parse(text) }
  } catch {
    return { status: response.status, body: null }
  }
}

async function readLimited(response: Response): Promise<string> {
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = response.body?.getReader()
  while (reader) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > MAX_BODY_BYTES) {
      await reader.cancel()
      throw new ShopifyError('unsupported', 'The reply was too large.')
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks).toString('utf8')
}

const tokenSchema = z.object({
  access_token: z.string().min(1),
  scope: z.string(),
  expires_in: z.number().positive(),
})
const tokenErrorSchema = z.object({ error: z.string() })

/** Signs in as the shop's app. The token lasts a day; asking again is how it is renewed. */
export async function signInToShopify(
  app: ShopifyApp,
  { fetchImpl = fetch, signal }: { fetchImpl?: ShopifyFetch; signal?: AbortSignal } = {},
): Promise<ShopifySession> {
  const { status, body } = await call(
    `https://${parseShopDomain(app.shopDomain)}/admin/oauth/access_token`,
    {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        grant_type: 'client_credentials',
        client_id: app.clientId,
        client_secret: app.clientSecret,
      }).toString(),
    },
    { fetchImpl, signal },
  )
  const token = status === 200 ? tokenSchema.safeParse(body) : null
  if (!token?.success) {
    const reason = tokenErrorSchema.safeParse(body).data?.error
    if (reason === 'shop_not_permitted' || reason === 'app_not_installed') {
      throw new ShopifyError('not-installed')
    }
    if (status === 404 || (status >= 300 && status < 400)) throw new ShopifyError('no-shop')
    if (status >= 400) throw new ShopifyError('rejected', reason)
    throw new ShopifyError('unsupported')
  }
  const scopes = token.data.scope.split(/[\s,]+/)
  // Shopify leaves a read permission out of the list when the write one includes it.
  const may = (scope: string) =>
    scopes.includes(scope) || scopes.includes(scope.replace('read_', 'write_'))
  if (!SHOPIFY_SCOPES.every(may)) throw new ShopifyError('scope')
  return {
    shopDomain: parseShopDomain(app.shopDomain),
    accessToken: token.data.access_token,
    expiresAt: Date.now() + token.data.expires_in * 1000,
    mayReadNames: may(SHOPIFY_NAMES_SCOPE),
  }
}

const graphqlSchema = z.object({
  // Left out altogether when the query never ran, as when it is throttled.
  data: z.unknown().optional(),
  errors: z
    .array(
      z.object({
        message: z.string(),
        path: z.array(z.union([z.string(), z.number()])).optional(),
        extensions: z.object({ code: z.string().optional() }).optional(),
      }),
    )
    .optional(),
})

export interface ShopifyCallOptions {
  fetchImpl?: ShopifyFetch
  signal?: AbortSignal
  wait?: (ms: number) => Promise<unknown>
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

async function query<T>(
  session: ShopifySession,
  text: string,
  variables: Record<string, unknown>,
  schema: z.ZodType<T>,
  { fetchImpl = fetch, signal, wait = pause }: ShopifyCallOptions,
): Promise<{ data: T; redacted: boolean }> {
  for (let attempt = 0; ; attempt++) {
    const { status, body } = await call(
      `https://${session.shopDomain}/admin/api/${SHOPIFY_API_VERSION}/graphql.json`,
      {
        method: 'POST',
        headers: {
          accept: 'application/json',
          'content-type': 'application/json',
          'x-shopify-access-token': session.accessToken,
        },
        body: JSON.stringify({ query: text, variables }),
      },
      { fetchImpl, signal },
    )
    if (status === 401) throw new ShopifyError('signed-out')
    if (status === 402 || status === 423) {
      throw new ShopifyError('unavailable', 'The shop is frozen or locked.')
    }
    if (status === 403) throw new ShopifyError('scope')
    const reply = graphqlSchema.safeParse(body)
    if (status !== 200 || !reply.success) throw new ShopifyError('unsupported', `HTTP ${status}`)

    const errors = reply.data.errors ?? []
    if (errors.some((error) => error.extensions?.code === 'THROTTLED')) {
      if (attempt >= THROTTLE_RETRIES) throw new ShopifyError('unavailable')
      await wait(THROTTLE_WAIT_MS)
      signal?.throwIfAborted()
      continue
    }
    /*
     * A customer Shopify will not name comes back as null beside an error, with
     * the rest of the order intact. That costs the name, not the order.
     */
    const serious = errors.find((error) => !error.path?.includes('customer'))
    if (serious) {
      // Orders need this on top of read_orders, whether or not names are wanted.
      if (serious.message.includes('protected-customer-data')) {
        throw new ShopifyError('protected-data')
      }
      throw new ShopifyError(
        serious.extensions?.code === 'ACCESS_DENIED' ? 'scope' : 'unsupported',
        serious.message,
      )
    }
    const data = schema.safeParse(reply.data.data)
    if (!data.success) throw new ShopifyError('unsupported')
    return { data: data.data, redacted: errors.length > 0 }
  }
}

const shopSchema = z.object({ shop: z.object({ name: z.string(), myshopifyDomain: z.string() }) })

export async function readShopifyShop(
  session: ShopifySession,
  options: ShopifyCallOptions = {},
): Promise<{ name: string; domain: string }> {
  const { data } = await query(session, SHOP_QUERY, {}, shopSchema, options)
  return { name: data.shop.name, domain: parseShopDomain(data.shop.myshopifyDomain) }
}

export const SHOP_QUERY = `query PrintBenchShop { shop { name myshopifyDomain } }`

const LINE_FIELDS = `
  pageInfo { hasNextPage endCursor }
  nodes {
    id
    title
    variantTitle
    sku
    currentQuantity
    unfulfilledQuantity
    customAttributes { key value }
    product { id }
    variant { id }
  }`

/** The customer is left out of the query altogether unless names were asked for. */
export const ordersQuery = (names: boolean) => `
query PrintBenchOrders($after: String, $query: String!) {
  orders(first: ${ORDERS_PER_PAGE}, after: $after, sortKey: UPDATED_AT, query: $query) {
    pageInfo { hasNextPage endCursor }
    nodes {
      id
      name
      createdAt
      updatedAt
      cancelledAt
      displayFinancialStatus
      ${names ? 'customer { firstName lastName }' : ''}
      lineItems(first: ${LINES_PER_ORDER}) { ${LINE_FIELDS} }
    }
  }
}`

export const ORDER_LINES_QUERY = `
query PrintBenchOrderLines($id: ID!, $after: String) {
  order(id: $id) {
    lineItems(first: ${LINES_PER_PAGE}, after: $after) { ${LINE_FIELDS} }
  }
}`

const gid = z.object({ id: z.string() }).nullable()
const pageInfo = z.object({ hasNextPage: z.boolean(), endCursor: z.string().nullable() })
const linesSchema = z.object({
  pageInfo,
  nodes: z.array(
    z.object({
      id: z.string(),
      title: z.string(),
      variantTitle: z.string().nullable(),
      sku: z.string().nullable(),
      currentQuantity: z.number().int(),
      unfulfilledQuantity: z.number().int(),
      customAttributes: z.array(z.object({ key: z.string(), value: z.string().nullable() })),
      product: gid,
      variant: gid,
    }),
  ),
})
const ordersSchema = z.object({
  orders: z.object({
    pageInfo,
    nodes: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        createdAt: z.iso.datetime({ offset: true }),
        updatedAt: z.iso.datetime({ offset: true }),
        cancelledAt: z.string().nullable(),
        displayFinancialStatus: z.string().nullable(),
        customer: z
          .object({ firstName: z.string().nullable(), lastName: z.string().nullable() })
          .nullish(),
        lineItems: linesSchema,
      }),
    ),
  }),
})
const orderLinesSchema = z.object({ order: z.object({ lineItems: linesSchema }).nullable() })

function toLine(line: z.infer<typeof linesSchema>['nodes'][number]): ShopifyOrderLine {
  const details = line.customAttributes
    // An underscore is Shopify's convention for something the customer is not shown.
    .filter(({ key, value }) => value?.trim() && !key.startsWith('_'))
    .map(({ key, value }) => `${key}: ${value!.trim()}`)
    .join('\n')
  return {
    id: line.id,
    productId: line.product?.id ?? null,
    variantId: line.variant?.id ?? null,
    title: line.title,
    // What Shopify calls the only variant of a product that has none.
    variantTitle: line.variantTitle === 'Default Title' ? null : line.variantTitle?.trim() || null,
    sku: line.sku?.trim() || null,
    details: details || null,
    current: line.currentQuantity,
    unfulfilled: line.unfulfilledQuantity,
  }
}

/** Orders changed since a moment, oldest change first, so a caller can stop and carry on. */
export async function* readShopifyOrders(
  session: ShopifySession,
  { since, names }: { since: Date; names: boolean },
  options: ShopifyCallOptions = {},
): AsyncGenerator<ShopifyOrderPage> {
  let after: string | null = null
  do {
    const page: { data: z.infer<typeof ordersSchema>; redacted: boolean } = await query(
      session,
      ordersQuery(names),
      { after, query: `updated_at:>='${since.toISOString()}'` },
      ordersSchema,
      options,
    )
    const orders: ShopifyOrder[] = []
    for (const order of page.data.orders.nodes) {
      const lines = order.lineItems.nodes.map(toLine)
      let more = order.lineItems.pageInfo
      while (more.hasNextPage) {
        const { data } = await query(
          session,
          ORDER_LINES_QUERY,
          { id: order.id, after: more.endCursor },
          orderLinesSchema,
          options,
        )
        if (!data.order) break
        lines.push(...data.order.lineItems.nodes.map(toLine))
        more = data.order.lineItems.pageInfo
      }
      const name = [order.customer?.firstName, order.customer?.lastName]
        .map((part) => part?.trim())
        .filter(Boolean)
        .join(' ')
      orders.push({
        id: order.id,
        name: order.name,
        createdAt: new Date(order.createdAt),
        updatedAt: new Date(order.updatedAt),
        cancelled: order.cancelledAt !== null,
        financialStatus: order.displayFinancialStatus,
        customerName: name || null,
        lines,
      })
    }
    yield { orders, namesRedacted: page.redacted }
    after = page.data.orders.pageInfo.hasNextPage ? page.data.orders.pageInfo.endCursor : null
  } while (after)
}
