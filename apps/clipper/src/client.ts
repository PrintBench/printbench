import {
  parseModelSourceUrl,
  unsupportedSourceMessage,
} from '../../../packages/core/src/import/source-router'

export { unsupportedSourceMessage }

export interface Connection {
  id: string
  origin: string
  token: string
}

export interface Library {
  id: string
  name: string
  backend: 'local' | 's3'
}

export interface ImportInput {
  libraryId: string
  url: string
}

export interface ImportStatus {
  state: 'queued' | 'importing' | 'complete' | 'failed'
  publicId: string | null
  error: string | null
}

export function installationOrigin(address: string): string {
  const url = new URL(address.trim())
  const loopback = ['localhost', '127.0.0.1', '[::1]']
  if (
    (url.protocol !== 'https:' && !(url.protocol === 'http:' && loopback.includes(url.hostname))) ||
    url.username ||
    url.password ||
    url.pathname !== '/' ||
    url.search ||
    url.hash
  ) {
    throw new Error('Enter the PrintBench server address. Use HTTPS or a local HTTP address.')
  }
  return url.origin
}

export function hostPermission(origin: string) {
  const url = new URL(installationOrigin(origin))
  return { origins: [url.protocol + '//' + url.hostname + '/*'] }
}

export function modelSource(url: string | undefined) {
  try {
    return url ? parseModelSourceUrl(url) : null
  } catch {
    return null
  }
}

/** Names a clip after its page, without what the site adds for search engines. */
export function clipTitle(pageTitle: string | undefined, sourceUrl: string): string {
  const title = (pageTitle ?? '')
    .replace(
      /\s+[-–|]\s+(?:(?:download\s+)?free\b|makerworld\b|printables\b|thingiverse\b).*$/i,
      '',
    )
    .trim()
  return title || sourceUrl.replace(/^https:\/\/(www\.)?/, '')
}

export class ApiError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message)
  }
}

/** The public API. Servers before it only have the clipper routes under `/api/v1/clipper`. */
const API = '/api/v1'
const LEGACY = '/api/v1/clipper'

interface Sent {
  response: Response
  data: Record<string, unknown> | null
}

async function send(connection: Connection, path: string, input?: ImportInput): Promise<Sent> {
  const origin = installationOrigin(connection.origin)
  let response: Response
  try {
    response = await fetch(origin + path, {
      method: input ? 'POST' : 'GET',
      headers: {
        Authorization: 'Bearer ' + connection.token,
        ...(input ? { 'Content-Type': 'application/json' } : {}),
      },
      body: input ? JSON.stringify(input) : undefined,
      credentials: 'omit',
      redirect: 'error',
      cache: 'no-store',
      signal: AbortSignal.timeout(12_000),
    })
  } catch {
    throw new Error('Could not reach PrintBench. Check the server address and try again.')
  }
  return { response, data: await response.json().catch(() => null) }
}

/**
 * The public API answers every error, a 404 included, with a problem document.
 * Any other 404 means the server predates it, so the old clipper route is tried.
 */
function missingRoute({ response }: Sent) {
  return (
    response.status === 404 &&
    !(response.headers.get('Content-Type') ?? '').includes('application/problem+json')
  )
}

async function request<T>(
  connection: Connection,
  path: string,
  legacyPath: string,
  input?: ImportInput,
): Promise<{ data: T; legacy: boolean }> {
  let sent = await send(connection, API + path, input)
  let legacy = false
  if (missingRoute(sent)) {
    sent = await send(connection, LEGACY + legacyPath, input)
    legacy = true
  }
  const { response, data } = sent
  if (!response.ok || !data) {
    // `detail` from the public API, `error` from the clipper routes.
    const said = typeof data?.detail === 'string' ? data.detail : data?.error
    let message = typeof said === 'string' ? said : 'Check the PrintBench server and try again.'
    if (response.status === 401) {
      message =
        'The token is invalid, expired, or revoked. Generate a new token in PrintBench Account settings, then disconnect and reconnect in the extension.'
    } else if (response.status === 403 && typeof data?.detail !== 'string') {
      message =
        'This account needs upload access. Ask a PrintBench administrator to check your role.'
    } else if (missingRoute(sent) && legacyPath === '/libraries') {
      message = 'The PrintBench API was not found. Check the address and upgrade PrintBench.'
    }
    throw new ApiError(response.status, message)
  }
  return { data: data as T, legacy }
}

/** A page from `/libraries`, or the clipper route's single list. */
interface LibraryList {
  data?: Library[]
  nextCursor?: string | null
  libraries?: Library[]
}

export async function fetchLibraries(connection: Connection): Promise<Library[]> {
  const libraries: Library[] = []
  let cursor: string | null = null
  // At most ten pages of 100: more libraries than anyone has.
  for (let page = 0; page < 10; page++) {
    const query: string =
      '?acceptsUploads=true&limit=100' + (cursor ? '&cursor=' + encodeURIComponent(cursor) : '')
    const { data, legacy }: { data: LibraryList; legacy: boolean } = await request<LibraryList>(
      connection,
      '/libraries' + query,
      '/libraries',
    )
    const items = legacy ? data.libraries : data.data
    if (!Array.isArray(items))
      throw new Error('The server did not return a PrintBench library list.')
    libraries.push(...items.map(({ id, name, backend }) => ({ id, name, backend })))
    cursor = legacy ? null : (data.nextCursor ?? null)
    if (!cursor) break
  }
  return libraries
}

export async function submitImport(connection: Connection, input: ImportInput) {
  const { data } = await request<{ id: string }>(connection, '/imports', '/imports', input)
  return { id: data.id }
}

export async function fetchImport(connection: Connection, id: string): Promise<ImportStatus> {
  const path = '/imports/' + encodeURIComponent(id)
  const { data, legacy } = await request<{
    state: ImportStatus['state']
    error: string | null
    publicId?: string | null
    modelPublicId?: string | null
  }>(connection, path, path)
  return {
    state: data.state,
    error: data.error ?? null,
    publicId: (legacy ? data.publicId : data.modelPublicId) ?? null,
  }
}

export function errorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'Something went wrong. Try again.'
}
