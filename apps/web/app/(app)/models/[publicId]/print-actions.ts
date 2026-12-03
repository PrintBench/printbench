'use server'

import { DrizzleQueryError, eq } from 'drizzle-orm'
import { revalidatePath } from 'next/cache'
import { headers } from 'next/headers'
import {
  FilamentValidationError,
  PolicyError,
  PrintValidationError,
  assertCan,
  createStorageAdapter,
  deletePrint,
  isParsableSlicerFile,
  resolveLibraryLocation,
  logPrint,
  printBelongsToModel,
  readGcodeMetadata,
  signToken,
  slicerUrl,
  slicersFor,
  updatePrint,
  type BedAdhesion,
  type GcodeMetadata,
  type NozzleType,
  type PrintEntry,
  type FilamentUsageInput,
  type PrintStatus,
} from '@pb/core'
import { requireUser } from '@pb/auth'
import { audit } from '@/lib/audit'
import { getDb, schema } from '@pb/db'

type Result = { ok: true } | { ok: false; error: string }

/** What the log-a-print form sends. Dates arrive as strings from the browser. */
export interface PrintFormInput {
  recordingKey?: string
  filamentUsage?: FilamentUsageInput[]
  filamentCostManual?: boolean
  modelFileId?: string | null
  printerName?: string | null
  material?: string | null
  colorHex?: string | null
  layerHeightMm?: number | null
  nozzleMm?: number | null
  nozzleType?: NozzleType | null
  filamentBrand?: string | null
  colorName?: string | null
  filamentCost?: number | null
  infillPercent?: number | null
  wallCount?: number | null
  supports?: boolean | null
  adhesion?: BedAdhesion | null
  nozzleTempC?: number | null
  bedTempC?: number | null
  slicerName?: string | null
  slicerVersion?: string | null
  slicerProfile?: string | null
  status?: PrintStatus
  startedAt?: string | null
  finishedAt?: string | null
  durationMin?: number | null
  filamentUsedG?: number | null
  rating?: number | null
  notes?: string | null
}

function toEntry(input: PrintFormInput): Omit<PrintEntry, 'modelId'> {
  return {
    recordingKey: input.recordingKey,
    filamentUsage: input.filamentUsage,
    filamentCostManual: input.filamentCostManual,
    modelFileId: input.modelFileId || null,
    printerName: input.printerName ?? null,
    material: input.material ?? null,
    colorHex: input.colorHex ?? null,
    layerHeightMm: input.layerHeightMm ?? null,
    nozzleMm: input.nozzleMm ?? null,
    nozzleType: input.nozzleType ?? null,
    filamentBrand: input.filamentBrand ?? null,
    colorName: input.colorName ?? null,
    filamentCost: input.filamentCost ?? null,
    infillPercent: input.infillPercent ?? null,
    wallCount: input.wallCount ?? null,
    supports: input.supports ?? null,
    adhesion: input.adhesion ?? null,
    nozzleTempC: input.nozzleTempC ?? null,
    bedTempC: input.bedTempC ?? null,
    slicerName: input.slicerName ?? null,
    slicerVersion: input.slicerVersion ?? null,
    slicerProfile: input.slicerProfile ?? null,
    status: input.status ?? 'success',
    startedAt: input.startedAt ? new Date(input.startedAt) : null,
    finishedAt: input.finishedAt ? new Date(input.finishedAt) : null,
    durationMin: input.durationMin ?? null,
    filamentUsedG: input.filamentUsedG ?? null,
    rating: input.rating ?? null,
    notes: input.notes ?? null,
  }
}

async function modelIdFor(publicId: string): Promise<string | null> {
  const rows = await getDb()
    .select({ id: schema.models.id })
    .from(schema.models)
    .where(eq(schema.models.publicId, publicId))
    .limit(1)
  return rows[0]?.id ?? null
}

/** The model's name, for the audit trail. */
async function modelTarget(publicId: string) {
  const rows = await getDb()
    .select({ name: schema.models.name })
    .from(schema.models)
    .where(eq(schema.models.publicId, publicId))
    .limit(1)
  return { type: 'model', id: publicId, label: rows[0]?.name }
}

