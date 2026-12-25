// @covers API-004 BUG-cba4c88 BUG-335a724
// @bug cba4c88 335a724
import { randomUUID } from 'node:crypto'
import { createServer, type IncomingMessage, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { eq, inArray, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import {
  createWebhook,
  deliveryBodyFor,
  emitEvent,
  logPrint,
  resetSetting,
  updateSettings,
  verifyWebhook,
} from '@pb/core'
import { getDb, schema } from '@pb/db'
import { pumpWebhooks } from './sender'

/*
 * A webhook end to end against Postgres and a real HTTP receiver: a logged
 * print reaches it signed, a receiver that is down gets the event again on
 * the retry schedule, one that stays down is switched off, and an address the
 * admin has ruled out is never connected to.
 */

interface Received {
  path: string
  headers: IncomingMessage['headers']
  body: string
}

const user = randomUUID()
const library = randomUUID()
const model = randomUUID()
const received: Received[] = []
let answer = 200
let server: Server
let base: string
const webhookIds: string[] = []

async function addWebhook(url: string, events: string[]) {
  const created = await createWebhook(getDb(), { url, events, allowPrivate: true })
  webhookIds.push(created.webhook.id)
  return created
}

async function deliveriesFor(webhookId: string) {
  return getDb()
    .select()
    .from(schema.webhookDeliveries)
    .where(eq(schema.webhookDeliveries.webhookId, webhookId))
}

describe('webhook delivery', { tags: ['integration'] }, () => {
  beforeAll(async () => {
    // Webhook secrets are stored encrypted; CI has no .env to supply the key.
    vi.stubEnv('BETTER_AUTH_SECRET', 'webhook-sender-integration-test-secret')
    const db = getDb()
    await db.insert(schema.user).values({
      id: user,
      name: 'Hooks',
      email: user + '@example.test',
      role: 'admin',
    })
    await db.insert(schema.libraries).values({ id: library, name: 'Hooks ' + library, path: '/h' })
    await db.execute(sql`
      INSERT INTO models (id, library_id, path, name, slug, public_id, file_count, total_size)
      VALUES (${model}, ${library}, 'hooks', 'Hook model', ${'hk-' + model},
              ${'hk' + model.slice(0, 8)}, 1, 10)`)

    server = createServer((request, response) => {
      const chunks: Buffer[] = []
      request.on('data', (chunk: Buffer) => chunks.push(chunk))
      request.on('end', () => {
        received.push({
          path: request.url ?? '',
          headers: request.headers,
          body: Buffer.concat(chunks).toString('utf8'),
        })
        response.writeHead(answer).end(answer === 200 ? 'ok' : 'down for maintenance')
      })
    })
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`
  })

  afterAll(async () => {
    const db = getDb()
    await new Promise((resolve) => server.close(resolve))
    vi.unstubAllEnvs()
    if (webhookIds.length)
      await db.delete(schema.webhooks).where(inArray(schema.webhooks.id, webhookIds))
    await db.execute(
      sql`DELETE FROM domain_events WHERE data->>'modelPublicId' = ${'hk' + model.slice(0, 8)}`,
    )
    await db.delete(schema.printRuns).where(eq(schema.printRuns.modelId, model))
    await db.delete(schema.models).where(eq(schema.models.id, model))
    await db.delete(schema.libraries).where(eq(schema.libraries.id, library))
    if (webhookIds.length) {
      await db.delete(schema.auditEvents).where(inArray(schema.auditEvents.targetId, webhookIds))
    }
    await db.delete(schema.user).where(eq(schema.user.id, user))
  })

  it('sends a logged print, signed, and retries it on schedule while the receiver is down', async () => {
    const db = getDb()
    const { webhook, secret } = await addWebhook(`${base}/print`, ['print.logged'])

    const first = await logPrint(db, { modelId: model, status: 'success' })
    await pumpWebhooks(db, 'PrintBench/test')
    const [delivered] = received.splice(0)
    expect(delivered).toBeDefined()
    const id = String(delivered!.headers['webhook-id'])
    const timestamp = Number(delivered!.headers['webhook-timestamp'])
    expect(
      verifyWebhook(
        secret,
        id,
        timestamp,
        delivered!.body,
        String(delivered!.headers['webhook-signature']),
      ),
    ).toBe(true)
    expect(JSON.parse(delivered!.body)).toMatchObject({
      type: 'print.logged',
      data: {
        id: first.id,
        href: `/api/v1/prints/${first.id}`,
        // Named as the API names models, so a receiver can fetch it.
        modelPublicId: 'hk' + model.slice(0, 8),
        modelHref: `/api/v1/models/hk${model.slice(0, 8)}`,
      },
    })

    // The receiver goes down: the attempt is kept, and due again in about a minute.
    answer = 503
    const second = await logPrint(db, { modelId: model, status: 'failed' })
    await pumpWebhooks(db, 'PrintBench/test')
    expect(received.splice(0)).toHaveLength(1)
    const [waiting] = (await deliveriesFor(webhook.id)).filter((row) => row.status === 'pending')
    expect(waiting).toMatchObject({ attempts: 1, lastStatus: 503 })
    const wait = waiting!.nextAttemptAt.getTime() - Date.now()
    expect(wait).toBeGreaterThan(45_000)
    expect(wait).toBeLessThan(75_000)

    // Not due yet, so nothing is sent.
    await pumpWebhooks(db, 'PrintBench/test')
    expect(received).toHaveLength(0)

    // Back up, and the retry falls due: the same event arrives, under the same id.
    answer = 200
    await db
      .update(schema.webhookDeliveries)
      .set({ nextAttemptAt: new Date() })
      .where(eq(schema.webhookDeliveries.id, waiting!.id))
    await pumpWebhooks(db, 'PrintBench/test')
    const [retried] = received.splice(0)
    expect(JSON.parse(retried!.body).data.id).toBe(second.id)
    const [done] = (await deliveriesFor(webhook.id)).filter((row) => row.id === waiting!.id)
    expect(done).toMatchObject({ status: 'succeeded', attempts: 2 })
    const [healthy] = await db
      .select()
      .from(schema.webhooks)
      .where(eq(schema.webhooks.id, webhook.id))
    expect(healthy!.failingSince).toBeNull()
  })

  it('writes to a Discord webhook as a message Discord accepts, naming the model', async () => {
    const event = {
      id: randomUUID(),
      type: 'print.logged',
      occurredAt: new Date('2026-12-25T10:48:49Z'),
      data: { id: randomUUID(), modelPublicId: 'hk' + model.slice(0, 8), status: 'in_progress' },
    }
    const bodyFor = async (url: string) =>
      JSON.parse(await deliveryBodyFor(getDb(), { url, event })) as Record<string, unknown>

    // Discord answers 400 to a message with neither content nor embeds.
    for (const url of [
      'https://discord.com/api/webhooks/123/token',
      'https://canary.discord.com/api/v10/webhooks/123/token?thread_id=456',
      'https://discordapp.com/api/webhooks/123/token',
    ]) {
      expect(await bodyFor(url)).toMatchObject({
        embeds: [
          {
            title: 'A print was logged.',
            description: '**Hook model**',
            fields: [{ name: 'Status', value: 'in\\_progress' }],
            timestamp: '2026-12-25T10:48:49.000Z',
          },
        ],
        allowed_mentions: { parse: [] },
      })
    }
    // Anything else keeps the documented event, lookalike hosts included.
    for (const url of [
      'https://example.test/api/webhooks/123/token',
      'https://discord.com.example.test/api/webhooks/123/token',
    ]) {
      expect(await bodyFor(url)).toMatchObject({ type: 'print.logged', data: event.data })
    }
  })

  it('records nothing for an event no webhook listens for', async () => {
    const marker = randomUUID()
    await emitEvent(getDb(), 'queue.created', {
      id: marker,
      modelPublicId: 'hk' + model.slice(0, 8),
    })
    const rows = await getDb().execute(
      sql`SELECT 1 FROM domain_events WHERE data->>'id' = ${marker}`,
    )
    expect(rows.rows).toHaveLength(0)
  })

  it('switches off a webhook that has failed every delivery for three days', async () => {
    const db = getDb()
    const { webhook } = await addWebhook(`${base}/gone`, ['print.updated'])
    answer = 500
    await db
      .update(schema.webhooks)
      .set({ failingSince: new Date(Date.now() - 4 * 24 * 60 * 60 * 1000) })
      .where(eq(schema.webhooks.id, webhook.id))

    const { id } = await logPrint(db, { modelId: model, status: 'success' })
    const { updatePrint } = await import('@pb/core')
    await updatePrint(db, id, { rating: 3 })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined)
    await pumpWebhooks(db, 'PrintBench/test')
    const logged = warn.mock.calls.flat().join('\n')
    warn.mockRestore()
    received.splice(0)
    answer = 200

    const [off] = await db.select().from(schema.webhooks).where(eq(schema.webhooks.id, webhook.id))
    expect(off).toMatchObject({ active: false })
    expect(off!.disabledReason).toMatch(/three days/)
    const [event] = await db
      .select()
      .from(schema.auditEvents)
      .where(eq(schema.auditEvents.targetId, webhook.id))
    expect(event).toMatchObject({ action: 'webhook.disabled', actorType: 'system' })
    // The path of a webhook URL can be its password, so only the host is kept.
    expect(event!.targetLabel).toBe(new URL(base).host)
    expect(logged).toContain('turned off')
    expect(logged).not.toContain('/gone')
  })

  it('never connects to a private address once the admin has ruled them out', async () => {
    const db = getDb()
    // A name, not an IP, so the URL is accepted and the check happens after DNS.
    const { webhook } = await addWebhook(`${base.replace('127.0.0.1', 'localhost')}/lan`, [
      'print.deleted',
    ])
    await updateSettings(db, { webhookAllowPrivateNetworks: false })
    try {
      const { deletePrint } = await import('@pb/core')
      const { id } = await logPrint(db, { modelId: model, status: 'success' })
      await deletePrint(db, id)
      await pumpWebhooks(db, 'PrintBench/test')
    } finally {
      await resetSetting(db, 'webhookAllowPrivateNetworks')
    }
    expect(received.filter((request) => request.path === '/lan')).toHaveLength(0)
    const [refused] = await deliveriesFor(webhook.id)
    expect(refused).toMatchObject({ status: 'pending', attempts: 1, lastStatus: null })
    expect(refused!.lastError).toMatch(/private network/)
  })
})
