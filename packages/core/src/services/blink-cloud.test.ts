// @contract core/blink-cloud
// @bug e605eef
import { describe, expect, it } from 'vitest'
import {
  beginBlinkSignIn,
  blinkThumbnailPath,
  BlinkCloudError,
  finishBlinkSignIn,
  newBlinkHardwareId,
  readBlinkCameras,
  readCodeChannel,
  readSignInCsrf,
  refreshBlinkTokens,
  takeBlinkSnapshot,
  type BlinkCamera,
  type BlinkFetch,
  type BlinkSession,
} from './blink-cloud'

/*
 * The replies below are shaped on what Blink sent a real account on 2026-12-18,
 * trimmed to the fields that matter and with identifiers changed.
 */

type Reply = { status: number; body?: string | Buffer; headers?: Record<string, string | string[]> }
type Seen = { method: string; url: string; headers: Headers; body: string }

/** A Blink stand-in: each request is answered by the first matching route. */
function blink(routes: [RegExp | string, (seen: Seen) => Reply][]) {
  const seen: Seen[] = []
  const fetchImpl: BlinkFetch = async (input, init) => {
    const url = String(input)
    const request = {
      method: init?.method ?? 'GET',
      url,
      headers: new Headers(init?.headers),
      body: typeof init?.body === 'string' ? init.body : '',
    }
    seen.push(request)
    const route = routes.find(([match]) =>
      typeof match === 'string'
        ? `${request.method} ${url}`.startsWith(match)
        : match.test(`${request.method} ${url}`),
    )
    if (!route) return new Response('not routed', { status: 599 })
    const reply = route[1](request)
    const headers = new Headers()
    for (const [name, value] of Object.entries(reply.headers ?? {})) {
      for (const one of Array.isArray(value) ? value : [value]) headers.append(name, one)
    }
    return new Response(reply.body ?? null, { status: reply.status, headers })
  }
  return { fetchImpl, seen }
}

const signInPage = `<html><script id="oauth-args" type="application/json">{"csrf-token":"csrf-1"}</script></html>`
const tokens = { access_token: 'access-1', refresh_token: 'refresh-1', expires_in: 14400 }

function signInRoutes(signIn: Reply): [RegExp | string, (seen: Seen) => Reply][] {
  return [
    [
      'GET https://api.oauth.blink.com/oauth/v2/authorize?',
      () => ({
        status: 302,
        headers: { location: '/oauth/v2/signin', 'set-cookie': 'session=s1; Path=/; HttpOnly' },
      }),
    ],
    [
      'GET https://api.oauth.blink.com/oauth/v2/signin',
      () => ({ status: 200, body: signInPage, headers: { 'set-cookie': 'csrf=c1; Path=/' } }),
    ],
    ['POST https://api.oauth.blink.com/oauth/v2/signin', () => signIn],
    [
      'POST https://api.oauth.blink.com/oauth/v2/2fa/verify',
      ({ body }) =>
        new URLSearchParams(body).get('2fa_code') === '123456'
          ? { status: 201, body: JSON.stringify({ status: 'auth-completed' }) }
          : { status: 401, body: JSON.stringify({ message: 'Invalid code' }) },
    ],
    [
      'GET https://api.oauth.blink.com/oauth/v2/authorize',
      () => ({
        status: 302,
        headers: { location: 'immedia-blink://applinks.blink.com/signin/callback?code=auth-code' },
      }),
    ],
    [
      'POST https://api.oauth.blink.com/oauth/token',
      ({ body }) =>
        new URLSearchParams(body).get('code') === 'auth-code'
          ? { status: 200, body: JSON.stringify(tokens) }
          : { status: 400, body: '{}' },
    ],
  ]
}

const smsChallenge = {
  status: 202,
  body: JSON.stringify({
    next_time_in_secs: 60,
    phone: '+44xxxxxxxx07',
    tsv_methods: ['sms', 'whatsapp', 'voice'],
    tsv_state: 'sms',
    user_id: 1,
  }),
}

