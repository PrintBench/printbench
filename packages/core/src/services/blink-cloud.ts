import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'

/*
 * A client for the parts of Blink's app API that camera snapshots need.
 *
 * Blink publishes no API. The calls, headers and quirks here follow
 * fronzbot/blinkpy (MIT licence, https://github.com/fronzbot/blinkpy), which
 * reverse-engineered the Blink app, and were checked against a real account
 * from Node before this was written. Every Blink call lives in this file, so
 * that when Blink changes something there is one place to change it back.
 *
 * Only fixed Blink hosts are ever contacted, and the bearer token only goes to
 * the account's own REST host: a path Blink hands back is checked before the
 * token is sent with it.
 */

const OAUTH_ORIGIN = 'https://api.oauth.blink.com'
const AUTHORIZE_URL = `${OAUTH_ORIGIN}/oauth/v2/authorize`
const SIGNIN_URL = `${OAUTH_ORIGIN}/oauth/v2/signin`
const VERIFY_URL = `${OAUTH_ORIGIN}/oauth/v2/2fa/verify`
const TOKEN_URL = `${OAUTH_ORIGIN}/oauth/token`
const TIER_URL = 'https://rest-prod.immedia-semi.com/api/v1/users/tier_info'
const CLIENT_ID = 'ios'
const REDIRECT_URI = 'immedia-blink://applinks.blink.com/signin/callback'
/* Blink serves its sign-in pages to the app's web view and its tokens to the app itself. */
const BROWSER_AGENT =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_7 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/26.1 Mobile/15E148 Safari/604.1'
const TOKEN_AGENT = 'Blink/2511191620 CFNetwork/3860.200.71 Darwin/25.1.0'
const API_AGENT = '27.0ANDROID_28373244'

const REQUEST_TIMEOUT_MS = 15_000
const IMAGE_TIMEOUT_MS = 60_000
const MAX_JSON_BYTES = 2 * 1024 * 1024
const MAX_IMAGE_BYTES = 8 * 1024 * 1024
/** Seen at 4.5 to 8 s; a camera waking from deep sleep can take much longer. */
const COMMAND_TIMEOUT_MS = 90_000
const COMMAND_POLL_MS = 1_000
/** "Complete" means captured, not uploaded; the upload usually lands within a second or two. */
const MEDIA_WAIT_MS = 15_000
/** Blink's "command succeeded so far" status. Anything else is a failure. */
const COMMAND_OK = 908
/** Returned for a media URL whose upload has not landed yet. */
const MEDIA_NOT_READY = 723

export type BlinkErrorCode =
  /** Blink refused the email, password or code. */
  | 'rejected'
  /** Blink is rate limiting this account. */
  | 'blocked'
  /** Blink could not be reached, or answered with a server error. */
  | 'unavailable'
  /** Blink answered in a way this client does not understand. */
  | 'unsupported'
  /** The saved sign-in no longer works. */
  | 'signed-out'
  /** The camera did not take the picture. */
  | 'camera-failed'

export class BlinkCloudError extends Error {
  constructor(
    readonly code: BlinkErrorCode,
    message: string,
    /** Blink's own status code for a failed camera command, for the log. */
    readonly blinkStatus?: number,
    readonly http?: { status: number; step: string },
  ) {
    super(message)
    this.name = 'BlinkCloudError'
  }
}

export type BlinkFetch = typeof fetch
export type BlinkWait = (ms: number) => Promise<unknown>

export interface BlinkTokens {
  accessToken: string
  refreshToken: string
  /** Epoch milliseconds. */
  expiresAt: number
}

/** Enough to call the account's REST host. */
export interface BlinkSession {
  accessToken: string
  accountId: number
  tier: string
}

/** What is kept between asking for the code and checking it. Holds no password. */
export interface BlinkPendingSignIn {
  hardwareId: string
  cookies: Record<string, string>
  csrf: string
  verifier: string
}

export type BlinkCodeChannel = 'sms' | 'email' | 'whatsapp' | 'voice' | 'unknown'

export type BlinkSignInResult =
  | { state: 'authenticated'; tokens: BlinkTokens }
  | {
      state: 'verification'
      channel: BlinkCodeChannel
      /** Blink's own masked rendering, such as "+44xxxxxxxx07". */
      destination: string | null
      pending: BlinkPendingSignIn
    }

export type BlinkCameraKind = 'default' | 'mini'

