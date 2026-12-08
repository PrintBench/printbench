// @contract api/contracts
import { readFileSync, readdirSync } from 'node:fs'
import { join, relative, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { CONTRACTS } from '@pb/api'

/*
 * The OpenAPI document is built from the contracts, and the server enforces
 * whatever contract a route file binds. Both are only true if every contract
 * has a route file serving it, and every route file serves its own contract
 * through apiRoute: a hand-rolled handler would skip scope, can() and the
 * rate limit, and a missing one would be documented but answer 404.
 */

const root = fileURLToPath(new URL('../../app/api/v1', import.meta.url))
/** Served before the public API existed, with their own pairing and shapes. */
const LEGACY = ['clipper']

function routeFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name)
    if (entry.isDirectory()) return LEGACY.includes(entry.name) ? [] : routeFiles(path)
    return entry.name === 'route.ts' ? [path] : []
  })
}

/** `me/tokens/[id]/route.ts` → `/me/tokens/{id}` */
function pathOf(file: string): string {
  const segments = relative(root, file).split(sep).slice(0, -1)
  return '/' + segments.map((segment) => segment.replace(/^\[(\w+)\]$/, '{$1}')).join('/')
}

const bindings = routeFiles(root).flatMap((file) => {
  const source = readFileSync(file, 'utf8')
  const exported = [
    ...source.matchAll(/export const (GET|POST|PUT|PATCH|DELETE)\s*=\s*(?:apiRoute\(\s*(\w+))?/g),
  ]
  const functions = [
    ...source.matchAll(/export (?:async )?function (GET|POST|PUT|PATCH|DELETE)\b/g),
  ]
  const route = (method: string | undefined) => `${method} ${pathOf(file)}`
  return [
    ...exported.map(([, method, contract]) => ({
      file: relative(root, file),
      route: route(method),
      contract,
    })),
    // A plain exported function is never wrapped, so it binds no contract.
    ...functions.map(([, method]) => ({
      file: relative(root, file),
      route: route(method),
      contract: undefined,
    })),
  ]
})

describe('public API route files', () => {
  it('serve every method through apiRoute and the contract for that path', () => {
    expect(bindings.length).toBeGreaterThan(0)
    for (const binding of bindings) {
      const contract = CONTRACTS.find((entry) => entry.id === binding.contract)
      expect(contract, binding.file).toBeDefined()
      expect(`${contract!.method} ${contract!.path}`, binding.file).toBe(binding.route)
    }
  })

  it('exist for every contract', () => {
    const served = new Set(bindings.map((binding) => binding.contract))
    for (const contract of CONTRACTS) expect(served, contract.id).toContain(contract.id)
  })
})