describe('Blink sign-in', () => {
  it('explains an authorization refusal before sending credentials', async () => {
    const { fetchImpl, seen } = blink([
      [
        'GET https://api.oauth.blink.com/oauth/v2/authorize?',
        () => ({ status: 406, body: 'private response' }),
      ],
    ])
    await expect(
      beginBlinkSignIn('a@example.com', 'secret', newBlinkHardwareId(), fetchImpl),
    ).rejects.toMatchObject({
      code: 'unsupported',
      message: expect.stringMatching(/406.*before.*email or password/),
    })
    expect(seen.map((request) => request.method)).toEqual(['GET'])
  })

  it('can request a code when Blink serves its sign-in form only once', async () => {
    const routes = signInRoutes(smsChallenge)
    let served = false
    routes.unshift([
      'GET https://api.oauth.blink.com/oauth/v2/signin',
      () => {
        if (served) return { status: 406 }
        served = true
        return { status: 200, body: signInPage }
      },
    ])
    const { fetchImpl } = blink(routes)
    await expect(
      beginBlinkSignIn('a@example.com', 'secret', newBlinkHardwareId(), fetchImpl),
    ).resolves.toMatchObject({ state: 'verification', channel: 'sms' })
  })

  it('loads the form separately when authorization returns no form', async () => {
    const routes = signInRoutes(smsChallenge)
    routes.unshift(['GET https://api.oauth.blink.com/oauth/v2/authorize?', () => ({ status: 200 })])
    const { fetchImpl } = blink(routes)
    await expect(
      beginBlinkSignIn('a@example.com', 'secret', newBlinkHardwareId(), fetchImpl),
    ).resolves.toMatchObject({ state: 'verification' })
  })

  it('asks for the code by the channel Blink chose, then completes with it', async () => {
    const { fetchImpl, seen } = blink(signInRoutes(smsChallenge))
    const started = await beginBlinkSignIn(
      'a@example.com',
      'secret',
      newBlinkHardwareId(),
      fetchImpl,
    )

    expect(started).toMatchObject({
      state: 'verification',
      channel: 'sms',
      destination: '+44xxxxxxxx07',
    })
    // Cookies from the redirect hop reach the sign-in post; `redirect: 'follow'` would drop them.
    const post = seen.find((r) => r.method === 'POST' && r.url.endsWith('/signin'))!
    expect(post.headers.get('cookie')).toContain('session=s1')
    expect(new URLSearchParams(post.body).get('csrf-token')).toBe('csrf-1')

    if (started.state !== 'verification') throw new Error('expected a code step')
    const result = await finishBlinkSignIn(started.pending, '123456', fetchImpl)
    expect(result).toMatchObject({ accessToken: 'access-1', refreshToken: 'refresh-1' })
    expect(result.expiresAt).toBeGreaterThan(Date.now() + 239 * 60_000)
  })

  it('signs straight in when Blink asks for no code', async () => {
    const { fetchImpl } = blink(
      signInRoutes({ status: 302, headers: { location: '/oauth/v2/authorize' } }),
    )
    const result = await beginBlinkSignIn(
      'a@example.com',
      'secret',
      newBlinkHardwareId(),
      fetchImpl,
    )
    expect(result).toMatchObject({ state: 'authenticated', tokens: { accessToken: 'access-1' } })
  })

  it.each([
    [{ status: 401, body: '{"message":"Invalid credentials"}' }, 'rejected'],
    [{ status: 200, body: signInPage }, 'rejected'],
    [{ status: 406, body: '' }, 'unsupported'],
    [{ status: 429, body: '{}' }, 'blocked'],
    [{ status: 503, body: '' }, 'unavailable'],
  ])('reports a failed sign-in (%o) as %s', async (reply, code) => {
    const { fetchImpl } = blink(signInRoutes(reply))
    await expect(
      beginBlinkSignIn('a@example.com', 'wrong', newBlinkHardwareId(), fetchImpl),
    ).rejects.toMatchObject({ code })
  })

  it('refuses a wrong code', async () => {
    const { fetchImpl } = blink(signInRoutes(smsChallenge))
    const started = await beginBlinkSignIn(
      'a@example.com',
      'secret',
      newBlinkHardwareId(),
      fetchImpl,
    )
    if (started.state !== 'verification') throw new Error('expected a code step')
    await expect(finishBlinkSignIn(started.pending, '000000', fetchImpl)).rejects.toMatchObject({
      code: 'rejected',
    })
  })

  it('will not send a device id Blink would refuse', async () => {
    const { fetchImpl, seen } = blink(signInRoutes(smsChallenge))
    await expect(beginBlinkSignIn('a@example.com', 'secret', 'Blinkpy', fetchImpl)).rejects.toThrow(
      BlinkCloudError,
    )
    expect(seen).toHaveLength(0)
  })

  it.each([
    [signInPage, 'csrf-1'],
    ['<script type="application/json" id=\'oauth-args\'>{"csrf-token":"x"}</script>', 'x'],
    ['<script id="oauth-args">not json</script>', null],
    ['<script id="other">{"csrf-token":"x"}</script>', null],
  ])('finds the CSRF token in %s', (html, expected) => {
    expect(readSignInCsrf(html)).toBe(expected)
  })

  it.each([
    [
      { tsv_state: 'sms', phone: '+1xxx99' },
      { channel: 'sms', destination: '+1xxx99' },
    ],
    [
      { tsv_state: 'email', email: 'a***@example.com' },
      { channel: 'email', destination: 'a***@example.com' },
    ],
    [
      { tsv_state: 'carrier-pigeon', next_time_in_secs: 60 },
      { channel: 'unknown', destination: null },
    ],
    [{ message: 'ok' }, null],
  ])('reads the code channel from %o', (body, expected) => {
    expect(readCodeChannel(body)).toEqual(expected)
  })
})

