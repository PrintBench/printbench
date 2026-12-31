// Runs inside the built image, with external networking disabled. A Mini's
// power check is local, so this exercises the real client without a Blink login.
import { Buffer } from 'node:buffer'
import { clearTimeout, setTimeout } from 'node:timers'
import process from 'node:process'
import console from 'node:console'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { readFileSync } from 'node:fs'
import { createServer } from 'node:https'
import { randomUUID } from 'node:crypto'
const id = randomUUID()
const version = JSON.parse(readFileSync('/app/package.json', 'utf8')).version
let bearer,
  child,
  paired = false,
  claims = 0,
  deliveries = 0
const server = createServer(
  { key: readFileSync('/fixture/key.pem'), cert: readFileSync('/fixture/cert.pem') },
  async (req, res) => {
    assert.equal(req.url, '/api/agent')
    assert.equal(req.headers['x-printbench-version'], version)
    const action = req.headers['x-printbench-agent']
    const chunks = []
    for await (const chunk of req) chunks.push(chunk)
    const text = Buffer.concat(chunks).toString()
    if (!paired) {
      if (action === 'wait') return res.writeHead(401).end()
      assert.equal(action, 'pair')
      assert.equal(JSON.parse(text), 'test-pairing')
      bearer = req.headers.authorization
      assert.match(bearer, /^Bearer [\w-]{43}$/)
      paired = true
      return res.writeHead(204).end()
    }
    assert.equal(req.headers.authorization, bearer)
    if (action === 'wait') {
      if (deliveries >= 2) {
        res.writeHead(204).end()
        child.kill('SIGTERM')
        return
      }
      return res.writeHead(claims ? 204 : 200).end()
    }
    if (action === 'poll') {
      assert.equal(++claims, 1)
      return res.end(
        JSON.stringify({
          id,
          remainingMs: 15000,
          request: {
            op: 'power',
            session: { accountId: 1, tier: 'e011', accessToken: 'fixture' },
            camera: { networkId: 1, blinkId: 1, kind: 'mini' },
          },
        }),
      )
    }
    assert.equal(action, 'complete')
    assert.deepEqual(JSON.parse(text), { id, result: { ok: true, value: null } })
    if (++deliveries === 1) {
      child.kill('SIGTERM')
      return res.writeHead(503).end()
    }
    res.writeHead(204).end()
  },
)
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const timeout = setTimeout(() => process.exit(1), 30000)
for (const pairing of ['test-pairing', '']) {
  child = spawn('/usr/local/bin/entrypoint.sh', ['agent'], {
    stdio: 'inherit',
    env: {
      ...process.env,
      PRINTBENCH_URL: 'https://127.0.0.1:' + server.address().port,
      PRINTBENCH_PAIR: pairing,
      NODE_EXTRA_CA_CERTS: '/fixture/cert.pem',
    },
  })
  const [code] = await once(child, 'exit')
  assert.equal(code, 0)
  assert.equal(deliveries, 2)
}
clearTimeout(timeout)
server.close()
console.log('Agent paired, drained its result and reused its identity.')
