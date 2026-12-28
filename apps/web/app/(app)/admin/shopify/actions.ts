'use server'

import { revalidatePath } from 'next/cache'
import { requireUser } from '@pb/auth'
import { PolicyError, SecretUnavailableError } from '@pb/core'
import { ShopifyError } from '@pb/core/shopify-api'
import {
  ShopifySettingsError,
  connectShopify,
  decideShopifyProduct,
  disconnectShopify,
  forgetShopifyRule,
  requestShopifySync,
  setShopifyNames,
} from '@pb/core/shopify-orders'
import { getDb } from '@pb/db'
import { audit } from '@/lib/audit'

export type Result = { ok: true } | { ok: false; error: string }
type User = Awaited<ReturnType<typeof requireUser>>

/** Who may do what is decided in core, by each function `work` calls. */
async function act(work: (user: User) => Promise<void>, fallback: string): Promise<Result> {
  try {
    await work(await requireUser())
    // The sidebar counts what is waiting, and the queue and People change too.
    revalidatePath('/', 'layout')
    return { ok: true }
  } catch (error) {
    if (error instanceof PolicyError) return { ok: false, error: 'Not permitted.' }
    if (error instanceof ShopifyError || error instanceof ShopifySettingsError) {
      return { ok: false, error: error.message }
    }
    if (error instanceof SecretUnavailableError) {
      return { ok: false, error: 'Set BETTER_AUTH_SECRET on the server before connecting a shop.' }
    }
    console.error('[shopify]', error)
    return { ok: false, error: fallback }
  }
}

export async function connectShop(input: {
  shop: string
  clientId: string
  clientSecret: string
}): Promise<Result> {
  return act(async (user) => {
    const { shopName } = await connectShopify(getDb(), user, input)
    await audit(user, 'integration.shopify_connected', { type: 'integration', label: shopName })
  }, 'Could not connect the shop.')
}

export async function disconnectShop(): Promise<Result> {
  return act(async (user) => {
    await disconnectShopify(getDb(), user)
    await audit(user, 'integration.shopify_disconnected', {
      type: 'integration',
      label: 'Shopify',
    })
  }, 'Could not disconnect the shop.')
}

export async function chooseNames(importNames: boolean): Promise<Result> {
  return act(async (user) => {
    await setShopifyNames(getDb(), user, importNames)
    await audit(
      user,
      'integration.shopify_updated',
      { type: 'integration', label: 'Shopify' },
      { importNames },
    )
  }, 'Could not change whether names are imported.')
}

export async function checkNow(): Promise<Result> {
  return act((user) => requestShopifySync(getDb(), user), 'Could not ask for a check.')
}

export async function decide(
  lineId: string,
  choice: { decision: 'print' | 'ignore'; modelId: string | null; allVariants: boolean },
): Promise<Result> {
  return act(async (user) => {
    const { title, placed } = await decideShopifyProduct(getDb(), user, lineId, choice)
    await audit(
      user,
      'request.shopify_decided',
      { type: 'request', label: title },
      { decision: choice.decision, allVariants: choice.allVariants, orderLines: placed },
    )
  }, 'Could not save that choice.')
}

export async function forget(ruleId: string): Promise<Result> {
  return act(async (user) => {
    const { title } = await forgetShopifyRule(getDb(), user, ruleId)
    await audit(user, 'request.shopify_forgotten', { type: 'request', label: title })
  }, 'Could not forget that choice.')
}
