'use server'

import { createResetLink, type PasswordResetLinkResult } from '@/lib/password-reset-link'
import { originFromRequest } from '@/lib/request-origin'

export async function createPasswordResetLink(userId: string): Promise<PasswordResetLinkResult> {
  return createResetLink(userId, originFromRequest)
}
