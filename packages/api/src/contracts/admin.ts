/**
 * Running the instance: accounts, settings, library health and diagnostics.
 *
 * Everything here but library health needs an admin. Health is a member's
 * business too, because members are the ones who fix what it finds.
 */

import { z } from 'zod'
import type { AuditCategory } from '@pb/core'
import type { ProblemKind, ProblemSeverity } from '@pb/core/health'
import { allOf, defineContract } from '../contract'
import { pageQuerySchema, pageSchema } from '../pagination'
import { queryBoolean } from './common'

/* ------------------------------------------------------------------ *
 * Users
 * ------------------------------------------------------------------ */

export const userSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    email: z.string(),
    role: z.enum(['admin', 'member', 'viewer']),
    /** Suspended: cannot sign in, and their API tokens stop working. */
    banned: z.boolean(),
    createdAt: z.iso.datetime(),
    /** The latest sign-in activity or API token use still on record. */
    lastSeenAt: z.iso.datetime().nullable(),
  })
  .meta({ id: 'User' })

const users = { scope: 'user:read', action: 'user:manage' } as const

export const listUsers = defineContract({
  id: 'listUsers',
  method: 'GET',
  path: '/users',
  tag: 'Users',
  summary: 'List accounts',
  description: 'Ordered by name. Accounts are managed in Admin → Users, not over the API.',
  access: users,
  query: pageQuerySchema,
  response: pageSchema(userSchema),
})

export const getUser = defineContract({
  id: 'getUser',
  method: 'GET',
  path: '/users/{id}',
  tag: 'Users',
  summary: 'Get an account',
  access: users,
  // Account ids are better-auth's own strings, not UUIDs.
  params: z.object({ id: z.string().min(1).max(100) }),
  response: userSchema,
})

/* ------------------------------------------------------------------ *
 * Settings
 * ------------------------------------------------------------------ */

const settingsFields = {
  siteName: z.string().trim().min(1).max(60),
  /** Whether share links can be made for models. */
  publicSharing: z.boolean(),
  /** The role new accounts start with. Never admin. */
  defaultRole: z.enum(['viewer', 'member']),
  /** Days a model may be missing from disk before it is removed. */
  missingGraceDays: z.number().int().min(1).max(365),
  /** Bytes; larger files are not shown in the 3D viewer. */
  viewerMaxBytes: z.number().int(),
  trackMetadataProblems: z.boolean(),
  writeSidecars: z.boolean(),
  /** 0 keeps the audit trail forever. */
  auditRetentionDays: z.number().int().min(0).max(3650),
  logRetentionDays: z.number().int().min(1).max(90),
  updateChecks: z.boolean(),
  /** 0 means no limit. */
  apiTokenMaxLifetimeDays: z.number().int().min(0).max(3650),
  apiTokenAllowNonExpiring: z.boolean(),
  apiRequestsPerMinute: z.number().int().min(10).max(100_000),
  /** Whether webhooks may go to private network addresses. Metadata addresses never may. */
  webhookAllowPrivateNetworks: z.boolean(),
  /** Days camera pictures are kept when their print job is not attached to a logged print. */
  cameraSnapshotRetentionDays: z.number().int().min(1).max(365),
  /** What new queue references start with: PB gives PB-001. Existing ones keep theirs. */
  queueReferencePrefix: z.string().regex(/^[A-Za-z0-9]{1,8}$/, '1 to 8 letters or numbers'),
  /** Used by cost estimates, in the instance's own currency. 0 means not set. */
  electricityPricePerKwh: z.number().min(0).max(100_000),
  /** Average watts a printer draws over a print; where cost estimates start from. */
  printerPowerWatts: z.number().int().min(1).max(20_000),
}

export const settingsSchema = z.object(settingsFields).meta({ id: 'Settings' })

const settingKeys = Object.keys(settingsFields) as [
  keyof typeof settingsFields,
  ...(keyof typeof settingsFields)[],
]

export const getSettings = defineContract({
  id: 'getSettings',
  method: 'GET',
  path: '/settings',
  tag: 'Settings',
  summary: 'Read system settings',
  description:
    'Values in force, defaults included. On a demo instance some are fixed, whatever is stored.',
  access: { scope: 'settings:read', action: 'settings:manage' },
  response: settingsSchema,
})

export const updateSettings = defineContract({
  id: 'updateSettings',
  method: 'PATCH',
  path: '/settings',
  tag: 'Settings',
  summary: 'Change system settings',
  description:
    'Only the settings sent change. Every value is checked before any is saved, so one bad ' +
    'value changes nothing. Returns the settings in force afterwards.',
  access: { scope: 'settings:write', action: 'settings:manage' },
  bodyExample: { updateChecks: true },
  body: settingsSchema.partial(),
  response: settingsSchema,
  audited: true,
})

