import { randomInt } from 'node:crypto'
import { and, asc, eq, inArray, isNull, sql } from 'drizzle-orm'
import { schema, type Database } from '@pb/db'
import { emitEvent } from '../webhooks/emit'
import type { FilamentSnapshot } from '@pb/db'
import {
  combineUsage,
  FilamentValidationError,
  materialLabel,
  normaliseBarcode,
  scannedSpoolCode,
  SPOOL_CODE_ALPHABET,
  SPOOL_CODE_LENGTH,
  spoolCodeCheck,
  weight,
  type FilamentInput,
  type FilamentOnHand,
  type FilamentUsageInput,
  type SpoolInput,
} from './filament-fields'
export * from './filament-fields'

// Both a database and a transaction implement this subset.
export type FilamentDb = Pick<Database, 'select' | 'insert' | 'update' | 'delete' | 'execute'>
export interface Filament extends FilamentInput {
  id: string
  archived: boolean
}
export interface Spool {
  id: string
  filamentId: string
  filament: Filament
  label: string | null
  nominalWeightG: number
  remainingG: number
  emptyWeightG: number | null
  purchaseCost: number | null
  location: string | null
  notes: string | null
  lowStockG: number
  catalogSizeUuid: string | null
  code: string | null
  barcode: string | null
  archived: boolean
  spoolArchived: boolean
}
export interface FilamentUsage extends FilamentUsageInput {
  snapshot: FilamentSnapshot
  costPerGram: number | null
}
const text = (value?: string | null) => value?.trim().slice(0, 5000) || null
const number = (value: string | null) => (value === null ? null : Number(value))
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i
/**
 * A catalogue link from a form. `undefined` means "not mentioned", so an edit
 * from a form without the field keeps the existing link instead of clearing
 * it; the key is then left out of the update entirely.
 */