export interface BlinkCamera {
  blinkId: number
  networkId: number
  kind: BlinkCameraKind
  /** Blink's model code: catalina, catalina_indoor, owl, superior… */
  productType: string
  name: string
  /** Blink's path to the latest picture, or null if the camera has none. */
  thumbnail: string | null
  battery: string | null
}

export interface BlinkSnapshot {
  jpeg: Buffer
  camera: BlinkCamera
}

/** A fresh device id. Keep it: a new one looks like a new phone and costs another code. */
export function newBlinkHardwareId(): string {
  return randomUUID().toUpperCase()
}

export function isBlinkHardwareId(value: string): boolean {
  return z.uuid().safeParse(value).success
}

function restBase(tier: string): string {
  // The tier becomes part of a host name, so it is held to what Blink uses (e011, prod, u014…).
  if (!/^[a-z0-9]{1,16}$/.test(tier)) {
    throw new BlinkCloudError('unsupported', 'Blink returned an unrecognised account region.')
  }
  return `https://rest-${tier}.immedia-semi.com`
}

/* ------------------------------------------------------------------ *
 * HTTP plumbing
 * ------------------------------------------------------------------ */

async function send(
  fetchImpl: BlinkFetch,
  url: string,
  init: RequestInit,
  timeoutMs = REQUEST_TIMEOUT_MS,
): Promise<Response> {
  try {
    return await fetchImpl(url, {
      ...init,
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
  } catch {
    throw new BlinkCloudError('unavailable', 'Blink could not be reached.')
  }
}

async function readBody(response: Response, maxBytes: number): Promise<Buffer> {
  const declared = Number(response.headers.get('content-length'))
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {})
    throw new BlinkCloudError('unsupported', 'Blink sent a reply that was too large.')
  }
  const chunks: Buffer[] = []
  let total = 0
  if (!response.body) return Buffer.alloc(0)
  try {
    for await (const chunk of response.body as unknown as AsyncIterable<Uint8Array>) {
      total += chunk.byteLength
      if (total > maxBytes) {
        await response.body.cancel().catch(() => {})
        throw new BlinkCloudError('unsupported', 'Blink sent a reply that was too large.')
      }
      chunks.push(Buffer.from(chunk))
    }
  } catch (error) {
    if (error instanceof BlinkCloudError) throw error
    throw new BlinkCloudError('unavailable', 'The connection to Blink was interrupted.')
  }
  return Buffer.concat(chunks)
}

async function readJson(response: Response): Promise<unknown> {
  const body = await readBody(response, MAX_JSON_BYTES)
  try {
    return JSON.parse(body.toString('utf8'))
  } catch {
    return null
  }
}

/** Turns an unexpected status into the right kind of error. */
function statusError(status: number, what: string): BlinkCloudError {
  const error = (code: BlinkErrorCode, message: string) =>
    new BlinkCloudError(code, message, undefined, { status, step: what })
  if (status === 401 || status === 403) {
    return error('signed-out', `Blink no longer accepts the saved sign-in (${what}).`)
  }
  if (status === 429) return error('blocked', `Blink is limiting requests (${what}).`)
  if (status >= 500) return error('unavailable', `Blink is unavailable (${what}).`)
  return error('unsupported', `Blink returned HTTP ${status} (${what}).`)
}

function signInPageError(status: number, step: string): BlinkCloudError {
  if (status === 406) {
    return new BlinkCloudError(
      'unsupported',
      `Blink refused the request (HTTP 406, ${step}) before PrintBench sent your email or password. Check the server’s outbound connection to api.oauth.blink.com.`,
      undefined,
      { status, step },
    )
  }
  return statusError(status, step)
}

/** The sign-in pages are a cookie session spread over several requests and redirects. */
class CookieJar {
  constructor(readonly values: Record<string, string> = {}) {}

  take(response: Response) {
    for (const line of response.headers.getSetCookie()) {
      const pair = line.split(';', 1)[0] ?? ''
      const eq = pair.indexOf('=')
      if (eq <= 0) continue
      const name = pair.slice(0, eq).trim()
      const value = pair.slice(eq + 1).trim()
      if (/max-age=0\b/i.test(line)) delete this.values[name]
      else this.values[name] = value
    }
  }

  header(): string {
    return Object.entries(this.values)
      .map(([name, value]) => `${name}=${value}`)
      .join('; ')
  }
}