export const resetSetting = defineContract({
  id: 'resetSetting',
  method: 'DELETE',
  path: '/settings/{key}',
  tag: 'Settings',
  summary: 'Put a setting back to its default',
  access: { scope: 'settings:write', action: 'settings:manage' },
  params: z.object({ key: z.enum(settingKeys) }),
  response: settingsSchema,
  audited: true,
})

/* ------------------------------------------------------------------ *
 * Library health
 * ------------------------------------------------------------------ */

export const problemKinds = allOf<ProblemKind>()([
  'missing',
  'empty',
  'duplicate_digest',
  'no_license',
  'no_creator',
  'no_image',
  'no_tags',
  'nested_model',
  'unparseable',
  'duplicate_model',
])
export const problemSeverities = allOf<ProblemSeverity>()(['info', 'warning', 'danger'])

export const healthProblemSchema = z
  .object({
    id: z.uuid(),
    /** More kinds may be added. */
    kind: z.enum(problemKinds),
    severity: z.enum(problemSeverities),
    model: z.object({ publicId: z.string(), name: z.string() }).nullable(),
    file: z.object({ id: z.uuid(), filename: z.string().nullable() }).nullable(),
    libraryName: z.string().nullable(),
    /** Kind-specific facts, such as the other copies of a duplicate. */
    detail: z.unknown(),
    ignored: z.boolean(),
    createdAt: z.iso.datetime(),
  })
  .meta({ id: 'HealthProblem' })

const healthRead = { scope: 'health:read', action: 'health:view' } as const
const healthWrite = { scope: 'health:write', action: 'problem:resolve' } as const

export const listProblems = defineContract({
  id: 'listProblems',
  method: 'GET',
  path: '/problems',
  tag: 'Health',
  summary: 'List open library health problems',
  description: 'Worst first, then oldest. Ignored problems are left out unless `ignored=true`.',
  access: healthRead,
  query: pageQuerySchema.extend({
    libraryId: z.uuid().optional(),
    kind: z.enum(problemKinds).optional(),
    severity: z.enum(problemSeverities).optional(),
    ignored: queryBoolean.optional(),
  }),
  response: pageSchema(healthProblemSchema),
})

export const getProblemSummary = defineContract({
  id: 'getProblemSummary',
  method: 'GET',
  path: '/problems/summary',
  tag: 'Health',
  summary: 'How many problems of each kind are open',
  access: healthRead,
  query: z.object({ libraryId: z.uuid().optional() }),
  response: z.object({
    data: z.array(
      z.object({
        kind: z.enum(problemKinds),
        severity: z.enum(problemSeverities),
        open: z.number().int(),
        ignored: z.number().int(),
      }),
    ),
  }),
})

const problemIds = z.object({ ids: z.array(z.uuid()).min(1).max(500) })
const changed = z.object({ changed: z.number().int() })

export const ignoreProblems = defineContract({
  id: 'ignoreProblems',
  method: 'POST',
  path: '/problems/ignore',
  tag: 'Health',
  summary: 'Ignore problems',
  description:
    'Send `ids`, or `kind` to ignore every open problem of that kind in every library. ' +
    'Ignored problems stay out of the list until un-ignored.',
  access: healthWrite,
  bodyExample: { ids: ['8f14e45f-ceea-467f-a8d4-3c2b1a0f9e87'] },
  body: z.union([problemIds, z.object({ kind: z.enum(problemKinds) })]),
  response: changed,
  audited: true,
})

export const unignoreProblems = defineContract({
  id: 'unignoreProblems',
  method: 'POST',
  path: '/problems/unignore',
  tag: 'Health',
  summary: 'Stop ignoring problems',
  access: healthWrite,
  bodyExample: { ids: ['8f14e45f-ceea-467f-a8d4-3c2b1a0f9e87'] },
  body: problemIds,
  response: changed,
  audited: true,
})

export const resolveProblems = defineContract({
  id: 'resolveProblems',
  method: 'POST',
  path: '/problems/resolve',
  tag: 'Health',
  summary: 'Mark problems resolved',
  description:
    'For problems fixed outside PrintBench. One still true is raised again by the next ' +
    'health check.',
  access: healthWrite,
  bodyExample: { ids: ['8f14e45f-ceea-467f-a8d4-3c2b1a0f9e87'] },
  body: problemIds,
  response: changed,
  audited: true,
})

