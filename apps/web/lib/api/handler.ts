import { createHash, randomUUID } from 'node:crypto'
import type { z } from 'zod'
import {
  ApiError,
  RateLimiter,
  fieldErrors,
  successStatus,
  type ContractInput,
  type ContractResult,
  type ErrorCode,
  type RouteContract,
} from '@pb/api'
import {
  ApiTokenError,
  demoAcceptsApiToken,
  resolveApiToken,
  touchApiToken,
  type ResolvedToken,
} from '@pb/auth/api-tokens'
import {
  DemoModeError,
  FilamentValidationError,
  IDEMPOTENCY_KEY_PATTERN,
  MaintenanceError,
  MAX_PHOTO_UPLOAD_BYTES,
  PolicyError,
  PhotoValidationError,
  PrintValidationError,
  ReadOnlyLibraryError,
  RequestValidationError,
  SettingsValidationError,
  WebhookUrlError,
  WebhookValidationError,
  assertCan,
  claimIdempotencyKey,
  completeIdempotencyKey,
  getSettings,
  isDemoMode,
  recordAudit,
  releaseIdempotencyKey,
  type AuditAction,
  type AuditEventInput,
  type Settings,
} from '@pb/core'
import { getDb, type Database } from '@pb/db'

/**
 * The one way a public API route is served.
 *
 * Every route file binds a contract from @pb/api to a handler with apiRoute.
 * Everything a route must not forget happens here, in this order: demo
 * refusal, authentication (with a per-IP limit on failures), scope, can(),
 * the per-token rate limit, input validation, then the handler, the error
 * mapping and response serialisation through the contract's schema, which
 * strips any field the contract does not name.
 */

type Authenticated = Extract<ResolvedToken, { status: 'ok' }>

export interface ApiContext<C extends RouteContract> {
  db: Database
  request: Request
  requestId: string
  /** Null only on public routes. */
  user: Authenticated['user'] | null
  token: Authenticated['token'] | null
  params: ContractInput<C, 'params'>
  query: ContractInput<C, 'query'>
  body: ContractInput<C, 'body'>
  image: C extends { binaryInput: readonly string[] } ? Buffer : undefined
  /**
   * Sets the `Location` header, as an /api/v1 path: where a created resource
   * lives, or where to follow work answered with 202.
   */
  setLocation: (path: string) => void
  /** Records an audit event attributed to the user, noting the token and that it came over the API. */
  audit: (
    action: AuditAction,
    target?: AuditEventInput['target'],
    detail?: Record<string, unknown>,
  ) => Promise<void>
}

type HandlerResult<C extends RouteContract> = ContractResult<C> | Response

type RouteHandler = (
  request: Request,
  context: { params: Promise<Record<string, string | string[]>> },
) => Promise<Response>

/** JSON bodies larger than this are refused; files go to the worker's upload endpoint. */
const MAX_BODY_BYTES = 1024 * 1024
/** Failed authentications allowed per IP per minute, against token guessing. */
const FAILED_AUTH_PER_MINUTE = 20

const tokenLimiter = new RateLimiter()
const failureLimiter = new RateLimiter()

let settingsCache: { value: Settings; at: number } | null = null
/** For a route that has just changed the settings, so its own limits apply at once. */
export function forgetCachedSettings(): void {
  settingsCache = null
}

/** Settings change rarely; re-reading them on every request would double the queries. */
async function cachedSettings(db: Database): Promise<Settings> {
  if (settingsCache && Date.now() - settingsCache.at < 30_000) return settingsCache.value
  settingsCache = { value: await getSettings(db), at: Date.now() }
  return settingsCache.value
}

/** Same order the audit helper trusts: the proxy's view of the client first. */
const IP_HEADERS = ['cf-connecting-ip', 'x-forwarded-for', 'x-real-ip']
function clientIp(request: Request): string | null {
  for (const name of IP_HEADERS) {
    const value = request.headers.get(name)?.split(',')[0]?.trim()
    if (value) return value
  }
  return null
}

