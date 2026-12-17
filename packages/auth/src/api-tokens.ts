/**
 * API tokens: minting, listing, revoking and resolving them.
 *
 * A token acts as its user, narrowed by its scopes. The user's role is read
 * on every request rather than stored with the token, so a demotion or a ban
 * applies to all of their tokens at once.
 *
 * Tokens are 32 random bytes, so a plain SHA-256 is the right storage: there
 * is nothing to brute-force, and lookup by hash needs no per-row salt.
 *
 * Exported on its own subpath: the worker and scripts can import it without
 * the package root's Next request APIs.
 */

import { createHash, randomBytes, timingSafeEqual } from 'node:crypto'
import { and, desc, eq, inArray, isNull } from 'drizzle-orm'
import { scopesForRole, isScope, type Scope } from '@pb/api/scopes'
import { demoConfig, type Settings } from '@pb/core'
import { schema, type Database } from '@pb/db'

const { apiTokens, user } = schema

/** New API tokens. */
export const API_TOKEN_PREFIX = 'pb_pat_'
/**
 * Browser clipper tokens. Kept as their own prefix because the released
 * extension checks for it before saving a token.
 */
export const CLIPPER_TOKEN_PREFIX = 'pb_clip_'

const TOKEN_PATTERN = /^Bearer (pb_(?:pat|clip)_[A-Za-z0-9_-]{43})$/i
const DISPLAY_LENGTH = 12

export const TOKEN_EXPIRY_CHOICES = ['30', '90', '365', 'never'] as const
export type TokenExpiryChoice = (typeof TOKEN_EXPIRY_CHOICES)[number]

export class ApiTokenError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'ApiTokenError'
  }
}

export function hashToken(token: string): string {
  return createHash('sha256').update(token).digest('hex')
}

/** Whether a string has the shape of a token PrintBench mints. */
export function isWellFormedApiToken(token: string): boolean {
  return TOKEN_PATTERN.test(`Bearer ${token}`)
}

/** Marks the token the demo reset writes, so it can find and replace its own. */
export const DEMO_REVIEW_CREATED_VIA = 'demo-review'

/**
 * What App Review's token may do on the demo: everything Pocket offers a
 * member, except sending to a printer, which a demo refuses anyway.
 */
export const DEMO_REVIEW_SCOPES: readonly Scope[] = [
  'library:read',
  'model:read',
  'model:write',
  'model:delete',
  'model:upload',
  'like:write',
  'queue:read',
  'queue:write',
  'print:read',
  'print:write',
  'filament:read',
  'filament:write',
  'printer:read',
]

/**
 * Whether a demo lets this request's token through.
 *
 * Only the configured review token: visitors cannot mint tokens, and one
 * minted before the instance became a demo must stay refused. Compared by
 * hash in constant time, as the token is a secret the login page does not show.
 */
export function demoAcceptsApiToken(authorization: string | null): boolean {
  const expected = demoConfig().reviewToken
  const presented = authorization?.match(TOKEN_PATTERN)?.[1]
  if (!expected || !presented) return false
  return timingSafeEqual(
    Buffer.from(hashToken(presented), 'hex'),
    Buffer.from(hashToken(expected), 'hex'),
  )
}

const summary = {
  id: apiTokens.id,
  name: apiTokens.name,
  displayPrefix: apiTokens.displayPrefix,
  scopes: apiTokens.scopes,
  createdAt: apiTokens.createdAt,
  expiresAt: apiTokens.expiresAt,
  lastUsedAt: apiTokens.lastUsedAt,
  lastUsedIp: apiTokens.lastUsedIp,
  createdVia: apiTokens.createdVia,
}

export type ApiTokenSummary = Omit<Awaited<ReturnType<typeof listApiTokens>>[number], 'scopes'> & {
  scopes: Scope[]
}

/** Which expiry choices the admin policy allows right now. */
export function allowedExpiryChoices(
  settings: Pick<Settings, 'apiTokenMaxLifetimeDays' | 'apiTokenAllowNonExpiring'>,
): TokenExpiryChoice[] {
  const max = settings.apiTokenMaxLifetimeDays
  return TOKEN_EXPIRY_CHOICES.filter((choice) =>
    choice === 'never' ? settings.apiTokenAllowNonExpiring : max === 0 || Number(choice) <= max,
  )
}

