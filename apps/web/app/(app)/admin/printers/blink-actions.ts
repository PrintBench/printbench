'use server'

import { revalidatePath } from 'next/cache'
import { requireUser } from '@pb/auth'
import {
  assertCan,
  PolicyError,
  SecretUnavailableError,
  SettingsValidationError,
  updateSettings,
} from '@pb/core'
import { inviteAgent, revokeAgent } from '@pb/core/agent'
import { BlinkCloudError } from '@pb/core/blink-cloud'
import {
  CameraSettingsError,
  disconnectBlink,
  linkBlinkCamera,
  requestBlinkSnapshot,
  setBlinkCameraInterval,
} from '@pb/core/blink-monitor'
import {
  cancelBlinkSignIn,
  startBlinkSignIn,
  verifyBlinkSignIn,
} from '@pb/core/blink-monitor-sign-in'
import { getDb } from '@pb/db'
import { audit } from '@/lib/audit'

type Step = 'credentials' | 'code'

async function admin() {
  const user = await requireUser()
  assertCan({ id: user.id, role: user.role, banned: user.banned }, 'printhost:manage')
  return user
}

function blinkFailure(error: BlinkCloudError, step?: Step): string {
  switch (error.code) {
    case 'rejected':
      return step === 'code'
        ? 'Blink did not accept that code. Check it and try again, or start sign-in again for a new one.'
        : 'Blink did not accept the sign-in. Check your Blink account email and password.'
    case 'blocked':
      return 'Blink is limiting sign-ins for this account. Wait a few minutes and try again.'
    case 'unavailable':
      if (error.message.startsWith('PrintBench Agent')) return error.message
      return 'Blink could not be reached. Check the server’s internet connection and try again later.'
    case 'signed-out':
      return 'Blink no longer accepts this sign-in. Connect the account again.'
    case 'unsupported':
      // BlinkCloudError messages describe the step without including response data.
      return error.message
    default:
      return 'Blink answered in a way PrintBench does not understand. Blink may have changed its app; check for a PrintBench update.'
  }
}

function failure(error: unknown, fallback: string, step?: Step) {
  if (error instanceof PolicyError) return { ok: false, error: 'Not permitted.' } as const
  if (error instanceof CameraSettingsError || error instanceof SettingsValidationError) {
    return { ok: false, error: error.message } as const
  }
  if (error instanceof BlinkCloudError)
    return { ok: false, error: blinkFailure(error, step) } as const
  if (error instanceof SecretUnavailableError) {
    return {
      ok: false,
      error: 'Set BETTER_AUTH_SECRET on the server before connecting Blink.',
    } as const
  }
  return { ok: false, error: fallback } as const
}

function refresh() {
  revalidatePath('/admin/printers')
  revalidatePath('/')
}

export async function connectBlink(email: string, password: string, agentId: string | null = null) {
  try {
    const actor = await admin()
    const state = await startBlinkSignIn(getDb(), actor.id, email, password, undefined, agentId)
    if (state.state === 'connected') {
      await audit(actor, 'printer.camera_connected', { type: 'integration', label: 'Blink' })
      refresh()
    }
    return { ok: true, state } as const
  } catch (error) {
    return failure(error, 'Could not connect to Blink.', 'credentials')
  }
}

export async function verifyBlink(challengeId: string, code: string) {
  try {
    const actor = await admin()
    const state = await verifyBlinkSignIn(getDb(), actor.id, challengeId, code)
    await audit(actor, 'printer.camera_connected', { type: 'integration', label: 'Blink' })
    refresh()
    return { ok: true, state } as const
  } catch (error) {
    return failure(error, 'Could not check the Blink code.', 'code')
  }
}

export async function cancelBlinkConnect(challengeId: string) {
  try {
    const actor = await admin()
    await cancelBlinkSignIn(getDb(), actor.id, challengeId)
    return { ok: true } as const
  } catch (error) {
    return failure(error, 'Could not cancel the Blink sign-in.')
  }
}

export async function disconnectBlinkCameras() {
  try {
    const actor = await admin()
    await disconnectBlink(getDb(), actor.id)
    await audit(actor, 'printer.camera_disconnected', { type: 'integration', label: 'Blink' })
    refresh()
    return { ok: true } as const
  } catch (error) {
    return failure(error, 'Could not disconnect Blink.')
  }
}

export async function chooseCameraPrinter(cameraId: string, printerId: string | null) {
  try {
    const actor = await admin()
    await linkBlinkCamera(getDb(), actor.id, cameraId, printerId)
    await audit(
      actor,
      'printer.updated',
      { type: 'printer', id: printerId ?? cameraId },
      { provider: 'Blink', camera: cameraId, linked: printerId !== null },
    )
    refresh()
    return { ok: true } as const
  } catch (error) {
    return failure(error, 'Could not change which printer the camera watches.')
  }
}

export async function chooseCameraInterval(cameraId: string, minutes: number) {
  try {
    const actor = await admin()
    await setBlinkCameraInterval(getDb(), actor.id, cameraId, minutes)
    refresh()
    return { ok: true } as const
  } catch (error) {
    return failure(error, 'Could not change how often the camera takes pictures.')
  }
}

export async function takeTestPicture(cameraId: string) {
  try {
    const actor = await admin()
    await requestBlinkSnapshot(
      getDb(),
      { id: actor.id, role: actor.role, banned: actor.banned },
      cameraId,
    )
    refresh()
    return { ok: true } as const
  } catch (error) {
    return failure(error, 'Could not ask the camera for a picture.')
  }
}

export async function chooseCameraRetention(days: number) {
  try {
    const actor = await requireUser()
    assertCan({ id: actor.id, role: actor.role, banned: actor.banned }, 'settings:manage')
    await updateSettings(getDb(), { cameraSnapshotRetentionDays: days })
    await audit(actor, 'settings.updated', undefined, { changed: 'cameraSnapshotRetentionDays' })
    refresh()
    return { ok: true } as const
  } catch (error) {
    return failure(error, 'Could not change how long camera pictures are kept.')
  }
}

export async function createAgentCommand() {
  try {
    const actor = await admin()
    // Source builds can point at an image built from the same checkout.
    const image = process.env.PRINTBENCH_AGENT_IMAGE?.trim() || process.env.PB_RELEASE_IMAGE?.trim()
    if (!image)
      throw new CameraSettingsError(
        'This source build needs a matching agent image. Set PRINTBENCH_AGENT_IMAGE on the web service before pairing.',
      )
    if (!/^[a-z0-9][a-z0-9./:_-]{0,254}$/i.test(image))
      throw new CameraSettingsError('Check PRINTBENCH_AGENT_IMAGE on the web server.')
    const invitation = { ...(await inviteAgent(getDb(), actor.id)), image }
    await audit(actor, 'printer.agent_invited', {
      type: 'integration',
      id: invitation.id,
      label: 'PrintBench Agent',
    })
    return { ok: true, invitation } as const
  } catch (error) {
    return failure(error, 'Could not create a pairing command.')
  }
}

export async function removeAgent(id: string) {
  try {
    const actor = await admin()
    await revokeAgent(getDb(), actor.id, id)
    await audit(actor, 'printer.agent_removed', {
      type: 'integration',
      id,
      label: 'PrintBench Agent',
    })
    refresh()
    return { ok: true } as const
  } catch (error) {
    return failure(error, 'Could not remove this agent.')
  }
}
