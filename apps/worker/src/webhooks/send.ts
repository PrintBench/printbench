/**
 * The HTTP request for one webhook delivery.
 *
 * Built on node:http rather than fetch for one reason: `lookup`. DNS is
 * resolved here, every address is checked against the address guard, and the
 * socket connects to the address that passed. With fetch the name would be
 * resolved again inside the request, and could answer differently.
 *
 * Redirects are not followed (a 3xx is a failed delivery), the whole request
 * has ten seconds, and only the first 4 KiB of the answer is kept, for the
 * delivery log.
 */

import { lookup as dnsLookup, type LookupAddress } from 'node:dns'
import { request as httpRequest, type RequestOptions } from 'node:http'
import { request as httpsRequest } from 'node:https'
import type { LookupFunction } from 'node:net'
import { addressRefusal, type DeliveryResult } from '@pb/core'

export const DELIVERY_TIMEOUT_MS = 10_000
const RESPONSE_LIMIT = 4096

export interface OutgoingWebhook {
  url: string
  body: string
  headers: Record<string, string>
}

/** A DNS lookup that refuses names resolving to any address the guard forbids. */
export function guardedLookup(allowPrivate: boolean): LookupFunction {
  return (hostname, options, callback) => {
    dnsLookup(hostname, { all: true }, (error, addresses: LookupAddress[]) => {
      if (error) return callback(error, '', 0)
      // Every answer must pass: a name with one good and one bad record is a rebinding trick.
      for (const entry of addresses) {
        const refusal = addressRefusal(entry.address, allowPrivate)
        if (refusal) {
          return callback(
            Object.assign(new Error(`Refused to connect: ${refusal}`), { code: 'EWEBHOOKBLOCKED' }),
            '',
            0,
          )
        }
      }
      if (addresses.length === 0) {
        return callback(Object.assign(new Error('No address found'), { code: 'ENOTFOUND' }), '', 0)
      }
      if ((options as { all?: boolean }).all) {
        return (callback as unknown as (e: null, a: LookupAddress[]) => void)(null, addresses)
      }
      callback(null, addresses[0]!.address, addresses[0]!.family)
    })
  }
}

export function sendWebhook(
  outgoing: OutgoingWebhook,
  { allowPrivate, timeoutMs = DELIVERY_TIMEOUT_MS }: { allowPrivate: boolean; timeoutMs?: number },
): Promise<DeliveryResult> {
  return new Promise((resolve) => {
    let settled = false
    const finish = (result: DeliveryResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve(result)
    }

    let url: URL
    try {
      url = new URL(outgoing.url)
    } catch {
      return finish({ status: null, error: 'The webhook URL is not valid.', response: null })
    }
    const options: RequestOptions = {
      method: 'POST',
      headers: {
        ...outgoing.headers,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(outgoing.body),
      },
      lookup: guardedLookup(allowPrivate),
      // A fresh connection each time: a pooled socket would skip the lookup above.
      agent: false,
    }
    const request = (url.protocol === 'https:' ? httpsRequest : httpRequest)(
      url,
      options,
      (response) => {
        const status = response.statusCode ?? null
        const chunks: Buffer[] = []
        let size = 0
        const done = () =>
          finish({
            status,
            error:
              status !== null && status >= 300 && status < 400
                ? 'The receiver answered with a redirect, which is not followed.'
                : null,
            response: Buffer.concat(chunks).toString('utf8').slice(0, RESPONSE_LIMIT) || null,
          })
        response.on('data', (chunk: Buffer) => {
          chunks.push(chunk)
          size += chunk.length
          // Enough for the log: stop reading rather than download a large body.
          if (size >= RESPONSE_LIMIT) response.destroy()
        })
        // 'close' also fires after destroy(), so either way the attempt is recorded.
        response.on('end', done)
        response.on('close', done)
      },
    )
    const timer = setTimeout(() => {
      request.destroy(new Error(`No answer within ${timeoutMs / 1000} seconds.`))
    }, timeoutMs)
    request.on('error', (error) => finish({ status: null, error: error.message, response: null }))
    request.end(outgoing.body)
  })
}