/**
 * Follows redirects by hand: `redirect: 'follow'` drops the cookies set on each hop.
 * Only redirects that stay on Blink's sign-in host are followed.
 */
async function oauthRequest(
  fetchImpl: BlinkFetch,
  jar: CookieJar,
  url: string,
  init: RequestInit,
  follow = false,
): Promise<Response> {
  let current = url
  let request = init
  for (let hop = 0; hop < 8; hop++) {
    const headers = new Headers(request.headers)
    const cookies = jar.header()
    if (cookies) headers.set('Cookie', cookies)
    const response = await send(fetchImpl, current, { ...request, headers })
    jar.take(response)
    const location = response.headers.get('location')
    if (!follow || response.status < 300 || response.status > 399 || !location) return response
    const next = new URL(location, current)
    if (next.origin !== OAUTH_ORIGIN) return response
    await response.body?.cancel().catch(() => {})
    current = next.toString()
    request = { method: 'GET', headers: { 'User-Agent': BROWSER_AGENT } }
  }
  throw new BlinkCloudError('unsupported', 'Blink’s sign-in redirected too many times.')
}

const pageHeaders = {
  'User-Agent': BROWSER_AGENT,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
  'Accept-Language': 'en-US,en;q=0.9',
}

const formHeaders = {
  'User-Agent': BROWSER_AGENT,
  Accept: '*/*',
  'Content-Type': 'application/x-www-form-urlencoded',
  Origin: OAUTH_ORIGIN,
  Referer: SIGNIN_URL,
}

/* ------------------------------------------------------------------ *
 * Sign-in
 * ------------------------------------------------------------------ */

