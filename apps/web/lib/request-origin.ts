import { headers } from 'next/headers'

/**
 * The address this page was reached on. Only asked for when APP_URL is unset,
 * as invite links and slicer links already do: whoever is reading the page got
 * here somehow, and so can the person they hand the link to.
 */
export async function originFromRequest(): Promise<string | null> {
  const headerList = await headers()
  const host = headerList.get('x-forwarded-host') ?? headerList.get('host')
  if (!host) return null
  const proto = headerList.get('x-forwarded-proto') ?? 'http'
  return `${proto}://${host}`
}
