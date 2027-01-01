import { sql } from 'drizzle-orm'
import type { Database } from '@pb/db'
import { isDemoMode } from '../config/demo'
import { emitEvent } from '../webhooks/emit'

/**
 * Site-wide settings.
 *
 * Deliberately small. Every setting is a decision someone has to understand,
 * and a settings page with forty switches is how a self-hosted app becomes
 * unconfigurable — the reference application's is a good warning. Anything
 * belonging to one library lives on the library, not here.
 *
 * Stored as jsonb keyed by name, and always read through this module so the
 * defaults live in exactly one place. A missing row means "the default", which
 * is what makes a fresh install work with an empty table.
 */

export interface Settings {
  /** Shown in the header and the browser title. */
  siteName: string
  /**
   * Whether a signed-out visitor can view models shared by link.
   * Off by default: sharing should be a decision, not a discovery.
   */
  publicSharing: boolean
  /** Roles below this cannot see the library at all. Reserved for later SSO work. */
  defaultRole: 'viewer' | 'member'
  /** Days a missing model is kept before it can be hard-deleted. */
  missingGraceDays: number
  /** Refuse to load a mesh larger than this in the browser viewer. */
  viewerMaxBytes: number
  /** Raise metadata-completeness problems (no licence, no tags, and so on). */
  trackMetadataProblems: boolean
  /** Write .printbench.json into managed libraries as metadata changes. */
  writeSidecars: boolean
  /** Days the audit trail is kept. Zero keeps it forever. */
  auditRetentionDays: number
  /** Days captured application logs are kept. */
  logRetentionDays: number
  /**
   * Ask GitHub whether a newer PrintBench has been released.
   *
   * On by default: an instance nobody tells about a security release is worse
   * than one that reads a public release feed every few hours. It sends
   * nothing about this instance, and an admin who wants it talking to nothing
   * at all can turn it off here.
   */
  updateChecks: boolean
  /**
   * Longest lifetime, in days, a new API token may be given. Zero lifts the
   * cap. Lowering it does not shorten tokens that already exist.
   */
  apiTokenMaxLifetimeDays: number
  /** Whether a new API token may be made that never expires. */
  apiTokenAllowNonExpiring: boolean
  /** Requests each API token may make per minute before being told to wait. */
  apiRequestsPerMinute: number
  /**
   * Whether webhooks may be sent to private network addresses (a LAN Home
   * Assistant, n8n on the same box). On by default because PrintBench is
   * self-hosted and that is where most receivers live. Link-local and cloud
   * metadata addresses are refused either way.
   */
  webhookAllowPrivateNetworks: boolean
  /**
   * Days camera pictures from a print job are kept when nobody attaches the job
   * to a logged print. Pictures attached to a print stay with it.
   */
  cameraSnapshotRetentionDays: number
  /**
   * What new print requests are numbered with: PB gives PB-001. Requests that
   * already have a reference keep it.
   */
  queueReferencePrefix: string
  /**
   * What a kilowatt-hour costs, in the instance's one currency. Zero means not
   * set, and cost estimates then ask for it.
   */
  electricityPricePerKwh: number
  /** Average watts a printer draws over a print, where estimates start from. */
  printerPowerWatts: number
}

export const DEFAULT_SETTINGS: Settings = {
  siteName: 'PrintBench',
  publicSharing: false,
  defaultRole: 'viewer',
  missingGraceDays: 30,
  viewerMaxBytes: 150 * 1024 * 1024,
  trackMetadataProblems: true,
  writeSidecars: true,
  auditRetentionDays: 365,
  logRetentionDays: 14,
  updateChecks: true,
  apiTokenMaxLifetimeDays: 365,
  // Off by default: a forgotten integration's token should die on its own.
  apiTokenAllowNonExpiring: false,
  apiRequestsPerMinute: 600,
  webhookAllowPrivateNetworks: true,
  cameraSnapshotRetentionDays: 14,
  queueReferencePrefix: 'PB',
  electricityPricePerKwh: 0,
  // About what a desktop printer with a heated bed averages over a PLA print.
  printerPowerWatts: 120,
}

