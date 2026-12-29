/**
 * Writes the Bruno collection (https://www.usebruno.com) for the REST API, from
 * docs/api/openapi.json. It is published in the printbench-bruno repository.
 *
 *   npm run api:bruno -- --out ../printbench-bruno
 *
 * Bruno can import an OpenAPI document itself, but the result has no server
 * address or token to fill in, loses the descriptions, and fills request bodies
 * with blanks and zeros that would overwrite real data when sent. So the files
 * are written here, in Bruno's OpenCollection YAML format.
 *
 * Request folders are replaced whole, so a renamed endpoint leaves nothing
 * behind. Everything else in the directory (README, licence, .git) is left alone.
 */

import { mkdir, readFile, readdir, rm, stat, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { stringify } from 'yaml'

interface Parameter {
  name: string
  in: 'path' | 'query' | 'header'
  required: boolean
  description?: string
  schema: { default?: unknown; enum?: unknown[] }
}

interface Operation {
  summary: string
  description?: string
  tags: [string]
  security: unknown[]
  'x-required-scope'?: string
  parameters?: Parameter[]
  requestBody?: { content: { 'application/json'?: { example?: unknown } } }
}

interface Document {
  info: { version: string }
  servers: [{ url: string }]
  tags: { name: string }[]
  paths: Record<string, Record<string, Operation>>
}

const { values } = parseArgs({ options: { out: { type: 'string' } } })
if (!values.out) {
  console.error('Say where to write the collection: npm run api:bruno -- --out ../printbench-bruno')
  process.exit(1)
}
const out = resolve(values.out)
const source = fileURLToPath(new URL('../docs/api/openapi.json', import.meta.url))
const document = JSON.parse(await readFile(source, 'utf8')) as Document

const exists = (path: string) =>
  stat(path).then(
    () => true,
    () => false,
  )
const write = (path: string, content: unknown) =>
  writeFile(join(out, path), stringify(content, { lineWidth: 0 }))

await mkdir(out, { recursive: true })
const entries = await readdir(out, { withFileTypes: true })
// Folders are deleted below, so only work in a new directory or one this script wrote.
if (
  entries.some((entry) => entry.name !== '.git') &&
  !(await exists(join(out, 'opencollection.yml')))
) {
  console.error(`${out} has files in it but is not a Bruno collection. Nothing was written.`)
  process.exit(1)
}
for (const entry of entries) {
  if (entry.isDirectory() && (await exists(join(out, entry.name, 'folder.yml')))) {
    await rm(join(out, entry.name), { recursive: true })
  }
}

await write('opencollection.yml', {
  opencollection: '1.0.0',
  info: { name: 'PrintBench API', version: document.info.version },
  request: { auth: { type: 'bearer', token: '{{token}}' } },
  docs: {
    content: [
      `The REST API of [PrintBench](https://printbench.app), as of v${document.info.version}.`,
      '',
      '1. Choose the **My PrintBench** environment and set `baseUrl` to the address of your instance, with no slash at the end.',
      '2. In PrintBench, make a token in **Account settings → API tokens**. Start with the **Read only** preset. Paste it into `token`; Bruno keeps it out of the collection files.',
      '3. Send **Identity → The user and token making this request** to check both.',
      '',
      'Requests act on your real library, as you. Read the body before sending anything that is not a `GET`.',
      '',
      'Full documentation: https://docs.printbench.app/api/',
    ].join('\n'),
    type: 'text/markdown',
  },
  bundled: false,
})

await mkdir(join(out, 'environments'), { recursive: true })
await write('environments/My PrintBench.yml', {
  name: 'My PrintBench',
  variables: [
    { name: 'baseUrl', value: 'https://printbench.example.com' },
    { secret: true, name: 'token' },
  ],
})

for (const [index, { name }] of document.tags.entries()) {
  await mkdir(join(out, name), { recursive: true })
  await write(`${name}/folder.yml`, {
    info: { name, type: 'folder', seq: index + 1 },
    request: { auth: 'inherit' },
  })
}

const seq: Record<string, number> = {}
const written = new Set<string>()
for (const [path, methods] of Object.entries(document.paths)) {
  for (const [method, operation] of Object.entries(methods)) {
    const [tag] = operation.tags
    seq[tag] = (seq[tag] ?? 0) + 1
    const file = `${tag}/${operation.summary.replace(/[/\\:*?"<>|]/g, '-')}.yml`
    // Case is ignored on macOS and Windows, where two such files would be one.
    if (written.has(file.toLowerCase())) throw new Error(`Two endpoints would be ${file}`)
    written.add(file.toLowerCase())
    await write(file, request(path, method, operation, seq[tag]))
  }
}
console.log(`Wrote ${written.size} requests to ${out}`)

function request(path: string, method: string, operation: Operation, order: number) {
  const parameters = operation.parameters ?? []
  const describe = ({ description, schema }: Parameter) => {
    const text = description ?? (schema.enum && `One of: ${schema.enum.join(', ')}`)
    return text ? { description: text } : {}
  }
  const value = ({ name, required, schema }: Parameter) =>
    // Quick search is refused without words to look for.
    String(schema.default ?? (required && name === 'q' ? 'benchy' : ''))
  // Optional inputs are listed but switched off, so a request works before they are filled in.
  const optional = ({ required }: Parameter) => (required ? {} : { disabled: true })

  const params = parameters
    .filter((parameter) => parameter.in !== 'header')
    .map((parameter) => ({
      name: parameter.name,
      value: value(parameter),
      type: parameter.in,
      ...describe(parameter),
      ...optional(parameter),
    }))
  const headers = parameters
    .filter((parameter) => parameter.in === 'header')
    .map((parameter) => ({
      name: parameter.name,
      // A fresh key each send; a fixed one would replay the first answer for a day.
      value: parameter.name === 'Idempotency-Key' ? '{{$guid}}' : value(parameter),
      ...describe(parameter),
      ...optional(parameter),
    }))
  const query = params.filter((param) => param.type === 'query' && !('disabled' in param))
  const search = query.map((param) => `${param.name}=${param.value}`).join('&')
  const scope = operation['x-required-scope']

  return {
    info: { name: operation.summary, type: 'http', seq: order },
    http: {
      method: method.toUpperCase(),
      url:
        `{{baseUrl}}${document.servers[0].url}${path.replace(/\{(\w+)\}/g, ':$1')}` +
        (search && `?${search}`),
      ...(headers.length > 0 && { headers }),
      ...(params.length > 0 && { params }),
      ...(operation.requestBody?.content['application/json'] && {
        body: {
          type: 'json',
          data: JSON.stringify(operation.requestBody.content['application/json'].example, null, 2),
        },
      }),
      // Left out, Bruno sends no Authorization header at all.
      ...(operation.security.length > 0 && { auth: 'inherit' }),
    },
    settings: {
      encodeUrl: true,
      timeout: 0,
      followRedirects: true,
      maxRedirects: 5,
      // Downloads can redirect to signed S3 links, which must not be sent the token.
      forwardAuthorizationHeader: false,
    },
    docs: [
      operation.description,
      scope
        ? `Needs a token with the \`${scope}\` scope.`
        : operation.security.length > 0
          ? 'Any working token can call this.'
          : 'Needs no token.',
    ]
      .filter(Boolean)
      .join('\n\n'),
  }
}