describe('Blink token refresh', () => {
  const endpoint = 'POST https://api.oauth.blink.com/oauth/token'

  it('keeps the current refresh token when Blink returns only a new access token', async () => {
    const { fetchImpl, seen } = blink([
      [
        endpoint,
        () => ({ status: 200, body: JSON.stringify({ access_token: 'next', expires_in: 3600 }) }),
      ],
    ])
    const hardware = newBlinkHardwareId()
    const fresh = await refreshBlinkTokens('old', hardware, fetchImpl)
    expect(fresh).toMatchObject({ accessToken: 'next', refreshToken: 'old' })
    await refreshBlinkTokens(fresh.refreshToken, hardware, fetchImpl)
    expect(seen).toHaveLength(2)
  })

  it('shares a rotation only for the same device and refresh token', async () => {
    const { fetchImpl, seen } = blink([
      [
        endpoint,
        () => ({
          status: 200,
          body: JSON.stringify({ ...tokens, refresh_token: newBlinkHardwareId() }),
        }),
      ],
    ])
    const hardware = newBlinkHardwareId()
    const [first, duplicate, otherDevice, otherToken] = await Promise.all([
      refreshBlinkTokens('old', hardware, fetchImpl),
      refreshBlinkTokens('old', hardware, fetchImpl),
      refreshBlinkTokens('old', newBlinkHardwareId(), fetchImpl),
      refreshBlinkTokens('different', hardware, fetchImpl),
    ])
    expect(seen).toHaveLength(3)
    expect(duplicate).toEqual(first)
    expect(otherDevice.refreshToken).not.toBe(first.refreshToken)
    expect(otherToken.refreshToken).not.toBe(first.refreshToken)
  })

  it('allows retry after a shared refresh fails', async () => {
    let attempts = 0
    const { fetchImpl } = blink([
      [
        endpoint,
        () => (++attempts === 1 ? { status: 503 } : { status: 200, body: JSON.stringify(tokens) }),
      ],
    ])
    const hardware = newBlinkHardwareId()
    const refresh = () => refreshBlinkTokens('old', hardware, fetchImpl)
    const results = await Promise.allSettled([refresh(), refresh()])
    expect(results.map((result) => result.status)).toEqual(['rejected', 'rejected'])
    await expect(refresh()).resolves.toMatchObject({ refreshToken: 'refresh-1' })
  })

  it('rejects an explicitly empty replacement token', async () => {
    const { fetchImpl } = blink([
      [endpoint, () => ({ status: 200, body: JSON.stringify({ ...tokens, refresh_token: '' }) })],
    ])
    await expect(refreshBlinkTokens('old', newBlinkHardwareId(), fetchImpl)).rejects.toMatchObject({
      code: 'unsupported',
    })
  })

  it('returns the rotated refresh token', async () => {
    const { fetchImpl } = blink([
      [
        'POST https://api.oauth.blink.com/oauth/token',
        ({ body }) => {
          const form = new URLSearchParams(body)
          return form.get('grant_type') === 'refresh_token' && form.get('refresh_token') === 'old'
            ? { status: 200, body: JSON.stringify({ ...tokens, refresh_token: 'new' }) }
            : { status: 400, body: '{}' }
        },
      ],
    ])
    await expect(refreshBlinkTokens('old', newBlinkHardwareId(), fetchImpl)).resolves.toMatchObject(
      {
        refreshToken: 'new',
      },
    )
  })

  it.each([400, 401])('treats HTTP %i as signed out, not as an outage', async (status) => {
    const { fetchImpl } = blink([
      ['POST https://api.oauth.blink.com/oauth/token', () => ({ status })],
    ])
    await expect(refreshBlinkTokens('old', newBlinkHardwareId(), fetchImpl)).rejects.toMatchObject({
      code: 'signed-out',
    })
  })
})

const session: BlinkSession = { accessToken: 'access-1', accountId: 177, tier: 'e011' }
const base = 'https://rest-e011.immedia-semi.com'
const indoor: BlinkCamera = {
  blinkId: 453,
  networkId: 150,
  kind: 'default',
  productType: 'catalina_indoor',
  name: '3D Printer Monitor',
  thumbnail: null,
  battery: 'ok',
}