/* ------------------------------------------------------------------ *
 * Diagnostics
 * ------------------------------------------------------------------ */

export const auditCategories = allOf<AuditCategory>()([
  'auth',
  'user',
  'model',
  'library',
  'storage',
  'creator',
  'tag',
  'collection',
  'project',
  'print',
  'request',
  'printer',
  'settings',
  'integration',
  'token',
  'webhook',
  'health',
  'maintenance',
  'diagnostics',
  'backup',
])

const diagnostics = { scope: 'diagnostics:read', action: 'diagnostics:view' } as const

export const auditEventSchema = z
  .object({
    id: z.uuid(),
    occurredAt: z.iso.datetime(),
    /** E.g. `model.updated`. New actions are added over time. */
    action: z.string(),
    /** What the action means, in words. */
    label: z.string(),
    outcome: z.enum(['success', 'failure']),
    actor: z.object({
      /** `user`, `system` or `anonymous`. */
      type: z.string(),
      id: z.string().nullable(),
      name: z.string().nullable(),
    }),
    target: z
      .object({
        type: z.string().nullable(),
        id: z.string().nullable(),
        label: z.string().nullable(),
      })
      .nullable(),
    /** Action-specific facts. Calls over the API carry `via: "api"` and the `tokenId`. */
    detail: z.unknown(),
    /** The network address the request came from, when there was one. */
    fromAddress: z.string().nullable(),
    /** `web` or `worker`. */
    source: z.string(),
  })
  .meta({ id: 'AuditEvent' })

export const listAuditEvents = defineContract({
  id: 'listAuditEvents',
  method: 'GET',
  path: '/audit-events',
  tag: 'Diagnostics',
  summary: 'Read the audit trail',
  description:
    'Newest first. `format=csv` answers with the same events as a CSV file (up to 5,000, ' +
    'ignoring `cursor` and `limit`), in the shape the admin page exports.',
  access: diagnostics,
  query: pageQuerySchema.extend({
    /** The part of `action` before the dot. */
    category: z.enum(auditCategories).optional(),
    action: z.string().max(100).optional(),
    actorId: z.string().max(100).optional(),
    outcome: z.enum(['success', 'failure']).optional(),
    since: z.iso.datetime({ offset: true }).optional(),
    until: z.iso.datetime({ offset: true }).optional(),
    q: z.string().max(200).optional(),
    format: z.enum(['json', 'csv']).default('json'),
  }),
  response: pageSchema(auditEventSchema),
})

export const logEntrySchema = z
  .object({
    id: z.number().int(),
    at: z.iso.datetime(),
    /** `debug`, `info`, `warn` or `error`. */
    level: z.string(),
    /** `web` or `worker`. */
    process: z.string(),
    scope: z.string().nullable(),
    message: z.string(),
  })
  .meta({ id: 'LogEntry' })

export const listLogs = defineContract({
  id: 'listLogs',
  method: 'GET',
  path: '/logs',
  tag: 'Diagnostics',
  summary: 'Read the application log',
  description:
    'Newest first, from both processes. `level` gives that level and anything more severe. ' +
    'Secrets are redacted before lines are stored.',
  access: diagnostics,
  query: pageQuerySchema.extend({
    process: z.enum(['web', 'worker']).optional(),
    level: z.enum(['debug', 'info', 'warn', 'error']).optional(),
    q: z.string().max(200).optional(),
  }),
  response: pageSchema(logEntrySchema),
})

export const getDebugReport = defineContract({
  id: 'getDebugReport',
  method: 'GET',
  path: '/debug-report',
  tag: 'Diagnostics',
  summary: 'The debug report',
  description:
    'What the admin page offers to share when reporting a bug: versions, host, database, ' +
    'configuration flags, libraries, queues, counts and recent errors, with secrets and ' +
    'paths already redacted. `format=markdown` answers with the same report as Markdown, ' +
    'ready to paste into an issue. Sections may be added.',
  access: diagnostics,
  query: z.object({ format: z.enum(['json', 'markdown']).default('json') }),
  response: z.object({
    generatedAt: z.iso.datetime(),
    app: z.unknown(),
    processes: z.unknown(),
    host: z.unknown(),
    database: z.unknown(),
    config: z.unknown(),
    dataDir: z.unknown(),
    libraries: z.unknown(),
    counts: z.unknown(),
    users: z.unknown(),
    derived: z.unknown(),
    queues: z.unknown(),
    problems: z.unknown(),
    settings: z.unknown(),
    recentErrors: z.unknown(),
    /** Sections that could not be collected, and why. */
    failures: z.record(z.string(), z.string()),
  }),
})
