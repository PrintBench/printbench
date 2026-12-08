// @contract core/security
import { afterEach, describe, expect, it, vi } from 'vitest'
import { SecretUnavailableError, decryptSecret, encryptSecret, maskSecret } from './secret-box'
import { signToken, verifyToken } from './signed-token'
import { addressRefusal, checkWebhookUrl } from '../webhooks/address-guard'
import {
  generateWebhookSecret,
  signWebhook,
  signatureHeader,
  verifyWebhook,
} from '../webhooks/signing'

const SECRET = 'a-test-secret-that-is-long-enough'

afterEach(() => {
  vi.useRealTimers()
})

describe('signed tokens', () => {
  it('accepts a token it just minted', () => {
    const { token, expires } = signToken(SECRET, 'file', 'file-1', 60_000)
    expect(verifyToken(SECRET, 'file', 'file-1', token, expires)).toBe(true)
  })

  it('rejects a token for a different subject', () => {
    // Otherwise a link to one file would be a link to every file.
    const { token, expires } = signToken(SECRET, 'file', 'file-1', 60_000)
    expect(verifyToken(SECRET, 'file', 'file-2', token, expires)).toBe(false)
  })

  /*
   * The purpose is signed, so a token minted to read one file cannot be
   * replayed against the upload endpoint — which would otherwise turn a
   * read grant into a write grant.
   */
  it('rejects a token minted for a different purpose', () => {
    const { token, expires } = signToken(SECRET, 'file', 'thing-1', 60_000)
    expect(verifyToken(SECRET, 'upload', 'thing-1', token, expires)).toBe(false)
  })

  it('rejects a token signed with another secret', () => {
    const { token, expires } = signToken('other-secret', 'file', 'file-1', 60_000)
    expect(verifyToken(SECRET, 'file', 'file-1', token, expires)).toBe(false)
  })

  it('rejects a tampered expiry', () => {
    // Moving the deadline is the obvious attack, and it breaks the signature.
    const { token, expires } = signToken(SECRET, 'file', 'file-1', 60_000)
    expect(verifyToken(SECRET, 'file', 'file-1', token, expires + 3_600_000)).toBe(false)
  })

  it('rejects an expired token', () => {
    vi.useFakeTimers()
    const { token, expires } = signToken(SECRET, 'file', 'file-1', 60_000)
    vi.advanceTimersByTime(61_000)
    expect(verifyToken(SECRET, 'file', 'file-1', token, expires)).toBe(false)
  })

  it('rejects a missing or malformed token without throwing', () => {
    // A short token would make timingSafeEqual throw, turning a 403 into a 500.
    const { expires } = signToken(SECRET, 'file', 'file-1', 60_000)
    for (const bad of [null, undefined, '', 'abc', 'x'.repeat(63)]) {
      expect(verifyToken(SECRET, 'file', 'file-1', bad, expires)).toBe(false)
    }
    expect(verifyToken(SECRET, 'file', 'file-1', 'abc', Number.NaN)).toBe(false)
  })
})

describe('credential encryption', () => {
  it('round-trips a value', () => {
    const encrypted = encryptSecret('octoprint-api-key-123', SECRET)
    expect(decryptSecret(encrypted, SECRET)).toBe('octoprint-api-key-123')
  })

  it('does not store the plaintext', () => {
    expect(encryptSecret('super-secret-key', SECRET)).not.toContain('super-secret-key')
  })

  it('produces different ciphertext each time', () => {
    // A fresh IV per encryption: identical keys on two printers must not be
    // visibly identical in the database.
    const a = encryptSecret('same-key', SECRET)
    const b = encryptSecret('same-key', SECRET)
    expect(a).not.toBe(b)
    expect(decryptSecret(a, SECRET)).toBe(decryptSecret(b, SECRET))
  })

  it('handles unicode and empty values', () => {
    expect(decryptSecret(encryptSecret('pässwörd-🔑', SECRET), SECRET)).toBe('pässwörd-🔑')
    expect(decryptSecret(encryptSecret('', SECRET), SECRET)).toBe('')
  })

  /*
   * A rotated secret must surface as "re-enter the API key" on one printer, not
   * as a crash that takes out the admin page.
   */
  it('returns null for a value encrypted under another secret', () => {
    expect(decryptSecret(encryptSecret('key', 'old-secret'), 'new-secret')).toBeNull()
  })

  it('returns null for tampered ciphertext rather than trusting it', () => {
    const encrypted = encryptSecret('key', SECRET)
    const parts = encrypted.split('.')
    parts[3] = Buffer.from('forged-value').toString('base64url')
    expect(decryptSecret(parts.join('.'), SECRET)).toBeNull()
  })

  it('returns null for anything malformed', () => {
    for (const bad of [null, undefined, '', 'not-encrypted', 'v1.a.b', 'v2.a.b.c']) {
      expect(decryptSecret(bad, SECRET)).toBeNull()
    }
  })

  it('refuses to encrypt with no secret configured', () => {
    const previous = process.env.BETTER_AUTH_SECRET
    delete process.env.BETTER_AUTH_SECRET
    try {
      expect(() => encryptSecret('key')).toThrow(SecretUnavailableError)
    } finally {
      if (previous !== undefined) process.env.BETTER_AUTH_SECRET = previous
    }
  })
})

