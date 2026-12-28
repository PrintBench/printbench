'use server'

import { DrizzleQueryError } from 'drizzle-orm'
import { revalidatePath } from 'next/cache'
import { headers } from 'next/headers'
import {
  FilamentValidationError,
  PolicyError,
  PrintValidationError,
  assertCan,
  buildSlicerLinks,
  deletePrint,
  isDemoMode,
  logPrint,
  modelIdByPublicId,
  modelNameByPublicId,
  printBelongsToModel,
  printEntryFromInput,
  printStatusOf,
  readModelFileSlicerSettings,
  updatePrint,
  type PrintInput,
  type SlicerLinksResult,
  type SlicerSettingsResult,
} from '@pb/core'
import { requireUser } from '@pb/auth'
import {
  attachCameraJob,
  cameraPictureModel,
  saveCameraPictureToPhotos,
} from '@pb/core/camera-pictures'
import { PhotoValidationError } from '@pb/core'
import { audit } from '@/lib/audit'
import { getDb } from '@pb/db'

type Result = { ok: true } | { ok: false; error: string; saved?: boolean }

/** What the log-a-print form sends; see PrintInput in core. */
export type PrintFormInput = PrintInput

const toEntry = printEntryFromInput

function modelIdFor(publicId: string): Promise<string | null> {
  return modelIdByPublicId(getDb(), publicId)
}

/** The model's name, for the audit trail. */
async function modelTarget(publicId: string) {
  return { type: 'model', id: publicId, label: await modelNameByPublicId(getDb(), publicId) }
}

export async function recordPrint(
  publicId: string,
  input: PrintFormInput,
  cameraJobId?: string | null,
): Promise<Result> {
  try {
    const user = await requireUser()
    assertCan({ id: user.id, role: user.role ?? null, banned: user.banned ?? false }, 'print:log')

    const modelId = await modelIdFor(publicId)
    if (!modelId) return { ok: false, error: 'That model no longer exists.' }

    const { id: printId } = await logPrint(getDb(), { ...toEntry(input), modelId, userId: user.id })
    // The print is logged either way; pictures someone else claimed meanwhile are only reported.
    const cameraError = cameraJobId
      ? await attachCameraJob(getDb(), cameraJobId, printId).then(
          () => null,
          (error: unknown) =>
            describe(error, 'The print was logged, but the camera pictures could not be attached.'),
        )
      : null

    // A print logged as still running is not a completed print yet.
    const status = input.status ?? 'success'
    await audit(
      user,
      status === 'in_progress' ? 'print.logged' : 'print.completed',
      await modelTarget(publicId),
      { status, printer: input.printerName || undefined, material: input.material || undefined },
    )

    revalidatePath(`/models/${publicId}`)
    revalidatePath('/prints')
    revalidatePath('/filaments', 'layout')
    revalidatePath('/')
    return cameraError ? { ok: false, error: cameraError, saved: true } : { ok: true }
  } catch (error) {
    return { ok: false, error: describe(error, 'Could not log the print.') }
  }
}

export async function editPrint(
  publicId: string,
  printId: string,
  input: PrintFormInput,
  cameraJobId?: string | null,
): Promise<Result> {
  try {
    const user = await requireUser()
    assertCan({ id: user.id, role: user.role ?? null, banned: user.banned ?? false }, 'print:log')

    const modelId = await modelIdFor(publicId)
    if (!modelId) return { ok: false, error: 'That model no longer exists.' }

    /*
     * The print id comes from the client, so it is checked against the model in
     * the URL. Without this, one model's page could edit another's history.
     */
    if (!(await printBelongsToModel(getDb(), printId, modelId))) {
      return { ok: false, error: 'That print does not belong to this model.' }
    }

    const before = await printStatusOf(getDb(), printId)
    await updatePrint(getDb(), printId, toEntry(input), user.id)
    if (cameraJobId) await attachCameraJob(getDb(), cameraJobId, printId)

    const status = input.status ?? 'success'
    const finished = before === 'in_progress' && status !== 'in_progress'
    await audit(user, finished ? 'print.completed' : 'print.updated', await modelTarget(publicId), {
      status,
    })

    revalidatePath(`/models/${publicId}`)
    revalidatePath('/prints')
    revalidatePath('/filaments', 'layout')
    revalidatePath('/')
    return { ok: true }
  } catch (error) {
    return { ok: false, error: describe(error, 'Could not save the change.') }
  }
}

