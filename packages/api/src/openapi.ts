/**
 * Builds the OpenAPI 3.1 document from the route contracts.
 *
 * Generated, never written by hand, so the published description cannot drift
 * from what the server enforces. OpenAPI 3.1 uses JSON Schema 2020-12, which
 * is what zod emits.
 */

import { z } from 'zod'
import { successStatus, type RouteContract } from './contract'
import { ERROR_CODES, problemSchema } from './errors'
import { SCOPES } from './scopes'

type Json = Record<string, unknown>

export interface OpenApiOptions {
  /** The running PrintBench release, shown as info.version. */
  version: string
  /** Absolute or relative server URL; defaults to /api/v1. */
  serverUrl?: string
}

export function buildOpenApiDocument(
  contracts: readonly RouteContract[],
  options: OpenApiOptions,
): Json {
  const components: Record<string, Json> = {}
  const convert = (schema: z.ZodType, io: 'input' | 'output'): Json =>
    hoist(z.toJSONSchema(schema, { target: 'draft-2020-12', io }) as Json, components)

  const problem = convert(problemSchema, 'output')
  const paths: Record<string, Record<string, Json>> = {}

  for (const contract of contracts) {
    const operation: Json = {
      operationId: contract.id,
      summary: contract.summary,
      ...(contract.description && { description: contract.description }),
      tags: [contract.tag],
      security: contract.access === 'public' ? [] : [{ bearerAuth: [] }],
    }

    if (typeof contract.access === 'object') {
      operation['x-required-scope'] = contract.access.scope
    }

    const parameters: Json[] = []
    for (const [where, schema] of [
      ['path', contract.params],
      ['query', contract.query],
    ] as const) {
      if (!schema) continue
      const converted = convert(schema, 'input')
      const properties = (converted.properties ?? {}) as Record<string, Json>
      const required = new Set((converted.required ?? []) as string[])
      for (const [name, property] of Object.entries(properties)) {
        parameters.push({
          name,
          in: where,
          required: where === 'path' || required.has(name),
          schema: property,
        })
      }
    }
    if (contract.idempotent) {
      parameters.push({
        name: 'Idempotency-Key',
        in: 'header',
        required: false,
        description:
          'Any unique string, up to 255 printable characters. Sending the same call again with the ' +
          'same key within 24 hours returns the first answer (marked `Idempotent-Replayed: true`) ' +
          'instead of doing the work twice. A failed call does not keep its key.',
        schema: { type: 'string', maxLength: 255 },
      })
    }
    if (parameters.length > 0) operation.parameters = parameters

    if (contract.body) {
      operation.requestBody = {
        required: true,
        content: {
          'application/json': {
            schema: convert(contract.body, 'input'),
            ...(contract.bodyExample && { example: contract.bodyExample }),
          },
        },
      }
    }

    if (contract.binaryInput) {
      operation.requestBody = {
        required: true,
        content: Object.fromEntries(
          contract.binaryInput.map((type) => [
            type,
            { schema: { type: 'string', format: 'binary' } },
          ]),
        ),
      }
    }
    const status = String(successStatus(contract))
    const responses: Json = {
      [status]: contract.response
        ? {
            description:
              status === '202' ? 'Accepted: the work continues in the background.' : 'Success',
            content: { 'application/json': { schema: convert(contract.response, 'output') } },
            ...(status === '202' || status === '201'
              ? {
                  headers: {
                    Location: {
                      description: 'Where to read the resource or follow the work.',
                      schema: { type: 'string' },
                    },
                  },
                }
              : {}),
          }
        : contract.binary
          ? {
              description: 'The bytes.',
              content: { [contract.binary]: { schema: { type: 'string', format: 'binary' } } },
            }
          : status === '302'
            ? {
                description:
                  'Redirect to the bytes. The link is signed and expires in minutes: follow it now, do not store it. It needs no Authorization header.',
                headers: { Location: { schema: { type: 'string' } } },
              }
            : { description: 'Success, no content' },
    }
    for (const code of errorStatuses(contract)) {
      responses[code] = {
        description: 'See the problem body for which failure this is.',
        content: { 'application/problem+json': { schema: problem } },
      }
    }
    operation.responses = responses

    const method = contract.method.toLowerCase()
    paths[contract.path] = { ...paths[contract.path], [method]: operation }
  }

  return {
    openapi: '3.1.0',
    info: {
      title: 'PrintBench API',
      version: options.version,
      description:
        'Authenticate with `Authorization: Bearer <token>`, using a token made in ' +
        'Settings. A token acts as the user who made it, limited to its scopes. ' +
        'Clients must ignore response fields and enum values they do not recognise: ' +
        'version 1 only ever adds them.',
    },
    servers: [{ url: options.serverUrl ?? '/api/v1' }],
    tags: [...new Set(contracts.map((contract) => contract.tag))].map((name) => ({ name })),
    paths,
    components: {
      schemas: components,
      securitySchemes: {
        bearerAuth: {
          type: 'http',
          scheme: 'bearer',
          description:
            'A PrintBench API token. Scopes: ' +
            Object.entries(SCOPES)
              .map(([scope, definition]) => `\`${scope}\` ${definition.description}`)
              .join(' '),
        },
      },
    },
  }
}

/** The error statuses a route can answer with, from what it checks. */
function errorStatuses(contract: RouteContract): string[] {
  const codes = new Set<number>([ERROR_CODES.internal_error.status])
  if (contract.access !== 'public') {
    codes.add(ERROR_CODES.unauthenticated.status)
    codes.add(ERROR_CODES.forbidden.status)
    codes.add(ERROR_CODES.rate_limited.status)
  }
  if (contract.params) codes.add(ERROR_CODES.not_found.status)
  if (contract.params || contract.query || contract.body) {
    codes.add(ERROR_CODES.validation_failed.status)
  }
  if (contract.body || contract.binaryInput) {
    codes.add(ERROR_CODES.payload_too_large.status)
    codes.add(ERROR_CODES.unsupported_media_type.status)
  }
  // A change can meet a state that forbids it (a library already being removed, a key in use).
  if (contract.method !== 'GET') codes.add(ERROR_CODES.conflict.status)
  return [...codes].sort().map(String)
}

/**
 * Moves zod's `$defs` into components.schemas and points refs there, then
 * tidies what OpenAPI readers do not need.
 */
function hoist(schema: Json, components: Record<string, Json>): Json {
  const defs = (schema.$defs ?? {}) as Record<string, Json>
  for (const [name, def] of Object.entries(defs)) components[name] = tidy(def)
  const { $defs: _defs, $schema: _schema, ...rest } = schema
  return tidy(rest)
}

function tidy(node: Json): Json {
  const out: Json = {}
  for (const [key, value] of Object.entries(node)) {
    if (key === '$ref' && typeof value === 'string') {
      out.$ref = value.replace('#/$defs/', '#/components/schemas/')
      continue
    }
    /*
     * Version 1 promises to add fields without warning, so a client must not
     * be told objects are closed. The server strips unknown request fields
     * rather than rejecting them, so the same holds for bodies.
     */
    if (key === 'additionalProperties' && value === false) continue
    // zod spells out a long regex for ISO datetimes; `format` already says it.
    if (key === 'pattern' && node.format === 'date-time') continue
    out[key] = Array.isArray(value)
      ? value.map((item) => (isObject(item) ? tidy(item) : item))
      : isObject(value)
        ? tidy(value)
        : value
  }
  return out
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
