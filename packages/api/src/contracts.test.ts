// @contract api/contracts
import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { ACTION_MINIMUM_ROLE, ROLE_ORDER, roleAtLeast } from '@pb/core/policy'
import { CONTRACTS } from './contracts'
import { buildOpenApiDocument } from './openapi'
import { breakingChanges } from './openapi-diff'
import { ALL_SCOPES, SCOPES, presetScopes, scopesForRole } from './scopes'

/*
 * The rules every route contract and scope must keep, whichever routes exist.
 * A route that asks for an action outside its scope would let a narrow token
 * do something its owner never ticked; a scope offered to a role that cannot
 * use any of its actions is a checkbox that does nothing.
 */

describe('route contracts', () => {
  it('only require an action the route scope covers', () => {
    for (const contract of CONTRACTS) {
      if (typeof contract.access !== 'object') continue
      expect(SCOPES[contract.access.scope].actions, contract.id).toContain(contract.access.action)
    }
  })

  it('have unique ids and unique method and path pairs', () => {
    const ids = CONTRACTS.map((contract) => contract.id)
    const routes = CONTRACTS.map((contract) => `${contract.method} ${contract.path}`)
    expect(new Set(ids).size).toBe(ids.length)
    expect(new Set(routes).size).toBe(routes.length)
  })

  it('name every path parameter in the params schema', () => {
    for (const contract of CONTRACTS) {
      const names = [...contract.path.matchAll(/\{(\w+)\}/g)].map((match) => match[1])
      const shape = contract.params && 'shape' in contract.params ? contract.params.shape : {}
      expect(Object.keys(shape as object).sort(), contract.id).toEqual(names.sort())
    }
  })

  it('give every body an example the server accepts whole', () => {
    for (const contract of CONTRACTS) {
      expect(Boolean(contract.bodyExample), contract.id).toBe(Boolean(contract.body))
      if (!contract.body) continue
      // Unknown fields are stripped, not refused, so a misspelt one shows only as missing here.
      expect(contract.body.parse(contract.bodyExample), contract.id).toMatchObject(
        contract.bodyExample!,
      )
    }
  })
})

describe('scopes', () => {
  it('are offered from the least role that can use one of their actions', () => {
    for (const scope of ALL_SCOPES) {
      const least = ROLE_ORDER.find((role) =>
        SCOPES[scope].actions.some((action) => roleAtLeast(role, ACTION_MINIMUM_ROLE[action])),
      )
      expect(SCOPES[scope].minRole, scope).toBe(least)
    }
  })

  it.each([
    ['viewer', ['user:read', 'settings:write', 'model:upload', 'library:write']],
    ['member', ['user:read', 'settings:write', 'library:write', 'webhook:manage']],
    ['admin', []],
  ] as const)('withhold from a %s the scopes above their role', (role, withheld) => {
    const offered = scopesForRole(role)
    for (const scope of withheld) expect(offered).not.toContain(scope)
    expect(presetScopes('full', role)).toEqual(offered)
  })
})

describe('OpenAPI document', () => {
  const document = buildOpenApiDocument(CONTRACTS, { version: '1.2.3' }) as {
    paths: Record<string, Record<string, Record<string, unknown>>>
    components: { schemas: Record<string, unknown> }
  }

  it('describes every contract once, with its scope and its errors', () => {
    for (const contract of CONTRACTS) {
      const operation = document.paths[contract.path]?.[contract.method.toLowerCase()]
      expect(operation?.operationId, contract.id).toBe(contract.id)
      const responses = Object.keys(operation?.responses as object)
      if (contract.access !== 'public') expect(responses, contract.id).toContain('401')
      if (typeof contract.access === 'object') {
        expect(operation?.['x-required-scope']).toBe(contract.access.scope)
      }
    }
  })

  it('points every schema reference at a component that exists', () => {
    const refs = [...JSON.stringify(document).matchAll(/"\$ref":"#\/components\/schemas\/(\w+)"/g)]
    expect(refs.length).toBeGreaterThan(0)
    for (const [, name] of refs) expect(document.components.schemas).toHaveProperty(name!)
  })

  it('never describes a secret, an address or a credential in a response', () => {
    // Printers are listed to everyone who browses; their endpoints and keys must stay with the admin.
    const forbidden = /hash|password|secret|credential|cookie|apikey|endpoint|ip$/i
    const names = new Set<string>()
    const collect = (node: unknown) => {
      if (Array.isArray(node)) return node.forEach(collect)
      if (!node || typeof node !== 'object') return
      const properties = (node as { properties?: Record<string, unknown> }).properties
      for (const name of Object.keys(properties ?? {})) names.add(name)
      Object.values(node).forEach(collect)
    }
    collect(document.components.schemas)
    for (const path of Object.values(document.paths)) {
      for (const operation of Object.values(path)) collect(operation.responses)
    }
    expect([...names].filter((name) => forbidden.test(name))).toEqual([])
  })

  it('never tells clients that objects are closed', () => {
    expect(JSON.stringify(document)).not.toContain('"additionalProperties":false')
  })
})

