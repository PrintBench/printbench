// @covers QUEUE-001 QUEUE-002 QUEUE-004
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import { randomUUID } from 'node:crypto'
import { sql } from 'drizzle-orm'
import { createDb } from '@pb/db'
import { deletePrint, listPrints, printStats, updatePrint } from './print-service'
import {
  RequestValidationError,
  createIndividualRequests,
  createRequest,
  createRequests,
  deleteRequest,
  findExactModelMatch,
  getRequest,
  linkRequest,
  listRequests,
  matchNames,
  openRequestsForModel,
  parseRequestLines,
  queueStats,
  setRequestStatus,
  updateRequest,
} from './request-service'
import {
  addRequester,
  deleteRequester,
  listRequesters,
  mergeRequester,
  pageRequesters,
  renameRequester,
  requesterSuggestions,
} from './requester-service'
import { updateSettings } from '../settings/settings-service'

/**
 * The print queue.
 *
 * Two things carry most of the risk here and get most of the tests: the line
 * parser, which reads what a person typed in a hurry, and the auto-link, which
 * fills in a field nobody will re-check afterwards. Both are wrong in a way
 * that is quiet rather than loud, so they are pinned down hard.
 */

/* The parser is pure, so it runs whether or not a database is available. */
describe('offering people while a name is typed', () => {
  const people = ['Hayley Gingell', 'Becky Booth', 'Sam', 'Samira Khan']

  it.each([
    ['', people],
    ['gin', ['Hayley Gingell']],
    [' SAM ', ['Sam', 'Samira Khan']],
    // One letter out, whole or half typed: the person already there, not a second one.
    ['Haley Gingell', ['Hayley Gingell']],
    ['Haley', ['Hayley Gingell']],
    ['Beky', ['Becky Booth']],
    // Too short to call a slip, and simply somebody else.
    ['Pam', []],
    ['Rich Howell', []],
  ])('offers for %j', (typed, offered) => {
    expect(matchNames(people, typed)).toEqual(offered)
  })
})

describe('parsing a pasted list', () => {
  it('makes one request per line', () => {
    expect(parseRequestLines('Dragon\nCable clip\nVase')).toEqual([
      { title: 'Dragon', quantity: 1 },
      { title: 'Cable clip', quantity: 1 },
      { title: 'Vase', quantity: 1 },
    ])
  })

  it('ignores blank lines and surrounding whitespace', () => {
    expect(parseRequestLines('  Dragon  \n\n\n   \n Vase ')).toEqual([
      { title: 'Dragon', quantity: 1 },
      { title: 'Vase', quantity: 1 },
    ])
  })

  it('strips the list punctuation people paste along with the text', () => {
    expect(parseRequestLines('- Dragon\n* Vase\n1. Clip\n2) Hook')).toEqual([
      { title: 'Dragon', quantity: 1 },
      { title: 'Vase', quantity: 1 },
      { title: 'Clip', quantity: 1 },
      { title: 'Hook', quantity: 1 },
    ])
  })

  it('reads a trailing quantity', () => {
    expect(parseRequestLines('Cable clip x4')).toEqual([{ title: 'Cable clip', quantity: 4 }])
    expect(parseRequestLines('Cable clip X 12')).toEqual([{ title: 'Cable clip', quantity: 12 }])
    expect(parseRequestLines('Cable clip ×3')).toEqual([{ title: 'Cable clip', quantity: 3 }])
  })

  it('reads a leading quantity', () => {
    expect(parseRequestLines('4x cable clip')).toEqual([{ title: 'cable clip', quantity: 4 }])
    expect(parseRequestLines('2 × vase')).toEqual([{ title: 'vase', quantity: 2 }])
  })

  /*
   * The case the whitespace rule exists for. "2x2" is the size of the bin, not
   * an order for two of them, and reading it as a quantity would both halve
   * the order and rename the thing.
   */
  it('does not mistake a dimension in the name for a quantity', () => {
    expect(parseRequestLines('Gridfinity 2x2')).toEqual([{ title: 'Gridfinity 2x2', quantity: 1 }])
    expect(parseRequestLines('3x3 grid')).toEqual([{ title: '3x3 grid', quantity: 1 }])
  })

  it('takes the multiplier off a name that also contains a dimension', () => {
    expect(parseRequestLines('Gridfinity 2x2 x4')).toEqual([
      { title: 'Gridfinity 2x2', quantity: 4 },
    ])
  })

  it('keeps an "x" that is not a quantity', () => {
    expect(parseRequestLines('Model x')).toEqual([{ title: 'Model x', quantity: 1 }])
  })

  /*
   * "x4" on its own is not a quantity — there is nothing for it to multiply.
   * It is kept as written rather than dropped: silently discarding a line
   * someone typed is the one outcome they cannot see and correct.
   */
  it('keeps a line that is nothing but a bare multiplier', () => {
    expect(parseRequestLines('x4')).toEqual([{ title: 'x4', quantity: 1 }])
  })

  it('caps a runaway paste', () => {
    const lines = Array.from({ length: 500 }, (_, i) => `Thing ${i}`).join('\n')
    expect(parseRequestLines(lines)).toHaveLength(50)
  })
})

