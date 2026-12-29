/**
 * API token scopes.
 *
 * Coarse on purpose, like the three roles: a scope says what kind of thing a
 * token may touch, and can() still decides whether its user may. Effective
 * permission is always (scope granted) AND can(user, action), so a token can
 * never do more than the person who made it, and narrowing a user's role
 * narrows every token they hold at once.
 *
 * Each scope lists the policy actions it covers and the least role that could
 * use it. The list of actions is what the route contracts are checked against:
 * a route may only require an action its scope covers.
 */

import { roleAtLeast, type Action, type Role } from '@pb/core/policy'

export interface ScopeDefinition {
  /** Shown beside the checkbox when a token is made. */
  description: string
  /** The policy actions a route may require under this scope. */
  actions: readonly Action[]
  /** The least role for which the scope does anything. */
  minRole: Role
}

export const SCOPES = {
  'library:read': {
    description: 'List libraries and their scan status.',
    actions: ['model:view'],
    minRole: 'viewer',
  },
  'library:write': {
    description: 'Create, change and remove libraries.',
    actions: ['library:manage'],
    minRole: 'admin',
  },
  'library:scan': {
    description: 'Start library scans.',
    actions: ['scan:trigger'],
    minRole: 'member',
  },
  'model:read': {
    description: 'Browse and download models, and read creators, collections, tags and search.',
    actions: ['model:view', 'file:download'],
    minRole: 'viewer',
  },
  'model:write': {
    description: 'Edit models, tags, collections and creators.',
    actions: ['model:edit', 'tag:edit', 'collection:edit', 'creator:edit'],
    minRole: 'member',
  },
  'model:delete': {
    description: 'Remove models.',
    actions: ['model:delete'],
    minRole: 'member',
  },
  'model:upload': {
    description: 'Upload files and import models from links.',
    actions: ['file:upload', 'model:create'],
    minRole: 'member',
  },
  'like:write': {
    description: 'Like and unlike models.',
    actions: ['like:toggle'],
    minRole: 'viewer',
  },
  'queue:read': {
    description: 'Read the print queue.',
    actions: ['model:view'],
    minRole: 'viewer',
  },
  'queue:write': {
    description: 'Add to the print queue, and work through it if your role allows.',
    actions: ['request:create', 'request:manage'],
    minRole: 'viewer',
  },
  'print:read': {
    description: 'Read print history and attached photos.',
    actions: ['model:view'],
    minRole: 'viewer',
  },
  'print:write': {
    description: 'Log, edit and delete prints, upload print photos and record printer maintenance.',
    // Maintenance is the same kind of note about what a printer did, open to the same role, and
    // a scope of its own would be missing from every token already in use.
    actions: ['print:log', 'maintenance:log', 'photo:create'],
    minRole: 'member',
  },
  'filament:read': {
    description: 'Read filaments and spools.',
    actions: ['filament:view'],
    minRole: 'viewer',
  },
  'filament:write': {
    description: 'Add, change and archive filaments and spools.',
    actions: ['filament:manage'],
    minRole: 'member',
  },
  'printer:read': {
    description:
      'List printers and, from member up, the maintenance they are due. Never their addresses or credentials.',
    actions: ['model:view', 'maintenance:log'],
    minRole: 'viewer',
  },
  'printer:send': {
    description: 'Send files to printers.',
    actions: ['printhost:send'],
    minRole: 'member',
  },
  'health:read': {
    description: 'Read library health problems.',
    actions: ['health:view'],
    minRole: 'member',
  },
  'health:write': {
    description: 'Ignore and resolve library health problems.',
    actions: ['problem:resolve'],
    minRole: 'member',
  },
  'user:read': {
    description: 'List accounts.',
    actions: ['user:manage'],
    minRole: 'admin',
  },
  'settings:read': {
    description: 'Read system settings.',
    actions: ['settings:manage'],
    minRole: 'admin',
  },
  'settings:write': {
    description: 'Change system settings.',
    actions: ['settings:manage'],
    minRole: 'admin',
  },
  'diagnostics:read': {
    description: 'Read the audit trail, logs and the debug report.',
    actions: ['diagnostics:view'],
    minRole: 'admin',
  },
  'webhook:manage': {
    description: 'Manage webhooks.',
    actions: ['webhook:manage'],
    minRole: 'admin',
  },
} as const satisfies Record<string, ScopeDefinition>

export type Scope = keyof typeof SCOPES

export const ALL_SCOPES = Object.keys(SCOPES) as Scope[]

export function isScope(value: unknown): value is Scope {
  return typeof value === 'string' && Object.hasOwn(SCOPES, value)
}

/** Scopes that do something for this role, in catalogue order. */
export function scopesForRole(role: Role | string | null | undefined): Scope[] {
  return ALL_SCOPES.filter((scope) => roleAtLeast(role as Role, SCOPES[scope].minRole))
}

/**
 * Named starting points for the create-token form. Each is cut down to what
 * the user's role allows when applied.
 */
export const SCOPE_PRESETS = {
  read: {
    label: 'Read only',
    scopes: ALL_SCOPES.filter((scope) => scope.endsWith(':read')),
  },
  clipper: {
    label: 'Browser clipper',
    scopes: ['library:read', 'model:upload'] as Scope[],
  },
  full: {
    label: 'Full access (as me)',
    scopes: ALL_SCOPES,
  },
} as const satisfies Record<string, { label: string; scopes: readonly Scope[] }>

export type ScopePreset = keyof typeof SCOPE_PRESETS

export function presetScopes(preset: ScopePreset, role: Role | string | null | undefined): Scope[] {
  const allowed = new Set(scopesForRole(role))
  return SCOPE_PRESETS[preset].scopes.filter((scope) => allowed.has(scope))
}
