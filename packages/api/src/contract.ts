/**
 * A route contract: everything about one endpoint except the code that does it.
 *
 * Contracts are plain data so three things can read them: the web tier's
 * request wrapper (which enforces them), the OpenAPI builder (which documents
 * them), and tests (which check every route file has exactly one, and that no
 * route asks for an action its scope does not cover).
 */

import type { z } from 'zod'
import type { Action } from '@pb/core/policy'
import type { Scope } from './scopes'

export type HttpMethod = 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE'

/**
 * Who may call a route.
 *
 * - `public`: no token at all (the OpenAPI document).
 * - `token`: any valid token, whatever its scopes (whoami, the caller's own tokens).
 * - `{ scope, action }`: the token must hold `scope`, and its user must pass can(action).
 */
export type RouteAccess = 'public' | 'token' | { scope: Scope; action: Action }

export interface RouteContract<
  Params extends z.ZodType = z.ZodType,
  Query extends z.ZodType = z.ZodType,
  Body extends z.ZodType = z.ZodType,
  Response extends z.ZodType = z.ZodType,
> {
  /** Stable identifier, also the OpenAPI operationId. */
  id: string
  method: HttpMethod
  /** OpenAPI-style path relative to /api/v1, e.g. `/me/tokens/{id}`. */
  path: string
  summary: string
  description?: string
  /** Groups operations in the generated docs. */
  tag: string
  access: RouteAccess
  params?: Params
  query?: Query
  body?: Body
  /**
   * A small, valid request body, shown in the OpenAPI document and the Bruno
   * collection. People send these as they are, so prefer few fields and
   * harmless values. Required with `body` (the contract tests check it).
   */
  bodyExample?: Record<string, unknown>
  /** Absent for 204 responses, redirects and binary bodies. */
  response?: Response
  /** Success status. Defaults to 200, or 204 without a response schema. */
  status?: 200 | 201 | 202 | 204 | 302
  /** The media type of a binary success body, such as `image/webp`. The handler returns a Response. */
  binary?: string
  /** Accepted media types for a raw image upload, separate from JSON bodies. */
  binaryInput?: readonly string[]
  /** Write an audit event for a successful call. Mutating routes should. */
  audited?: boolean
  /**
   * Accepts an `Idempotency-Key` header: a repeat with the same key within a
   * day gets the first answer back instead of doing the work again. For
   * `POST` calls that create something.
   */
  idempotent?: boolean
}

/**
 * Identity function that keeps the contract's exact shape, so a handler knows
 * which of params, query, body and response it has and what they parse to.
 */
export function defineContract<const C extends RouteContract>(contract: C): C {
  return contract
}

/** The parsed type of a contract part, or undefined when the contract has none. */
export type ContractInput<C, K extends 'params' | 'query' | 'body'> = C extends {
  [P in K]: infer S extends z.ZodType
}
  ? z.output<S>
  : undefined

/** What a handler returns: the response's input type, or nothing for 204 routes. */
export type ContractResult<C> = C extends { response: infer S extends z.ZodType }
  ? z.input<S>
  : void

export function successStatus(contract: RouteContract): number {
  return contract.status ?? (contract.response || contract.binary ? 200 : 204)
}

/**
 * The values of a union type as a tuple for z.enum, refusing to compile if one
 * is missing. Keeps response enums in step with the domain types they mirror.
 */
export function allOf<T extends string>() {
  return <const V extends readonly [T, ...T[]]>(
    values: V & ([Exclude<T, V[number]>] extends [never] ? unknown : 'missing a value'),
  ): V => values
}
