// @covers IMPORT-004
// @bug #239
import { beforeEach, describe, expect, it, vi } from 'vitest'

const connection = { id: 'connection', origin: 'https://example.test', token: 'example' }

/** The background script against an in-memory browser and a PrintBench that answers `respond`. */
async function startClipper(
  respond: (url: string) => Response | Promise<Response>,
  stored: Record<string, unknown> = {},
) {
  const store = new Map<string, unknown>(Object.entries({ connection, ...stored }))
  let listener: (message: unknown, sender: object, respond: (value: unknown) => void) => boolean
  const later = () => new Promise((resolve) => setTimeout(resolve))
  vi.stubGlobal('browser', {
    runtime: {
      getURL: (path: string) => 'extension://clipper/' + path,
      onMessage: { addListener: (added: typeof listener) => (listener = added) },
    },
    storage: {
      local: {
        async get(key: string) {
          await later()
          return { [key]: store.get(key) }
        },
        async set(items: Record<string, unknown>) {
          await later()
          for (const [key, value] of Object.entries(items)) store.set(key, value)
        },
        async remove(key: string) {
          store.delete(key)
        },
      },
    },
  })
  vi.stubGlobal('fetch', async (_url: string, init: { body: string }) =>
    respond((JSON.parse(init.body) as { url: string }).url),
  )
  vi.resetModules()
  await import('./background')
  const { readHistory } = await import('./storage')
  return {
    store,
    history: () => readHistory(connection),
    clip: (
      model: number,
      libraryId = 'library',
      url = 'https://www.thingiverse.com/thing:' + model,
    ) =>
      new Promise((resolve) =>
        listener(
          {
            libraryId,
            url,
            title: 'Model ' + model,
            connectionId: connection.id,
          },
          { url: 'extension://clipper/popup.html' },
          resolve,
        ),
      ),
  }
}

const accept = (url: string) => Response.json({ id: 'import-' + url.split(':').at(-1) })

beforeEach(() => vi.unstubAllGlobals())

describe('clipper history', () => {
  it('keeps every model when several are sent at once', async () => {
    const clipper = await startClipper(accept)
    expect(await Promise.all([1, 2, 3].map((model) => clipper.clip(model)))).toEqual([{}, {}, {}])
    const history = await clipper.history()
    expect(history.map(({ title, id }) => [title, id])).toEqual([
      ['Model 3', 'import-3'],
      ['Model 2', 'import-2'],
      ['Model 1', 'import-1'],
    ])
  })

  it('keeps the ten newest, and moves a model that is sent again to the top', async () => {
    const clipper = await startClipper(accept)
    for (let model = 1; model <= 12; model++) await clipper.clip(model)
    await clipper.clip(5)
    const ids = (await clipper.history()).map(({ id }) => id)
    expect(ids).toEqual([5, 12, 11, 10, 9, 8, 7, 6, 4, 3].map((model) => 'import-' + model))
    // The same model in another library is another import.
    await clipper.clip(5, 'other')
    expect((await clipper.history()).slice(0, 2).map(({ input }) => input.libraryId)).toEqual([
      'other',
      'library',
    ])
  })

  it('shows why a model was not accepted without losing the others', async () => {
    const clipper = await startClipper((url) =>
      url.endsWith(':2')
        ? Response.json({ detail: 'That library is read-only.' }, { status: 400 })
        : accept(url),
    )
    await Promise.all([clipper.clip(1), clipper.clip(2)])
    expect(await clipper.history()).toMatchObject([
      { title: 'Model 2', submissionError: 'That library is read-only.' },
      { title: 'Model 1', id: 'import-1' },
    ])
  })

  it('says what to do instead when an old Printables clip is sent again', async () => {
    const clipper = await startClipper(accept)
    const url = 'https://www.printables.com/model/9'
    expect(await clipper.clip(9, 'library', url)).toEqual({
      error: expect.stringContaining('Download the model from Printables, then upload it'),
    })
    expect(await clipper.history()).toEqual([])
  })

  it('does not bring the history back when disconnected while sending', async () => {
    let answer!: (response: Response) => void
    const clipper = await startClipper(() => new Promise((resolve) => (answer = resolve)))
    const sent = clipper.clip(1)
    await vi.waitFor(() => expect(answer).toBeTypeOf('function'))
    clipper.store.clear()
    answer(accept(':1'))
    await sent
    expect(await clipper.history()).toEqual([])
  })

  it('carries over the import an older version was following', async () => {
    const input = { libraryId: 'library', url: 'https://www.thingiverse.com/thing:9' }
    const clipper = await startClipper(accept, {
      latestImport: { connectionId: connection.id, input, id: 'import-9' },
    })
    await clipper.clip(1)
    expect((await clipper.history()).map(({ id }) => id)).toEqual(['import-1', 'import-9'])
  })
})
