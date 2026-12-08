/**
 * What a newer OpenAPI document breaks for clients written against an older one.
 *
 * Version 1 promises to only ever add: new operations, new optional inputs, new
 * response fields and new enum values in responses (clients are told to ignore
 * what they do not recognise). Anything else is listed here, so CI can refuse it.
 *
 * This reads the documents `buildOpenApiDocument` writes, not OpenAPI in general:
 * schemas are JSON Schema 2020-12 with `$ref`s into `components.schemas`, and
 * nullability is `anyOf` with `{ type: 'null' }`.
 */

type Json = Record<string, unknown>

const METHODS = ['get', 'post', 'put', 'patch', 'delete'] as const

/** Which way data flows decides what may change: a request may widen, a response may narrow. */
type Flow = 'request' | 'response'

export function breakingChanges(before: Json, after: Json): string[] {
  const found: string[] = []
  const beforePaths = (before.paths ?? {}) as Record<string, Json>
  const afterPaths = (after.paths ?? {}) as Record<string, Json>
  const old = (node: unknown) => resolve(node, before)
  const now = (node: unknown) => resolve(node, after)

  for (const [path, beforeItem] of Object.entries(beforePaths)) {
    for (const method of METHODS) {
      const was = beforeItem[method] as Json | undefined
      if (!was) continue
      const where = `${method.toUpperCase()} ${path}`
      const is = afterPaths[path]?.[method] as Json | undefined
      if (!is) {
        found.push(`${where}: removed`)
        continue
      }

      if (was['x-required-scope'] !== is['x-required-scope']) {
        found.push(
          `${where}: needs scope ${String(is['x-required-scope'])} instead of ${String(was['x-required-scope'])}`,
        )
      }

      const success = (operation: Json) =>
        Object.keys((operation.responses ?? {}) as Json).find((code) => /^[23]/.test(code))
      if (success(was) !== success(is)) {
        found.push(`${where}: answers ${success(is)} instead of ${success(was)}`)
      }

      compareParameters(where, was, is, old, now, found)

      const wasBody = bodySchema(was.requestBody)
      const isBody = bodySchema(is.requestBody)
      if (!wasBody && isBody && (is.requestBody as Json).required) {
        found.push(`${where}: now needs a request body`)
      } else if (wasBody && isBody) {
        compareSchemas(`${where} body`, old(wasBody), now(isBody), 'request', old, now, found)
      }

      const code = success(was)
      const wasResponse = code ? bodySchema((was.responses as Json)[code]) : undefined
      const isResponse = code ? bodySchema((is.responses as Json)[code]) : undefined
      if (wasResponse && !isResponse) {
        found.push(`${where}: no longer returns a body`)
      } else if (wasResponse && isResponse) {
        compareSchemas(
          `${where} response`,
          old(wasResponse),
          now(isResponse),
          'response',
          old,
          now,
          found,
        )
      }
    }
  }
  return found
}

function compareParameters(
  where: string,
  was: Json,
  is: Json,
  old: (node: unknown) => Json,
  now: (node: unknown) => Json,
  found: string[],
) {
  const key = (parameter: Json) => `${String(parameter.in)} ${String(parameter.name)}`
  const wasParameters = new Map(((was.parameters ?? []) as Json[]).map((p) => [key(p), p]))
  const isParameters = new Map(((is.parameters ?? []) as Json[]).map((p) => [key(p), p]))
  for (const [name, parameter] of wasParameters) {
    const current = isParameters.get(name)
    if (!current) {
      found.push(`${where}: ${name} parameter removed`)
      continue
    }
    if (current.required && !parameter.required) {
      found.push(`${where}: ${name} parameter is now required`)
    }
    compareSchemas(
      `${where} ${name}`,
      old(parameter.schema),
      now(current.schema),
      'request',
      old,
      now,
      found,
    )
  }
  for (const [name, parameter] of isParameters) {
    if (!wasParameters.has(name) && parameter.required) {
      found.push(`${where}: new required ${name} parameter`)
    }
  }
}