/** Exported for tests: the sign-in page carries its CSRF token in a JSON script tag. */
export function readSignInCsrf(html: string): string | null {
  const match = /<script\b[^>]*\bid=["']oauth-args["'][^>]*>([\s\S]*?)<\/script>/i.exec(html)
  if (!match?.[1]) return null
  try {
    const args = JSON.parse(match[1]) as Record<string, unknown>
    const token = args['csrf-token']
    return typeof token === 'string' && token.length > 0 && token.length < 1024 ? token : null
  } catch {
    return null
  }
}

const codeChallenge = z
  .object({
    tsv_state: z.string().nullish(),
    tsv_methods: z.array(z.string()).nullish(),
    next_time_in_secs: z.number().nullish(),
    phone: z.string().max(64).nullish(),
    email: z.string().max(254).nullish(),
  })
  .loose()

/** Exported for tests: which channel Blink sent the code by, from its 202 reply. */
export function readCodeChannel(body: unknown): {
  channel: BlinkCodeChannel
  destination: string | null
} | null {
  const parsed = codeChallenge.safeParse(body)
  if (!parsed.success) return null
  const { tsv_state, tsv_methods, next_time_in_secs, phone, email } = parsed.data
  if (!tsv_state && !tsv_methods && next_time_in_secs == null) return null
  const state = (tsv_state ?? '').toLowerCase()
  const channel: BlinkCodeChannel =
    state === 'sms' || state === 'email' || state === 'whatsapp' || state === 'voice'
      ? state
      : 'unknown'
  const destination =
    channel === 'email' ? (email ?? null) : channel === 'unknown' ? null : (phone ?? null)
  return { channel, destination }
}

const tokenResponse = z.object({
  access_token: z.string().min(1).max(8192),
  refresh_token: z.string().min(1).max(8192),
  expires_in: z.number().positive(),
})

function readTokens(body: unknown, now = Date.now()): BlinkTokens {
  const parsed = tokenResponse.safeParse(body)
  if (!parsed.success) throw new BlinkCloudError('unsupported', 'Blink returned no usable token.')
  return {
    accessToken: parsed.data.access_token,
    refreshToken: parsed.data.refresh_token,
    expiresAt: now + parsed.data.expires_in * 1000,
  }
}

/**
 * Starts a sign-in. Most accounts are then asked for a code, sent by text or
 * email; the returned `pending` state finishes it with {@link finishBlinkSignIn}.
 */
export async function beginBlinkSignIn(
  email: string,
  password: string,
  hardwareId: string,
  fetchImpl: BlinkFetch = fetch,
): Promise<BlinkSignInResult> {
  if (!isBlinkHardwareId(hardwareId)) {
    // Blink answers 406 to anything but a UUID.
    throw new BlinkCloudError('unsupported', 'The Blink device id is not a UUID.')
  }
  const jar = new CookieJar()
  const verifier = randomBytes(32).toString('base64url')
  const challenge = createHash('sha256').update(verifier).digest('base64url')
  const query = new URLSearchParams({
    app_brand: 'blink',
    app_version: '50.1',
    client_id: CLIENT_ID,
    code_challenge: challenge,
    code_challenge_method: 'S256',
    device_brand: 'Apple',
    device_model: 'iPhone16,1',
    device_os_version: '26.1',
    hardware_id: hardwareId,
    redirect_uri: REDIRECT_URI,
    response_type: 'code',
    scope: 'client',
  })

  const authorize = await oauthRequest(
    fetchImpl,
    jar,
    `${AUTHORIZE_URL}?${query}`,
    { headers: pageHeaders },
    true,
  )
  if (authorize.status !== 200) {
    await authorize.body?.cancel().catch(() => {})
    throw signInPageError(authorize.status, 'starting sign-in')
  }

  // The redirect normally already delivered the form. Keep its token paired
  // with the cookies from that response instead of requesting a second form.
  let csrf = readSignInCsrf((await readBody(authorize, MAX_JSON_BYTES)).toString('utf8'))
  if (!csrf) {
    const page = await oauthRequest(fetchImpl, jar, SIGNIN_URL, { headers: pageHeaders })
    if (page.status !== 200) throw signInPageError(page.status, 'opening the sign-in page')
    csrf = readSignInCsrf((await readBody(page, MAX_JSON_BYTES)).toString('utf8'))
  }
  if (!csrf) throw new BlinkCloudError('unsupported', 'Blink’s sign-in page has changed.')

  const signIn = await oauthRequest(fetchImpl, jar, SIGNIN_URL, {
    method: 'POST',
    headers: formHeaders,
    body: new URLSearchParams({ username: email, password, 'csrf-token': csrf }).toString(),
  })
  const pending = { hardwareId, cookies: jar.values, csrf, verifier }

  if (signIn.status >= 300 && signIn.status <= 399) {
    await signIn.body?.cancel().catch(() => {})
    return { state: 'authenticated', tokens: await exchangeCode(pending, fetchImpl) }
  }
  const body = await readJson(signIn)
  if (signIn.status === 412 || signIn.status === 202) {
    const code = readCodeChannel(body)
    if (code) return { state: 'verification', ...code, pending }
    if (signIn.status === 412)
      return { state: 'verification', channel: 'unknown', destination: null, pending }
  }
  if (signIn.status === 406 || signIn.status === 429) throw statusError(signIn.status, 'signing in')
  if (signIn.status >= 500) throw statusError(signIn.status, 'signing in')
  throw new BlinkCloudError('rejected', 'Blink did not accept the email or password.')
}

/** Checks the code Blink sent, then completes the sign-in. */
export async function finishBlinkSignIn(
  pending: BlinkPendingSignIn,
  code: string,
  fetchImpl: BlinkFetch = fetch,
): Promise<BlinkTokens> {
  const jar = new CookieJar({ ...pending.cookies })
  const verify = await oauthRequest(fetchImpl, jar, VERIFY_URL, {
    method: 'POST',
    headers: formHeaders,
    body: new URLSearchParams({
      '2fa_code': code,
      'csrf-token': pending.csrf,
      remember_me: 'false',
    }).toString(),
  })
  const body = (await readJson(verify)) as { status?: unknown } | null
  if (verify.status === 429) throw statusError(429, 'checking the code')
  if (verify.status >= 500) throw statusError(verify.status, 'checking the code')
  if (verify.status !== 201 || body?.status !== 'auth-completed') {
    throw new BlinkCloudError('rejected', 'Blink did not accept that code.')
  }
  return exchangeCode({ ...pending, cookies: jar.values }, fetchImpl)
}

async function exchangeCode(pending: BlinkPendingSignIn, fetchImpl: BlinkFetch) {
  const jar = new CookieJar({ ...pending.cookies })
  const authorize = await oauthRequest(fetchImpl, jar, AUTHORIZE_URL, {
    headers: { 'User-Agent': BROWSER_AGENT, Accept: '*/*', Referer: SIGNIN_URL },
  })
  await authorize.body?.cancel().catch(() => {})
  const location = authorize.headers.get('location') ?? ''
  const query = location.indexOf('?')
  const code = query >= 0 ? new URLSearchParams(location.slice(query + 1)).get('code') : null
  if (!code) throw new BlinkCloudError('unsupported', 'Blink did not complete the sign-in.')

  const response = await send(fetchImpl, TOKEN_URL, {
    method: 'POST',
    headers: {
      'User-Agent': TOKEN_AGENT,
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: '*/*',
    },
    body: new URLSearchParams({
      app_brand: 'blink',
      client_id: CLIENT_ID,
      code,
      code_verifier: pending.verifier,
      grant_type: 'authorization_code',
      hardware_id: pending.hardwareId,
      redirect_uri: REDIRECT_URI,
      scope: 'client',
    }).toString(),
  })
  if (response.status !== 200) throw statusError(response.status, 'finishing sign-in')
  return readTokens(await readJson(response))
}

// Replaying a rotating token can sign the caller out. Share only overlapping
// requests for the same device and credentials, never a completed result.
const pendingRefreshes = new Map<string, Promise<BlinkTokens>>()

/** Save the returned tokens before using the new access token. */
export function refreshBlinkTokens(
  refreshToken: string,
  hardwareId: string,
  fetchImpl: BlinkFetch = fetch,
): Promise<BlinkTokens> {
  const key = JSON.stringify([hardwareId, refreshToken])
  const pending = pendingRefreshes.get(key)
  if (pending) return pending

  const request = requestTokenRefresh(refreshToken, hardwareId, fetchImpl).finally(() => {
    pendingRefreshes.delete(key)
  })
  pendingRefreshes.set(key, request)
  return request
}

async function requestTokenRefresh(
  refreshToken: string,
  hardwareId: string,
  fetchImpl: BlinkFetch,
): Promise<BlinkTokens> {
  const response = await send(fetchImpl, TOKEN_URL, {
    method: 'POST',
    headers: {
      'User-Agent': TOKEN_AGENT,
      'Content-Type': 'application/x-www-form-urlencoded',
      Accept: '*/*',
    },
    body: new URLSearchParams({
      grant_type: 'refresh_token',
      refresh_token: refreshToken,
      client_id: CLIENT_ID,
      scope: 'client',
      hardware_id: hardwareId,
    }).toString(),
  })
  // A refresh token Blink no longer honours is answered 400 or 401, not 5xx.
  if (response.status === 400 || response.status === 401 || response.status === 403) {
    await response.body?.cancel().catch(() => {})
    throw new BlinkCloudError('signed-out', 'Blink no longer accepts the saved sign-in.')
  }
  if (response.status !== 200) throw statusError(response.status, 'refreshing the sign-in')
  const body = await readJson(response)
  // Blink sometimes renews only the access token. An explicit replacement
  // still has to pass the same validation as a token from initial sign-in.
  return readTokens(
    body && typeof body === 'object' ? { refresh_token: refreshToken, ...body } : body,
  )
}

const tierInfo = z.object({
  tier: z.string(),
  account_id: z.number().int().positive(),
})

/** Which of Blink's regional hosts holds the account. */
export async function readBlinkAccount(
  accessToken: string,
  fetchImpl: BlinkFetch = fetch,
): Promise<{ accountId: number; tier: string }> {
  const response = await send(fetchImpl, TIER_URL, {
    headers: {
      'Content-Type': 'application/x-www-form-urlencoded',
      'User-Agent': API_AGENT,
      Authorization: `Bearer ${accessToken}`,
    },
  })
  if (response.status !== 200) throw statusError(response.status, 'reading the account')
  const parsed = tierInfo.safeParse(await readJson(response))
  if (!parsed.success)
    throw new BlinkCloudError('unsupported', 'Blink returned no account details.')
  restBase(parsed.data.tier)
  return { accountId: parsed.data.account_id, tier: parsed.data.tier }
}

/* ------------------------------------------------------------------ *
 * Cameras and snapshots
 * ------------------------------------------------------------------ */

async function rest(
  fetchImpl: BlinkFetch,
  session: BlinkSession,
  path: string,
  init: RequestInit = {},
  what: string,
): Promise<unknown> {
  const response = await send(fetchImpl, `${restBase(session.tier)}${path}`, {
    ...init,
    headers: {
      Authorization: `Bearer ${session.accessToken}`,
      'Content-Type': 'application/json',
      ...init.headers,
    },
  })
  if (!response.ok) {
    await response.body?.cancel().catch(() => {})
    throw statusError(response.status, what)
  }
  return readJson(response)
}

const homeCamera = z.object({
  id: z.number().int().positive(),
  network_id: z.number().int().positive(),
  name: z.string().max(256).catch('Blink camera'),
  type: z.string().max(64).nullish().catch(null),
  thumbnail: z
    .union([z.string().max(1024), z.number()])
    .nullish()
    .catch(null),
  battery: z.string().max(32).nullish().catch(null),
})
const homescreen = z.object({
  cameras: z.array(z.unknown()).nullish(),
  owls: z.array(z.unknown()).nullish(),
})

/** Exported for tests. Doorbells are left out: nobody points one at a printer. */
export function readBlinkCameras(body: unknown): BlinkCamera[] {
  const parsed = homescreen.safeParse(body)
  if (!parsed.success)
    throw new BlinkCloudError('unsupported', 'Blink returned an unrecognised camera list.')
  const cameras: BlinkCamera[] = []
  const lists: [unknown[] | null | undefined, BlinkCameraKind, string][] = [
    [parsed.data.cameras, 'default', 'catalina'],
    [parsed.data.owls, 'mini', 'owl'],
  ]
  for (const [entries, kind, fallbackType] of lists) {
    for (const entry of entries ?? []) {
      const camera = homeCamera.safeParse(entry)
      if (!camera.success) continue
      const { id, network_id, name, type, thumbnail, battery } = camera.data
      cameras.push({
        blinkId: id,
        networkId: network_id,
        kind,
        productType: type || fallbackType,
        name: name.trim() || 'Blink camera',
        thumbnail: thumbnail == null || thumbnail === '' ? null : String(thumbnail),
        battery: battery ?? null,
      })
    }
  }
  return cameras
}

export async function listBlinkCameras(
  session: BlinkSession,
  fetchImpl: BlinkFetch = fetch,
): Promise<BlinkCamera[]> {
  const body = await rest(
    fetchImpl,
    session,
    `/api/v3/accounts/${session.accountId}/homescreen`,
    {},
    'listing cameras',
  )
  return readBlinkCameras(body)
}

const cameraConfig = z
  .object({
    camera: z.array(
      z
        .object({ last_connect: z.object({ ac_power: z.boolean().nullish() }).loose().nullish() })
        .loose(),
    ),
  })
  .loose()

/**
 * Whether a camera is running on its batteries. Null when Blink does not say,
 * which is the case for wired cameras such as the Mini.
 */
export async function readBlinkCameraOnBattery(
  session: BlinkSession,
  camera: Pick<BlinkCamera, 'blinkId' | 'networkId' | 'kind'>,
  fetchImpl: BlinkFetch = fetch,
): Promise<boolean | null> {
  if (camera.kind !== 'default') return null
  const body = await rest(
    fetchImpl,
    session,
    `/network/${camera.networkId}/camera/${camera.blinkId}/config`,
    {},
    'reading camera power',
  )
  const parsed = cameraConfig.safeParse(body)
  const acPower = parsed.success ? parsed.data.camera[0]?.last_connect?.ac_power : undefined
  return typeof acPower === 'boolean' ? !acPower : null
}

/**
 * Exported for tests. Where Blink keeps a camera's latest picture, as a path on
 * the account's REST host, or null if the reference cannot be trusted with the
 * bearer token.
 */
export function blinkThumbnailPath(session: BlinkSession, camera: BlinkCamera): string | null {
  const thumb = camera.thumbnail
  if (!thumb) return null
  let path: string
  if (/^\d{1,20}$/.test(thumb)) {
    // Some accounts give only a timestamp. The media path names the product family
    // ("catalina"), not the model the homescreen reports ("catalina_indoor").
    const family = camera.productType.split('_')[0] || camera.productType
    path =
      `/api/v3/media/accounts/${session.accountId}/networks/${camera.networkId}/` +
      `${family}/${camera.blinkId}/thumbnail/thumbnail.jpg?ts=${thumb}&ext=`
  } else if (thumb.startsWith('/')) {
    // Older references leave off the extension.
    path = thumb.endsWith('&ext=') || thumb.includes('.jpg') ? thumb : `${thumb}.jpg`
  } else {
    let url: URL
    try {
      url = new URL(thumb)
    } catch {
      return null
    }
    if (url.origin !== restBase(session.tier)) return null
    path = `${url.pathname}${url.search}`
  }
  return /^\/api\/v\d+\/media\/[A-Za-z0-9_\-./]+(\?[A-Za-z0-9_\-.=&]*)?$/.test(path) &&
    !path.includes('..')
    ? path
    : null
}

const command = z.object({
  id: z.number().int().positive(),
  network_id: z.number().int().positive(),
})
const commandStatus = z
  .object({
    complete: z.boolean().nullish(),
    status_code: z.number().nullish(),
    status_msg: z.string().nullish(),
  })
  .loose()

export interface BlinkSnapshotOptions {
  fetchImpl?: BlinkFetch
  wait?: BlinkWait
  now?: () => number
}

/**
 * Asks a camera for a new picture and downloads it.
 *
 * Wakes a battery camera, so the caller decides how often. One failed attempt
 * is thrown, not retried here: a retry is another wake-up, and the caller knows
 * whether one is worth it.
 */
export async function takeBlinkSnapshot(
  session: BlinkSession,
  camera: Pick<BlinkCamera, 'blinkId' | 'networkId' | 'kind'>,
  { fetchImpl = fetch, wait = delay, now = Date.now }: BlinkSnapshotOptions = {},
): Promise<BlinkSnapshot> {
  const prefix =
    camera.kind === 'default'
      ? `/network/${camera.networkId}/camera/${camera.blinkId}`
      : `/api/v1/accounts/${session.accountId}/networks/${camera.networkId}/owls/${camera.blinkId}`
  const started = command.safeParse(
    await rest(
      fetchImpl,
      session,
      `${prefix}/thumbnail`,
      { method: 'POST' },
      'requesting a picture',
    ),
  )
  if (!started.success) throw new BlinkCloudError('unsupported', 'Blink did not start the picture.')

  const deadline = now() + COMMAND_TIMEOUT_MS
  for (;;) {
    await wait(COMMAND_POLL_MS)
    const status = commandStatus.safeParse(
      await rest(
        fetchImpl,
        session,
        `/network/${started.data.network_id}/command/${started.data.id}`,
        {},
        'waiting for the picture',
      ),
    )
    if (!status.success)
      throw new BlinkCloudError('unsupported', 'Blink sent an unrecognised command status.')
    const code = status.data.status_code
    if (code != null && code !== COMMAND_OK) {
      throw new BlinkCloudError(
        'camera-failed',
        `The camera did not take the picture (${status.data.status_msg || 'no reason given'}, Blink code ${code}).`,
        code,
      )
    }
    if (status.data.complete) break
    if (now() >= deadline) {
      throw new BlinkCloudError('camera-failed', 'The camera did not answer in time.')
    }
  }

  // The command does not return the image. The camera's thumbnail reference moves to it.
  const latest = (await listBlinkCameras(session, fetchImpl)).find(
    (entry) => entry.blinkId === camera.blinkId && entry.networkId === camera.networkId,
  )
  if (!latest)
    throw new BlinkCloudError('unsupported', 'The camera is no longer on this Blink account.')
  const path = blinkThumbnailPath(session, latest)
  if (!path) throw new BlinkCloudError('unsupported', 'Blink did not say where the picture is.')

  const mediaDeadline = now() + MEDIA_WAIT_MS
  for (;;) {
    const response = await send(
      fetchImpl,
      `${restBase(session.tier)}${path}`,
      { headers: { Authorization: `Bearer ${session.accessToken}` } },
      IMAGE_TIMEOUT_MS,
    )
    const type = response.headers.get('content-type') ?? ''
    if (response.ok && type.startsWith('image/')) {
      const jpeg = await readBody(response, MAX_IMAGE_BYTES)
      if (jpeg.length === 0)
        throw new BlinkCloudError('unsupported', 'Blink sent an empty picture.')
      return { jpeg, camera: latest }
    }
    const body = (await readJson(response)) as { code?: unknown } | null
    const notReady = response.status === 400 && body?.code === MEDIA_NOT_READY
    if (!notReady) throw statusError(response.status, 'downloading the picture')
    if (now() >= mediaDeadline) {
      throw new BlinkCloudError('unavailable', 'Blink took too long to upload the picture.')
    }
    await wait(COMMAND_POLL_MS)
  }
}