function catalogLink<K extends string>(key: K, value: string | null | undefined) {
  if (value === undefined) return {} as Partial<Record<K, string | null>>
  if (value !== null && value !== '' && !UUID.test(value))
    throw new FilamentValidationError('That catalogue entry is not valid.')
  return { [key]: value || null } as Record<K, string | null>
}
function validateFilament(input: FilamentInput) {
  if (!text(input.name) || !text(input.material))
    throw new FilamentValidationError('Name and material are required.')
  if (input.colorHex && !/^#[0-9a-f]{6}$/i.test(input.colorHex))
    throw new FilamentValidationError('Choose a colour like #112233.')
  const diameter = input.diameterMm ?? 1.75
  if (!Number.isFinite(diameter) || diameter < 0.01 || diameter > 10)
    throw new FilamentValidationError('Diameter must be between 0.01 and 10 mm.')
  for (const temperature of [input.nozzleTempC, input.bedTempC])
    if (
      temperature != null &&
      (!Number.isInteger(temperature) || temperature < 0 || temperature > 500)
    )
      throw new FilamentValidationError('Temperatures must be whole numbers between 0 and 500 °C.')
  return {
    name: text(input.name)!,
    material: text(input.material)!,
    brand: text(input.brand),
    colorName: text(input.colorName),
    colorHex: input.colorHex || null,
    diameterMm: String(diameter),
    nozzleTempC: input.nozzleTempC == null ? null : String(input.nozzleTempC),
    bedTempC: input.bedTempC == null ? null : String(input.bedTempC),
    notes: text(input.notes),
    ...catalogLink('catalogVariantUuid', input.catalogVariantUuid),
  }
}
export async function listFilaments(db: FilamentDb): Promise<Filament[]> {
  const rows = await db.select().from(schema.filaments).orderBy(asc(schema.filaments.name))
  return rows.map((row) => ({
    id: row.id,
    name: row.name,
    material: row.material,
    brand: row.brand,
    colorName: row.colorName,
    colorHex: row.colorHex,
    diameterMm: Number(row.diameterMm),
    nozzleTempC: number(row.nozzleTempC),
    bedTempC: number(row.bedTempC),
    notes: row.notes,
    catalogVariantUuid: row.catalogVariantUuid,
    archived: row.archivedAt != null,
  }))
}
export async function createFilament(db: FilamentDb, input: FilamentInput): Promise<string> {
  const [row] = await db
    .insert(schema.filaments)
    .values(validateFilament(input))
    .returning({ id: schema.filaments.id })
  await emitEvent(db, 'filament.created', { id: row!.id, href: filamentHref(row!.id) })
  return row!.id
}

function filamentHref(id: string): string {
  return `/api/v1/filaments/${id}`
}

function spoolHref(id: string): string {
  return `/api/v1/spools/${id}`
}

/**
 * Tells webhooks a spool's stock changed by `deltaG`, and sends `spool.low`
 * when that took it across its low-stock warning. Only on the crossing, so a
 * nearly empty spool used for ten more prints is reported once, not ten times.
 */
async function spoolStockChanged(db: FilamentDb, spoolId: string, deltaG: number) {
  const result = await db.execute<{
    balance: string
    low_stock_g: string
    filament_id: string
  }>(sql`
    SELECT coalesce((SELECT sum(amount_g) FROM filament_stock_changes WHERE spool_id = s.id), 0)
             AS balance,
           s.low_stock_g, s.filament_id
    FROM filament_spools s WHERE s.id = ${spoolId}`)
  const row = result.rows[0]
  if (!row) return
  const balance = Number(row.balance)
  const low = Number(row.low_stock_g)
  const data = {
    id: spoolId,
    href: spoolHref(spoolId),
    filamentId: row.filament_id,
    remainingG: balance,
  }
  await emitEvent(db, 'spool.updated', data)
  if (deltaG < 0 && balance <= low && balance - deltaG > low) {
    await emitEvent(db, 'spool.low', { ...data, lowStockG: low })
  }
}
export async function editFilament(db: Database, id: string, input: FilamentInput) {
  await db.transaction(async (tx) => {
    await tx.execute(sql`SELECT id FROM filaments WHERE id = ${id} FOR UPDATE`)
    const rows = await tx
      .update(schema.filaments)
      .set({ ...validateFilament(input), updatedAt: new Date() })
      .where(eq(schema.filaments.id, id))
      .returning({ id: schema.filaments.id })
    if (!rows.length) throw new FilamentValidationError('That filament no longer exists.')
    await emitEvent(tx, 'filament.updated', { id, href: filamentHref(id) })
  })
}
export async function listSpools(db: FilamentDb): Promise<Spool[]> {
  const [rows, filaments, balances] = await Promise.all([
    db.select().from(schema.filamentSpools).orderBy(asc(schema.filamentSpools.createdAt)),
    listFilaments(db),
    db.execute<{ spool_id: string; balance: string }>(
      sql`SELECT spool_id, sum(amount_g) AS balance FROM filament_stock_changes GROUP BY spool_id`,
    ),
  ])
  const byId = new Map(filaments.map((f) => [f.id, f]))
  const bySpool = new Map(balances.rows.map((r) => [r.spool_id, Number(r.balance)]))
  return rows.map((row) => ({
    id: row.id,
    filamentId: row.filamentId,
    filament: byId.get(row.filamentId)!,
    label: row.label,
    nominalWeightG: Number(row.nominalWeightG),
    remainingG: bySpool.get(row.id) ?? 0,
    emptyWeightG: number(row.emptyWeightG),
    purchaseCost: number(row.purchaseCost),
    location: row.location,
    notes: row.notes,
    lowStockG: Number(row.lowStockG),
    catalogSizeUuid: row.catalogSizeUuid,
    code: row.code,
    barcode: row.barcode,
    spoolArchived: row.archivedAt != null,
    archived: row.archivedAt != null || byId.get(row.filamentId)!.archived,
  }))
}
/**
 * What there is to print with now: nothing archived, nothing used up.
 *
 * Adding a second spool from the catalogue makes a second filament row, so
 * these are merged by what they are rather than by id; otherwise ten rolls of
 * the same black PLA+ would be ten identical choices.
 */
export async function listFilamentsOnHand(db: FilamentDb): Promise<FilamentOnHand[]> {
  const onHand = new Map<string, FilamentOnHand>()
  for (const { archived, remainingG, filament } of await listSpools(db)) {
    if (archived || remainingG <= 0) continue
    const { name, brand = null, material, colorName = null, colorHex = null } = filament
    const key = JSON.stringify([name, brand, material, colorName, colorHex]).toLowerCase()
    const same = onHand.get(key)
    if (same) {
      same.spools += 1
      same.remainingG += remainingG
    } else {
      onHand.set(key, { name, brand, material, colorName, colorHex, spools: 1, remainingG })
    }
  }
  const sortKey = (filament: FilamentOnHand) =>
    `${materialLabel(filament)} ${filament.colorName ?? ''}`
  return [...onHand.values()].sort((a, b) => sortKey(a).localeCompare(sortKey(b)))
}
export async function countEmptySpools(db: FilamentDb): Promise<number> {
  const result = await db.execute<{ count: number }>(sql`
    SELECT count(*)::int AS count
    FROM filament_spools s JOIN filaments f ON f.id = s.filament_id
    WHERE s.archived_at IS NULL AND f.archived_at IS NULL
      AND coalesce((
        SELECT sum(c.amount_g) FROM filament_stock_changes c WHERE c.spool_id = s.id
      ), 0) = 0
  `)
  return result.rows[0]!.count
}
/** A new code for a label. Random, so that sheets of unused labels need no record of their own. */
export function newSpoolCode(): string {
  const body = Array.from(
    { length: SPOOL_CODE_LENGTH - 1 },
    () => SPOOL_CODE_ALPHABET[randomInt(SPOOL_CODE_ALPHABET.length)],
  ).join('')
  return body + spoolCodeCheck(body)
}
/** Codes for a sheet of labels to stick on rolls later, none of them on a spool. */
export async function blankSpoolCodes(db: FilamentDb, count: number): Promise<string[]> {
  if (!Number.isInteger(count) || count < 1 || count > LABEL_LIMIT)
    throw new FilamentValidationError(`Choose from 1 to ${LABEL_LIMIT} labels.`)
  const codes = new Set<string>()
  while (codes.size < count) {
    while (codes.size < count) codes.add(newSpoolCode())
    const taken = await db
      .select({ code: schema.filamentSpools.code })
      .from(schema.filamentSpools)
      .where(inArray(schema.filamentSpools.code, [...codes]))
    for (const { code } of taken) codes.delete(code!)
  }
  return [...codes]
}
/**
 * The codes to print for these spools. Spools added before labels existed have
 * none until now. One that already has a code keeps it, as it may be stuck on.
 */
export async function spoolLabelCodes(
  db: FilamentDb,
  ids: string[],
): Promise<Record<string, string>> {
  if (ids.length > LABEL_LIMIT)
    throw new FilamentValidationError(`Choose up to ${LABEL_LIMIT} spools at a time.`)
  if (ids.length === 0) return {}
  const read = () =>
    db
      .select({ id: schema.filamentSpools.id, code: schema.filamentSpools.code })
      .from(schema.filamentSpools)
      .where(inArray(schema.filamentSpools.id, ids))
  const missing = (await read()).filter((spool) => !spool.code)
  if (missing.length) {
    const codes = await blankSpoolCodes(db, missing.length)
    for (const [i, { id }] of missing.entries())
      // Only where there is still none, in case someone else is printing it too.
      await db
        .update(schema.filamentSpools)
        .set({ code: codes[i]!, updatedAt: new Date() })
        .where(and(eq(schema.filamentSpools.id, id), isNull(schema.filamentSpools.code)))
  }
  return Object.fromEntries((await read()).map(({ id, code }) => [id, code!]))
}
export const LABEL_LIMIT = 500
const LABEL_TAKEN = 'That label is already on another spool.'
/** Both are left out of the update when not mentioned, so a form without them clears neither. */
function spoolCodes(input: SpoolInput): { code?: string | null; barcode?: string | null } {
  const values: { code?: string | null; barcode?: string | null } = {}
  if (input.code !== undefined) {
    values.code = input.code?.trim() ? scannedSpoolCode(input.code) : null
    if (input.code?.trim() && !values.code)
      throw new FilamentValidationError('That is not a PrintBench label code. Check it again.')
  }
  if (input.barcode !== undefined) {
    values.barcode = input.barcode?.trim() ? normaliseBarcode(input.barcode) : null
    if (input.barcode?.trim() && !values.barcode)
      throw new FilamentValidationError('That barcode cannot be saved. Check it, or leave it out.')
  }
  return values
}
function spoolValues(input: SpoolInput) {
  return {
    ...spoolCodes(input),
    label: text(input.label),
    nominalWeightG: String(weight(input.nominalWeightG ?? 1000, 'Nominal weight', true)),
    emptyWeightG:
      input.emptyWeightG == null ? null : String(weight(input.emptyWeightG, 'Empty spool weight')),
    purchaseCost:
      input.purchaseCost == null ? null : String(weight(input.purchaseCost, 'Purchase cost')),
    location: text(input.location),
    notes: text(input.notes),
    lowStockG: String(weight(input.lowStockG ?? 100, 'Low stock threshold')),
    ...catalogLink('catalogSizeUuid', input.catalogSizeUuid),
  }
}
export async function createSpool(
  db: Database,
  input: SpoolInput,
  actorId?: string,
): Promise<string> {
  return db.transaction(async (tx) => {
    const filamentId =
      input.filamentId || (input.filament ? await createFilament(tx, input.filament) : null)
    if (!filamentId) throw new FilamentValidationError('Choose or create a filament.')
    const [filament] = await tx
      .select()
      .from(schema.filaments)
      .where(eq(schema.filaments.id, filamentId))
      .for('update')
    if (!filament || filament.archivedAt)
      throw new FilamentValidationError('Choose an active filament.')
    const values = spoolValues(input)
    let spool: { id: string } | undefined
    // A made-up code that is taken is replaced; one read off a label is refused.
    for (let attempt = 0; !spool && attempt < 5; attempt++) {
      ;[spool] = await tx
        .insert(schema.filamentSpools)
        .values({ ...values, code: values.code ?? newSpoolCode(), filamentId })
        .onConflictDoNothing({ target: schema.filamentSpools.code })
        .returning({ id: schema.filamentSpools.id })
      if (!spool && values.code) throw new FilamentValidationError(LABEL_TAKEN)
    }
    if (!spool) throw new Error('Could not find a free spool code.')
    await tx.insert(schema.filamentStockChanges).values({
      spoolId: spool.id,
      amountG: String(weight(input.remainingG ?? input.nominalWeightG ?? 1000, 'Starting weight')),
      kind: 'opening',
      reason: 'Starting filament weight',
      actorId,
    })
    await spoolStockChanged(tx, spool.id, 0)
    return spool.id
  })
}
/** Puts a printed label on a spool. The code it had before stops working. */
export async function attachSpoolLabel(db: Database, id: string, label: string) {
  const { code } = spoolCodes({ code: label })
  if (!code) throw new FilamentValidationError('Choose a label.')
  await refuseTakenLabel(async () => {
    const updated = await db
      .update(schema.filamentSpools)
      .set({ code, updatedAt: new Date() })
      .where(eq(schema.filamentSpools.id, id))
      .returning({ id: schema.filamentSpools.id })
    if (updated.length === 0) throw new FilamentValidationError('Choose a spool.')
  })
}
export async function editSpool(db: Database, id: string, input: SpoolInput) {
  await refuseTakenLabel(() =>
    db.transaction(async (tx) => {
      await lockSpools(tx, [id])
      await tx
        .update(schema.filamentSpools)
        .set({ ...spoolValues(input), updatedAt: new Date() })
        .where(eq(schema.filamentSpools.id, id))
      await spoolStockChanged(tx, id, 0)
    }),
  )
}
async function refuseTakenLabel(save: () => Promise<unknown>) {
  try {
    await save()
  } catch (error) {
    const cause = (error as { cause?: { code?: string; constraint?: string } }).cause
    if (cause?.code === '23505' && cause.constraint === 'filament_spools_code_idx')
      throw new FilamentValidationError(LABEL_TAKEN)
    throw error
  }
}
export async function archiveSpool(db: Database, id: string, archived: boolean) {
  await db.transaction(async (tx) => {
    await lockSpools(tx, [id])
    await tx
      .update(schema.filamentSpools)
      .set({ archivedAt: archived ? new Date() : null, updatedAt: new Date() })
      .where(eq(schema.filamentSpools.id, id))
    await spoolStockChanged(tx, id, 0)
  })
}
export async function archiveFilament(db: Database, id: string, archived: boolean) {
  await db.transaction(async (tx) => {
    const [row] = await tx
      .select()
      .from(schema.filaments)
      .where(eq(schema.filaments.id, id))
      .for('update')
    if (!row) throw new FilamentValidationError('That filament no longer exists.')
    const ids = await tx
      .select({ id: schema.filamentSpools.id })
      .from(schema.filamentSpools)
      .where(eq(schema.filamentSpools.filamentId, id))
    await lockSpools(
      tx,
      ids.map((s) => s.id),
    )
    await tx
      .update(schema.filaments)
      .set({ archivedAt: archived ? new Date() : null, updatedAt: new Date() })
      .where(eq(schema.filaments.id, id))
    await emitEvent(tx, archived ? 'filament.archived' : 'filament.updated', {
      id,
      href: filamentHref(id),
    })
  })
}
export async function measureSpool(
  db: Database,
  id: string,
  remainingG: number,
  reason: string,
  actorId?: string,
) {
  const target = weight(remainingG, 'Remaining weight')
  if (!text(reason)) throw new FilamentValidationError('Enter a reason for the correction.')
  await db.transaction(async (tx) => {
    await lockSpools(tx, [id])
    const result = await tx.execute<{ balance: string }>(
      sql`SELECT coalesce(sum(amount_g), 0) AS balance FROM filament_stock_changes WHERE spool_id = ${id}`,
    )
    const delta = Math.round((target - Number(result.rows[0]!.balance)) * 100) / 100
    await tx.insert(schema.filamentStockChanges).values({
      spoolId: id,
      amountG: String(delta),
      kind: 'correction',
      reason: text(reason)!,
      actorId,
    })
    await spoolStockChanged(tx, id, delta)
  })
}
export async function spoolHistory(db: FilamentDb, id: string) {
  const rows = await db.execute<{
    id: string
    amount_g: string
    kind: string
    reason: string
    actor_name: string | null
    created_at: Date
    print_run_id: string | null
    model_name: string | null
    model_public_id: string | null
  }>(sql`
    SELECT c.id, c.amount_g, c.kind, c.reason, u.name AS actor_name, c.created_at, c.print_run_id,
           m.name AS model_name, m.public_id AS model_public_id
    FROM filament_stock_changes c LEFT JOIN "user" u ON u.id = c.actor_id
    LEFT JOIN print_runs p ON p.id = c.print_run_id LEFT JOIN models m ON m.id = p.model_id
    WHERE c.spool_id = ${id} ORDER BY c.created_at DESC, c.id`)
  return rows.rows.map((row) => ({
    ...row,
    amount_g: Number(row.amount_g),
    created_at: new Date(row.created_at).toISOString(),
  }))
}
/** Includes in-progress and zero-gram allocations, which have no stock delta yet. */
export async function spoolPrints(db: FilamentDb, spoolId: string) {
  const rows = await db.execute<{
    id: string
    model_name: string
    model_public_id: string
    status: string
    grams: string
    snapshot: FilamentSnapshot
    created_at: Date
  }>(sql`
    SELECT p.id, m.name AS model_name, m.public_id AS model_public_id,
           p.status, a.grams, a.snapshot, p.created_at
    FROM print_filament_usage a JOIN print_runs p ON p.id = a.print_run_id
    JOIN models m ON m.id = p.model_id
    WHERE a.spool_id = ${spoolId} ORDER BY p.created_at DESC, p.id`)
  return rows.rows.map((row) => ({
    ...row,
    grams: Number(row.grams),
    created_at: new Date(row.created_at).toISOString(),
  }))
}
export async function getPrintUsage(
  db: FilamentDb,
  printIds: string[],
): Promise<Map<string, FilamentUsage[]>> {
  if (!printIds.length) return new Map()
  const rows = await db
    .select()
    .from(schema.printFilamentUsage)
    .where(inArray(schema.printFilamentUsage.printRunId, printIds))
  const result = new Map<string, FilamentUsage[]>()
  for (const row of rows)
    result.set(row.printRunId, [
      ...(result.get(row.printRunId) ?? []),
      {
        spoolId: row.spoolId,
        grams: Number(row.grams),
        snapshot: row.snapshot,
        costPerGram: number(row.costPerGram),
      },
    ])
  return result
}
async function lockSpools(db: FilamentDb, ids: string[]) {
  if (!ids.length) return
  const rows = await db
    .select()
    .from(schema.filamentSpools)
    .where(inArray(schema.filamentSpools.id, [...new Set(ids)].sort()))
    .orderBy(asc(schema.filamentSpools.id))
    .for('update')
  if (rows.length !== new Set(ids).size)
    throw new FilamentValidationError('A selected spool no longer exists.')
}
/** Caller holds the print row lock. Spools are always locked in UUID order. */
export async function reconcilePrintUsage(
  db: FilamentDb,
  printId: string,
  input: FilamentUsageInput[] | undefined,
  previousStatus: string,
  nextStatus: string,
  actorId?: string,
) {
  const previous = (await getPrintUsage(db, [printId])).get(printId) ?? []
  const next = input === undefined ? previous : combineUsage(input)
  await lockSpools(
    db,
    [...previous, ...next].map((row) => row.spoolId),
  )
  const spools = next.length
    ? await db
        .select({ spool: schema.filamentSpools, filament: schema.filaments })
        .from(schema.filamentSpools)
        .innerJoin(schema.filaments, eq(schema.filaments.id, schema.filamentSpools.filamentId))
        .where(
          inArray(
            schema.filamentSpools.id,
            next.map((row) => row.spoolId),
          ),
        )
    : []
  const usages: FilamentUsage[] = next.map((row) => {
    const old = previous.find((p) => p.spoolId === row.spoolId)
    if (old) return { ...old, grams: row.grams }
    const found = spools.find((s) => s.spool.id === row.spoolId)!
    if (found.spool.archivedAt || found.filament.archivedAt)
      throw new FilamentValidationError('Archived spools cannot be added to a print.')
    const f = found.filament
    return {
      ...row,
      costPerGram:
        found.spool.purchaseCost == null
          ? null
          : Number(
              (Number(found.spool.purchaseCost) / Number(found.spool.nominalWeightG)).toFixed(8),
            ),
      snapshot: {
        name: f.name,
        brand: f.brand,
        material: f.material,
        colorName: f.colorName,
        colorHex: f.colorHex,
        diameterMm: Number(f.diameterMm),
        nozzleTempC: number(f.nozzleTempC),
        bedTempC: number(f.bedTempC),
        spoolLabel: found.spool.label,
      },
    }
  })
  const changes: (typeof schema.filamentStockChanges.$inferInsert)[] = []
  const deductions = new Map<string, number>()
  for (const spoolId of new Set([...previous, ...usages].map((row) => row.spoolId))) {
    const before =
      previousStatus === 'in_progress'
        ? 0
        : (previous.find((row) => row.spoolId === spoolId)?.grams ?? 0)
    const after =
      nextStatus === 'in_progress' ? 0 : (usages.find((row) => row.spoolId === spoolId)?.grams ?? 0)
    const delta = Math.round((before - after) * 100) / 100
    if (delta < 0) deductions.set(spoolId, -delta)
    if (delta)
      changes.push({
        spoolId,
        amountG: String(delta),
        kind: delta < 0 ? 'consumption' : 'reversal',
        reason: delta < 0 ? 'Recorded print usage' : 'Print usage reversed or corrected',
        printRunId: printId,
        actorId,
      })
    if (delta) await spoolStockChanged(db, spoolId, delta)
  }
  if (deductions.size) {
    // The spool locks held above keep these balances stable while the usage is saved.
    const balances = await db
      .select({
        spoolId: schema.filamentStockChanges.spoolId,
        remainingG: sql<string>`sum(${schema.filamentStockChanges.amountG})`,
      })
      .from(schema.filamentStockChanges)
      .where(inArray(schema.filamentStockChanges.spoolId, [...deductions.keys()]))
      .groupBy(schema.filamentStockChanges.spoolId)
    const remaining = new Map(balances.map((row) => [row.spoolId, Number(row.remainingG)]))
    for (const [spoolId, grams] of deductions) {
      const available = remaining.get(spoolId) ?? 0
      if (grams <= available) continue
      const { name, spoolLabel } = usages.find((row) => row.spoolId === spoolId)!.snapshot
      const spool = spoolLabel ? `${name} (${spoolLabel})` : name
      throw new FilamentValidationError(
        `${spool} has only ${available.toLocaleString()} g remaining. Check the spool weight or adjust the filament used.`,
      )
    }
  }
  if (changes.length) await db.insert(schema.filamentStockChanges).values(changes)
  await db
    .delete(schema.printFilamentUsage)
    .where(eq(schema.printFilamentUsage.printRunId, printId))
  if (usages.length)
    await db.insert(schema.printFilamentUsage).values(
      usages.map((row) => ({
        printRunId: printId,
        spoolId: row.spoolId,
        grams: String(row.grams),
        snapshot: row.snapshot,
        costPerGram: row.costPerGram == null ? null : String(row.costPerGram),
      })),
    )
  return usages
}