describe('published OpenAPI document', () => {
  const generated = buildOpenApiDocument(CONTRACTS, { version: 'any' })
  const published = (name: string) =>
    JSON.parse(readFileSync(new URL('../../../docs/api/' + name, import.meta.url), 'utf8'))

  it('is the one the code describes', () => {
    const committed = published('openapi.json')
    // The release number is stamped when the file is written; nothing else may differ.
    committed.info.version = 'any'
    expect(committed, 'docs/api/openapi.json is stale: run `npm run api:openapi`').toEqual(
      generated,
    )
  })

  it('breaks nothing clients of the last release rely on', () => {
    expect(breakingChanges(published('openapi.baseline.json'), generated)).toEqual([])
  })
})

describe('breaking-change check', () => {
  type Document = Record<string, any>
  const json = (schema: object) => ({ content: { 'application/json': { schema } } })
  const base: Document = {
    paths: {
      '/things': {
        get: {
          'x-required-scope': 'model:read',
          parameters: [
            { name: 'limit', in: 'query', required: false, schema: { type: 'integer' } },
          ],
          responses: { '200': json({ $ref: '#/components/schemas/Thing' }) },
        },
        post: {
          'x-required-scope': 'model:write',
          requestBody: {
            required: true,
            ...json({
              type: 'object',
              properties: { name: { type: 'string' }, kind: { type: 'string', enum: ['a', 'b'] } },
              required: ['name'],
            }),
          },
          responses: { '201': json({ $ref: '#/components/schemas/Thing' }) },
        },
      },
    },
    components: {
      schemas: {
        Thing: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            note: { anyOf: [{ type: 'string' }, { type: 'null' }] },
            tags: { type: 'array', items: { type: 'string' } },
          },
          required: ['id', 'note', 'tags'],
        },
      },
    },
  }
  const thing = (doc: Document) => doc.components.schemas.Thing
  const body = (doc: Document) =>
    doc.paths['/things'].post.requestBody.content['application/json'].schema
  const query = (doc: Document) => doc.paths['/things'].get.parameters

  it.each<[string, (doc: Document) => void, RegExp]>([
    ['an operation is removed', (doc) => delete doc.paths['/things'].get, /GET \/things: removed/],
    [
      'an operation needs another scope',
      (doc) => (doc.paths['/things'].get['x-required-scope'] = 'model:write'),
      /needs scope model:write/,
    ],
    [
      'the success status changes',
      (doc) => (doc.paths['/things'].post.responses = { '200': json({ type: 'object' }) }),
      /answers 200 instead of 201/,
    ],
    ['a response field is removed', (doc) => delete thing(doc).properties.note, /\.note: removed/],
    [
      'a response field may be missing',
      (doc) => (thing(doc).required = ['id', 'tags']),
      /\.note: no longer always present/,
    ],
    [
      'a response field may now be null',
      (doc) => (thing(doc).properties.id = { anyOf: [{ type: 'string' }, { type: 'null' }] }),
      /\.id: type string became null\|string/,
    ],
    [
      'list items change type',
      (doc) => (thing(doc).properties.tags.items = { type: 'number' }),
      /\.tags\[\]: type string became number/,
    ],
    [
      'a request needs a new field',
      (doc) => {
        body(doc).properties.size = { type: 'number' }
        body(doc).required.push('size')
      },
      /\.size: new required field/,
    ],
    [
      'an optional field becomes required',
      (doc) => body(doc).required.push('kind'),
      /\.kind: now required/,
    ],
    [
      'a request accepts fewer values',
      (doc) => (body(doc).properties.kind.enum = ['a']),
      /\.kind: no longer accepts b/,
    ],
    [
      'a query parameter becomes required',
      (doc) => (query(doc)[0].required = true),
      /query limit parameter is now required/,
    ],
    [
      'a new query parameter is required',
      (doc) =>
        query(doc).push({ name: 'q', in: 'query', required: true, schema: { type: 'string' } }),
      /new required query q parameter/,
    ],
  ])('flags it when %s', (_, change, expected) => {
    const after = structuredClone(base)
    change(after)
    expect(breakingChanges(base, after).join('\n')).toMatch(expected)
  })

  it.each<[string, (doc: Document) => void]>([
    ['an operation is added', (doc) => (doc.paths['/more'] = { get: doc.paths['/things'].get })],
    [
      'an optional request field is added',
      (doc) => (body(doc).properties.size = { type: 'number' }),
    ],
    ['a response field is added', (doc) => (thing(doc).properties.size = { type: 'number' })],
    [
      'a request accepts null too',
      (doc) => (body(doc).properties.name = { anyOf: [{ type: 'string' }, { type: 'null' }] }),
    ],
    ['a request accepts another value', (doc) => body(doc).properties.kind.enum.push('c')],
    [
      'an optional query parameter is added',
      (doc) =>
        query(doc).push({ name: 'q', in: 'query', required: false, schema: { type: 'string' } }),
    ],
  ])('allows it when %s', (_, change) => {
    const after = structuredClone(base)
    change(after)
    expect(breakingChanges(base, after)).toEqual([])
  })
})
