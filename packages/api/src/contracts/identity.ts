/**
 * Who is calling, which tokens they hold, and what this instance is.
 *
 * These need a valid token but no scope: every integration needs to check its
 * token works and find out what the server supports before doing anything.
 */

import { z } from 'zod'
import { defineContract } from '../contract'
import { pageSchema } from '../pagination'
import { ALL_SCOPES } from '../scopes'

const scopeSchema = z.enum(ALL_SCOPES)

export const tokenSummarySchema = z
  .object({
    id: z.uuid(),
    name: z.string(),
    /** The start of the token, enough to tell tokens apart. */
    displayPrefix: z.string(),
    scopes: z.array(scopeSchema),
    createdAt: z.iso.datetime(),
    /** Null when the token never expires. */
    expiresAt: z.iso.datetime().nullable(),
    lastUsedAt: z.iso.datetime().nullable(),
  })
  .meta({ id: 'TokenSummary' })

export const getMe = defineContract({
  id: 'getMe',
  method: 'GET',
  path: '/me',
  tag: 'Identity',
  summary: 'The user and token making this request',
  description:
    'Use it to check a token works. `token.scopes` is what the token may ask for; ' +
    '`user.role` still limits what each scope allows.',
  access: 'token',
  response: z.object({
    user: z.object({
      id: z.string(),
      name: z.string(),
      role: z.enum(['admin', 'member', 'viewer']),
    }),
    token: tokenSummarySchema,
  }),
})

export const listMyTokens = defineContract({
  id: 'listMyTokens',
  method: 'GET',
  path: '/me/tokens',
  tag: 'Identity',
  summary: "The caller's own tokens",
  description: 'Revoked tokens are not listed. New tokens are made in Settings, not over the API.',
  access: 'token',
  response: pageSchema(tokenSummarySchema),
})

export const revokeMyToken = defineContract({
  id: 'revokeMyToken',
  method: 'DELETE',
  path: '/me/tokens/{id}',
  tag: 'Identity',
  summary: 'Revoke one of your own tokens',
  description:
    'Works on the token making the request too, which is how an integration signs itself out.',
  access: 'token',
  params: z.object({ id: z.uuid() }),
  audited: true,
})

export const getSystemInfo = defineContract({
  id: 'getSystemInfo',
  method: 'GET',
  path: '/system/info',
  tag: 'System',
  summary: 'What this instance is and supports',
  access: 'token',
  response: z.object({
    product: z.literal('PrintBench'),
    /** The PrintBench release, or "unknown" in development. */
    version: z.string(),
    apiVersion: z.literal('1'),
    siteName: z.string(),
    limits: z.object({
      maxPageSize: z.number().int(),
      requestsPerMinute: z.number().int(),
    }),
  }),
})

export const getOpenApiDocument = defineContract({
  id: 'getOpenApiDocument',
  method: 'GET',
  path: '/openapi.json',
  tag: 'System',
  summary: 'This document',
  description: 'Needs no token: it describes the API and holds no data.',
  access: 'public',
  response: z.looseObject({ openapi: z.string() }),
})

export const getApiIndex = defineContract({
  id: 'getApiIndex',
  method: 'GET',
  path: '/',
  tag: 'System',
  summary: 'Where to start',
  description:
    'Needs no token, so a client, or a person who opened `/api/v1` in a browser, can tell a ' +
    'PrintBench server is there and find the rest. Holds no data from the instance.',
  access: 'public',
  response: z.object({
    product: z.literal('PrintBench'),
    apiVersion: z.literal('1'),
    /** The PrintBench release, or "unknown" in development. */
    version: z.string(),
    links: z.object({
      /** This API, described in full. */
      openapi: z.string(),
      /** Who a token belongs to: the first call to make with one. */
      me: z.string(),
      /** The API guide. */
      docs: z.url(),
    }),
  }),
})
