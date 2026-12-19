'use server'

import { headers } from 'next/headers'
import { createResetLink, type PasswordResetLinkResult } from '@/lib/password-reset-link'

export async function createPasswordResetLink(userId: string): Promise<PasswordResetLinkResult> {
  return createResetLink(userId, originFromRequest)
}

/**
 * The address the admin reached this page on. Only asked for when APP_URL is
 * unset, as invite links and slicer links already do: whoever is reading the
 * Users page got here somehow, and so can the person they hand the link to.
 */
async function originFromRequest(): Promise<string | null> {
  const headerList = await headers()
  const host = headerList.get('x-forwarded-host') ?? headerList.get('host')
  if (!host) return null
  const proto = headerList.get('x-forwarded-proto') ?? 'http'
  return `${proto}://${host}`
}