function compareSchemas(
  where: string,
  was: Json,
  is: Json,
  flow: Flow,
  old: (node: unknown) => Json,
  now: (node: unknown) => Json,
  found: string[],
  depth = 0,
) {
  // Deep enough for every schema in v1, and a stop for any that refers to itself.
  if (depth > 12) return

  const wasTypes = typesOf(was, old)
  const isTypes = typesOf(is, now)
  if (wasTypes.size > 0 && isTypes.size > 0) {
    // A request may accept more; a response may promise less.
    const [must, within] = flow === 'request' ? [wasTypes, isTypes] : [isTypes, wasTypes]
    const lost = [...must].filter((type) => !within.has(type))
    if (lost.length > 0) {
      found.push(
        `${where}: type ${[...wasTypes].sort().join('|')} became ${[...isTypes].sort().join('|')}`,
      )
      return
    }
  }

  const wasEnum = enumOf(was, old)
  const isEnum = enumOf(is, now)
  if (flow === 'request' && wasEnum && isEnum) {
    const dropped = [...wasEnum].filter((value) => !isEnum.has(value))
    if (dropped.length > 0) found.push(`${where}: no longer accepts ${dropped.join(', ')}`)
  }
  if (flow === 'request' && !wasEnum && isEnum) {
    found.push(`${where}: now only accepts ${[...isEnum].join(', ')}`)
  }

  const wasObject = objectOf(was, old)
  const isObject = objectOf(is, now)
  if (wasObject && isObject) {
    const wasProperties = (wasObject.properties ?? {}) as Record<string, unknown>
    const isProperties = (isObject.properties ?? {}) as Record<string, unknown>
    const wasRequired = new Set((wasObject.required ?? []) as string[])
    const isRequired = new Set((isObject.required ?? []) as string[])
    for (const [name, property] of Object.entries(wasProperties)) {
      const field = `${where}.${name}`
      if (!(name in isProperties)) {
        found.push(`${field}: removed`)
        continue
      }
      if (flow === 'request' && isRequired.has(name) && !wasRequired.has(name)) {
        found.push(`${field}: now required`)
      }
      if (flow === 'response' && wasRequired.has(name) && !isRequired.has(name)) {
        found.push(`${field}: no longer always present`)
      }
      compareSchemas(
        field,
        old(property),
        now(isProperties[name]),
        flow,
        old,
        now,
        found,
        depth + 1,
      )
    }
    if (flow === 'request') {
      for (const name of isRequired) {
        if (!(name in wasProperties)) found.push(`${where}.${name}: new required field`)
      }
    }
  }

  const wasItems = itemsOf(was, old)
  const isItems = itemsOf(is, now)
  if (wasItems && isItems) {
    compareSchemas(`${where}[]`, old(wasItems), now(isItems), flow, old, now, found, depth + 1)
  }
}

function resolve(node: unknown, document: Json): Json {
  let current = (node ?? {}) as Json
  for (let depth = 0; typeof current.$ref === 'string' && depth < 20; depth++) {
    const name = current.$ref.replace('#/components/schemas/', '')
    const schemas = ((document.components as Json | undefined)?.schemas ?? {}) as Json
    current = (schemas[name] ?? {}) as Json
  }
  return current
}

/** The schema and the branches of an `anyOf`/`oneOf`, refs followed. */
function branches(schema: Json, resolveIn: (node: unknown) => Json): Json[] {
  const choices = (schema.anyOf ?? schema.oneOf) as unknown[] | undefined
  return choices ? choices.map(resolveIn) : [schema]
}

function typesOf(schema: Json, resolveIn: (node: unknown) => Json): Set<string> {
  const types = new Set<string>()
  for (const branch of branches(schema, resolveIn)) {
    const type = branch.type
    if (Array.isArray(type)) type.forEach((t) => types.add(String(t)))
    else if (typeof type === 'string') types.add(type)
    else if ('const' in branch) types.add(typeof branch.const === 'string' ? 'string' : 'other')
    else if (branch.enum) types.add('string')
    // `integer` is a `number`; narrowing between them is still a change of type.
  }
  return types
}

function enumOf(schema: Json, resolveIn: (node: unknown) => Json): Set<unknown> | null {
  const values = new Set<unknown>()
  for (const branch of branches(schema, resolveIn)) {
    if (branch.type === 'null') continue
    if (Array.isArray(branch.enum)) branch.enum.forEach((value) => values.add(value))
    else if ('const' in branch) values.add(branch.const)
    else return null
  }
  return values.size > 0 ? values : null
}

function objectOf(schema: Json, resolveIn: (node: unknown) => Json): Json | undefined {
  return branches(schema, resolveIn).find((branch) => branch.type === 'object' || branch.properties)
}

function itemsOf(schema: Json, resolveIn: (node: unknown) => Json): unknown {
  return branches(schema, resolveIn).find((branch) => branch.type === 'array')?.items
}

function bodySchema(node: unknown): unknown {
  const content = ((node as Json | undefined)?.content ?? {}) as Record<string, Json>
  return content['application/json']?.schema
}