const AUTH_FAILURES: Record<Exclude<ResolvedToken['status'], 'ok'>, [ErrorCode, string]> = {
  missing: ['unauthenticated', 'Send an API token as `Authorization: Bearer <token>`.'],
  invalid: ['unauthenticated', 'That is not a valid PrintBench API token.'],
  expired: ['token_expired', 'This token has expired. Make a new one in Settings.'],
  revoked: ['token_revoked', 'This token has been revoked. Make a new one in Settings.'],
  // Indistinguishable from an unknown token on purpose: a banned user is not told why.
  banned: ['unauthenticated', 'That is not a valid PrintBench API token.'],
}

export function apiRoute<C extends RouteContract>(
  contract: C,
  handler: (context: ApiContext<C>) => Promise<HandlerResult<C>>,
): RouteHandler {
  return async (request, routeContext) => {
    const requestId = randomUUID()
    const headers = new Headers({ 'Cache-Control': 'private, no-store', 'X-Request-Id': requestId })
    let claimed: { tokenId: string; key: string } | null = null

    try {
      const db = getDb()
      const ip = clientIp(request)
      let user: Authenticated['user'] | null = null
      let token: Authenticated['token'] | null = null

      if (contract.access !== 'public') {
        // Visitors cannot mint tokens on a demo, and one that predates the switch stays
        // refused. The one exception is the token the reset writes for App Review.
        if (isDemoMode() && !demoAcceptsApiToken(request.headers.get('Authorization'))) {
          throw new ApiError('demo_unavailable')
        }

        const resolved = await resolveApiToken(db, request.headers.get('Authorization'))
        if (resolved.status !== 'ok') {
          const limited = failureLimiter.take(`ip:${ip ?? 'unknown'}`, FAILED_AUTH_PER_MINUTE)
          if (!limited.allowed) {
            throw new ApiError('rate_limited', 'Too many failed attempts. Wait and try again.', {
              headers: { 'Retry-After': String(limited.resetSeconds) },
            })
          }
          const [code, detail] = AUTH_FAILURES[resolved.status]
          headers.set(
            'WWW-Authenticate',
            resolved.status === 'missing'
              ? 'Bearer realm="PrintBench"'
              : 'Bearer realm="PrintBench", error="invalid_token"',
          )
          throw new ApiError(code, detail)
        }
        user = resolved.user
        token = resolved.token

        if (typeof contract.access === 'object') {
          if (!token.scopes.includes(contract.access.scope)) {
            headers.set(
              'WWW-Authenticate',
              `Bearer realm="PrintBench", error="insufficient_scope", scope="${contract.access.scope}"`,
            )
            throw new ApiError(
              'insufficient_scope',
              `This token needs the ${contract.access.scope} scope.`,
            )
          }
          assertCan({ id: user.id, role: user.role, banned: user.banned }, contract.access.action)
        }

        const settings = await cachedSettings(db)
        const rate = tokenLimiter.take(`token:${token.id}`, settings.apiRequestsPerMinute)
        headers.set('RateLimit-Limit', String(rate.limit))
        headers.set('RateLimit-Remaining', String(rate.remaining))
        headers.set('RateLimit-Reset', String(rate.resetSeconds))
        if (!rate.allowed) {
          throw new ApiError(
            'rate_limited',
            'Slow down: this token has used its requests for now.',
            {
              headers: { 'Retry-After': String(rate.resetSeconds) },
            },
          )
        }

        await touchApiToken(db, token.id, ip)
      }

      const params = contract.params
        ? parse(contract.params, await routeContext.params, 'path')
        : undefined
      const query = contract.query
        ? parse(contract.query, Object.fromEntries(new URL(request.url).searchParams), 'query')
        : undefined
      const image = contract.binaryInput
        ? await readImage(request, contract.binaryInput)
        : undefined
      const raw = contract.body ? await readJson(request) : null
      const body = contract.body && raw ? parse(contract.body, raw.value, 'body') : undefined

      /*
       * Claimed after validation, so a malformed call never holds a key, and
       * before the handler, so a racing repeat cannot run the work twice.
       */
      const idempotencyKey = contract.idempotent ? request.headers.get('Idempotency-Key') : null
      if (idempotencyKey !== null && token) {
        if (!IDEMPOTENCY_KEY_PATTERN.test(idempotencyKey)) {
          throw new ApiError(
            'bad_request',
            'An Idempotency-Key is 1 to 255 printable ASCII characters.',
          )
        }
        const url = new URL(request.url)
        const claim = await claimIdempotencyKey(db, {
          tokenId: token.id,
          key: idempotencyKey,
          operation: contract.id,
          fingerprint:
            url.pathname +
            url.search +
            '\n' +
            (image ? createHash('sha256').update(image).digest('hex') : (raw?.text ?? '')),
        })
        if (claim.state === 'in_progress') {
          throw new ApiError(
            'idempotency_in_progress',
            'The first request with this Idempotency-Key has not finished. Retry shortly.',
            { headers: { 'Retry-After': '1' } },
          )
        }
        if (claim.state === 'mismatch') {
          throw new ApiError(
            'idempotency_key_reused',
            'This Idempotency-Key was already used for a different request.',
          )
        }
        if (claim.state === 'replay') {
          headers.set('Idempotent-Replayed', 'true')
          if (claim.answer.location) headers.set('Location', claim.answer.location)
          if (claim.answer.status === 204) {
            return new Response(null, { status: 204, headers })
          }
          return Response.json(claim.answer.body, { status: claim.answer.status, headers })
        }
        claimed = { tokenId: token.id, key: idempotencyKey }
      }

      const actor = user
      const result = await handler({
        db,
        request,
        requestId,
        user,
        token,
        params,
        query,
        body,
        image,
        setLocation: (path) => headers.set('Location', `/api/v1${path}`),
        audit: async (action, target, detail) => {
          if (!actor) return
          await recordAudit(db, {
            action,
            actor: { type: 'user', id: actor.id, name: actor.name },
            target,
            detail: { ...detail, via: 'api', tokenId: token?.id },
            ip,
          })
        },
      } as ApiContext<C>)

      if (result instanceof Response) {
        if (claimed) await releaseIdempotencyKey(db, claimed.tokenId, claimed.key)
        for (const [name, value] of headers) {
          if (!result.headers.has(name)) result.headers.set(name, value)
        }
        return result
      }

      const status = successStatus(contract)
      if (contract.binary || status === 302) {
        // These routes answer with their own Response; anything else is a bug in the route.
        throw new Error(`${contract.id} must return a Response`)
      }
      if (!contract.response || status === 204) {
        if (claimed) await remember(db, claimed, 204, null, headers)
        return new Response(null, { status: 204, headers })
      }
      const output = contract.response.safeParse(result)
      if (!output.success) {
        // The handler broke its own contract. Say so in the log; tell the client nothing internal.
        console.error(`[api] ${contract.id} response did not match its contract`, {
          requestId,
          issues: output.error.issues,
        })
        throw new ApiError('internal_error', 'The server could not complete this request.')
      }
      if (claimed) await remember(db, claimed, status, output.data, headers)
      return Response.json(output.data, { status, headers })
    } catch (error) {
      if (claimed) {
        // A failed call is something the client should be able to retry for real.
        await releaseIdempotencyKey(getDb(), claimed.tokenId, claimed.key).catch(() => {})
      }
      return problemResponse(toApiError(error, contract, requestId), requestId, headers)
    }
  }
}

