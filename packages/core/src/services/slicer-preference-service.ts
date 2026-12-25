/**
 * Which slicers a person wants in their "Open in…" menu.
 *
 * The list of supported slicers keeps growing and most people use one or two.
 * This only narrows the menu: every supported slicer stays available to pick.
 */

import { eq } from 'drizzle-orm'
import { schema, type Database } from '@pb/db'
import { SLICERS, type SlicerId } from './slicers'

/**
 * The slicers someone picked, or an empty list when they have not picked any.
 *
 * Ids this version does not know are dropped, so removing a slicer cannot leave
 * someone whose only choice it was with an empty menu: they are back to all.
 */
export async function getPreferredSlicers(db: Database, userId: string): Promise<SlicerId[]> {
  const rows = await db
    .select({ slicers: schema.userPreferences.slicers })
    .from(schema.userPreferences)
    .where(eq(schema.userPreferences.userId, userId))
    .limit(1)
  return knownSlicers(rows[0]?.slicers ?? [])
}

/** Saves the choice and returns what was kept. An empty list goes back to offering all. */
export async function setPreferredSlicers(
  db: Database,
  userId: string,
  ids: readonly string[],
): Promise<SlicerId[]> {
  const slicers = knownSlicers(ids)
  const updatedAt = new Date()
  await db
    .insert(schema.userPreferences)
    .values({ userId, slicers, updatedAt })
    .onConflictDoUpdate({
      target: schema.userPreferences.userId,
      set: { slicers, updatedAt },
    })
  return slicers
}

function knownSlicers(ids: readonly string[]): SlicerId[] {
  return SLICERS.filter((slicer) => ids.includes(slicer.id)).map((slicer) => slicer.id)
}