export async function removePrint(publicId: string, printId: string): Promise<Result> {
  try {
    const user = await requireUser()
    assertCan({ id: user.id, role: user.role ?? null, banned: user.banned ?? false }, 'print:log')

    const modelId = await modelIdFor(publicId)
    if (!modelId) return { ok: false, error: 'That model no longer exists.' }
    if (!(await printBelongsToModel(getDb(), printId, modelId))) {
      return { ok: false, error: 'That print does not belong to this model.' }
    }

    await deletePrint(getDb(), printId, user.id)
    await audit(user, 'print.deleted', await modelTarget(publicId))

    revalidatePath(`/models/${publicId}`)
    revalidatePath('/prints')
    revalidatePath('/filaments', 'layout')
    revalidatePath('/')
    return { ok: true }
  } catch (error) {
    return { ok: false, error: describe(error, 'Could not delete the print.') }
  }
}

/**
 * Reads the print settings a slicer left in a G-code file, so the log-a-print
 * form can fill itself in. Scoped to the model in the URL.
 */
export async function readSlicerSettings(
  publicId: string,
  fileId: string,
): Promise<SlicerSettingsResult> {
  try {
    const user = await requireUser()
    assertCan({ id: user.id, role: user.role ?? null, banned: user.banned ?? false }, 'print:log')
    return await readModelFileSlicerSettings(getDb(), publicId, fileId)
  } catch (error) {
    return { ok: false, error: describe(error, 'Could not read that file.') }
  }
}

/**
 * Mints the `slicer://open?file=…` links for one file.
 *
 * Built on demand rather than rendered into the page because the signature
 * expires: a link baked into HTML would be dead by the time someone came back
 * to the tab, and the failure would be silent (the slicer would simply open
 * empty).
 */
export async function createSlicerLinks(
  fileId: string,
): Promise<SlicerLinksResult & { canChoose?: boolean }> {
  try {
    const user = await requireUser()
    assertCan(
      { id: user.id, role: user.role ?? null, banned: user.banned ?? false },
      'file:download',
    )

    const secret = process.env.BETTER_AUTH_SECRET
    if (!secret) return { ok: false, error: 'Signed links are not configured on this server.' }

    /*
     * The slicer fetches the file itself, from the desktop, so the URL must be
     * absolute and reachable from there. APP_URL is the configured public
     * address; the request Host is the fallback, which is what makes this work
     * on a LAN address nobody set.
     */
    const result = await buildSlicerLinks(getDb(), fileId, {
      userId: user.id,
      secret,
      resolveOrigin: async () => process.env.APP_URL ?? (await originFromRequest()),
    })
    // The demo account is shared, so it has no settings to send anyone to.
    return { ...result, canChoose: !isDemoMode() }
  } catch (error) {
    return { ok: false, error: describe(error, 'Could not prepare the slicer link.') }
  }
}

async function originFromRequest(): Promise<string | null> {
  const headerList = await headers()
  const host = headerList.get('x-forwarded-host') ?? headerList.get('host')
  if (!host) return null
  const proto = headerList.get('x-forwarded-proto') ?? 'http'
  // localhost only reaches a slicer on the same machine; the caller says so.
  return `${proto}://${host}`
}

function describe(error: unknown, fallback: string): string {
  if (
    error instanceof PrintValidationError ||
    error instanceof FilamentValidationError ||
    error instanceof PhotoValidationError
  )
    return error.message
  if (error instanceof PolicyError) return 'Not permitted.'
  const databaseError = error instanceof DrizzleQueryError ? error.cause : error
  if (
    databaseError instanceof Error &&
    'constraint' in databaseError &&
    databaseError.constraint === 'filament_stock_balance_nonnegative'
  ) {
    return 'A selected spool no longer has enough filament. Check its remaining weight or adjust the filament used.'
  }
  return fallback
}

/** Adds a camera picture from one of this model's prints to the model's photos. */
export async function saveCameraPicture(publicId: string, pictureId: string): Promise<Result> {
  try {
    const user = await requireUser()
    assertCan(
      { id: user.id, role: user.role ?? null, banned: user.banned ?? false },
      'photo:create',
    )
    const owner = await cameraPictureModel(getDb(), pictureId)
    // Checked against the model in the URL, so one model's page cannot reach another's prints.
    if (!owner || owner.publicId !== publicId) {
      return { ok: false, error: 'That picture does not belong to this model.' }
    }
    await saveCameraPictureToPhotos(getDb(), pictureId, user.id)
    revalidatePath(`/models/${publicId}`)
    return { ok: true }
  } catch (error) {
    return { ok: false, error: describe(error, 'Could not save the picture to photos.') }
  }
}
