// @covers SCAN-003 SCAN-004
import { describe, expect, it } from 'vitest'
import { planUnicodeCorrections, resolveUnicodeExclusions } from './unicode-reconciliation'

const NFC = 'Osterb\u00e4r'
const NFD = 'Osterba\u0308r'

function existing(path: string, id = 'original-id', size = 84, mtimeMs = 1000) {
  return { id, path, size, mtimeMs }
}

function physical(path: string, size = 84, mtimeMs = 1000) {
  return { path, size, mtimeMs }
}

function sameMetadata(
  previous: ReturnType<typeof existing>,
  discovered: ReturnType<typeof physical>,
): boolean {
  return previous.size === discovered.size && previous.mtimeMs === discovered.mtimeMs
}

describe('legacy Unicode reconciliation', () => {
  it('preserves the original identity for a unique equivalent path', () => {
    expect(
      planUnicodeCorrections(
        [existing(`${NFC}.stl`)],
        [physical(`${NFD}.stl`)],
        sameMetadata,
        true,
      ),
    ).toEqual([
      {
        id: 'original-id',
        previousPath: `${NFC}.stl`,
        physicalPath: `${NFD}.stl`,
      },
    ])
  })

  it('preserves mixed normalization across path components', () => {
    expect(
      planUnicodeCorrections(
        [existing(`${NFC}/${NFC}.stl`)],
        [physical(`${NFC}/${NFD}.stl`)],
        sameMetadata,
        true,
      ),
    ).toEqual([
      {
        id: 'original-id',
        previousPath: `${NFC}/${NFC}.stl`,
        physicalPath: `${NFC}/${NFD}.stl`,
      },
    ])
  })

  it('preserves an exact NFC path', () => {
    expect(planUnicodeCorrections([existing(NFC)], [physical(NFC)], sameMetadata, true)).toEqual([])
  })

  it('preserves an already-corrected NFD path', () => {
    expect(planUnicodeCorrections([existing(NFD)], [physical(NFD)], sameMetadata, true)).toEqual([])
  })

  it('does not reinterpret an NFD record as a legacy NFC record', () => {
    expect(planUnicodeCorrections([existing(NFD)], [physical(NFC)], sameMetadata, true)).toEqual([])
  })

  it('does not merge distinct NFC and NFD physical files', () => {
    expect(
      planUnicodeCorrections([existing(NFC)], [physical(NFC), physical(NFD)], sameMetadata, true),
    ).toEqual([])
  })

  it('refuses an existing destination identity', () => {
    expect(
      planUnicodeCorrections(
        [existing(NFC, 'legacy-id'), existing(NFD, 'destination-id')],
        [physical(NFD)],
        sameMetadata,
        true,
      ),
    ).toEqual([])
  })

  it('refuses multiple equivalent discovered paths', () => {
    const composed = '\u00e9/\u00e9.stl'
    const first = 'e\u0301/\u00e9.stl'
    const second = '\u00e9/e\u0301.stl'

    expect(
      planUnicodeCorrections(
        [existing(composed)],
        [physical(first), physical(second)],
        sameMetadata,
        true,
      ),
    ).toEqual([])
  })

  it('refuses a size mismatch', () => {
    expect(
      planUnicodeCorrections(
        [existing(NFC, 'original-id', 84)],
        [physical(NFD, 134)],
        sameMetadata,
        true,
      ),
    ).toEqual([])
  })

  it('refuses a modification time mismatch', () => {
    expect(
      planUnicodeCorrections(
        [existing(NFC, 'original-id', 84, 1000)],
        [physical(NFD, 84, 2000)],
        sameMetadata,
        true,
      ),
    ).toEqual([])
  })

  it('does not reconcile after incomplete traversal', () => {
    expect(planUnicodeCorrections([existing(NFC)], [physical(NFD)], sameMetadata, false)).toEqual(
      [],
    )
  })

  it('does not interpret ordinary renames as Unicode corrections', () => {
    expect(
      planUnicodeCorrections(
        [existing('Old Dragon.stl')],
        [physical('New Dragon.stl')],
        sameMetadata,
        true,
      ),
    ).toEqual([])
  })

  it('does not reconcile a genuinely missing path', () => {
    expect(planUnicodeCorrections([existing(NFC)], [], sameMetadata, true)).toEqual([])
  })

  it('does not mutate its input records', () => {
    const before = Object.freeze(existing(NFC))
    const after = Object.freeze(physical(NFD))

    planUnicodeCorrections(Object.freeze([before]), Object.freeze([after]), sameMetadata, true)

    expect(before.path).toBe(NFC)
    expect(after.path).toBe(NFD)
  })

  it('is idempotent after applying a correction', () => {
    const discovered = [physical(NFD)]

    const first = planUnicodeCorrections([existing(NFC)], discovered, sameMetadata, true)

    expect(first).toHaveLength(1)

    const corrected = [existing(first[0]!.physicalPath)]

    expect(planUnicodeCorrections(corrected, discovered, sameMetadata, true)).toEqual([])
  })
})

describe('legacy Unicode exclusions', () => {
  it('honours an exact physical exclusion', () => {
    expect(resolveUnicodeExclusions(new Set([NFC]), [NFC], true)).toEqual(new Set([NFC]))
  })

  it('honours a unique equivalent legacy exclusion', () => {
    expect(resolveUnicodeExclusions(new Set([NFC]), [NFD], true)).toEqual(new Set([NFC, NFD]))
  })

  it('gives an exact exclusion precedence over aliases', () => {
    expect(resolveUnicodeExclusions(new Set([NFC]), [NFC, NFD], true)).toEqual(new Set([NFC]))
  })

  it('rejects ambiguous equivalent exclusions', () => {
    const composed = '\u00e9/\u00e9'
    const first = 'e\u0301/\u00e9'
    const second = '\u00e9/e\u0301'

    expect(() => resolveUnicodeExclusions(new Set([composed]), [first, second], true)).toThrow(
      'Ambiguous legacy Unicode exclusion',
    )
  })

  it('rejects uncertain reconciliation after incomplete traversal', () => {
    expect(() => resolveUnicodeExclusions(new Set([NFC]), [NFD], false)).toThrow(
      'Ambiguous legacy Unicode exclusion',
    )
  })

  it('does not reinterpret an existing NFD exclusion', () => {
    expect(resolveUnicodeExclusions(new Set([NFD]), [NFC], true)).toEqual(new Set([NFD]))
  })

  it('retains exclusions when the physical path is absent', () => {
    expect(resolveUnicodeExclusions(new Set([NFC]), ['Unrelated model'], true)).toEqual(
      new Set([NFC]),
    )
  })

  it('does not modify stored exclusions', () => {
    const stored = new Set([NFC])

    resolveUnicodeExclusions(stored, [NFD], true)

    expect(stored).toEqual(new Set([NFC]))
  })
})