function parse<T extends z.ZodType>(
  schema: T,
  value: unknown,
  where: 'path' | 'query' | 'body',
): z.output<T> {
  const result = schema.safeParse(value)
  if (result.success) return result.data
  // An unparseable path segment names something that cannot exist.
  if (where === 'path') throw new ApiError('not_found')
  throw new ApiError('validation_failed', 'One or more fields are invalid.', {
    errors: fieldErrors(where, result.error),
  })
}

async function remember(
  db: Database,
  claimed: { tokenId: string; key: string },
  status: number,
  body: unknown,
  headers: Headers,
): Promise<void> {
  await completeIdempotencyKey(db, claimed.tokenId, claimed.key, {
    status,
    body,
    location: headers.get('Location'),
  })
}

// Limit actual bytes even for a chunked request or an inaccurate Content-Length.
async function readImage(request: Request, types: readonly string[]): Promise<Buffer> {
  const type = request.headers.get('Content-Type')?.split(';')[0]?.trim().toLowerCase()
  if (!type || !types.includes(type))
    throw new ApiError('unsupported_media_type', 'Send a JPEG, PNG or WebP image.')
  const tooLarge = () => new ApiError('payload_too_large', 'The photo exceeds 25 MiB.')
  if (Number(request.headers.get('Content-Length')) > MAX_PHOTO_UPLOAD_BYTES) throw tooLarge()
  if (!request.body) throw new ApiError('bad_request', 'Send a photo.')
  const reader = request.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) break
      size += value.byteLength
      if (size > MAX_PHOTO_UPLOAD_BYTES) {
        await reader.cancel()
        throw tooLarge()
      }
      chunks.push(value)
    }
  } finally {
    reader.releaseLock()
  }
  return Buffer.concat(chunks, size)
}