export class SettingsValidationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'SettingsValidationError'
  }
}

/**
 * Range-checks and coerces one setting.
 *
 * Values arrive from a form and go into jsonb, which will accept anything at
 * all — so this is the only thing standing between a typo and a grace period
 * of zero days quietly deleting a NAS full of metadata.
 */
export function validate<K extends keyof Settings>(key: K, value: unknown): Settings[K] {
  switch (key) {
    case 'siteName': {
      const name = String(value ?? '').trim()
      if (!name) throw new SettingsValidationError('The site needs a name.')
      if (name.length > 60) throw new SettingsValidationError('Keep the name under 60 characters.')
      return name as Settings[K]
    }

    case 'publicSharing':
    case 'trackMetadataProblems':
    case 'writeSidecars':
    case 'updateChecks':
    case 'apiTokenAllowNonExpiring':
    case 'webhookAllowPrivateNetworks':
      return Boolean(value) as Settings[K]

    case 'apiTokenMaxLifetimeDays': {
      const days = Number(value)
      if (!Number.isFinite(days) || days < 0 || days > 3650) {
        throw new SettingsValidationError(
          'Allow tokens to live between 1 and 3650 days, or 0 for no limit.',
        )
      }
      return Math.round(days) as Settings[K]
    }

    case 'apiRequestsPerMinute': {
      const requests = Number(value)
      if (!Number.isFinite(requests) || requests < 10 || requests > 100_000) {
        throw new SettingsValidationError(
          'Allow between 10 and 100,000 API requests per minute per token.',
        )
      }
      return Math.round(requests) as Settings[K]
    }

    case 'defaultRole': {
      if (value !== 'viewer' && value !== 'member') {
        // Never admin: a default that grants administration is a mistake
        // nobody notices until it matters.
        throw new SettingsValidationError('New accounts can default to viewer or member only.')
      }
      return value as Settings[K]
    }

    case 'missingGraceDays': {
      const days = Number(value)
      if (!Number.isFinite(days) || days < 1 || days > 365) {
        throw new SettingsValidationError('The grace period must be between 1 and 365 days.')
      }
      return Math.round(days) as Settings[K]
    }

    case 'auditRetentionDays': {
      const days = Number(value)
      if (!Number.isFinite(days) || days < 0 || days > 3650) {
        throw new SettingsValidationError(
          'Keep the audit trail for between 1 and 3650 days, or 0 to keep it forever.',
        )
      }
      return Math.round(days) as Settings[K]
    }

    case 'logRetentionDays': {
      const days = Number(value)
      if (!Number.isFinite(days) || days < 1 || days > 90) {
        throw new SettingsValidationError('Logs can be kept for between 1 and 90 days.')
      }
      return Math.round(days) as Settings[K]
    }

    case 'cameraSnapshotRetentionDays': {
      const days = Number(value)
      if (!Number.isFinite(days) || days < 1 || days > 365) {
        throw new SettingsValidationError(
          'Keep unattached camera pictures for between 1 and 365 days.',
        )
      }
      return Math.round(days) as Settings[K]
    }

    case 'queueReferencePrefix': {
      const prefix = String(value ?? '')
        .trim()
        .toUpperCase()
      // No separators: the hyphen before the number is what tells them apart.
      if (!/^[A-Z0-9]{1,8}$/.test(prefix)) {
        throw new SettingsValidationError(
          'The reference prefix must be 1 to 8 letters or numbers, like PB.',
        )
      }
      return prefix as Settings[K]
    }

    case 'electricityPricePerKwh': {
      const price = Number(value)
      if (!Number.isFinite(price) || price < 0 || price > 100_000) {
        throw new SettingsValidationError(
          'The electricity price must be between 0 and 100,000 per kWh. Use 0 to leave it unset.',
        )
      }
      // Not rounded to cents: tariffs are quoted to a fraction of one.
      return price as Settings[K]
    }

    case 'printerPowerWatts': {
      const watts = Number(value)
      if (!Number.isFinite(watts) || watts < 1 || watts > 20_000) {
        throw new SettingsValidationError('Printer power must be between 1 and 20,000 watts.')
      }
      return Math.round(watts) as Settings[K]
    }

    case 'viewerMaxBytes': {
      const bytes = Number(value)
      if (!Number.isFinite(bytes) || bytes < 1024 * 1024) {
        throw new SettingsValidationError('The viewer limit must be at least 1 MB.')
      }
      if (bytes > 4 * 1024 * 1024 * 1024) {
        throw new SettingsValidationError('The viewer limit must be under 4 GB.')
      }
      return Math.round(bytes) as Settings[K]
    }

    default:
      throw new SettingsValidationError(`Unknown setting: ${String(key)}`)
  }
}

