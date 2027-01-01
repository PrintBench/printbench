import { readFileSync } from 'node:fs'
import { runAgent, loadIdentity } from './agent-runtime'

const controller = new AbortController()
for (const name of ['SIGTERM', 'SIGINT']) process.once(name, () => controller.abort())

async function run() {
  const url = new URL(process.env.PRINTBENCH_URL ?? '')
  if (url.protocol !== 'https:' || url.username || url.password || url.href !== url.origin + '/')
    throw Error()
  const token = await loadIdentity(url.origin)
  const version = JSON.parse(readFileSync('/app/package.json', 'utf8')).version
  const pairing = process.env.PRINTBENCH_PAIR
  delete process.env.PRINTBENCH_PAIR
  await runAgent({ url, version, token, pairing, signal: controller.signal })
}
run().catch(() => {
  console.error('[agent] Check the HTTPS address and writable agent volume.')
  process.exitCode = 1
})