/** The expiry date for a choice, or throws if the policy does not allow it. */
export function expiryFor(
  choice: TokenExpiryChoice,
  settings: Pick<Settings, 'apiTokenMaxLifetimeDays' | 'apiTokenAllowNonExpiring'>,
  now = new Date(),
): Date | null {
  if (!allowedExpiryChoices(settings).includes(choice)) {
    throw new ApiTokenError(
      choice === 'never'
        ? 'Tokens that never expire are turned off on this instance.'
        : 'That lifetime is longer than this instance allows.',
    )
  }
  if (choice === 'never') return null
  return new Date(now.getTime() + Number(choice) * 24 * 60 * 60 * 1000)
}

export interface NewApiToken {
  userId: string
  /** The user's current role: scopes beyond it are refused, not silently dropped. */
  role: string | null | undefined
  name: string
  scopes: readonly string[]
  expiresAt: Date | null
  prefix?: typeof API_TOKEN_PREFIX | typeof CLIPPER_TOKEN_PREFIX
  createdVia?: string
}

/** Mints a token. The plaintext is returned once and never stored. */
export async function createApiToken(db: Database, input: NewApiToken) {
  const name = input.name.trim()
  if (!name || name.length > 80) throw new ApiTokenError('Name the token in 1 to 80 characters.')

  const scopes = [...new Set(input.scopes)]
  if (scopes.length === 0) throw new ApiTokenError('Choose at least one scope.')
  const allowed = new Set(scopesForRole(input.role))
  for (const scope of scopes) {
    if (!isScope(scope)) throw new ApiTokenError(`Unknown scope: ${scope}`)
    if (!allowed.has(scope)) {
      throw new ApiTokenError(`Your role cannot use the ${scope} scope.`)
    }
  }

  const token = (input.prefix ?? API_TOKEN_PREFIX) + randomBytes(32).toString('base64url')
  const [entry] = await db
    .insert(apiTokens)
    .values({
      userId: input.userId,
      name,
      displayPrefix: token.slice(0, DISPLAY_LENGTH),
      tokenHash: hashToken(token),
      scopes,
      expiresAt: input.expiresAt,
      createdVia: input.createdVia ?? 'ui',
    })
    .returning(summary)
  return { token, entry: entry! as ApiTokenSummary }
}

/**
 * A user's tokens that have not been revoked, newest first. Expired ones are
 * included so the owner can see why an integration stopped.
 */
export function listApiTokens(
  db: Database,
  userId: string,
  options: { createdVia?: readonly string[] } = {},
) {
  return db
    .select(summary)
    .from(apiTokens)
    .where(
      and(
        eq(apiTokens.userId, userId),
        isNull(apiTokens.revokedAt),
        options.createdVia ? inArray(apiTokens.createdVia, [...options.createdVia]) : undefined,
      ),
    )
    .orderBy(desc(apiTokens.createdAt))
}

/** Revokes one of the user's own tokens. Returns its name, or null if they hold none by that id. */
export async function revokeApiToken(
  db: Database,
  userId: string,
  id: string,
): Promise<{ name: string } | null> {
  const [entry] = await db
    .update(apiTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(apiTokens.id, id), eq(apiTokens.userId, userId), isNull(apiTokens.revokedAt)))
    .returning({ name: apiTokens.name })
  return entry ?? null
}

/**
 * Every live token on the instance with its owner, newest first, for the
 * admin's API page. The caller checks 'user:manage'.
 */
export function listAllApiTokens(db: Database) {
  return db
    .select({
      ...summary,
      owner: { id: user.id, name: user.name, email: user.email, role: user.role },
    })
    .from(apiTokens)
    .innerJoin(user, eq(user.id, apiTokens.userId))
    .where(isNull(apiTokens.revokedAt))
    .orderBy(desc(apiTokens.createdAt))
}

/**
 * Revokes anyone's token: an admin cutting off a leaked or abandoned
 * integration. The caller checks 'user:manage'. Returns the token's name and
 * owner, or null if no live token has that id.
 */
export async function revokeAnyApiToken(
  db: Database,
  id: string,
): Promise<{ name: string; userId: string } | null> {
  const [entry] = await db
    .update(apiTokens)
    .set({ revokedAt: new Date() })
    .where(and(eq(apiTokens.id, id), isNull(apiTokens.revokedAt)))
    .returning({ name: apiTokens.name, userId: apiTokens.userId })
  return entry ?? null
}

