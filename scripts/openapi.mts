/**
 * Writes the API's OpenAPI document to docs/api/, where pull requests show how
 * the API changed.
 *
 *   npm run api:openapi              refresh docs/api/openapi.json
 *   npm run api:openapi -- --release also make it the baseline (a release step)
 *
 * openapi.json must match what the code describes, and nothing in it may break
 * openapi.baseline.json, the document clients were last promised. The tests in
 * packages/api/src/contracts.test.ts check both, so CI needs no step of its own.
 */

import { readFile, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import prettier from 'prettier'
import { CONTRACTS, breakingChanges, buildOpenApiDocument } from '@pb/api'

const root = fileURLToPath(new URL('..', import.meta.url))
const current = root + 'docs/api/openapi.json'
const baseline = root + 'docs/api/openapi.baseline.json'

const { version } = JSON.parse(await readFile(root + 'package.json', 'utf8')) as { version: string }
const document = buildOpenApiDocument(CONTRACTS, { version })
const options = await prettier.resolveConfig(current)
const text = await prettier.format(JSON.stringify(document), { ...options, parser: 'json' })

await writeFile(current, text)
console.log('Wrote docs/api/openapi.json')

if (process.argv.includes('--release')) {
  const promised = JSON.parse(await readFile(baseline, 'utf8').catch(() => '{}'))
  const broken = breakingChanges(promised, document)
  if (broken.length > 0) {
    console.error('Not made the baseline: it breaks clients of the last one.\n' + broken.join('\n'))
    process.exit(1)
  }
  await writeFile(baseline, text)
  console.log('Wrote docs/api/openapi.baseline.json')
}
