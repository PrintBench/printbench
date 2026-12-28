import { setTimeout as delay } from 'node:timers/promises'
import { Client as PgClient } from 'pg'
import type { Database } from '@pb/db'
import {
  ShopifyError,
  signInToShopify,
  type ShopifyFetch,
  type ShopifySession,
} from '@pb/core/shopify-api'
import {
  readShopifyWorkerConfig,
  recordShopifyFailure,
  syncShopifyOrders,
  type ShopifyWorkerConfig,
} from '@pb/core/shopify-orders'

/*
 * Checks a connected Shopify shop for orders.
 *
 * It asks rather than being told: Shopify's webhooks need a public address, and
 * many instances are only reachable at home. Most ticks read one row from
 * Postgres and stop there.
 */

const TIMING = {
  tickMs: 5_000,
  /** How often orders are read when nobody presses Check now. */
  everyMs: 5 * 60_000,
  firstRetryMs: 30_000,
  /** Shopify refusing the app is only put right by a person, so it is asked rarely. */
  refusedRetryMs: 30 * 60_000,
}
const LAST_RETRY_MS = 15 * 60_000
/** Sign in again this long before the token runs out. */
const RENEW_EARLY_MS = 10 * 60_000

function describe(error: unknown): string {
  if (error instanceof ShopifyError) return error.message
  if (!(error instanceof Error)) return String(error)
  const root = error.cause instanceof Error ? error.cause : error
  return root.message || root.name
}

async function claimLease(databaseUrl: string, onLost: () => void) {
  // Two workers reading the same orders would only double the calls, but there is no need to.
  const session = new PgClient({ connectionString: databaseUrl, connectionTimeoutMillis: 5_000 })
  session.on('error', onLost)
  try {
    await session.connect()
    const result = await session.query<{ acquired: boolean }>(
      "select pg_try_advisory_lock(hashtext('printbench:shopify-worker')) as acquired",
    )
    if (result.rows[0]?.acquired) return session
  } catch (error) {
    await session.end().catch(() => {})
    throw error
  }
  await session.end()
}

export function startShopifyMonitor(
  db: Database,
  databaseUrl: string,
  fetchImpl: ShopifyFetch = fetch,
  timing = TIMING,
) {
  const controller = new AbortController()
  const { signal } = controller
  const calls = {
    fetchImpl,
    signal,
    wait: (ms: number) => delay(ms, undefined, { signal }),
  }
  let lease: PgClient | undefined
  let leaseLost = false
  let generation: string | undefined
  let session: ShopifySession | null = null
  let retryAt = 0
  let backoff = timing.firstRetryMs
  let problem: string | undefined

  /** Logs a problem when it starts or changes, not on every retry. */
  function report(next: string | undefined) {
    if (next === problem) return
    if (next) console.warn(`[worker] Shopify orders: ${next}`)
    else console.log('[worker] Shopify orders: checks are working again.')
    problem = next
  }

  async function check(config: ShopifyWorkerConfig) {
    if (!config.app) throw new ShopifyError('rejected')
    if (!session || session.expiresAt - Date.now() < RENEW_EARLY_MS) {
      session = await signInToShopify(config.app, calls)
    }
    try {
      await syncShopifyOrders(db, config, session, calls)
    } catch (error) {
      if (!(error instanceof ShopifyError && error.code === 'signed-out')) throw error
      // Rotating the secret or changing permissions ends a token early. Another is free.
      session = await signInToShopify(config.app, calls)
      await syncShopifyOrders(db, config, session, calls)
    }
  }

  async function tick() {
    if (leaseLost) {
      await lease?.end().catch(() => {})
      lease = undefined
      leaseLost = false
    }
    const config = await readShopifyWorkerConfig(db)
    if (!config) {
      await lease?.end()
      lease = undefined
      generation = undefined
      session = null
      return
    }
    if (!lease)
      lease = await claimLease(databaseUrl, () => {
        leaseLost = true
      })
    if (!lease || signal.aborted) return

    if (generation !== config.generation) {
      generation = config.generation
      session = null
      retryAt = 0
      backoff = timing.firstRetryMs
    }
    const now = Date.now()
    const overdue = now - (config.lastSyncAt?.getTime() ?? 0) >= timing.everyMs
    // Someone asking does not wait for a retry: they may just have put it right.
    if (!config.syncRequestedAt && (!overdue || now < retryAt)) return

    try {
      await check(config)
      backoff = timing.firstRetryMs
      retryAt = 0
      report(undefined)
    } catch (error) {
      if (signal.aborted) return
      session = null
      const passing = !(error instanceof ShopifyError) || error.code === 'unavailable'
      retryAt = Date.now() + (passing ? backoff : timing.refusedRetryMs)
      backoff = Math.min(backoff * 2, LAST_RETRY_MS)
      report(describe(error))
      await recordShopifyFailure(
        db,
        config.generation,
        passing || (error instanceof ShopifyError && error.code === 'unsupported')
          ? 'unreachable'
          : 'sign-in-required',
        // Only what Shopify said is worth showing; anything else belongs in the log.
        error instanceof ShopifyError
          ? error.message
          : 'The last check failed. See the worker log.',
      )
    }
  }

  const running = (async () => {
    try {
      while (!signal.aborted) {
        await tick().catch((error: unknown) => {
          if (!signal.aborted) report(`could not check. ${describe(error)}`)
        })
        await delay(timing.tickMs, undefined, { signal, ref: false })
      }
    } catch (error) {
      if (!signal.aborted) throw error
    } finally {
      await lease?.end().catch(() => {})
    }
  })()

  return async () => {
    controller.abort()
    await running
  }
}
