// @covers PRINTER-003
import { mkdtemp, rm, stat } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { randomUUID } from 'node:crypto'
import { it, expect } from 'vitest'
import { BlinkCloudError } from '@pb/core/blink-cloud'
import { deliver, loadIdentity, runAgent } from './agent-runtime'

const refresh = {
  id: randomUUID(),
  remainingMs: 55000,
  request: { op: 'refresh' as const, hardwareId: randomUUID(), refreshToken: 'old' },
}
it('delivers the same rotated token after a 30 second server outage without rotating twice', async () => {
  let now = 0,
    rotations = 0
  const accepted: unknown[] = []
  await deliver(
    refresh,
    async (_, data) => {
      if (now < 30000) throw Error('offline')
      accepted.push(data)
      return new Response(null, { status: 204 })
    },
    async () => ({ refreshToken: 'new-' + ++rotations }),
    () => now,
    async (ms) => {
      now += ms
    },
  )
  expect(rotations).toBe(1)
  expect(accepted).toEqual([
    { id: refresh.id, result: { ok: true, value: { refreshToken: 'new-1' } } },
  ])
})
it('only forwards safe HTTP metadata when the sign-in page refuses access', async () => {
  let answer: unknown
  await deliver(
    refresh,
    async (_, body) => {
      answer = body
      return new Response(null, { status: 204 })
    },
    async () => {
      throw new BlinkCloudError('unsupported', 'private body', undefined, {
        status: 406,
        step: 'starting sign-in',
      })
    },
  )
  expect(answer).toEqual({
    id: refresh.id,
    result: { ok: false, error: 'unsupported', http: { status: 406, step: 'starting sign-in' } },
  })
})
it('reuses the private identity only with the original server', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pb-agent-'))
  try {
    const file = join(dir, 'identity')
    const token = await loadIdentity('https://home.example', file)
    expect(await loadIdentity('https://home.example', file)).toBe(token)
    expect((await stat(file)).mode & 0o077).toBe(0)
    await expect(loadIdentity('https://other.example', file)).rejects.toThrow()
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
it('pairs once and stops collecting jobs on revocation', async () => {
  const actions: string[] = []
  const controller = new AbortController()
  await runAgent({
    url: new URL('https://home.example'),
    token: 'private',
    pairing: 'invite',
    version: '1.0.0',
    signal: controller.signal,
    transport: async (_, init) => {
      const action = new Headers(init?.headers).get('X-PrintBench-Agent')!
      actions.push(action)
      if (actions.length >= 3) controller.abort()
      return new Response(null, { status: action === 'pair' ? 204 : 401 })
    },
  })
  expect(actions).toEqual(['wait', 'pair', 'wait'])
})
