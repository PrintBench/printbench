'use server'

import { revalidatePath } from 'next/cache'
import { requireUser } from '@pb/auth'
import { DEMO_UNAVAILABLE, isDemoMode, setPreferredSlicers } from '@pb/core'
import { getDb } from '@pb/db'

export async function savePreferredSlicers(
  ids: string[],
): Promise<{ ok: true; chosen: string[] } | { ok: false; error: string }> {
  // The demo account is shared: one visitor's choice would hide slicers from the rest.
  if (isDemoMode()) return { ok: false, error: DEMO_UNAVAILABLE }
  try {
    const user = await requireUser()
    if (user.banned) return { ok: false, error: 'Not permitted.' }
    const chosen = await setPreferredSlicers(getDb(), user.id, ids)
    revalidatePath('/settings')
    return { ok: true, chosen }
  } catch {
    return { ok: false, error: 'Could not save your slicers. Please try again.' }
  }
}