/**
 * Every setting, with defaults filled in.
 *
 * A stored value that no longer validates is discarded in favour of the
 * default rather than thrown: a bad row written by an older version must not
 * make the whole instance unbootable.
 */
export async function getSettings(db: Database): Promise<Settings> {
  const rows = await db.execute<{ key: string; value: unknown }>(
    sql`SELECT key, value FROM settings`,
  )

  const settings = { ...DEFAULT_SETTINGS }
  for (const row of rows.rows) {
    if (!(row.key in DEFAULT_SETTINGS)) continue
    const key = row.key as keyof Settings
    try {
      // jsonb round-trips scalars, so a stored string arrives as a string.
      ;(settings as Record<string, unknown>)[key] = validate(key, row.value)
    } catch {
      // Keep the default and carry on.
    }
  }
  return isDemoMode() ? { ...settings, ...DEMO_LOCKED_SETTINGS } : settings
}

/**
 * Settings a demo visitor sees but cannot change.
 *
 * Public sharing would host visitors' uploads on the demo's domain, update
 * checks are outbound calls nobody there needs, sidecars would write into the
 * read-only shop window, and the site name is shown to every other visitor.
 * Everything else stays editable: trying the settings is part of the demo.
 */
export const DEMO_LOCKED_SETTINGS = {
  siteName: 'PrintBench Demo',
  publicSharing: false,
  updateChecks: false,
  writeSidecars: false,
} as const satisfies Partial<Settings>

export async function getSetting<K extends keyof Settings>(
  db: Database,
  key: K,
): Promise<Settings[K]> {
  return (await getSettings(db))[key]
}

/** Writes a partial update, validating each value first. */
export async function updateSettings(db: Database, patch: Partial<Settings>): Promise<Settings> {
  const entries = Object.entries(patch).filter(
    ([key]) => key in DEFAULT_SETTINGS && !(isDemoMode() && key in DEMO_LOCKED_SETTINGS),
  )

  // Validate everything before writing anything, so a form with one bad field
  // does not half-apply.
  const validated = entries.map(
    ([key, value]) => [key, validate(key as keyof Settings, value)] as const,
  )

  for (const [key, value] of validated) {
    await db.execute(sql`
      INSERT INTO settings (key, value, updated_at)
      VALUES (${key}, ${JSON.stringify(value)}::jsonb, now())
      ON CONFLICT (key) DO UPDATE SET value = excluded.value, updated_at = now()`)
  }
  if (validated.length > 0) {
    await emitEvent(db, 'settings.updated', {
      id: 'settings',
      href: '/api/v1/settings',
      changed: validated.map(([key]) => key),
    })
  }

  return getSettings(db)
}

/** Drops a setting so it falls back to its default. */
export async function resetSetting(db: Database, key: keyof Settings): Promise<void> {
  await db.execute(sql`DELETE FROM settings WHERE key = ${key}`)
  await emitEvent(db, 'settings.updated', {
    id: 'settings',
    href: '/api/v1/settings',
    changed: [key],
    reset: true,
  })
}
