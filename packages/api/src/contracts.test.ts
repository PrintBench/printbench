// @contract api/contracts
import { describe, expect, it } from 'vitest'
import { ACTION_MINIMUM_ROLE, ROLE_ORDER, roleAtLeast } from '@pb/core/policy'
import { CONTRACTS } from './contracts'
import { buildOpenApiDocument } from './openapi'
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