describe('the Blink camera list', () => {
  it('lists cameras and Minis, and leaves doorbells out', () => {
    const cameras = readBlinkCameras({
      cameras: [
        {
          id: 453,
          network_id: 150,
          name: '3D Printer Monitor',
          type: 'catalina_indoor',
          thumbnail: null,
          battery: 'ok',
        },
      ],
      owls: [{ id: 9, network_id: 150, name: 'Mini', type: 'owl', thumbnail: '/api/v3/media/x' }],
      doorbells: [{ id: 160, network_id: 150, name: 'Front Door', type: 'orchid' }],
    })
    expect(cameras.map(({ name, kind }) => [name, kind])).toEqual([
      ['3D Printer Monitor', 'default'],
      ['Mini', 'mini'],
    ])
  })

  it.each([
    [
      '/api/v3/media/accounts/177/networks/150/catalina/453/thumbnail/thumbnail.jpg?ts=1797588301&ext=',
      'kept',
    ],
    ['1797588301', 'built'],
    [`${base}/api/v3/media/accounts/177/x.jpg`, 'kept'],
    ['https://evil.example/api/v3/media/x.jpg', null],
    ['/api/v3/media/../../users/tier_info', null],
    ['/api/v1/users/tier_info', null],
  ])('only sends the token to a media path on the account host (%s)', (thumbnail, outcome) => {
    const path = blinkThumbnailPath(session, { ...indoor, thumbnail })
    if (outcome === null) expect(path).toBeNull()
    else expect(path).toMatch(/^\/api\/v3\/media\//)
    if (outcome === 'built')
      expect(path).toContain('/catalina/453/thumbnail/thumbnail.jpg?ts=1797588301')
  })
})

describe('a Blink snapshot', () => {
  const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3])
  const thumbnail =
    '/api/v3/media/accounts/177/networks/150/catalina/453/thumbnail/thumbnail.jpg?ts=2&ext='

  function camera(commandReply: object, media: Reply[]) {
    let downloads = 0
    return blink([
      [
        `POST ${base}/network/150/camera/453/thumbnail`,
        () => ({ status: 200, body: JSON.stringify({ id: 7, network_id: 150 }) }),
      ],
      [
        `GET ${base}/network/150/command/7`,
        () => ({ status: 200, body: JSON.stringify(commandReply) }),
      ],
      [
        `GET ${base}/api/v3/accounts/177/homescreen`,
        () => ({
          status: 200,
          body: JSON.stringify({
            cameras: [{ id: 453, network_id: 150, name: 'P', type: 'catalina_indoor', thumbnail }],
          }),
        }),
      ],
      [`GET ${base}${thumbnail}`, () => media[Math.min(downloads++, media.length - 1)]!],
    ])
  }
  const noWait = async () => {}

  it('waits out "Media corrupt" until the upload lands', async () => {
    const { fetchImpl, seen } = camera({ complete: true, status_code: 908 }, [
      {
        status: 400,
        body: '{"code":723,"message":"Media corrupt"}',
        headers: { 'content-type': 'application/json' },
      },
      { status: 200, body: jpeg, headers: { 'content-type': 'image/jpeg' } },
    ])
    const result = await takeBlinkSnapshot(session, indoor, { fetchImpl, wait: noWait })
    expect(result.jpeg.equals(jpeg)).toBe(true)
    expect(seen.filter((r) => r.url.includes('thumbnail.jpg'))).toHaveLength(2)
  })

  it('reports a camera that failed the command, with Blink’s code, and does not retry', async () => {
    const { fetchImpl, seen } = camera(
      { complete: true, status: 1, status_msg: 'Thumbnail failed', status_code: 524 },
      [],
    )
    await expect(
      takeBlinkSnapshot(session, indoor, { fetchImpl, wait: noWait }),
    ).rejects.toMatchObject({
      code: 'camera-failed',
      blinkStatus: 524,
    })
    expect(seen.filter((r) => r.method === 'POST')).toHaveLength(1)
  })

  it('gives up on an upload that never lands', async () => {
    let clock = 0
    const { fetchImpl } = camera({ complete: true, status_code: 908 }, [
      { status: 400, body: '{"code":723}', headers: { 'content-type': 'application/json' } },
    ])
    await expect(
      takeBlinkSnapshot(session, indoor, {
        fetchImpl,
        wait: async (ms) => {
          clock += ms
        },
        now: () => clock,
      }),
    ).rejects.toMatchObject({ code: 'unavailable' })
  })

  it('treats a 401 as a sign-in that no longer works', async () => {
    const { fetchImpl } = blink([
      [`POST ${base}/network/150/camera/453/thumbnail`, () => ({ status: 401 })],
    ])
    await expect(
      takeBlinkSnapshot(session, indoor, { fetchImpl, wait: noWait }),
    ).rejects.toMatchObject({
      code: 'signed-out',
    })
  })
})
