import { z } from 'zod'
import * as blink from './blink-cloud'

// Both ends validate messages. No operation accepts a URL, path or HTTP headers.
const secret = z.string().min(1).max(8192)
const id = z.number().int().positive()
const account = z.object({ accountId: id, tier: z.string().regex(/^[a-z0-9]{1,16}$/) })
const session = account.extend({ accessToken: secret })
const camera = z.object({ networkId: id, blinkId: id, kind: z.enum(['default', 'mini']) })
const details = camera.extend({
  name: z.string().max(512),
  productType: z.string().max(128),
  battery: z.string().max(128).nullable(),
  thumbnail: z.string().max(4096).nullable(),
})
const tokens = z.object({ accessToken: secret, refreshToken: secret, expiresAt: id })
const pending = z.object({
  hardwareId: z.uuid(),
  cookies: z.record(z.string(), z.string()),
  csrf: secret,
  verifier: secret,
})
const login = z.discriminatedUnion('state', [
  z.object({ state: z.literal('authenticated'), tokens }),
  z.object({
    state: z.literal('verification'),
    channel: z.enum(['sms', 'email', 'whatsapp', 'voice', 'unknown']),
    destination: z.string().max(256).nullable(),
    pending,
  }),
])
export const agentRequest = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('login'),
    email: z.email().max(254),
    password: z.string().min(1).max(1024),
    hardwareId: z.uuid(),
  }),
  z.object({ op: z.literal('verify'), pending, code: z.string().regex(/^\d{4,8}$/) }),
  z.object({ op: z.literal('account'), accessToken: secret }),
  z.object({ op: z.literal('list'), session }),
  z.object({ op: z.literal('power'), session, camera }),
  z.object({ op: z.literal('refresh'), refreshToken: secret, hardwareId: z.uuid() }),
  z.object({ op: z.literal('snapshot'), session, camera }),
])
export type AgentRequest = z.infer<typeof agentRequest>
export const agentResults = {
  login,
  verify: tokens,
  account,
  list: z.array(details).max(500),
  power: z.boolean().nullable(),
  refresh: tokens,
  snapshot: z.object({ camera: details, jpeg: z.string().min(4).max(14_000_000).base64() }),
}
export const agentFailure = z.enum([
  'rejected',
  'blocked',
  'unavailable',
  'unsupported',
  'signed-out',
  'camera-failed',
])
export const assignment = z.object({
  id: z.uuid(),
  request: agentRequest,
  remainingMs: z.number().int().nonnegative().max(210000),
})
export const httpDetail = z.object({
  status: z.number().int().min(400).max(599),
  step: z.enum([
    'starting sign-in',
    'opening the sign-in page',
    'signing in',
    'checking the code',
    'finishing sign-in',
    'refreshing the sign-in',
    'reading the account',
    'listing cameras',
    'reading camera power',
    'requesting a picture',
    'waiting for the picture',
    'downloading the picture',
  ]),
})
export const completion = z.discriminatedUnion('ok', [
  z.object({ ok: z.literal(true), value: z.unknown() }),
  z.object({ ok: z.literal(false), error: agentFailure, http: httpDetail.optional() }),
])

export async function executeAgentRequest(req: AgentRequest, client = blink): Promise<unknown> {
  switch (req.op) {
    case 'login':
      return client.beginBlinkSignIn(req.email, req.password, req.hardwareId)
    case 'verify':
      return client.finishBlinkSignIn(req.pending, req.code)
    case 'account':
      return client.readBlinkAccount(req.accessToken)
    case 'list':
      return client.listBlinkCameras(req.session)
    case 'power':
      return client.readBlinkCameraOnBattery(req.session, req.camera)
    case 'refresh':
      return client.refreshBlinkTokens(req.refreshToken, req.hardwareId)
    case 'snapshot': {
      const { camera, jpeg } = await client.takeBlinkSnapshot(req.session, req.camera)
      return { camera, jpeg: jpeg.toString('base64') }
    }
  }
}