async function readJson(request: Request): Promise<{ text: string; value: unknown }> {
  const type = request.headers.get('Content-Type') ?? ''
  if (!/^application\/(?:[\w.+-]+\+)?json\b/i.test(type)) {
    throw new ApiError('unsupported_media_type', 'Send the body as application/json.')
  }
  const declared = Number(request.headers.get('Content-Length') ?? 0)
  if (declared > MAX_BODY_BYTES) throw new ApiError('payload_too_large')
  const text = await request.text()
  if (Buffer.byteLength(text) > MAX_BODY_BYTES) throw new ApiError('payload_too_large')
  try {
    return { text, value: JSON.parse(text) }
  } catch {
    throw new ApiError('bad_request', 'The body is not valid JSON.')
  }
}

const VALIDATION_ERRORS = [
  SettingsValidationError,
  ApiTokenError,
  RequestValidationError,
  PhotoValidationError,
  PrintValidationError,
  FilamentValidationError,
  MaintenanceError,
  WebhookValidationError,
  WebhookUrlError,
]

function toApiError(error: unknown, contract: RouteContract, requestId: string): ApiError {
  if (error instanceof ApiError) return error
  if (error instanceof PolicyError) {
    return new ApiError('forbidden', 'Your role does not allow this.')
  }
  // The domain's own refusals carry messages written for people, safe to pass on.
  if (VALIDATION_ERRORS.some((type) => error instanceof type)) {
    return new ApiError('validation_failed', (error as Error).message)
  }
  if (error instanceof ReadOnlyLibraryError) {
    return new ApiError('read_only_library', error.message)
  }
  if (error instanceof DemoModeError) return new ApiError('demo_unavailable', error.message)
  console.error(`[api] ${contract.id} failed`, { requestId, error })
  return new ApiError('internal_error', 'The server could not complete this request.')
}

function problemResponse(error: ApiError, requestId: string, headers: Headers): Response {
  for (const [name, value] of Object.entries(error.headers ?? {})) headers.set(name, value)
  headers.set('Content-Type', 'application/problem+json')
  return new Response(JSON.stringify(error.toProblem(requestId)), {
    status: error.status,
    headers,
  })
}

/** ISO 8601 for a Date, or null. Responses carry timestamps as strings. */
export function iso(date: Date | null | undefined): string | null {
  return date ? date.toISOString() : null
}
