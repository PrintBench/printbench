/**
 * Getting a model's file into a slicer, and its settings back out.
 *
 * Both take a file id from the client, so both check it against what the
 * caller is allowed to name before touching storage.
 */

import { eq } from 'drizzle-orm'
import { schema, type Database } from '@pb/db'
import { signToken } from '../security/signed-token'
import { createStorageAdapter } from '../storage/factory'
import type { GcodeMetadata } from '../slicer/gcode-metadata'
import { resolveLibraryLocation } from './s3-connection-service'
import { isParsableSlicerFile, readGcodeMetadata } from './slicer-metadata-service'
import { getPreferredSlicers } from './slicer-preference-service'
import { slicersFor, slicerUrl } from './slicers'

export type SlicerSettingsResult =
  { ok: true; settings: GcodeMetadata; filename: string } | { ok: false; error: string }

/**
 * Reads the print settings a slicer left in a G-code file.
 *
 * The settings are already in the folder (the nozzle, the layer height, the
 * filament, the estimated time), so a print log can fill itself in rather than
 * asking someone to copy them across by hand.
 *
 * Scoped to one model: the file id comes from the client, so without the
 * ownership check this would read a file out of any library the caller could
 * guess an id for.
 */
export async function readModelFileSlicerSettings(
  db: Database,
  publicId: string,
  fileId: string,
): Promise<SlicerSettingsResult> {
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

  const storage = createStorageAdapter(await resolveLibraryLocation(db, row.library))
  const settings = await readGcodeMetadata(storage, relativePath, row.file.size)

  if (Object.keys(settings).length === 0) {
    return { ok: false, error: 'No settings found in that file.' }
  }
  return { ok: true, settings, filename: row.file.filename }
}

/** Long enough for the slicer to launch and fetch, short enough that a leak dies. */
export const SLICER_TOKEN_TTL_MS = 15 * 60 * 1000

export type SlicerLinksResult =
  | {
      ok: true
      links: { id: string; label: string; url: string; hint: string }[]
      /** True when the mesh is repackaged as 3MF on the way out. */
      converted?: boolean
      /** True when that repackaging drops something: colour, materials. */
      lossy?: boolean
    }
  | { ok: false; error: string }

/**
 * Mints the `slicer://open?file=…` links for one file.
 *
 * `resolveOrigin` must give an absolute address reachable from the desktop the
 * slicer runs on: the slicer fetches the file itself, and a relative path means
 * nothing outside the browser. It is only asked once a link is actually needed.
 * Links are built on demand because the signature expires.
 *
 * Only the slicers `userId` picked in their account settings are offered, or
 * every one when they have not picked any.
 */
export async function buildSlicerLinks(
  db: Database,
  fileId: string,
  options: { userId: string; secret: string; resolveOrigin: () => Promise<string | null> },
): Promise<SlicerLinksResult> {
  const rows = await db
    .select({ extension: schema.modelFiles.extension, filename: schema.modelFiles.filename })
    .from(schema.modelFiles)
    .where(eq(schema.modelFiles.id, fileId))
    .limit(1)

  const file = rows[0]
  if (!file) return { ok: false, error: 'That file no longer exists.' }

  const supported = slicersFor(file.extension)
  if (supported.length === 0) return { ok: true, links: [] }

  const preferred = await getPreferredSlicers(db, options.userId)
  const slicers = supported.filter((s) => preferred.length === 0 || preferred.includes(s.id))

  const origin = await options.resolveOrigin()
  if (!origin) return { ok: false, error: 'Set APP_URL so slicer links can be built.' }

  const { token, expires } = signToken(options.secret, 'file', fileId, SLICER_TOKEN_TTL_MS)

  /*
   * Handed over as a 3MF, at a URL whose LAST PATH SEGMENT is a clean
   * filename, with nothing in the query string.
   *
   * Two separate Bambu Studio behaviours force this shape:
   *
   * It checks the extension before downloading:
   *   if (!extension.Contains(".3mf") && !extension.Contains(".3MF")) {
   *     msg = _L("Download failed, unknown file format."); return; }
   * so the path has to end in .3mf and what arrives has to be one.
   *
   * And it names the downloaded file after the last path segment. With the
   * signature in a query string that segment is "Model.3mf?token=...", and
   * `?` and `&` are illegal in Windows filenames: the transfer reports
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
}

/**
 * A name a desktop application can safely write to disk.
 *
 * The slicer saves the download under this, so anything Windows refuses in a
 * filename has to go; otherwise the transfer succeeds and the save quietly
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
