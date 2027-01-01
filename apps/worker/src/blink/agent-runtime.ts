import { randomBytes } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { setTimeout as wait } from 'node:timers/promises'
import { z } from 'zod'
import { BlinkCloudError } from '@pb/core/blink-cloud'
import { assignment, executeAgentRequest, httpDetail } from '@pb/core/agent-protocol'

// This entry point has no database, no PrintBench server secrets and no listener.
// The volume contains only this agent's random bearer credential and origin.
const identity = z.object({ origin: z.string(), token: z.string().regex(/^[\w-]{43}$/) })
export async function loadIdentity(origin: string, file = '/data/agent.json') {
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

type Post = (action: string, data?: unknown, timeoutMs?: number) => Promise<Response>

export async function deliver(
  job: z.infer<typeof assignment>,
  post: Post,
  execute = executeAgentRequest,
  now = Date.now,
  sleep: (ms: number) => Promise<void> = wait,
) {
  const deadline = now() + job.remainingMs
  if (job.remainingMs <= 0) return
  const pulse =
    job.request.op === 'snapshot'
      ? setInterval(() => {
          void post('heartbeat', job.id, 8000)
            .then((r) => r.body?.cancel())
            .catch(() => {})
        }, 12000)
      : null
  try {
    let result
    try {
      result = { ok: true, value: await execute(job.request) }
    } catch (e) {
      const detail = httpDetail.safeParse(e instanceof BlinkCloudError ? e.http : null)
      result = {
        ok: false,
        error: e instanceof BlinkCloudError ? e.code : 'unavailable',
        http: detail.success ? detail.data : undefined,
      }
    }
    // Retry the answer, never the Blink operation. In particular a successful
    // refresh can invalidate the only token the server knows about.
    let backoff = 500
    while (now() < deadline) {
      const reply = await post(
        'complete',
        { id: job.id, result },
        Math.max(1, Math.min(15000, deadline - now())),
      ).catch(() => null)
      if (reply) {
        await reply.body?.cancel().catch(() => {})
        if ([204, 409, 401, 400, 413].includes(reply.status)) return
      }
      await sleep(Math.max(0, Math.min(backoff, deadline - now())))
      backoff = Math.min(backoff * 2, 4000)
    }
    console.warn('[agent] Result expired before delivery.')
  } finally {
    if (pulse) clearInterval(pulse)
  }
}

export async function runAgent({
  url,
  token,
  version,
  signal,
  pairing,
  transport = fetch,
}: {
  url: URL
  token: string
  version: string
  signal: AbortSignal
  pairing?: string
  transport?: typeof fetch
}) {
  const post: Post = async (action, data, timeout = 30000) => {
    const timed = AbortSignal.timeout(timeout)
    // Stop waiting for new work immediately, but finish claimed jobs.
    return transport(new URL('/api/agent', url), {
      method: 'POST',
      redirect: 'error',
      signal: action === 'wait' ? AbortSignal.any([signal, timed]) : timed,
      headers: {
        Authorization: 'Bearer ' + token,
        'X-PrintBench-Agent': action,
        'X-PrintBench-Version': version,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(data),
    })
  }
  const pending = new Set<Promise<void>>()
  let backoff = 1000,
    online = false
  const pause = (ms: number) => wait(ms, undefined, { signal }).catch(() => {})
  while (!signal.aborted) {
    try {
      if (pending.size >= 4) await Promise.race(pending)
      if (signal.aborted) break
      let response = await post('wait')
      if (response.status === 200) {
        await response.body?.cancel()
        if (signal.aborted) break
        response = await post('poll', undefined, 5000)
      }
      if (response.status === 401) {
        await response.body?.cancel()
        if (pairing) {
          const attempt = await post('pair', pairing)
          await attempt.body?.cancel()
          if (attempt.status === 204) {
            pairing = undefined
            continue
          }
          if (attempt.status !== 401) throw Error()
        }
        console.warn('[agent] Pairing expired or revoked. Remove this container and pair again.')
        // A terminal rejection should not trigger Docker's restart policy.
        while (!signal.aborted) await pause(60000)
        break
      }
      if (response.status !== 200 && response.status !== 204) {
        await response.body?.cancel()
        throw Error()
      }
      if (response.status === 200) {
        const parsed = assignment.safeParse(await response.json())
        if (!parsed.success) {
          console.warn('[agent] Incompatible request. Update the PrintBench Agent image.')
          await pause(5000)
          continue
        }
        const task = deliver(parsed.data, post)
          .catch(() => console.warn('[agent] Delivery failed.'))
          .finally(() => pending.delete(task))
        pending.add(task)
      } else await pause(250)
      pairing = undefined
      if (!online) console.log('[agent] Connected to PrintBench.')
      online = true
      backoff = 1000
    } catch {
      if (signal.aborted) break
      if (online || backoff === 1000) console.warn('[agent] Cannot reach PrintBench. Retrying.')
      online = false
      await pause(backoff)
      backoff = Math.min(30000, backoff * 2)
    }
  }
  await Promise.allSettled(pending)
}
