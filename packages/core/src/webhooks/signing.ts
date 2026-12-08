/**
 * Signing in the Standard Webhooks format (https://www.standardwebhooks.com),
 * so receivers can verify with an off-the-shelf library in any language.
 *
 * The secret is `whsec_` and base64 key bytes. The signature is
 * `v1,` and the base64 HMAC-SHA256 of `<id>.<timestamp>.<body>`, keyed with
 * those bytes. While a secret is being rotated both are sent, space
 * separated, and a receiver accepts the message if either matches.
 */

import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto'

const PREFIX = 'whsec_'

export function generateWebhookSecret(): string {
  return PREFIX + randomBytes(32).toString('base64')
}

function keyOf(secret: string): Buffer {
  return Buffer.from(secret.startsWith(PREFIX) ? secret.slice(PREFIX.length) : secret, 'base64')
}

export function signWebhook(
  secret: string,
  messageId: string,
  timestampSeconds: number,
  body: string,
): string {
  const mac = createHmac('sha256', keyOf(secret))
    .update(`${messageId}.${timestampSeconds}.${body}`)
    .digest('base64')
  return `v1,${mac}`
}

/** The `webhook-signature` header: one signature per secret still in use. */
export function signatureHeader(
  secrets: readonly string[],
  messageId: string,
  timestampSeconds: number,
  body: string,
): string {
  return secrets.map((secret) => signWebhook(secret, messageId, timestampSeconds, body)).join(' ')
}

/**
 * Checks a signature header the way a receiver would. PrintBench never
 * receives webhooks; this is for tests and for anyone reading how to verify.
 */
export function verifyWebhook(
  secret: string,
  messageId: string,
  timestampSeconds: number,
  body: string,
  header: string,
): boolean {
  const expected = Buffer.from(signWebhook(secret, messageId, timestampSeconds, body))
  return header.split(' ').some((candidate) => {
    const given = Buffer.from(candidate)
    return given.length === expected.length && timingSafeEqual(given, expected)
  })
}