const DAY_MS = 24 * 60 * 60 * 1000

/**
 * Why a token would not be allowed if it were made today, or an empty list.
 *
 * Tightening the policy deliberately leaves existing tokens alone (an
 * integration that breaks overnight is worse than one that lives out its
 * term), so the admin needs to see which ones are now exceptions and decide.
 * A token whose scopes outgrew a demoted owner is listed too: those scopes do
 * nothing now, because every request is checked against the owner's role.
 */
export function tokenPolicyExceptions(
  token: { createdAt: Date; expiresAt: Date | null; scopes: readonly string[] },
  ownerRole: string | null | undefined,
  settings: Pick<Settings, 'apiTokenMaxLifetimeDays' | 'apiTokenAllowNonExpiring'>,
): string[] {
  const reasons: string[] = []
  if (token.expiresAt === null) {
    if (!settings.apiTokenAllowNonExpiring) reasons.push('Never expires')
  } else if (settings.apiTokenMaxLifetimeDays > 0) {
    const days = (token.expiresAt.getTime() - token.createdAt.getTime()) / DAY_MS
    // A day of slack: lifetimes are counted from the moment of creation.
    if (days > settings.apiTokenMaxLifetimeDays + 1) {
      reasons.push(`Lives longer than ${settings.apiTokenMaxLifetimeDays} days`)
    }
  }
  const allowed = new Set<string>(scopesForRole(ownerRole))
  const beyond = token.scopes.filter((scope) => !allowed.has(scope))
  if (beyond.length > 0) reasons.push(`Scopes beyond the owner's role: ${beyond.join(', ')}`)
  return reasons
}

export type ResolvedToken =
  | {
      status: 'ok'
      user: { id: string; name: string; role: string | null; banned: boolean | null }
      token: ApiTokenSummary
    }
  | {
      /** The owner is suspended. The user is returned so a caller can refuse with its own rules. */
      status: 'banned'
      user: { id: string; name: string; role: string | null; banned: boolean | null }
    }
  | { status: 'missing' | 'invalid' | 'expired' | 'revoked' }

/**
 * Who an `Authorization` header belongs to.
 *
 * Distinguishes expired and revoked from unknown so a client can tell its
 * owner what to do; a guessed token learns nothing it could use, because only
 * the holder of a real token can reach those answers.
 */
export async function resolveApiToken(
  db: Database,
  authorization: string | null,
  now = new Date(),
): Promise<ResolvedToken> {
  if (!authorization) return { status: 'missing' }
  const token = authorization.match(TOKEN_PATTERN)?.[1]
  if (!token) return { status: 'invalid' }

  const [row] = await db
    .select({
      ...summary,
      revokedAt: apiTokens.revokedAt,
      user: { id: user.id, name: user.name, role: user.role, banned: user.banned },
    })
    .from(apiTokens)
    .innerJoin(user, eq(apiTokens.userId, user.id))
    .where(eq(apiTokens.tokenHash, hashToken(token)))
    .limit(1)

  if (!row) return { status: 'invalid' }
  if (row.revokedAt) return { status: 'revoked' }
  if (row.expiresAt && row.expiresAt <= now) return { status: 'expired' }
  if (row.user.banned) return { status: 'banned', user: row.user }

  const { revokedAt: _revoked, user: owner, ...entry } = row
  return {
    status: 'ok',
    user: owner,
    token: { ...entry, scopes: entry.scopes.filter(isScope) },
  }
}

const TOUCH_INTERVAL_MS = 60_000
const lastTouched = new Map<string, number>()

/**
 * Records that a token was used, at most once a minute per token, so reading
 * through the API does not turn every request into a write.
 */
export async function touchApiToken(
  db: Database,
  id: string,
  ip: string | null,
  now = Date.now(),
): Promise<void> {
  const previous = lastTouched.get(id)
  if (previous && now - previous < TOUCH_INTERVAL_MS) return
  lastTouched.set(id, now)
  await db
    .update(apiTokens)
    .set({ lastUsedAt: new Date(now), lastUsedIp: ip })
    .where(eq(apiTokens.id, id))
}
