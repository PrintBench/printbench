/**
 * Where a webhook may connect.
 *
 * A webhook URL makes the server open a connection to an address an admin
 * typed, which is how a cloud instance's credentials leak through its
 * metadata service. Some addresses are never allowed. Private networks are
 * allowed by default because PrintBench is self-hosted and that is where
 * receivers such as Home Assistant live; an admin can turn that off.
 *
 * Checked on the addresses DNS returns at send time, and the connection is
 * made to the address that passed, so a name cannot resolve to something
 * harmless here and to the metadata service a moment later.
 */

import { BlockList, isIP } from 'node:net'

function list(v4: string[], v6: string[]): BlockList {
  const blocks = new BlockList()
  for (const range of v4) {
    const [address, prefix] = range.split('/')
    blocks.addSubnet(address!, Number(prefix ?? 32), 'ipv4')
  }
  for (const range of v6) {
    const [address, prefix] = range.split('/')
    blocks.addSubnet(address!, Number(prefix ?? 128), 'ipv6')
  }
  return blocks
}

/** Never reachable: unroutable, link-local, multicast and cloud metadata. */
const NEVER = list(
  [
    '0.0.0.0/8',
    '169.254.0.0/16', // link-local, and AWS, GCP and Azure metadata
    '168.63.129.16/32', // Azure host services
    '100.100.100.200/32', // Alibaba Cloud metadata
    '192.0.0.0/24',
    '224.0.0.0/4',
    '240.0.0.0/4', // reserved, and broadcast
  ],
  [
    '::/128',
    'fd00:ec2::254/128', // AWS metadata over IPv6
    'fe80::/10',
    'ff00::/8',
    '64:ff9b::/96', // NAT64: would let an IPv6 name reach any IPv4 address
  ],
)

/** The machine itself and private networks: allowed unless the admin says not. */
const PRIVATE = list(
  [
    '10.0.0.0/8',
    '100.64.0.0/10',
    '127.0.0.0/8',
    '172.16.0.0/12',
    '192.168.0.0/16',
    '198.18.0.0/15',
  ],
  ['::1/128', 'fc00::/7'],
)

/** `::ffff:10.0.0.1` is 10.0.0.1, and must be judged as one. */
function unmapped(address: string): { address: string; family: 'ipv4' | 'ipv6' } | null {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(address)
  if (mapped) return { address: mapped[1]!, family: 'ipv4' }
  const version = isIP(address)
  if (version === 4) return { address, family: 'ipv4' }
  if (version === 6) return { address, family: 'ipv6' }
  return null
}

/** Why a webhook may not connect to this address, or null if it may. */
export function addressRefusal(address: string, allowPrivate: boolean): string | null {
  const ip = unmapped(address)
  if (!ip) return 'not an IP address'
  if (NEVER.check(ip.address, ip.family)) return `${address} is a reserved or metadata address`
  if (!allowPrivate && PRIVATE.check(ip.address, ip.family)) {
    return `${address} is on a private network, and webhooks to private networks are turned off`
  }
  return null
}

export class WebhookUrlError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'WebhookUrlError'
  }
}

/**
 * Checks a webhook URL when it is saved: http or https, no credentials in it,
 * and, if it names an IP address directly, one that is allowed. Names are
 * checked again, after DNS, every time something is sent.
 */
export function checkWebhookUrl(value: string, allowPrivate: boolean): URL {
  let url: URL
  try {
    url = new URL(value)
  } catch {
    throw new WebhookUrlError('That is not a valid URL.')
  }
  if (value.length > 2000) throw new WebhookUrlError('Keep the URL under 2,000 characters.')
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new WebhookUrlError('Webhook URLs must start with https:// or http://.')
  }
  if (url.username || url.password) {
    throw new WebhookUrlError(
      'Put credentials in the receiver’s own check of the signature, not in the URL.',
    )
  }
  const host = url.hostname.replace(/^\[|\]$/g, '')
  if (isIP(host)) {
    const refusal = addressRefusal(host, allowPrivate)
    if (refusal) throw new WebhookUrlError(`Webhooks cannot be sent there: ${refusal}.`)
  }
  return url
}
