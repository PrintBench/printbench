// @covers API-001 API-002 MOVE-001 QUEUE-004 FILAMENT-002
// @contract api/contracts
import sharp from 'sharp'
import { deletePhoto } from '@pb/core'
import { GET as photos, POST as upload } from '@/app/api/v1/prints/[id]/photos/route'
import { GET as image } from '@/app/api/v1/prints/[id]/photos/[photoId]/route'
import { randomUUID } from 'node:crypto'
import { eq, inArray, sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { createApiToken, revokeAnyApiToken } from '@pb/auth/api-tokens'
import { getDb, schema } from '@pb/db'
import { GET as lookupFilament } from '@/app/api/v1/filament-lookup/route'
import { POST as addSpool } from '@/app/api/v1/filaments/[id]/spools/route'
import { POST as addFilament } from '@/app/api/v1/filaments/route'
import { PATCH as patchSpool } from '@/app/api/v1/spools/[id]/route'
import { GET as listMaintenance } from '@/app/api/v1/maintenance/route'
import { DELETE as undoMaintenance } from '@/app/api/v1/maintenance/records/[id]/route'
import { POST as recordMaintenance } from '@/app/api/v1/maintenance/records/route'
import { POST as moveModel } from '@/app/api/v1/models/[publicId]/move/route'
import { POST as scanLibrary } from '@/app/api/v1/libraries/[id]/scans/route'
import { PATCH as patchPrint } from '@/app/api/v1/prints/[id]/route'
import { POST as logPrint } from '@/app/api/v1/prints/route'
import { DELETE as resetSetting } from '@/app/api/v1/settings/[key]/route'
import { GET as listUsers } from '@/app/api/v1/users/route'
import { GET as readSettings, PATCH as patchSettings } from '@/app/api/v1/settings/route'
import { GET as listPrinters } from '@/app/api/v1/printers/route'
import { GET as printerStatus } from '@/app/api/v1/printers/[id]/status/route'
import { PATCH as patchRequest } from '@/app/api/v1/queue/[id]/route'
import { POST as createRequest } from '@/app/api/v1/queue/route'
import type { apiRoute } from './handler'

/*
 * The write side of the API through the real route handlers and Postgres:
 * that a retried create does its work once, that PATCH changes only what it
 * names, and that writes keep to the same who-may-do-what as the UI.
 */

type Route = ReturnType<typeof apiRoute>

const viewer = randomUUID()
const member = randomUUID()
const admin = randomUUID()
const demoted = randomUUID()
const library = randomUUID()
const model = randomUUID()
const publicId = 'wrtest' + randomUUID().slice(0, 8)
const tokens: Record<string, string> = {}

async function send(
  route: Route,
  method: string,
  token: string,
  body: unknown,
  { params = {}, key }: { params?: Record<string, string>; key?: string } = {},
) {
  const headers = new Headers({
    Authorization: 'Bearer ' + token,
    'Content-Type': 'application/json',
  })
  if (key) headers.set('Idempotency-Key', key)
  const response = await route(
    new Request('http://localhost/api/v1/test', { method, headers, body: JSON.stringify(body) }),
    { params: Promise.resolve(params) },
  )
  const text = await response.text()
  return {
    status: response.status,
    headers: response.headers,
    body: text ? JSON.parse(text) : null,
  }
}

describe('API writes', { tags: ['integration'] }, () => {
  beforeAll(async () => {
    const db = getDb()
    await db.insert(schema.user).values([
      { id: viewer, name: 'Write viewer', email: viewer + '@example.test', role: 'viewer' },
      { id: member, name: 'Write member', email: member + '@example.test', role: 'member' },
      { id: admin, name: 'Write admin', email: admin + '@example.test', role: 'admin' },
      { id: demoted, name: 'Soon a member', email: demoted + '@example.test', role: 'admin' },
    ])
    await db.insert(schema.libraries).values({ id: library, name: 'Writes ' + library, path: '/w' })
    await db.execute(sql`
      INSERT INTO models (id, library_id, path, name, slug, public_id, file_count, total_size)
      VALUES (${model}, ${library}, 'writes', 'Write test model', ${'wr-' + model},
              ${publicId}, 1, 10)`)

    const mint = async (userId: string, role: string, scopes: string[]) =>
      (await createApiToken(db, { userId, role, name: 'Writes', scopes, expiresAt: null })).token
    tokens.viewer = await mint(viewer, 'viewer', ['queue:write'])
    tokens.photos = await mint(member, 'member', ['print:read', 'print:write'])
    tokens.reader = await mint(viewer, 'viewer', ['print:read'])
    tokens.member = await mint(member, 'member', ['queue:write', 'print:write'])
    tokens.editor = await mint(member, 'member', ['model:write'])
    tokens.scanOnly = await mint(admin, 'admin', ['library:scan'])
    tokens.settings = await mint(admin, 'admin', ['settings:read', 'settings:write'])
    tokens.printers = await mint(member, 'member', ['printer:read', 'printer:send', 'print:write'])
    tokens.users = await mint(admin, 'admin', ['user:read'])
    tokens.filament = await mint(member, 'member', ['filament:read', 'filament:write'])
    tokens.demoted = await mint(demoted, 'admin', ['settings:read'])
  })

  afterAll(async () => {
    const db = getDb()
    const users = [viewer, member, admin, demoted]
    await db.delete(schema.settings).where(eq(schema.settings.key, 'missingGraceDays'))
    await db.delete(schema.printRequests).where(inArray(schema.printRequests.createdBy, users))
    await db.delete(schema.printRuns).where(eq(schema.printRuns.modelId, model))
    await db.delete(schema.models).where(eq(schema.models.id, model))
    await db.delete(schema.libraries).where(eq(schema.libraries.id, library))
    await db.delete(schema.auditEvents).where(inArray(schema.auditEvents.actorId, users))
    await db.delete(schema.user).where(inArray(schema.user.id, users))
  })

  it('requires model write access and refuses a move back into the same library', async () => {
    const body = { destinationLibraryId: library }
    const params = { publicId }
    const denied = await send(moveModel, 'POST', tokens.member!, body, { params })
    expect(denied.status).toBe(403)
    expect(denied.body.code).toBe('insufficient_scope')
    const refused = await send(moveModel, 'POST', tokens.editor!, body, { params })
    expect(refused.status).toBe(409)
    expect(refused.body.detail).toContain('already in that library')
  })

  it('gives the latest temperatures of a Bambu printer it follows', async () => {
    const db = getDb()
    const serial = 'APITEST' + randomUUID().slice(0, 8).toUpperCase()
    const [connection] = await db
      .insert(schema.bambuCloudConnection)
      .values({ id: 'instance', mqttUsername: 'u_1', credentials: 'unread' })
      .onConflictDoUpdate({ target: schema.bambuCloudConnection.id, set: { mqttUsername: 'u_1' } })
      .returning()
    const [printer] = await db
      .insert(schema.bambuCloudPrinters)
      .values({ serial, name: 'API ' + serial, selected: true, watchedSince: new Date() })
      .returning()
    const id = randomUUID()
    await db
      .insert(schema.printHosts)
      .values({ id, name: 'API ' + serial, manufacturer: 'Bambu Lab', bambuSerial: serial })
    const temperatures = { nozzle: 219.7, nozzleTarget: 220, bed: 65, bedTarget: 65 }
    await db.insert(schema.bambuCloudStatus).values({
      printerId: printer!.id,
      connectionGeneration: connection!.generation,
      availability: 'online',
      snapshot: { state: 'printing', jobName: 'Part', progress: 10, minutesRemaining: 30 },
      temperatures,
      reportAt: new Date(),
      updatedAt: new Date(),
    })
    try {
      const status = await send(printerStatus, 'GET', tokens.printers!, undefined, {
        params: { id },
      })
      expect(status.body).toEqual({ online: true, state: 'printing', version: null, temperatures })
    } finally {
      await db.delete(schema.printHosts).where(eq(schema.printHosts.id, id))
      await db
        .delete(schema.bambuCloudPrinters)
        .where(eq(schema.bambuCloudPrinters.id, printer!.id))
      await db.delete(schema.bambuCloudConnection)
    }
  })

  it('lists a printer with no connection as one that takes no files', async () => {
    const id = randomUUID()
    await getDb()
      .insert(schema.printHosts)
      .values({ id, name: 'API ' + id, model: 'Ender 3' })
    try {
      const list = await listPrinters(
        new Request('http://localhost/api/v1/printers?limit=100', {
          headers: { Authorization: 'Bearer ' + tokens.printers },
        }),
        { params: Promise.resolve({}) },
      )
      const { data } = (await list.json()) as { data: { id: string }[] }
      expect(data.find((printer) => printer.id === id)).toMatchObject({
        model: 'Ender 3',
        kind: 'reference',
        protocol: 'none',
        acceptedExtensions: [],
      })
      const status = await send(printerStatus, 'GET', tokens.printers!, undefined, {
        params: { id },
      })
      expect(status.status).toBe(409)

      const body = { modelPublicId: publicId, printerId: id }
      const print = await send(logPrint, 'POST', tokens.printers!, body)
      expect(print.body).toMatchObject({ printerId: id, printerName: 'API ' + id })
    } finally {
      await getDb().delete(schema.printHosts).where(eq(schema.printHosts.id, id))
    }
  })

  it('lets a member record maintenance and undo only their own, and an admin anyone’s', async () => {
    const db = getDb()
    const id = randomUUID()
    await db
      .insert(schema.printHosts)
      .values({ id, name: 'API ' + id, manufacturer: 'Bambu Lab', model: 'P1S' })
    const mint = async (userId: string, role: string) =>
      (
        await createApiToken(db, {
          userId,
          role,
          name: 'Pocket',
          // What Pocket has always asked for: no scope of its own, so tokens in use keep working.
          scopes: ['printer:read', 'print:write'].filter(
            (scope) => role !== 'viewer' || scope === 'printer:read',
          ),
          expiresAt: null,
        })
      ).token
    try {
      const mine = await mint(member, 'member')
      const boss = await mint(admin, 'admin')
      const read = async (token: string) => {
        const answer = await listMaintenance(
          new Request('http://localhost/api/v1/maintenance?limit=100', {
            headers: { Authorization: 'Bearer ' + token },
          }),
          { params: Promise.resolve({}) },
        )
        const body = (await answer.json()) as { data?: { id: string; tasks: any[] }[] }
        return { status: answer.status, printer: body.data?.find((printer) => printer.id === id) }
      }
      expect((await read(await mint(viewer, 'viewer'))).status).toBe(403)

      const [first, second] = (await read(mine)).printer!.tasks
      const record = (token: string, taskIds: string[], doneAt?: string) =>
        send(recordMaintenance, 'POST', token, { printerId: id, taskIds, doneAt })
      const recorded = await record(mine, [first.id])
      expect(recorded.status).toBe(201)
      expect((await record(boss, [second.id])).status).toBe(201)
      expect((await record(mine, ['no-such-task'])).status).toBe(422)
      expect((await record(mine, [first.id], '2999-01-01T00:00:00Z')).status).toBe(422)

      const lastDone = async (token: string, taskId: string) =>
        (await read(token)).printer!.tasks.find((task) => task.id === taskId).lastDone
      const own = await lastDone(mine, first.id)
      const theirs = await lastDone(mine, second.id)
      expect(own).toMatchObject({ userName: 'Write member', canUndo: true })
      expect(theirs).toMatchObject({ userName: 'Write admin', canUndo: false })
      expect((await lastDone(boss, first.id)).canUndo).toBe(true)

      const undo = async (token: string, record: string) =>
        (await send(undoMaintenance, 'DELETE', token, undefined, { params: { id: record } })).status
      expect(await undo(mine, theirs.id)).toBe(404)
      expect(await undo(mine, own.id)).toBe(204)
      expect(await undo(boss, theirs.id)).toBe(204)
      expect(await lastDone(mine, first.id)).toBeNull()
    } finally {
      await db.delete(schema.printHosts).where(eq(schema.printHosts.id, id))
    }
  })

  it('adds a request for each copy asked for, and says which', async () => {
    const title = 'Several ' + randomUUID()
    const added = await send(createRequest, 'POST', tokens.member!, { title, quantity: 3 })
    expect(added.status).toBe(201)
    expect(added.body.quantity).toBe(1)

    const rows = await getDb()
      .select({ id: schema.printRequests.id, quantity: schema.printRequests.quantity })
      .from(schema.printRequests)
      .where(eq(schema.printRequests.title, title))
    expect(rows.map((row) => row.quantity)).toEqual([1, 1, 1])
    expect(rows.map((row) => row.id).sort()).toEqual(
      [added.body.id, ...added.body.alsoAdded.map((other: { id: string }) => other.id)].sort(),
    )
  })

  describe('Idempotency-Key', () => {
    it('answers a repeat with the first result and does the work once', async () => {
      const key = 'retry-' + randomUUID()
      const first = await send(
        createRequest,
        'POST',
        tokens.member!,
        { title: 'Retry me' },
        { key },
      )
      expect(first.status).toBe(201)
      expect(first.headers.get('Location')).toBe(`/api/v1/queue/${first.body.id}`)

      const again = await send(
        createRequest,
        'POST',
        tokens.member!,
        { title: 'Retry me' },
        { key },
      )
      expect(again.status).toBe(201)
      expect(again.headers.get('Idempotent-Replayed')).toBe('true')
      expect(again.headers.get('Location')).toBe(first.headers.get('Location'))
      expect(again.body).toEqual(first.body)

      const rows = await getDb()
        .select()
        .from(schema.printRequests)
        .where(eq(schema.printRequests.title, 'Retry me'))
      expect(rows).toHaveLength(1)
    })

    it('refuses the same key for a different request', async () => {
      const key = 'reuse-' + randomUUID()
      expect(
        (await send(createRequest, 'POST', tokens.member!, { title: 'One' }, { key })).status,
      ).toBe(201)
      const other = await send(createRequest, 'POST', tokens.member!, { title: 'Two' }, { key })
      expect(other.status).toBe(422)
      expect(other.body.code).toBe('idempotency_key_reused')
    })

    it('lets a key go when its call fails, so the retry really runs', async () => {
      const key = 'fails-' + randomUUID()
      const failed = await send(
        createRequest,
        'POST',
        tokens.member!,
        { title: 'Linked', modelPublicId: 'no-such-model' },
        { key },
      )
      expect(failed.status).toBe(422)
      const fixed = await send(
        createRequest,
        'POST',
        tokens.member!,
        { title: 'Linked', modelPublicId: publicId },
        { key },
      )
      expect(fixed.status).toBe(201)
      expect(fixed.headers.get('Idempotent-Replayed')).toBeNull()
      expect(fixed.body.model.publicId).toBe(publicId)
    })

    it('belongs to one token: another token may use the same key for its own call', async () => {
      const key = 'shared-' + randomUUID()
      const mine = await send(createRequest, 'POST', tokens.member!, { title: 'Mine' }, { key })
      const theirs = await send(createRequest, 'POST', tokens.viewer!, { title: 'Theirs' }, { key })
      expect(theirs.status).toBe(201)
      expect(theirs.body.id).not.toBe(mine.body.id)
    })
  })

  it('links a token upload to one print only, even on retry, and checks both scopes', async () => {
    const log = async () =>
      (await send(logPrint, 'POST', tokens.member!, { modelPublicId: publicId })).body.id as string
    const id = await log()
    const other = await log()
    const url = 'http://localhost/api/v1/prints/' + id + '/photos'
    const key = randomUUID()
    const post = (token: string, bytes: Uint8Array, headers: Record<string, string> = {}) =>
      upload(
        new Request(url, {
          method: 'POST',
          headers: {
            Authorization: 'Bearer ' + token,
            'Content-Type': 'image/jpeg',
            'Idempotency-Key': key,
            ...headers,
          },
          body: new Uint8Array(bytes),
        }),
        { params: Promise.resolve({ id }) },
      )
    const jpeg = await sharp({ create: { width: 8, height: 5, channels: 3, background: 'orange' } })
      .jpeg()
      .toBuffer()
    expect((await post(tokens.reader!, jpeg)).status).toBe(403)
    expect((await post(tokens.photos!, jpeg, { 'Content-Length': '30000000' })).status).toBe(413)
    expect((await post(tokens.photos!, Buffer.from('invalid image'))).status).toBe(415)
    const created = await post(tokens.photos!, jpeg)
    expect(created.status).toBe(201)
    const { id: photoId } = await created.json()
    try {
      expect(created.headers.get('Location')).toBe('/api/v1/prints/' + id + '/photos/' + photoId)
      expect(await (await post(tokens.photos!, jpeg)).json()).toEqual({ id: photoId })
      const reused = await post(tokens.photos!, Buffer.from('different'))
      expect(reused.status).toBe(422)
      expect(await reused.json()).toMatchObject({ code: 'idempotency_key_reused' })
      const read = (route: Route, print: string, token = tokens.reader!) =>
        route(new Request(url, { headers: { Authorization: 'Bearer ' + token } }), {
          params: Promise.resolve({ id: print, photoId }),
        })
      expect((await read(photos, id, tokens.member!)).status).toBe(403)
      expect((await (await read(photos, id)).json()).data).toMatchObject([
        { id: photoId, caption: null },
      ])
      expect((await (await read(photos, other)).json()).data).toEqual([])
      expect((await read(image, other)).status).toBe(404)
      const response = await read(image, id)
      expect(response.headers.get('content-type')).toBe('image/webp')
      expect(await sharp(Buffer.from(await response.arrayBuffer())).metadata()).toMatchObject({
        format: 'webp',
        width: 8,
        height: 5,
      })
    } finally {
      await deletePhoto(getDb(), photoId)
    }
  })

  it('finds a spool again by its barcode and by its label', async () => {
    const barcode = `T-${randomUUID()}`
    const lookup = async (code: string, token = tokens.filament!) => {
      const response = await lookupFilament(
        new Request('http://localhost/api/v1/filament-lookup?code=' + encodeURIComponent(code), {
          headers: { Authorization: 'Bearer ' + token },
        }),
        { params: Promise.resolve({}) },
      )
      return { status: response.status, body: await response.json() }
    }
    const nothing = { code: null, spool: null, filament: null, matches: [] }
    expect((await lookup(barcode, tokens.viewer)).status).toBe(403)
    expect((await lookup(barcode)).body).toEqual({ kind: 'unknown', barcode, ...nothing })

    const filament = await send(addFilament, 'POST', tokens.filament!, {
      name: 'Scanned PETG',
      material: 'PETG',
    })
    const params = { id: filament.body.id as string }
    try {
      const spool = await send(addSpool, 'POST', tokens.filament!, { barcode }, { params })
      expect(spool).toMatchObject({ status: 201, body: { barcode } })
      expect((await lookup(barcode)).body).toMatchObject({
        kind: 'product',
        spool: { id: spool.body.id },
        filament: { id: params.id, spoolCount: 1 },
      })
      const link = `https://prints.example.com/s/${spool.body.code}`
      expect((await lookup(link)).body).toMatchObject({
        kind: 'spool',
        spool: { id: spool.body.id },
      })

      // Pocket edits spools without knowing about either field, and must not clear them.
      const moved = await send(
        patchSpool,
        'PATCH',
        tokens.filament!,
        { location: 'Dry box' },
        { params: { id: spool.body.id } },
      )
      expect(moved.body).toMatchObject({ location: 'Dry box', barcode, code: spool.body.code })
      const taken = await send(
        addSpool,
        'POST',
        tokens.filament!,
        { code: spool.body.code },
        { params },
      )
      expect(taken.status).toBe(422)
    } finally {
      const db = getDb()
      await db.execute(sql`DELETE FROM filament_stock_changes WHERE spool_id IN
        (SELECT id FROM filament_spools WHERE filament_id = ${params.id})`)
      await db.execute(sql`DELETE FROM filament_spools WHERE filament_id = ${params.id}`)
      await db.execute(sql`DELETE FROM filaments WHERE id = ${params.id}`)
    }
  })

  it('changes only the fields a PATCH names', async () => {
    const logged = await send(logPrint, 'POST', tokens.member!, {
      modelPublicId: publicId,
      status: 'in_progress',
      notes: 'Brim on the left',
      settings: { material: 'PETG', layerHeightMm: 0.2 },
    })
    expect(logged.status).toBe(201)

    const patched = await send(
      patchPrint,
      'PATCH',
      tokens.member!,
      { status: 'success', rating: 4 },
      { params: { id: logged.body.id } },
    )
    expect(patched.status).toBe(200)
    expect(patched.body).toMatchObject({
      status: 'success',
      rating: 4,
      notes: 'Brim on the left',
      settings: { material: 'PETG', layerHeightMm: 0.2 },
    })

    const cleared = await send(
      patchPrint,
      'PATCH',
      tokens.member!,
      { notes: null },
      { params: { id: logged.body.id } },
    )
    expect(cleared.body).toMatchObject({ notes: null, rating: 4, status: 'success' })
  })

  describe('the queue keeps the rules the queue page has', () => {
    it('lets a viewer change their own request, but not finish it or touch anyone else’s', async () => {
      const own = await send(createRequest, 'POST', tokens.viewer!, { title: 'Viewer asks' })
      expect(own.status).toBe(201)
      const params = { id: own.body.id }

      const renamed = await send(
        patchRequest,
        'PATCH',
        tokens.viewer!,
        { title: 'Viewer asks nicely', quantity: 2 },
        { params },
      )
      expect(renamed.status).toBe(200)
      expect(renamed.body).toMatchObject({ title: 'Viewer asks nicely', quantity: 2 })

      const finish = await send(
        patchRequest,
        'PATCH',
        tokens.viewer!,
        { status: 'done' },
        { params },
      )
      expect(finish.status).toBe(403)
      expect(finish.body.code).toBe('forbidden')

      // Which printer it goes on is for whoever runs them, when asking and afterwards.
      const printerId = randomUUID()
      const chosen = { title: 'On that one', printerId }
      expect((await send(createRequest, 'POST', tokens.viewer!, chosen)).status).toBe(403)
      const moved = await send(patchRequest, 'PATCH', tokens.viewer!, { printerId }, { params })
      expect(moved.status).toBe(403)

      const others = await send(createRequest, 'POST', tokens.member!, { title: 'Member asks' })
      const meddle = await send(
        patchRequest,
        'PATCH',
        tokens.viewer!,
        { title: 'Mine now' },
        { params: { id: others.body.id } },
      )
      expect(meddle.status).toBe(403)

      // A member works through it, and is recorded as having done so.
      const done = await send(patchRequest, 'PATCH', tokens.member!, { status: 'done' }, { params })
      expect(done.status).toBe(200)
      expect(done.body.status).toBe('done')
      const [event] = await getDb()
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.targetId, own.body.id))
        .orderBy(sql`${schema.auditEvents.occurredAt} DESC`)
        .limit(1)
      expect(event).toMatchObject({ action: 'request.completed', actorId: member })
      expect(event!.detail).toMatchObject({ via: 'api', from: 'requested', to: 'done' })
    })
  })

  it('needs a token that may change libraries to force a full rescan, even for an admin', async () => {
    const forced = await send(
      scanLibrary,
      'POST',
      tokens.scanOnly!,
      { force: true },
      { params: { id: library } },
    )
    expect(forced.status).toBe(403)
    expect(forced.body.code).toBe('insufficient_scope')
  })

  describe('system settings', () => {
    it('changes nothing when one value is bad, and records a change that went through', async () => {
      const before = (await send(readSettings, 'GET', tokens.settings!, undefined)).body

      const bad = await send(patchSettings, 'PATCH', tokens.settings!, {
        missingGraceDays: before.missingGraceDays + 1,
        logRetentionDays: 9000,
      })
      expect(bad.status).toBe(422)
      expect((await send(readSettings, 'GET', tokens.settings!, undefined)).body).toEqual(before)

      const good = await send(patchSettings, 'PATCH', tokens.settings!, {
        missingGraceDays: before.missingGraceDays + 1,
      })
      expect(good.status).toBe(200)
      expect(good.body).toEqual({ ...before, missingGraceDays: before.missingGraceDays + 1 })
      const [event] = await getDb()
        .select()
        .from(schema.auditEvents)
        .where(eq(schema.auditEvents.actorId, admin))
        .orderBy(sql`${schema.auditEvents.occurredAt} DESC`)
        .limit(1)
      expect(event).toMatchObject({ action: 'settings.updated' })
      expect(event!.detail).toMatchObject({ via: 'api', changed: 'missingGraceDays' })

      const reset = await send(resetSetting, 'DELETE', tokens.settings!, undefined, {
        params: { key: 'missingGraceDays' },
      })
      expect(reset.status).toBe(200)
      expect(reset.body.missingGraceDays).toBe(30)
    })

    it('stops answering an admin token once its owner is no longer an admin', async () => {
      expect((await send(readSettings, 'GET', tokens.demoted!, undefined)).status).toBe(200)
      await getDb().update(schema.user).set({ role: 'member' }).where(eq(schema.user.id, demoted))
      const after = await send(readSettings, 'GET', tokens.demoted!, undefined)
      expect(after.status).toBe(403)
      expect(after.body.code).toBe('forbidden')
    })
  })

  it('lists accounts with when each was last seen using the API', async () => {
    // The member's token has been used by the tests above.
    const listed = await send(listUsers, 'GET', tokens.users!, undefined)
    expect(listed.status).toBe(200)
    const entry = listed.body.data.find((user: { id: string }) => user.id === member)
    expect(entry).toMatchObject({ role: 'member', banned: false })
    expect(entry.lastSeenAt).not.toBeNull()
  })

  it('stops a token an admin revokes on its owner’s behalf', async () => {
    const created = await createApiToken(getDb(), {
      userId: member,
      role: 'member',
      name: 'Leaked',
      scopes: ['queue:write'],
      expiresAt: null,
    })
    expect(await revokeAnyApiToken(getDb(), created.entry.id)).toMatchObject({ userId: member })
    const refused = await send(createRequest, 'POST', created.token, { title: 'Too late' })
    expect(refused.status).toBe(401)
    expect(refused.body.code).toBe('token_revoked')
  })
})