const url = process.env.DATABASE_URL

const LIB = '7d000000-0000-4000-8000-000000000001'
const DRAGON = '7daa0000-0000-4000-8000-00000000000a'
const CLIP = '7daa0000-0000-4000-8000-00000000000b'
/* Two models sharing a name, so the auto-link has something ambiguous to refuse. */
const TWIN_ONE = '7daa0000-0000-4000-8000-00000000000c'
const TWIN_TWO = '7daa0000-0000-4000-8000-00000000000d'
const GONE = '7daa0000-0000-4000-8000-00000000000e'
const HOST = '7daa0000-0000-4000-8000-0000000000f1'
const BAMBU = '7daa0000-0000-4000-8000-0000000000f2'
const USER = 'request-test-user'

describe('print queue', { tags: ['integration'] }, () => {
  let pool: ReturnType<typeof createDb>['pool']
  let db: ReturnType<typeof createDb>['db']
  let dragonFileId: string
  let clipFileId: string

  beforeAll(async () => {
    ;({ pool, db } = createDb(url))
    await cleanup()

    await db.execute(sql`
      INSERT INTO "user" (id, name, email, email_verified)
      VALUES (${USER}, 'Queue Tester', 'queue-tester@example.test', true)`)

    await db.execute(sql`
      INSERT INTO libraries (id, name, kind, backend, path)
      VALUES (${LIB}, 'Queue Fixture', 'in_place', 'local', '/fixtures/queue')`)

    const models: [string, string, string][] = [
      [DRAGON, 'a', 'Articulated Dragon'],
      [CLIP, 'b', 'Cable Clip'],
      [TWIN_ONE, 'c', 'Twin Model'],
      [TWIN_TWO, 'd', 'twin model'],
      [GONE, 'e', 'Vanished Model'],
    ]
    for (const [id, suffix, name] of models) {
      await db.execute(sql`
        INSERT INTO models (id, library_id, path, name, slug, public_id, file_count, total_size)
        VALUES (${id}, ${LIB}, ${'q/' + suffix}, ${name}, ${'q-' + suffix},
                ${'mdq00000000' + suffix}, 1, 1000)`)
    }
    await db.execute(sql`UPDATE models SET missing_at = now() WHERE id = ${GONE}`)

    dragonFileId = await insertFile(DRAGON, 'dragon.stl')
    clipFileId = await insertFile(CLIP, 'clip.stl')
  })

  async function insertFile(modelId: string, filename: string): Promise<string> {
    const row = await db.execute<{ id: string }>(sql`
      INSERT INTO model_files (model_id, filename, extension, category, previewable, size)
      VALUES (${modelId}, ${filename}, 'stl', 'model', true, 1000)
      RETURNING id`)
    return row.rows[0]!.id
  }

  afterAll(async () => {
    await cleanup()
    await pool.end()
  })

  beforeEach(async () => {
    // print_requests first: it references print_runs.
    await db.execute(sql`DELETE FROM print_requests`)
    await db.execute(sql`DELETE FROM requesters`)
    await db.execute(sql`DELETE FROM print_runs WHERE model_id IN (${DRAGON}, ${CLIP})`)
  })

  async function cleanup() {
    await db.execute(sql`DELETE FROM print_requests`)
    await db.execute(sql`DELETE FROM requesters`)
    await db.execute(sql`DELETE FROM print_hosts WHERE id IN (${HOST}, ${BAMBU})`)
    await db.execute(sql`DELETE FROM bambu_cloud_printers WHERE id = ${BAMBU}`)
    await db.execute(sql`DELETE FROM settings WHERE key = 'queueReferencePrefix'`)
    await db.execute(sql`DELETE FROM print_runs WHERE model_id IN (${DRAGON}, ${CLIP})`)
    await db.execute(sql`DELETE FROM models WHERE library_id = ${LIB}`)
    await db.execute(sql`DELETE FROM libraries WHERE id = ${LIB}`)
    await db.execute(sql`DELETE FROM "user" WHERE id = ${USER}`)
  }

  describe('creating', () => {
    it('needs nothing but a title', async () => {
      const { id } = await createRequest(db, { title: 'Something for the kitchen roll' }, USER)

      const request = await getRequest(db, id)
      expect(request).toMatchObject({
        title: 'Something for the kitchen roll',
        status: 'requested',
        priority: 'normal',
        quantity: 1,
        modelId: null,
        closedAt: null,
      })
    })

    it('refuses a blank title', async () => {
      await expect(createRequest(db, { title: '   ' }, USER)).rejects.toBeInstanceOf(
        RequestValidationError,
      )
    })

    it('refuses a quantity below one', async () => {
      await expect(createRequest(db, { title: 'Vase', quantity: 0 }, USER)).rejects.toBeInstanceOf(
        RequestValidationError,
      )
    })

    it('refuses a colour that is not a hex value', async () => {
      await expect(
        createRequest(db, { title: 'Vase', colorHex: 'red' }, USER),
      ).rejects.toBeInstanceOf(RequestValidationError)
    })

    it('records who asked, even when they have no account', async () => {
      const { id } = await createRequest(db, { title: 'Vase', requestedBy: 'Nan' }, USER)
      expect((await getRequest(db, id))?.requestedBy).toBe('Nan')
    })
  })

  describe('linking to the library', () => {
    it('links a title that names exactly one model', async () => {
      const { id, autoLinked } = await createRequest(db, { title: 'articulated DRAGON' }, USER)

      expect(autoLinked).toBe(true)
      expect(await getRequest(db, id)).toMatchObject({
        modelId: DRAGON,
        modelName: 'Articulated Dragon',
      })
    })

    /*
     * The important refusal. Guessing between two models with the same name
     * fills the field in with a coin toss, and a filled-in field is one nobody
     * looks at again.
     */
    it('leaves an ambiguous title unlinked', async () => {
      const { id, autoLinked } = await createRequest(db, { title: 'Twin Model' }, USER)

      expect(autoLinked).toBe(false)
      expect((await getRequest(db, id))?.modelId).toBeNull()
    })

    it('will not link to a model that has gone missing', async () => {
      expect(await findExactModelMatch(db, 'Vanished Model')).toBeNull()
    })

    it('does not second-guess a link the caller supplied', async () => {
      // The title names the dragon; the caller says it is the clip and wins.
      const { id, autoLinked } = await createRequest(
        db,
        { title: 'Articulated Dragon', modelId: CLIP },
        USER,
      )

      expect(autoLinked).toBe(false)
      expect((await getRequest(db, id))?.modelId).toBe(CLIP)
    })

    it('refuses a file that belongs to a different model', async () => {
      await expect(
        createRequest(db, { title: 'Clip', modelId: CLIP, modelFileId: dragonFileId }, USER),
      ).rejects.toBeInstanceOf(RequestValidationError)
    })

    it('accepts a file that belongs to the linked model', async () => {
      const { id } = await createRequest(
        db,
        { title: 'Clip', modelId: CLIP, modelFileId: clipFileId },
        USER,
      )
      expect((await getRequest(db, id))?.filename).toBe('clip.stl')
    })

    it('links and unlinks an existing request', async () => {
      const { id } = await createRequest(db, { title: 'A thing' }, USER)

      await linkRequest(db, id, DRAGON, dragonFileId)
      expect(await getRequest(db, id)).toMatchObject({
        modelId: DRAGON,
        modelFileId: dragonFileId,
      })

      // Dropping the model has to drop the file with it, or the row keeps a
      // file id the check constraint rejects on the next write.
      await linkRequest(db, id, null)
      expect(await getRequest(db, id)).toMatchObject({ modelId: null, modelFileId: null })
    })

    it('reports a linked model that has since gone missing', async () => {
      const { id } = await createRequest(db, { title: 'A thing', modelId: GONE }, USER)
      expect((await getRequest(db, id))?.modelMissing).toBe(true)
    })
  })

  describe('adding a batch', () => {
    it('creates one for each copy asked for and links the ones it can', async () => {
      const lines = parseRequestLines('Articulated Dragon\nCable clip x4\nSomething unnameable')

      const result = await createRequests(
        db,
        lines.map((line) => ({ ...line, requestedBy: 'Sam' })),
        USER,
      )

      // Both real models are matched; "Something unnameable" is left unlinked.
      expect(result).toMatchObject({ created: 6, autoLinked: 5, failed: [] })

      const all = await listRequests(db)
      expect(all).toHaveLength(6)

      const clips = all.filter((r) => r.title === 'Cable clip')
      expect(clips.map((r) => [r.quantity, r.modelId])).toEqual(Array(4).fill([1, CLIP]))
      expect(all.find((r) => r.title === 'Something unnameable')?.modelId).toBeNull()
      expect(all.every((r) => r.requestedBy === 'Sam')).toBe(true)
    })

    /* One bad line should not cost the person the rest of the message. */
    it('keeps the good lines when one is rejected', async () => {
      const result = await createRequests(
        db,
        [{ title: 'Vase' }, { title: 'Bad', colorHex: 'not-a-colour' }, { title: 'Hook' }],
        USER,
      )

      expect(result.created).toBe(2)
      expect(result.failed).toHaveLength(1)
      expect(result.failed[0]?.title).toBe('Bad')
      expect((await listRequests(db)).map((r) => r.title).sort()).toEqual(['Hook', 'Vase'])
    })

    /* What a single request for several could not say: one printed, one failed, one waiting. */
    it('gives each copy its own reference, status and print', async () => {
      const { requests } = await createIndividualRequests(
        db,
        { title: 'Dragon', modelId: DRAGON, requestedBy: 'Nan', quantity: 3 },
        USER,
      )
      expect(new Set(requests.map((r) => r.reference)).size).toBe(3)

      await setRequestStatus(db, requests[0]!.id, 'done')
      await setRequestStatus(db, requests[1]!.id, 'failed')

      const all = await listRequests(db)
      expect(Object.fromEntries(all.map((r) => [r.reference, r.status]))).toEqual({
        [requests[0]!.reference]: 'done',
        [requests[1]!.reference]: 'failed',
        [requests[2]!.reference]: 'requested',
      })
      expect(all.every((r) => r.quantity === 1 && r.requestedBy === 'Nan')).toBe(true)
      expect((await listPrints(db, { modelId: DRAGON })).map((p) => p.status).sort()).toEqual([
        'failed',
        'success',
      ])
    })

    it('refuses more copies than one go may add', async () => {
      const lines = [
        { title: 'Clip', quantity: 999 },
        { title: 'Vase', quantity: 1 },
      ]
      await expect(createRequests(db, lines, USER)).rejects.toBeInstanceOf(RequestValidationError)
      expect(await listRequests(db)).toEqual([])
    })

    it('refuses more than the batch cap', async () => {
      const many = Array.from({ length: 51 }, (_, i) => ({ title: `Thing ${i}` }))
      await expect(createRequests(db, many, USER)).rejects.toBeInstanceOf(RequestValidationError)
    })
  })

  describe('working through the queue', () => {
    it('stamps closed_at on the way out and clears it on the way back', async () => {
      const { id } = await createRequest(db, { title: 'Vase' }, USER)

      await setRequestStatus(db, id, 'done')
      const done = await getRequest(db, id)
      expect(done?.status).toBe('done')
      expect(done?.closedAt).toBeInstanceOf(Date)

      // Marked done by mistake: reopening must not leave it both open and closed.
      await setRequestStatus(db, id, 'requested')
      const reopened = await getRequest(db, id)
      expect(reopened?.status).toBe('requested')
      expect(reopened?.closedAt).toBeNull()
    })

    it('leaves closed_at alone when moving between closed states', async () => {
      const { id } = await createRequest(db, { title: 'Vase' }, USER)

      await setRequestStatus(db, id, 'done')
      const first = (await getRequest(db, id))!.closedAt
      await setRequestStatus(db, id, 'cancelled')

      expect((await getRequest(db, id))?.closedAt?.getTime()).toBe(first?.getTime())
    })

    it('updates only the fields it is given', async () => {
      const { id } = await createRequest(db, { title: 'Vase', requestedBy: 'Nan' }, USER)

      await updateRequest(db, id, { quantity: 3, priority: 'high' })

      expect(await getRequest(db, id)).toMatchObject({
        title: 'Vase',
        requestedBy: 'Nan',
        quantity: 3,
        priority: 'high',
      })
    })

    it('treats an empty patch as a no-op rather than an error', async () => {
      const { id } = await createRequest(db, { title: 'Vase' }, USER)
      await expect(updateRequest(db, id, {})).resolves.toBeUndefined()
      expect((await getRequest(db, id))?.title).toBe('Vase')
    })

    it('deletes', async () => {
      const { id } = await createRequest(db, { title: 'Vase' }, USER)
      await deleteRequest(db, id)
      expect(await getRequest(db, id)).toBeNull()
    })
  })

  /*
   * The queue and the print history have to agree. A model printed on the
   * strength of a queue entry that still reports "never printed" is not a
   * cosmetic gap: the never-printed facet and the success rate are built on
   * print_runs, so the wrong answer propagates.
   */
  describe('marking printed writes to the print history', () => {
    it('logs a print when a model is linked', async () => {
      const { id } = await createRequest(
        db,
        { title: 'Dragon', modelId: DRAGON, material: 'PETG', colorHex: '#1a2b3c' },
        USER,
      )

      await setRequestStatus(db, id, 'done', { userId: USER })

      const request = await getRequest(db, id)
      expect(request?.printRunId).not.toBeNull()

      const history = await listPrints(db, { modelId: DRAGON })
      expect(history).toHaveLength(1)
      expect(history[0]).toMatchObject({
        status: 'success',
        material: 'PETG',
        colorHex: '#1a2b3c',
        userName: 'Queue Tester',
      })
    })

    it('carries the specific file through when one was named', async () => {
      const { id } = await createRequest(
        db,
        { title: 'Dragon', modelId: DRAGON, modelFileId: dragonFileId },
        USER,
      )
      await setRequestStatus(db, id, 'done', { userId: USER })

      expect((await listPrints(db, { modelId: DRAGON }))[0]?.filename).toBe('dragon.stl')
    })

    it('explains itself in the note', async () => {
      const { id } = await createRequest(
        db,
        { title: 'Clip', modelId: CLIP, requestedBy: 'Nan', quantity: 4 },
        USER,
      )
      await setRequestStatus(db, id, 'done', { userId: USER })

      const notes = (await listPrints(db, { modelId: CLIP }))[0]?.notes ?? ''
      expect(notes).toContain('Marked printed from the queue')
      expect(notes).toContain('Nan')
      // One run for the plate, not four runs for four clips.
      expect(notes).toContain('×4')
      expect(await listPrints(db, { modelId: CLIP })).toHaveLength(1)
    })

    /* Nothing to file it under; print history is per-model. */
    it('logs nothing when no model is linked', async () => {
      const { id } = await createRequest(db, { title: 'Something unnameable' }, USER)
      await setRequestStatus(db, id, 'done', { userId: USER })

      expect((await getRequest(db, id))?.printRunId).toBeNull()
      expect(await listPrints(db)).toHaveLength(0)
    })

    it('does not log twice when marked printed again', async () => {
      const { id } = await createRequest(db, { title: 'Dragon', modelId: DRAGON }, USER)
      await setRequestStatus(db, id, 'done', { userId: USER })
      await setRequestStatus(db, id, 'done', { userId: USER })

      expect(await listPrints(db, { modelId: DRAGON })).toHaveLength(1)
    })

    it('withdraws the entry when the request is reopened', async () => {
      const { id } = await createRequest(db, { title: 'Dragon', modelId: DRAGON }, USER)
      await setRequestStatus(db, id, 'done', { userId: USER })
      expect(await listPrints(db, { modelId: DRAGON })).toHaveLength(1)

      await setRequestStatus(db, id, 'requested', { userId: USER })

      expect((await getRequest(db, id))?.printRunId).toBeNull()
      expect(await listPrints(db, { modelId: DRAGON })).toHaveLength(0)
    })

    /*
     * The one that stops this being destructive. A run someone has rated or
     * weighed has been adopted as a real record, and the queue does not get to
     * throw that away just because the request was reopened.
     */
    it('keeps an entry somebody has since filled in', async () => {
      const { id } = await createRequest(db, { title: 'Dragon', modelId: DRAGON }, USER)
      await setRequestStatus(db, id, 'done', { userId: USER })

      const runId = (await getRequest(db, id))!.printRunId!
      await updatePrint(db, runId, { rating: 5, filamentUsedG: 42 })

      await setRequestStatus(db, id, 'requested', { userId: USER })

      expect((await getRequest(db, id))?.printRunId).toBeNull()
      const history = await listPrints(db, { modelId: DRAGON })
      expect(history).toHaveLength(1)
      expect(history[0]?.rating).toBe(5)
    })

    it('withdraws the entry when a printed request is cancelled', async () => {
      const { id } = await createRequest(db, { title: 'Dragon', modelId: DRAGON }, USER)
      await setRequestStatus(db, id, 'done', { userId: USER })
      await setRequestStatus(db, id, 'cancelled', { userId: USER })

      expect(await listPrints(db, { modelId: DRAGON })).toHaveLength(0)
    })

    /* Deleting the print by hand from the model page must not orphan the row. */
    it('survives the print run being deleted underneath it', async () => {
      const { id } = await createRequest(db, { title: 'Dragon', modelId: DRAGON }, USER)
      await setRequestStatus(db, id, 'done', { userId: USER })

      await deletePrint(db, (await getRequest(db, id))!.printRunId!)

      const request = await getRequest(db, id)
      expect(request).not.toBeNull()
      expect(request?.printRunId).toBeNull()
      expect(request?.status).toBe('done')
    })

    it('feeds the print stats for that model', async () => {
      const { id } = await createRequest(db, { title: 'Dragon', modelId: DRAGON }, USER)
      await setRequestStatus(db, id, 'done', { userId: USER })

      const stats = await printStats(db, DRAGON)
      expect(stats.total).toBe(1)
      expect(stats.successes).toBe(1)
      expect(stats.lastPrintedAt).toBeInstanceOf(Date)
    })
  })

  describe('ordering', () => {
    it('puts urgent work first, then whatever is due soonest', async () => {
      const soon = new Date(Date.now() + 60 * 60 * 1000)
      const later = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)

      await createRequest(db, { title: 'Low', priority: 'low' }, USER)
      await createRequest(db, { title: 'Normal, due later', dueAt: later }, USER)
      await createRequest(db, { title: 'Normal, due soon', dueAt: soon }, USER)
      await createRequest(db, { title: 'Urgent', priority: 'high' }, USER)

      expect((await listRequests(db)).map((r) => r.title)).toEqual([
        'Urgent',
        'Normal, due soon',
        'Normal, due later',
        'Low',
      ])
    })

    it('sinks closed requests below open ones', async () => {
      const { id } = await createRequest(db, { title: 'Finished', priority: 'high' }, USER)
      await createRequest(db, { title: 'Still waiting', priority: 'low' }, USER)
      await setRequestStatus(db, id, 'done')

      expect((await listRequests(db)).map((r) => r.title)).toEqual(['Still waiting', 'Finished'])
    })

    /* A finished list is a record, and a record reads newest first. */
    it('reads a closed-only list newest first', async () => {
      const first = await createRequest(db, { title: 'First' }, USER)
      await setRequestStatus(db, first.id, 'done')
      const second = await createRequest(db, { title: 'Second' }, USER)
      await setRequestStatus(db, second.id, 'done')

      const done = await listRequests(db, { status: ['done'] })
      expect(done.map((r) => r.title)).toEqual(['Second', 'First'])
    })

    it('filters by status', async () => {
      const { id } = await createRequest(db, { title: 'On the plate' }, USER)
      await createRequest(db, { title: 'Waiting' }, USER)
      await setRequestStatus(db, id, 'printing')

      const printing = await listRequests(db, { status: ['printing'] })
      expect(printing.map((r) => r.title)).toEqual(['On the plate'])
    })
  })

  describe('summaries', () => {
    it('counts each state and the overdue ones', async () => {
      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000)

      await createRequest(db, { title: 'Waiting' }, USER)
      await createRequest(db, { title: 'Late', dueAt: yesterday }, USER)
      const printing = await createRequest(db, { title: 'Printing' }, USER)
      await setRequestStatus(db, printing.id, 'printing')
      const done = await createRequest(db, { title: 'Done' }, USER)
      await setRequestStatus(db, done.id, 'done')

      expect(await queueStats(db)).toEqual({
        open: 3,
        waiting: 2,
        printing: 1,
        failed: 0,
        reprint: 0,
        done: 1,
        cancelled: 0,
        overdue: 1,
        dueSoon: 0,
      })
    })

    /* Whoever asked still has nothing in their hands, so it may not leave the work list. */
    it('keeps failed and re-print requests open, and lists what is due soon', async () => {
      const tomorrow = new Date(Date.now() + 24 * 60 * 60 * 1000)
      const nextWeek = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000)
      const failed = await createRequest(db, { title: 'Failed', dueAt: tomorrow }, USER)
      await setRequestStatus(db, failed.id, 'failed')
      const again = await createRequest(db, { title: 'Again', dueAt: nextWeek }, USER)
      await setRequestStatus(db, again.id, 'reprint')

      expect(await queueStats(db)).toMatchObject({ open: 2, failed: 1, reprint: 1, dueSoon: 1 })
      expect((await listRequests(db, { due: 'soon' })).map((r) => r.title)).toEqual(['Failed'])
      expect((await getRequest(db, failed.id))?.closedAt).toBeNull()
    })

    /* A due date in the past on something already finished is not a problem. */
    it('does not count a closed request as overdue', async () => {
      const yesterday = new Date(Date.now() - 24 * 60 * 60 * 1000)
      const { id } = await createRequest(db, { title: 'Late but done', dueAt: yesterday }, USER)
      await setRequestStatus(db, id, 'done')

      expect((await queueStats(db)).overdue).toBe(0)
    })

    it('lists the open requests against one model', async () => {
      await createRequest(db, { title: 'Articulated Dragon' }, USER)
      const closed = await createRequest(db, { title: 'Articulated Dragon' }, USER)
      await setRequestStatus(db, closed.id, 'done')

      const open = await openRequestsForModel(db, DRAGON)
      expect(open).toHaveLength(1)
      expect(open[0]?.status).toBe('requested')
    })

    it('suggests the names that have asked most often', async () => {
      await createRequest(db, { title: 'A', requestedBy: 'Nan' }, USER)
      await createRequest(db, { title: 'B', requestedBy: 'Nan' }, USER)
      await createRequest(db, { title: 'C', requestedBy: 'Sam' }, USER)

      expect(await requesterSuggestions(db)).toEqual(['Nan', 'Sam'])
    })
  })

  describe('references', () => {
    afterEach(async () => {
      await db.execute(sql`DELETE FROM settings WHERE key = 'queueReferencePrefix'`)
    })

    const numberOf = (reference: string) => Number(reference.split('-')[1])

    it('counts up, and never hands a deleted request’s number to someone else', async () => {
      const first = await createRequest(db, { title: 'First' }, USER)
      const second = await createRequest(db, { title: 'Second' }, USER)
      expect(first.reference).toMatch(/^PB-\d{3,}$/)
      expect(numberOf(second.reference)).toBe(numberOf(first.reference) + 1)

      await deleteRequest(db, second.id)
      const third = await createRequest(db, { title: 'Third' }, USER)
      expect(numberOf(third.reference)).toBe(numberOf(second.reference) + 1)
    })

    /* A customer has been told this. Rebranding the queue must not change it. */
    it('leaves references already given out alone when the prefix changes', async () => {
      const before = await createRequest(db, { title: 'Before' }, USER)
      await updateSettings(db, { queueReferencePrefix: 'shop' })
      const after = await createRequest(db, { title: 'After' }, USER)

      expect(after.reference).toMatch(/^SHOP-/)
      expect((await getRequest(db, before.id))?.reference).toBe(before.reference)
    })

    it('is not cut short past 999, and can be searched for', async () => {
      const { id } = await createRequest(db, { title: 'Popular' }, USER)
      await createRequest(db, { title: 'Other' }, USER)
      await db.execute(sql`UPDATE print_requests SET number = 2147480012 WHERE id = ${id}`)

      expect((await getRequest(db, id))?.reference).toBe('PB-2147480012')
      const found = await listRequests(db, { query: 'pb-2147480012' })
      expect(found.map((r) => r.title)).toEqual(['Popular'])
      // A wildcard is only a character here.
      expect(await listRequests(db, { query: '%' })).toHaveLength(0)
    })
  })

  describe('the people who ask', () => {
    it('is one person however the name is typed, and finds all they asked for', async () => {
      await createRequest(db, { title: 'A', requestedBy: 'Nan' }, USER)
      const b = await createRequest(db, { title: 'B', requestedBy: ' nan ' }, USER)
      await createRequest(db, { title: 'C', requestedBy: 'Sam' }, USER)
      await setRequestStatus(db, b.id, 'done')

      const [nan] = await listRequesters(db)
      expect(nan).toMatchObject({ name: 'Nan', requests: 2, open: 1 })
      const hers = await listRequests(db, { requesterId: nan!.id })
      expect(hers.map((r) => [r.title, r.requestedBy])).toEqual([
        ['A', 'Nan'],
        ['B', 'Nan'],
      ])
    })

    it('renames someone on what they already asked for, but not into someone else', async () => {
      const { id } = await createRequest(db, { title: 'A', requestedBy: 'Nna' }, USER)
      await createRequest(db, { title: 'B', requestedBy: 'Sam' }, USER)
      const person = (await getRequest(db, id))!.requesterId!

      await renameRequester(db, person, 'Nan')
      expect((await getRequest(db, id))?.requestedBy).toBe('Nan')
      await expect(renameRequester(db, person, 'SAM')).rejects.toThrow('already on the list')
    })

    it('merges a second spelling into the first, taking its requests along', async () => {
      await createRequest(db, { title: 'A', requestedBy: 'Hayley' }, USER)
      const { id } = await createRequest(db, { title: 'B', requestedBy: 'Haley' }, USER)
      await createRequest(db, { title: 'C', requestedBy: 'Sam' }, USER)
      const idOf = async (name: string) =>
        (await listRequesters(db)).find((person) => person.name === name)!.id
      const [hayley, haley] = [await idOf('Hayley'), await idOf('Haley')]

      await expect(mergeRequester(db, haley, haley)).rejects.toThrow('somebody else')
      await expect(mergeRequester(db, haley, randomUUID())).rejects.toThrow('no longer on the list')
      expect(await mergeRequester(db, haley, hayley)).toEqual({
        from: 'Haley',
        into: 'Hayley',
        requests: 1,
      })

      expect(await listRequesters(db)).toMatchObject([
        { name: 'Hayley', requests: 2 },
        { name: 'Sam', requests: 1 },
      ])
      // Removing them later leaves the name that was kept, not the one merged away.
      await deleteRequester(db, hayley, { eraseName: false })
      expect((await getRequest(db, id))?.requestedBy).toBe('Hayley')
    })

    it('pages through everyone by name, and adds someone once however it is typed', async () => {
      for (const name of ['cara', 'Ben', '50% Off', 'Abe', 'Dee']) await addRequester(db, name)
      await expect(addRequester(db, ' BEN ')).rejects.toThrow('already on the list')
      await expect(addRequester(db, '  ')).rejects.toThrow('needs a name')
      const names = async (options: { query?: string; page?: number }) => {
        const { people, ...rest } = await pageRequesters(db, { pageSize: 2, ...options })
        return { ...rest, people: people.map((person) => person.name) }
      }

      expect(await names({})).toEqual({ total: 5, page: 1, people: ['50% Off', 'Abe'] })
      expect(await names({ page: 2 })).toEqual({ total: 5, page: 2, people: ['Ben', 'cara'] })
      // Past the end is the last page, as after removing the only person on it.
      expect(await names({ page: 9 })).toEqual({ total: 5, page: 3, people: ['Dee'] })
      expect(await names({ query: 'CAR' })).toMatchObject({ total: 1, people: ['cara'] })
      expect(await names({ query: '%' })).toMatchObject({ total: 1, people: ['50% Off'] })
    })

    it('removes someone without losing their requests, keeping or erasing the name', async () => {
      const kept = await createRequest(db, { title: 'A', requestedBy: 'Nna' }, USER)
      const erased = await createRequest(db, { title: 'B', requestedBy: 'Sam' }, USER)
      const personOf = async (id: string) => (await getRequest(db, id))!.requesterId!

      // Renamed first: what stays behind must be the current name, not the first one typed.
      await renameRequester(db, await personOf(kept.id), 'Nan')
      await deleteRequester(db, await personOf(kept.id), { eraseName: false })
      await deleteRequester(db, await personOf(erased.id), { eraseName: true })

      expect(await getRequest(db, kept.id)).toMatchObject({ requestedBy: 'Nan', requesterId: null })
      expect(await getRequest(db, erased.id)).toMatchObject({
        title: 'B',
        requestedBy: null,
        requesterId: null,
      })
      expect(await requesterSuggestions(db)).toEqual([])
    })
  })

  describe('printers', () => {
    beforeEach(async () => {
      await db.execute(sql`
        INSERT INTO print_hosts (id, name, protocol, endpoint)
        VALUES (${HOST}, 'Voron', 'moonraker', 'http://voron.invalid') ON CONFLICT DO NOTHING`)
      await db.execute(sql`
        INSERT INTO bambu_cloud_printers (id, serial, name, selected)
        VALUES (${BAMBU}, 'request-test-serial', 'P1S', true) ON CONFLICT DO NOTHING`)
      await db.execute(sql`
        INSERT INTO print_hosts (id, name, bambu_serial)
        VALUES (${BAMBU}, 'P1S', 'request-test-serial') ON CONFLICT DO NOTHING`)
    })

    it('assigns either kind, moves between them, and records which one printed it', async () => {
      const { id } = await createRequest(db, { title: 'Dragon', modelId: DRAGON }, USER)

      await setRequestStatus(db, id, 'printing', { printerId: HOST })
      expect((await getRequest(db, id))?.printer).toEqual({ id: HOST, name: 'Voron' })
      await updateRequest(db, id, { printerId: BAMBU })
      expect((await listRequests(db, { printerId: BAMBU })).map((r) => r.id)).toEqual([id])
      expect(await listRequests(db, { printerId: HOST })).toHaveLength(0)

      await setRequestStatus(db, id, 'done')
      expect((await listPrints(db, { modelId: DRAGON }))[0]?.printerName).toBe('P1S')

      // The wrong one was picked. The logged print follows, and still counts as the queue's own.
      await updateRequest(db, id, { printerId: HOST })
      expect((await listPrints(db, { modelId: DRAGON }))[0]?.printerName).toBe('Voron')
      await setRequestStatus(db, id, 'requested')
      expect(await listPrints(db, { modelId: DRAGON })).toHaveLength(0)
    })

    it('still says where it was printed once the printer is gone', async () => {
      const { id } = await createRequest(db, { title: 'Vase', printerId: HOST }, USER)
      await db.execute(sql`DELETE FROM print_hosts WHERE id = ${HOST}`)

      expect((await getRequest(db, id))?.printer).toEqual({ id: null, name: 'Voron' })
      await expect(updateRequest(db, id, { printerId: HOST })).rejects.toBeInstanceOf(
        RequestValidationError,
      )
    })
  })

  describe('failing and printing again', () => {
    it('logs the failure and then the success as two prints', async () => {
      const { id } = await createRequest(db, { title: 'Dragon', modelId: DRAGON }, USER)

      await setRequestStatus(db, id, 'failed', { userId: USER })
      await setRequestStatus(db, id, 'reprint', { userId: USER })
      await setRequestStatus(db, id, 'printing', { userId: USER })
      await setRequestStatus(db, id, 'done', { userId: USER })

      expect(await printStats(db, DRAGON)).toMatchObject({ total: 2, successes: 1, failures: 1 })
    })

    it('takes a failure back when it was marked by mistake', async () => {
      const { id } = await createRequest(db, { title: 'Dragon', modelId: DRAGON }, USER)
      await setRequestStatus(db, id, 'failed', { userId: USER })
      await setRequestStatus(db, id, 'requested', { userId: USER })

      expect(await listPrints(db, { modelId: DRAGON })).toHaveLength(0)
    })

    it('keeps the first print when something printed is wanted again', async () => {
      const { id } = await createRequest(db, { title: 'Dragon', modelId: DRAGON }, USER)
      await setRequestStatus(db, id, 'done', { userId: USER })
      await setRequestStatus(db, id, 'reprint', { userId: USER })
      expect(await getRequest(db, id)).toMatchObject({ printRunId: null, closedAt: null })

      await setRequestStatus(db, id, 'done', { userId: USER })
      expect((await printStats(db, DRAGON)).successes).toBe(2)
    })
  })
})