describe('maskSecret', () => {
  it('shows enough to recognise a key without revealing it', () => {
    const masked = maskSecret('ABCD1234567890WXYZ')!
    expect(masked.startsWith('ABCD')).toBe(true)
    expect(masked.endsWith('WXYZ')).toBe(true)
    expect(masked).not.toContain('1234567890')
  })

  it('reveals nothing about a short key', () => {
    expect(maskSecret('short')).toBe('••••')
  })

  it('passes null through', () => {
    expect(maskSecret(null)).toBeNull()
  })
})

describe('webhook signatures', () => {
  // The worked example published with the Standard Webhooks specification, so
  // a receiver using any of its libraries accepts what PrintBench sends.
  const secret = 'whsec_MfKQ9r8GKYqrTwjUPD8ILPZIo2LaLaSw' // gitleaks:allow (public test vector)
  const id = 'msg_p5jXN8AQM9LWM0D4loKWxJek'
  const timestamp = 1614265330
  const body = '{"test": 2432232314}'

  it('matches the Standard Webhooks reference signature', () => {
    expect(signWebhook(secret, id, timestamp, body)).toBe(
      'v1,g0hM9SsE+OTPJTGt/tmIKtSyZlE3uFJELVlNIOLJ1OE=',
    )
  })

  it('signs with both secrets during a rotation, and either verifies', () => {
    const next = generateWebhookSecret()
    const header = signatureHeader([next, secret], id, timestamp, body)
    expect(verifyWebhook(secret, id, timestamp, body, header)).toBe(true)
    expect(verifyWebhook(next, id, timestamp, body, header)).toBe(true)
    expect(verifyWebhook(generateWebhookSecret(), id, timestamp, body, header)).toBe(false)
    expect(verifyWebhook(secret, id, timestamp, body + ' ', header)).toBe(false)
  })
})

describe('webhook address guard', () => {
  it.each([
    ['169.254.169.254', true, 'reserved or metadata'], // AWS, GCP, Azure metadata
    ['fd00:ec2::254', true, 'reserved or metadata'],
    ['::ffff:169.254.169.254', true, 'reserved or metadata'], // the same, IPv4-mapped
    ['100.100.100.200', true, 'reserved or metadata'],
    ['0.0.0.0', true, 'reserved or metadata'],
    ['fe80::1', true, 'reserved or metadata'],
    ['64:ff9b::a9fe:a9fe', true, 'reserved or metadata'], // NAT64 into the metadata service
    ['192.168.1.20', false, 'private network'],
    ['127.0.0.1', false, 'private network'],
    ['::1', false, 'private network'],
    ['fd12:3456::1', false, 'private network'],
  ])('refuses %s (private allowed: %s)', (address, allowPrivate, reason) => {
    expect(addressRefusal(address, allowPrivate)).toContain(reason)
  })

  it.each([
    ['192.168.1.20', true],
    ['127.0.0.1', true],
    ['93.184.216.34', false],
    ['2606:2800:220:1::1', false],
  ])('lets %s through (private allowed: %s)', (address, allowPrivate) => {
    expect(addressRefusal(address, allowPrivate)).toBeNull()
  })

  it.each([
    ['ftp://example.com/hook', 'https://'],
    ['https://user:pass@example.com/hook', 'credentials'],
    ['http://169.254.169.254/latest/meta-data', 'metadata'],
    ['http://[::ffff:a9fe:a9fe]/', 'metadata'],
    ['not a url', 'not a valid URL'],
  ])('refuses to save %s', (url, message) => {
    expect(() => checkWebhookUrl(url, true)).toThrow(message)
  })
})
