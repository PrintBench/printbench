// @covers IMPORT-003
// @contract clipper/client
import { afterEach, describe, expect, it, vi } from 'vitest'
import {
  clipTitle,
  fetchImport,
  fetchLibraries,
  hostPermission,
  installationOrigin,
  modelSource,
  submitImport,
} from './client'

afterEach(() => vi.unstubAllGlobals())

describe('clipper request boundaries', () => {
  it.each(['localhost', '127.0.0.1', '[::1]'])('supports loopback HTTP at %s', (host) => {
    const origin = 'http://' + host + ':8080'
    expect(installationOrigin(origin + '/')).toBe(origin)
    expect(hostPermission(origin)).toEqual({ origins: ['http://' + host + '/*'] })
  })

  it.each([
    'http://printbench.home',
    'http://192.168.1.10',
    'http://localhost.example.test',
    'https://user:password@printbench.example',
    'https://printbench.example/subpath',
    'https://printbench.example/?url=example',
    'https://printbench.example/#fragment',
    'file:///etc/hosts',
  ])('rejects unsuitable server addresses such as %s', (url) => {
    expect(() => installationOrigin(url)).toThrow()
  })

  it('uses the app parser and preserves only the meaningful MakerWorld fragment', () => {
    const result = modelSource(
      'https://makerworld.com/en/models/123-example?ref=example#profileId-456',
    )
    expect(result?.sourceUrl).toBe('https://makerworld.com/en/models/123#profileId-456')
    expect(modelSource('https://www.printables.com/model/9-model?ref=example')?.sourceUrl).toBe(
      'https://www.printables.com/model/9',
    )
    expect(modelSource('https://www.thingiverse.com/thing:9')?.sourceUrl).toBe(
      'https://www.thingiverse.com/thing:9',
    )
    expect(modelSource('https://makerworld.com/en/search')).toBeNull()
  })

  it.each([
    ['Benchy - Free 3D Print Model - MakerWorld', 'Benchy'],
    ['Benchy by Someone | Download free STL model | Printables.com', 'Benchy by Someone'],
    ['Benchy by Someone - Thingiverse', 'Benchy by Someone'],
    ['Free-standing shelf - V2', 'Free-standing shelf - V2'],
    ['', 'printables.com/model/9'],
  ])('names a clip from the page title %j', (title, expected) => {
    expect(clipTitle(title, 'https://www.printables.com/model/9')).toBe(expected)
  })

  it('only sends credentials to the configured origin and disables redirects and cookies', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ id: 'import-id' }))
    vi.stubGlobal('fetch', fetch)
    const connection = { id: 'connection', origin: 'https://example.test:8443', token: 'example' }
    const input = {
      url: 'https://makerworld.com/en/models/123#profileId-456',
      libraryId: 'library',
    }
    await expect(submitImport(connection, input)).resolves.toEqual({ id: 'import-id' })
    expect(fetch).toHaveBeenCalledWith(
      'https://example.test:8443/api/v1/imports',
      expect.objectContaining({
        method: 'POST',
        redirect: 'error',
        credentials: 'omit',
        headers: { Authorization: 'Bearer example', 'Content-Type': 'application/json' },
        body: JSON.stringify(input),
      }),
    )
  })

  it('gives actionable feedback for expired credentials and older servers', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(problem(401, 'Unauthorized'))
      .mockResolvedValueOnce(new Response('missing', { status: 404 }))
      .mockResolvedValueOnce(new Response('missing', { status: 404 }))
    vi.stubGlobal('fetch', fetch)
    const connection = { id: 'connection', origin: 'https://example.test', token: 'example' }
    await expect(fetchLibraries(connection)).rejects.toThrow(/generate a new token/i)
    await expect(fetchLibraries(connection)).rejects.toThrow(/upgrade PrintBench/i)
  })

  it('reads every page of upload targets from the public API', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ data: [library('a'), library('b')], nextCursor: 'next page' }),
      )
      .mockResolvedValueOnce(Response.json({ data: [library('c')], nextCursor: null }))
    vi.stubGlobal('fetch', fetch)
    const connection = { id: 'connection', origin: 'https://example.test', token: 'example' }
    const names = (await fetchLibraries(connection)).map((found) => found.name)
    expect(names).toEqual(['a', 'b', 'c'])
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      'https://example.test/api/v1/libraries?acceptsUploads=true&limit=100',
      'https://example.test/api/v1/libraries?acceptsUploads=true&limit=100&cursor=next%20page',
    ])
  })

  it('falls back to the clipper routes on a server from before the public API', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(new Response('missing', { status: 404 }))
      .mockResolvedValueOnce(Response.json({ libraries: [library('old')] }))
      .mockResolvedValueOnce(new Response('missing', { status: 404 }))
      .mockResolvedValueOnce(Response.json({ state: 'complete', error: null, publicId: 'abc' }))
    vi.stubGlobal('fetch', fetch)
    const connection = { id: 'connection', origin: 'https://example.test', token: 'example' }
    expect(await fetchLibraries(connection)).toEqual([library('old')])
    expect(await fetchImport(connection, 'import-id')).toEqual({
      state: 'complete',
      error: null,
      publicId: 'abc',
    })
    expect(fetch.mock.calls.map(([url]) => url)).toEqual([
      'https://example.test/api/v1/libraries?acceptsUploads=true&limit=100',
      'https://example.test/api/v1/clipper/libraries',
      'https://example.test/api/v1/imports/import-id',
      'https://example.test/api/v1/clipper/imports/import-id',
    ])
  })

  it('reports the model an import became, and an unknown import without retrying', async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({ id: 'one', state: 'complete', error: null, modelPublicId: 'xyz' }),
      )
      .mockResolvedValueOnce(problem(404, 'That import was not found.'))
    vi.stubGlobal('fetch', fetch)
    const connection = { id: 'connection', origin: 'https://example.test', token: 'example' }
    expect(await fetchImport(connection, 'one')).toEqual({
      state: 'complete',
      error: null,
      publicId: 'xyz',
    })
    await expect(fetchImport(connection, 'two')).rejects.toThrow('That import was not found.')
    expect(fetch).toHaveBeenCalledTimes(2)
  })
})

function library(name: string) {
  return { id: name + '-id', name, backend: 'local' as const }
}

function problem(status: number, detail: string) {
  return new Response(JSON.stringify({ status, detail }), {
    status,
    headers: { 'Content-Type': 'application/problem+json' },
  })
}
