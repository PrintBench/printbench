'use server'

import { revalidatePath } from 'next/cache'
import { requireUser } from '@pb/auth'
import { assertCan, PolicyError, SecretUnavailableError } from '@pb/core'
import { BambuCloudError, BambuSignInError } from '@pb/core/bambu-cloud'
import { disconnectBambuMonitor, setBambuPrinterSelection } from '@pb/core/bambu-monitor'
import {
  cancelBambuMonitorSignIn,
  startBambuMonitorSignIn,
  verifyBambuMonitorSignIn,
} from '@pb/core/bambu-monitor-sign-in'
import { getDb } from '@pb/db'
import { audit } from '@/lib/audit'

type SignInStep = 'credentials' | 'code'

async function admin() {
  const user = await requireUser()
  assertCan({ id: user.id, role: user.role, banned: user.banned }, 'printhost:manage')
  return user
}

/**
 * Worded here because most of core's sign-in messages suggest pasting a cookie,
 * which works for MakerWorld imports but cannot connect printer monitoring.
 */
function signInFailure({ code, message }: BambuSignInError, step: SignInStep): string {
  switch (code) {
    case 'invalid':
      return message
    case 'rejected':
      return step === 'credentials'
        ? 'Bambu did not accept the sign-in. Check your Bambu account email and password.'
        : 'Bambu did not accept that code. Try a fresh code or start sign-in again.'
    case 'blocked':
      return 'Bambu sign-in is temporarily paused. Wait five minutes and try again.'
    case 'unavailable':
      return 'Bambu could not be reached or is temporarily unavailable. Check the server’s internet connection and try again later.'
    case 'unsupported':
      return 'PrintBench cannot complete this sign-in because Bambu asked for a method or sent a reply that it does not support.'
  }
}

function failure(error: unknown, fallback: string, step?: SignInStep) {
  if (error instanceof PolicyError) return { ok: false, error: 'Not permitted.' } as const
  if (step && error instanceof BambuSignInError) {
    return { ok: false, error: signInFailure(error, step) } as const
  }
  if (error instanceof BambuCloudError) return { ok: false, error: error.message } as const
  if (error instanceof SecretUnavailableError) {
    return {
      ok: false,
      error: 'Set BETTER_AUTH_SECRET on the server before connecting Bambu Cloud.',
    } as const
  }
  return { ok: false, error: fallback } as const
}

function refreshPrinters() {
  revalidatePath('/admin/printers')
  revalidatePath('/')
}

export async function connectBambuCloud(email: string, password: string) {
  try {
    const actor = await admin()
    const state = await startBambuMonitorSignIn(getDb(), actor.id, email, password)
    if (state.state === 'connected') {
      await audit(actor, 'printer.monitoring_connected', {
        type: 'integration',
        label: 'Bambu Cloud',
      })
      refreshPrinters()
    }
    return { ok: true, state } as const
  } catch (error) {
    return failure(error, 'Could not connect to Bambu Cloud.', 'credentials')
  }
}

export async function verifyBambuCloud(challengeId: string, code: string) {
  try {
    const actor = await admin()
    const state = await verifyBambuMonitorSignIn(getDb(), actor.id, challengeId, code)
    await audit(actor, 'printer.monitoring_connected', {
      type: 'integration',
      label: 'Bambu Cloud',
    })
    refreshPrinters()
    return { ok: true, state } as const
  } catch (error) {
    return failure(error, 'Could not verify the Bambu Cloud sign-in.', 'code')
  }
}

export async function cancelBambuCloudSignIn(challengeId: string) {
  try {
    const actor = await admin()
    await cancelBambuMonitorSignIn(getDb(), actor.id, challengeId)
    return { ok: true } as const
  } catch (error) {
    return failure(error, 'Could not cancel the Bambu Cloud sign-in.')
  }
}

export async function chooseBambuPrinter(id: string, selected: boolean) {
  try {
    const actor = await admin()
    await setBambuPrinterSelection(getDb(), actor.id, id, selected)
    await audit(
      actor,
      'printer.updated',
      { type: 'printer', id },
      { provider: 'Bambu Cloud', monitoring: selected },
    )
    refreshPrinters()
    return { ok: true } as const
  } catch (error) {
    return failure(error, 'Could not update the printer selection.')
  }
}

export async function disconnectBambuCloud() {
  try {
    const actor = await admin()
    await disconnectBambuMonitor(getDb(), actor.id)
    await audit(actor, 'printer.monitoring_disconnected', {
      type: 'integration',
      label: 'Bambu Cloud',
    })
    refreshPrinters()
    return { ok: true } as const
  } catch (error) {
    return failure(error, 'Could not disconnect Bambu Cloud.')
  }
}
