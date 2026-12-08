/**
 * Errors as RFC 9457 problem details.
 *
 * Every failure the API returns has the same shape, so a client handles them
 * in one place: `status` for what kind of failure, `code` for which one (stable,
 * safe to branch on), `detail` for a person to read, and `errors` for field
 * problems in a request body.
 */

import { z } from 'zod'

export const PROBLEM_TYPE_BASE = 'https://docs.printbench.app/api/errors/'

export const ERROR_CODES = {
  bad_request: { status: 400, title: 'Bad request' },
  unauthenticated: { status: 401, title: 'Authentication required' },
  token_expired: { status: 401, title: 'Token expired' },
  token_revoked: { status: 401, title: 'Token revoked' },
  insufficient_scope: { status: 403, title: 'Token lacks the required scope' },
  forbidden: { status: 403, title: 'Not permitted' },
  demo_unavailable: { status: 403, title: 'Not available in the demo' },
  read_only_library: { status: 403, title: 'Library is read-only' },
  not_found: { status: 404, title: 'Not found' },
  method_not_allowed: { status: 405, title: 'Method not allowed' },
  conflict: { status: 409, title: 'Conflict' },
  idempotency_in_progress: { status: 409, title: 'A request with this Idempotency-Key is running' },
  payload_too_large: { status: 413, title: 'Payload too large' },
  unsupported_media_type: { status: 415, title: 'Unsupported media type' },
  validation_failed: { status: 422, title: 'Request validation failed' },
  idempotency_key_reused: {
    status: 422,
    title: 'Idempotency-Key already used for a different request',
  },
  rate_limited: { status: 429, title: 'Too many requests' },
  internal_error: { status: 500, title: 'Internal error' },
  unavailable: { status: 503, title: 'Service unavailable' },
} as const

export type ErrorCode = keyof typeof ERROR_CODES

export const fieldErrorSchema = z.object({
  /** Dotted path into the request, prefixed with where it was: body, query or path. */
  path: z.string(),
  message: z.string(),
})

export const problemSchema = z
  .object({
    type: z.string(),
    title: z.string(),
    status: z.number().int(),
    code: z.string(),
    detail: z.string().optional(),
    errors: z.array(fieldErrorSchema).optional(),
    requestId: z.string().optional(),
  })
  .meta({ id: 'Problem' })

export type Problem = z.infer<typeof problemSchema>
export type FieldError = z.infer<typeof fieldErrorSchema>

/** Thrown inside a handler to answer with a problem response. */
export class ApiError extends Error {
  readonly code: ErrorCode
  readonly status: number
  readonly errors?: FieldError[]
  /** Extra response headers, such as Retry-After. */
  readonly headers?: Record<string, string>

  constructor(
    code: ErrorCode,
    detail?: string,
    options: { errors?: FieldError[]; headers?: Record<string, string> } = {},
  ) {
    super(detail ?? ERROR_CODES[code].title)
    this.name = 'ApiError'
    this.code = code
    this.status = ERROR_CODES[code].status
    this.errors = options.errors
    this.headers = options.headers
  }

  toProblem(requestId?: string): Problem {
    return {
      type: PROBLEM_TYPE_BASE + this.code,
      title: ERROR_CODES[this.code].title,
      status: this.status,
      code: this.code,
      detail: this.message,
      ...(this.errors && { errors: this.errors }),
      ...(requestId && { requestId }),
    }
  }
}

/** Field errors from a failed zod parse, with where the value came from. */
export function fieldErrors(where: 'body' | 'query' | 'path', error: z.ZodError): FieldError[] {
  return error.issues.map((issue) => ({
    path: [where, ...issue.path.map(String)].join('.'),
    message: issue.message,
  }))
}
