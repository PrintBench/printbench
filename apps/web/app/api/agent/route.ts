import { z } from 'zod'
import { getDb } from '@pb/db'
import {
  heartbeat,
  authenticateAgent,
  completeAgentJob,
  pairAgent,
  pollAgent,
  waitForAgentWork,
} from '@pb/core/agent'
import { completion } from '@pb/core/agent-protocol'

const key = z.string().regex(/^[A-Za-z0-9_-]{43}$/)
const result = z.object({ id: z.uuid(), result: completion })
const empty = (status: number) => new Response(null, { status })

// Authenticate before accepting pictures. Bound chunked uploads as well as
// clients that declare a Content-Length. A 10 MiB JPEG expands in base64.
async function body(request: Request, limit: number) {
  if (!request.body || Number(request.headers.get('content-length')) > limit) return null
  const reader = request.body.getReader()
  let size = 0
  const chunks: Uint8Array[] = []
  try {
    for (;;) {
      const { value, done } = await reader.read()
      if (done) break
      size += value.length
      if (size > limit) {
        await reader.cancel()
        return null
      }
      chunks.push(value)
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8')) as unknown
  } catch {
    return null
  }
}

export async function POST(request: Request) {
  const token = request.headers.get('authorization')?.match(/^Bearer ([A-Za-z0-9_-]{43})$/)?.[1]
  if (!token) return empty(401)
  const db = getDb()
  const action = request.headers.get('x-printbench-agent')
  try {
    if (action === 'pair') {
      const pairing = key.safeParse(await body(request, 128))
      return empty(pairing.success && (await pairAgent(db, pairing.data, token)) ? 204 : 401)
    }
    const agentId = await authenticateAgent(db, token)
    if (!agentId) return empty(401)
    if (action === 'heartbeat') {
      const id = z.uuid().safeParse(await body(request, 64))
      return empty(id.success && (await heartbeat(db, agentId, id.data)) ? 204 : 409)
    }
    if (action === 'wait') {
      const version = z
        .string()
        .regex(/^\d+\.\d+\.\d+([-][a-zA-Z0-9.-]+)?$/)
        .max(64)
        .safeParse(request.headers.get('x-printbench-version'))
      return empty(
        (await waitForAgentWork(db, agentId, request.signal, version.success ? version.data : null))
          ? 200
          : 204,
      )
    }
    if (action === 'poll') {
      const job = await pollAgent(db, agentId)
      return job ? Response.json(job, { headers: { 'Cache-Control': 'no-store' } }) : empty(204)
    }
    if (action === 'complete') {
      const parsed = result.safeParse(await body(request, 14_100_000))
      if (!parsed.success) return empty(400)
      return empty(
        (await completeAgentJob(db, agentId, parsed.data.id, parsed.data.result)) ? 204 : 409,
      )
    }
    return empty(400)
  } catch {
    // Never put request bodies, credentials or query parameters in logs.
    return empty(503)
  }
}