async function printStatusOf(printId: string): Promise<string | undefined> {
  const rows = await getDb()
    .select({ status: schema.printRuns.status })
    .from(schema.printRuns)
    .where(eq(schema.printRuns.id, printId))
    .limit(1)
  return rows[0]?.status
}

export async function recordPrint(publicId: string, input: PrintFormInput): Promise<Result> {
  try {
    const user = await requireUser()
    assertCan({ id: user.id, role: user.role ?? null, banned: user.banned ?? false }, 'print:log')

    const modelId = await modelIdFor(publicId)
    if (!modelId) return { ok: false, error: 'That model no longer exists.' }

    await logPrint(getDb(), { ...toEntry(input), modelId, userId: user.id })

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
    return { ok: true }
  } catch (error) {
    return { ok: false, error: describe(error, 'Could not log the print.') }
  }
}

export async function editPrint(
  publicId: string,
  printId: string,
  input: PrintFormInput,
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

    const before = await printStatusOf(printId)
    await updatePrint(getDb(), printId, toEntry(input), user.id)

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

type SlicerSettings =
  { ok: true; settings: GcodeMetadata; filename: string } | { ok: false; error: string }

/**
 * Reads the print settings a slicer left in a G-code file.
 *
 * The settings are already in the folder — the nozzle, the layer height, the
 * filament, the estimated time — so the log-a-print form offers to fill itself
 * in rather than asking someone to copy them across by hand.
 *
 * Scoped to the model in the URL like every other action here: the file id comes
 * from the client, so without the ownership check this would read a file out of
 * any library the caller could guess an id for.
 */
export async function readSlicerSettings(
  publicId: string,
  fileId: string,
): Promise<SlicerSettings> {
  try {
    const user = await requireUser()
    assertCan({ id: user.id, role: user.role ?? null, banned: user.banned ?? false }, 'print:log')

    const db = getDb()
    const rows = await db
      .select({
        file: schema.modelFiles,
        model: schema.models,
        library: schema.libraries,
      })
      .from(schema.modelFiles)
      .innerJoin(schema.models, eq(schema.models.id, schema.modelFiles.modelId))
      .innerJoin(schema.libraries, eq(schema.libraries.id, schema.models.libraryId))
      .where(eq(schema.modelFiles.id, fileId))
      .limit(1)

    const row = rows[0]
    if (!row) return { ok: false, error: 'That file no longer exists.' }
    if (row.model.publicId !== publicId) {
      return { ok: false, error: 'That file does not belong to this model.' }
    }
    if (row.file.missingAt) return { ok: false, error: 'That file is missing from disk.' }

    /*
     * Refused rather than attempted for anything else. .3mf project files carry
     * the same settings and are a reasonable next step, but reading them means
     * unzipping a second format family; .bgcode is compressed binary. Saying so
     * is better than returning an empty result that reads as "no settings found".
     */
    if (!isParsableSlicerFile(row.file.extension)) {
      return { ok: false, error: 'Settings can only be read from plain .gcode files.' }
    }

    // A model that is a single loose file has no folder of its own.
    const relativePath = row.model.isFileModel
      ? row.model.path
      : `${row.model.path}/${row.file.filename}`

    const storage = createStorageAdapter(await resolveLibraryLocation(getDb(), row.library))
    const settings = await readGcodeMetadata(storage, relativePath, row.file.size)

    if (Object.keys(settings).length === 0) {
      return { ok: false, error: 'No settings found in that file.' }
    }

    return { ok: true, settings, filename: row.file.filename }
  } catch (error) {
    return { ok: false, error: describe(error, 'Could not read that file.') }
  }
}

/** Long enough for the slicer to launch and fetch, short enough that a leak dies. */
const SLICER_TOKEN_TTL_MS = 15 * 60 * 1000

type SlicerLinks =
  | {
      ok: true
      links: { id: string; label: string; url: string; hint: string }[]
      /** True when the mesh is repackaged as 3MF on the way out. */
      converted?: boolean
      /** True when that repackaging drops something — colour, materials. */
      lossy?: boolean
    }
  | { ok: false; error: string }

/**
 * Mints the `slicer://open?file=…` links for one file.
 *
 * Built on demand rather than rendered into the page because the signature
 * expires: a link baked into HTML would be dead by the time someone came back
 * to the tab, and the failure would be silent — the slicer would simply open
 * empty.
 */
export async function createSlicerLinks(fileId: string): Promise<SlicerLinks> {
  try {
    const user = await requireUser()
    assertCan(
      { id: user.id, role: user.role ?? null, banned: user.banned ?? false },
      'file:download',
    )

    const secret = process.env.BETTER_AUTH_SECRET
    if (!secret) return { ok: false, error: 'Signed links are not configured on this server.' }

    const rows = await getDb()
      .select({ extension: schema.modelFiles.extension, filename: schema.modelFiles.filename })
      .from(schema.modelFiles)
      .where(eq(schema.modelFiles.id, fileId))
      .limit(1)

    const file = rows[0]
    if (!file) return { ok: false, error: 'That file no longer exists.' }

    const slicers = slicersFor(file.extension)
    if (slicers.length === 0) return { ok: true, links: [] }

    /*
     * The slicer fetches this itself, from the desktop, so the URL must be
     * absolute and reachable from there — a relative path means nothing outside
     * the browser. APP_URL is the configured public address; the request Host is
     * the fallback, which is what makes this work on a LAN address nobody set.
     */
    const origin = process.env.APP_URL ?? (await originFromRequest())
    if (!origin) return { ok: false, error: 'Set APP_URL so slicer links can be built.' }

    const { token, expires } = signToken(secret, 'file', fileId, SLICER_TOKEN_TTL_MS)

    /*
     * Handed over as a 3MF, at a URL whose LAST PATH SEGMENT is a clean
     * filename, with nothing in the query string.
     *
     * Two separate Bambu Studio behaviours force this shape:
     *
     * It checks the extension before downloading —
     *   if (!extension.Contains(".3mf") && !extension.Contains(".3MF")) {
     *     msg = _L("Download failed, unknown file format."); return; }
     * so the path has to end in .3mf and what arrives has to be one.
     *
     * And it names the downloaded file after the last path segment. With the
     * signature in a query string that segment is "Model.3mf?token=...", and
     * `?` and `&` are illegal in Windows filenames — the transfer reports
     * "Project downloaded 100%" and then nothing loads, because the file could
     * never be written under that name. So the signature rides in the path
     * instead.
     */
    const leaf = (file.filename.split('/').pop() ?? 'model').replace(/\.[^.]+$/, '')
    const name = encodeURIComponent(`${safeFilename(leaf)}.3mf`)

    const fileUrl = `${origin.replace(/\/+$/, '')}/api/files/${fileId}/slicer/${expires}-${token}/${name}`

    return {
      ok: true,
      converted: file.extension.toLowerCase() !== '3mf',
      // Colour and materials do not survive the conversion; geometry does.
      lossy: ['obj', 'ply'].includes(file.extension.toLowerCase()),
      links: slicers.map((slicer) => ({
        id: slicer.id,
        label: slicer.label,
        url: slicerUrl(slicer, fileUrl),
        hint: slicer.hint,
      })),
    }
  } catch (error) {
    return { ok: false, error: describe(error, 'Could not prepare the slicer link.') }
  }
}

/**
 * A name a desktop application can safely write to disk.
 *
 * The slicer saves the download under this, so anything Windows refuses in a
 * filename has to go — otherwise the transfer succeeds and the save quietly
 * does not.
 */
function safeFilename(name: string): string {
  const cleaned = [...name]
    .map((char) => (ILLEGAL_IN_FILENAME.test(char) || char < ' ' ? '_' : char))
    .join('')
    // Windows silently strips a trailing dot or space, so a name ending in one
    // is saved under a different name than the one requested.
    .replace(/[. ]+$/, '')
    .trim()

  return cleaned.slice(0, 100) || 'model'
}

/** The characters Windows refuses outright. POSIX only objects to "/". */
const ILLEGAL_IN_FILENAME = /[<>:"/\\|?*]/

async function originFromRequest(): Promise<string | null> {
  const headerList = await headers()
  const host = headerList.get('x-forwarded-host') ?? headerList.get('host')
  if (!host) return null
  const proto = headerList.get('x-forwarded-proto') ?? 'http'
  // localhost only reaches a slicer on the same machine; the caller says so.
  return `${proto}://${host}`
}

function describe(error: unknown, fallback: string): string {
  if (error instanceof PrintValidationError || error instanceof FilamentValidationError)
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
