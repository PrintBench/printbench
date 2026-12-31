import { randomBytes } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { setTimeout as wait } from 'node:timers/promises'
import { z } from 'zod'
import { BlinkCloudError } from '@pb/core/blink-cloud'
import { assignment, executeAgentRequest } from '@pb/core/agent-protocol'

// This entry point has no database, no PrintBench server secrets and no listener.
// The volume contains only this agent's random bearer credential and origin.
const identity = z.object({ origin: z.string(), token: z.string().regex(/^[\w-]{43}$/) })
async function loadIdentity(origin: string) {
  const file = '/data/agent.json'
  try {
    const saved = identity.parse(JSON.parse(await readFile(file, 'utf8')))
    if (saved.origin !== origin) throw Error()
    return saved.token
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code !== 'ENOENT') throw e
  }
  const token = randomBytes(32).toString('base64url')
  await writeFile(file, JSON.stringify({ origin, token }), { mode: 0o600, flag: 'wx' })
  return token
}

async function run() {
  const url = new URL(process.env.PRINTBENCH_URL ?? '')
  if (url.protocol !== 'https:' || url.username || url.password || url.href !== url.origin + '/')
    throw Error()
  const token = await loadIdentity(url.origin)
  let pairing = process.env.PRINTBENCH_PAIR
  delete process.env.PRINTBENCH_PAIR
  async function post(action: string, data?: unknown) {
    return fetch(new URL('/api/agent', url), {
      method: 'POST',
      redirect: 'error',
      signal: AbortSignal.timeout(30000),
      headers: {
        Authorization: 'Bearer ' + token,
        'X-PrintBench-Agent': action,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(data),
    })
  }
  async function deliver(job: z.infer<typeof assignment>) {
    let result
    try {
      result = { ok: true, value: await executeAgentRequest(job.request) }
    } catch (e) {
      result = { ok: false, error: e instanceof BlinkCloudError ? e.code : 'unavailable' }
    }
    // Retry delivery of the same answer only. Repeating a camera command could
    // wake a battery camera twice or replay a rotated refresh token.
    for (const delay of [0, 1000, 3000]) {
      if (delay) await wait(delay)
      const reply = await post('complete', { id: job.id, result }).catch(() => null)
      if (reply) {
        await reply.body?.cancel()
        if (reply.status === 204 || reply.status === 409 || reply.status === 401) return
      }
    }
    console.warn('[agent] Could not deliver the Blink result.')
  }
  let backoff = 1000,
    online = false
  const pending = new Set<Promise<void>>()
  for (;;) {
    try {
      if (pending.size >= 4) await Promise.race(pending)
      let response = await post('wait')
      if (response.status === 200) {
        await response.body?.cancel()
        response = await post('poll')
      }
      if (response.status === 401) {
        await response.body?.cancel()
        if (!pairing) {
          if (online || backoff === 1000)
            console.warn('[agent] Pairing revoked. Remove this container and pair again.')
          online = false
          backoff = 30000
          await wait(backoff)
          continue
        }
        const attempt = await post('pair', pairing)
        await attempt.body?.cancel()
        if (attempt.status === 401) {
          if (online || backoff === 1000)
            console.warn('[agent] Pairing expired or revoked. Create a new command in PrintBench.')
          online = false
          backoff = 30000
          await wait(backoff)
        } else if (attempt.status !== 204) throw Error()
        continue
      }
      if (response.status !== 200 && response.status !== 204) {
        await response.body?.cancel()
        throw Error()
      }
      const job = response.status === 200 ? assignment.parse(await response.json()) : null
      pairing = undefined
      if (!online) console.log('[agent] Connected to PrintBench.')
      online = true
      backoff = 1000
      if (job) {
        const task = deliver(job).finally(() => pending.delete(task))
        pending.add(task)
      } else await wait(250)
    } catch {
      if (online || backoff === 1000) console.warn('[agent] Cannot reach PrintBench. Retrying.')
      online = false
      await wait(backoff)
      backoff = Math.min(30000, backoff * 2)
    }
  }
}
run().catch(() => {
  console.error('[agent] Check the HTTPS address and writable agent volume.')
  process.exitCode = 1
})
