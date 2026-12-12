/**
 * Plans legacy Unicode path corrections without modifying storage
 * or the database.
 *
 * Physical paths remain exact. NFC is used only to identify potential
 * legacy records created by earlier versions of PrintBench.
 */

export interface ExistingIdentity {
  id: string
  path: string
}

export interface DiscoveredIdentity {
  path: string
}

export interface UnicodeCorrection {
  id: string
  previousPath: string
  physicalPath: string
}

export function planUnicodeCorrections<E extends ExistingIdentity, D extends DiscoveredIdentity>(
  existing: readonly E[],
  discovered: readonly D[],
  corroborates: (previous: E, physical: D) => boolean,
  completeTraversal: boolean,
): UnicodeCorrection[] {
  if (!completeTraversal) return []

  const existingPaths = new Set(existing.map((row) => row.path))
  const discoveredPaths = new Set(discovered.map((row) => row.path))

  const existingByNfc = new Map<string, E[]>()
  const discoveredByNfc = new Map<string, D[]>()

  for (const row of existing) {
    const key = row.path.normalize('NFC')
    const bucket = existingByNfc.get(key) ?? []
    bucket.push(row)
    existingByNfc.set(key, bucket)
  }

  for (const row of discovered) {
    const key = row.path.normalize('NFC')
    const bucket = discoveredByNfc.get(key) ?? []
    bucket.push(row)
    discoveredByNfc.set(key, bucket)
  }

  const corrections: UnicodeCorrection[] = []

  for (const previous of existing) {
    const key = previous.path.normalize('NFC')

    // Earlier versions persisted NFC paths. Do not reinterpret an
    // already-corrected physical path as another legacy record.
    if (previous.path !== key) continue

    // An exact physical match takes precedence.
    if (discoveredPaths.has(previous.path)) continue

    const oldCandidates = existingByNfc.get(key) ?? []
    const newCandidates = discoveredByNfc.get(key) ?? []

    // Canonical equivalence alone cannot distinguish physical files.
    if (oldCandidates.length !== 1) continue
    if (newCandidates.length !== 1) continue

    const physical = newCandidates[0]!

    // Never replace another existing database identity.
    if (existingPaths.has(physical.path)) continue

    // Require corroborating evidence from the caller.
    if (!corroborates(previous, physical)) continue

    corrections.push({
      id: previous.id,
      previousPath: previous.path,
      physicalPath: physical.path,
    })
  }

  return corrections
}

/**
 * Honour legacy NFC exclusions without changing stored exclusion records.
 *
 * Exact physical matches take precedence. An unmatched legacy exclusion
 * may cover one equivalent physical path, but ambiguity must not cause
 * previously excluded models to be silently recreated.
 */
export function resolveUnicodeExclusions(
  stored: ReadonlySet<string>,
  discovered: readonly string[],
  completeTraversal: boolean,
): Set<string> {
  const effective = new Set(stored)
  const physicalPaths = new Set(discovered)
  const byNfc = new Map<string, string[]>()

  for (const physical of physicalPaths) {
    const key = physical.normalize('NFC')
    const bucket = byNfc.get(key) ?? []
    bucket.push(physical)
    byNfc.set(key, bucket)
  }

  for (const previous of stored) {
    if (physicalPaths.has(previous)) continue

    // Only reinterpret paths that could have been normalised by
    // the legacy scanner.
    if (previous !== previous.normalize('NFC')) continue

    const candidates = byNfc.get(previous) ?? []

    if (candidates.length === 0) continue

    if (!completeTraversal || candidates.length !== 1) {
      throw new Error(`Ambiguous legacy Unicode exclusion: ${previous}`)
    }

    effective.add(candidates[0]!)
  }

  return effective
}
